/// <reference types="bun-types/test.d.ts" />
import { afterEach, beforeEach, describe, expect, jest, mock, test } from "bun:test";
import { effectScope, nextTick, onScopeDispose, readonly, ref, watch } from "vue";
import { readLinkToken } from "../app/utils/linkToken";
import { oneAtATime } from "../app/utils/oneAtATime";
import * as routeGuard from "../app/utils/routeGuard";
import { loginPathFor } from "../app/utils/safeRedirectPath";
import { asksForSignIn, retryAfterConfirmation } from "../app/utils/secondFactorConfirmation";
import { importComposable, importFromApp, provideGlobals } from "./helpers/nuxt";

// --- What the composables find in the app ---

const SESSION = "<PREFIX>_session_token";
const REMEMBER = "<PREFIX>_session_remember";

/** The browser's cookies, which every tab shares. */
const jar = new Map<string, string>();
/** The token the API client sends, and where the app went. */
const app = { clientToken: null as string | null, visited: [] as string[], fullPath: "/dashboard" };

/** The browser's window, with its address. */
const browser = Object.assign(new EventTarget(), {
	location: { protocol: "https:", hash: "", reload: mock(() => {}) },
});
const router = { replace: mock(async (_to: { hash: string }) => {}) };
const hooks = { mounted: [] as (() => unknown)[], unmounted: [] as (() => unknown)[] };

/** A dialog that was opened; `close` is the user's answer. */
interface Dialog {
	component: unknown;
	close: (value?: boolean) => void;
}
const dialogs: Dialog[] = [];
/** The account's second factor as the API tells it, and the requests for it. */
const secondFactor = { enabled: true, confirmed_until: 0, requests: 0 };
/** What `useState` holds, and how the API answers `GET /account`. */
const states = new Map<string, unknown>();
const account = { answer: async (): Promise<unknown> => null };
const ALICE = { username: "alice", role: "user", asks_current_password: true };
const signedIn = async () => ({ success: true, code: 200, data: ALICE });

/** The browser's passkey prompt: `answer` is the user's, `close` rejects it as the browser does. */
const prompt = { opened: 0, answer: (_: unknown) => {}, close: () => {} };
mock.module("@simplewebauthn/browser", () => ({
	browserSupportsWebAuthn: () => true,
	browserSupportsWebAuthnAutofill: async () => true,
	startAuthentication: () =>
		new Promise((resolve, reject) => {
			prompt.opened++;
			prompt.answer = resolve;
			prompt.close = () => reject(Object.assign(new Error("closed"), { name: "AbortError" }));
		}),
	startRegistration: async () => ({}),
	WebAuthnAbortService: { cancelCeremony: () => prompt.close() },
}));

// Loaded untyped too: it uses Nuxt's auto-imports.
const abstractStore = await importFromApp("utils/abstractStore");
mock.module("~/utils/abstractStore", () => abstractStore);
mock.module("~/utils/routeGuard", () => routeGuard);
mock.module("#components", () => ({
	DashboardPasswordModal: "password",
	DashboardSecondFactorModal: "second factor",
}));
mock.module("@/api-client/client", () => ({ createClient: () => ({}), createConfig: () => ({}) }));
mock.module("@/api-client/sdk.gen", () => ({
	getAccount: () => account.answer(),
	postAuthPasskeyOptions: async () => ({ success: true, code: 200, data: {} }),
	postAuthPasskey: async () => ({ success: true, code: 200, data: { token: "new" } }),
	getAccount2Fa: async () => {
		secondFactor.requests++;
		await Bun.sleep(5);
		const { enabled, confirmed_until } = secondFactor;
		return {
			success: true,
			data: {
				enabled,
				confirmed_until,
				totp: { enabled, available: true },
				recovery_codes_left: 0,
				passkeys: 0,
			},
		};
	},
}));

// The app's own stores, under the names the composables import them by.
const { useUserInfoStore } = await importFromApp("composables/stores/useUserStore");
mock.module("~/composables/stores/useUserStore", () => ({ useUserInfoStore }));
const { useOnboardingStore } = await importFromApp("composables/stores/useOnboardingStore");
mock.module("~/composables/stores/useOnboardingStore", () => ({ useOnboardingStore }));

const useAPI = await importComposable("useAPI");
const useAppCookies = await importComposable("useAppCookies");
const useSignIn = await importComposable("useSignIn");
const useLinkToken = await importComposable("useLinkToken");
const useSecondFactorConfirmation = await importComposable("useSecondFactorConfirmation");
const useCurrentPassword = await importComposable("useCurrentPassword");
const usePasskeys = await importComposable("usePasskeys");
const usePageInRange = await importComposable("usePageInRange");

provideGlobals({
	...{ nextTick, onScopeDispose, readonly, ref, watch },
	...{ asksForSignIn, loginPathFor, oneAtATime, readLinkToken, retryAfterConfirmation },
	...{ useAPI, useAppCookies, useSecondFactorConfirmation },
	window: browser,
	onMounted: (hook: () => unknown) => hooks.mounted.push(hook),
	onBeforeUnmount: (hook: () => unknown) => hooks.unmounted.push(hook),
	// Follows the cookie, as Nuxt's ref does.
	useCookie: (name: string) => ({
		get value() {
			return jar.get(name) ?? null;
		},
		set value(value: string | null) {
			if (value === null) jar.delete(name);
			else jar.set(name, value);
		},
	}),
	useState: (key: string, init: () => unknown) => {
		if (!states.has(key)) states.set(key, ref(init()));
		return states.get(key);
	},
	updateAPIClient: (token: string | null) => {
		app.clientToken = token;
	},
	navigateTo: async (path: string) => {
		app.visited.push(path);
	},
	defineNuxtRouteMiddleware: (middleware: unknown) => middleware,
	createError: (error: unknown) => error,
	abortNavigation: (error: unknown) => ({ aborted: error }),
	useRoute: () => ({ path: app.fullPath.replace(/[?#].*$/, ""), fullPath: app.fullPath, query: {} }),
	useRouter: () => router,
	useToast: () => ({ add: () => {} }),
	useOverlay: () => ({
		create: (component: unknown) => {
			let close: Dialog["close"] = () => {};
			const answer = new Promise<boolean | undefined>((resolve) => {
				close = resolve;
			});
			return {
				open: () => {
					dialogs.push({ component, close });
					return answer;
				},
				close: () => close(),
			};
		},
	}),
});

beforeEach(() => {
	jar.clear();
	Object.assign(app, { clientToken: null, visited: [], fullPath: "/dashboard" });
	browser.location.hash = "";
	browser.location.reload.mockClear();
	router.replace.mockClear();
	hooks.mounted.length = 0;
	hooks.unmounted.length = 0;
	dialogs.length = 0;
	Object.assign(secondFactor, { enabled: true, confirmed_until: 0, requests: 0 });
	states.clear();
	account.answer = signedIn;
	prompt.opened = 0;
});

// --- useAPI ---

const UNAUTHORIZED = {
	success: false,
	code: 401,
	message: "Invalid or expired token",
	data: null,
} as const;

/** A request through `useAPI` that the API answers when `answer` is called. */
function request(disableAuthRedirect = false) {
	let answer: (value: unknown) => void = () => {};
	const answered = new Promise((resolve) => {
		answer = resolve;
	});
	let sentWith: string | null | undefined;
	const result = useAPI(() => {
		sentWith = app.clientToken;
		return answered;
	}, disableAuthRedirect);
	return { answer, result, sentWith: () => sentWith };
}

describe("useAPI: a 401", () => {
	test("ends the session and goes to the login, without the address's fragment", async () => {
		jar.set(SESSION, "token").set(REMEMBER, "1");
		app.fullPath = "/dashboard?page=2#token=secret";
		const sent = request();
		sent.answer(UNAUTHORIZED);

		expect(await sent.result).toBe(UNAUTHORIZED);
		expect(sent.sentWith()).toBe("token");
		expect(jar.size).toBe(0);
		expect(app).toMatchObject({
			clientToken: null,
			visited: ["/auth/login?url=%2Fdashboard%3Fpage%3D2"],
		});
	});

	test("ends the session without a redirect where that is off", async () => {
		jar.set(SESSION, "token").set(REMEMBER, "1");
		const sent = request(true);
		sent.answer(UNAUTHORIZED);
		await sent.result;
		expect(jar.size).toBe(0);
		expect(app.visited).toEqual([]);
	});

	test("for a token that was replaced meanwhile leaves the session alone", async () => {
		jar.set(SESSION, "old").set(REMEMBER, "1");
		const late = [request(), request(), request(true)];
		// A password change answered with the new token, in this tab or another one.
		await useSignIn().replaceSessionToken("new");
		for (const sent of late) sent.answer(UNAUTHORIZED);

		for (const sent of late) {
			expect(await sent.result).toBe(UNAUTHORIZED);
			expect(sent.sentWith()).toBe("old");
		}
		expect(Object.fromEntries(jar)).toEqual({ [SESSION]: "new", [REMEMBER]: "1" });
		expect(app).toMatchObject({ clientToken: "new", visited: [] });

		// The new token's own 401 still ends the session.
		const sent = request();
		sent.answer(UNAUTHORIZED);
		await sent.result;
		expect(sent.sentWith()).toBe("new");
		expect(jar.size).toBe(0);
	});

	test("for a request without a token leaves a sign-in made meanwhile alone", async () => {
		const sent = request(true);
		jar.set(SESSION, "new");
		sent.answer(UNAUTHORIZED);
		await sent.result;
		expect(sent.sentWith()).toBeNull();
		expect(jar.get(SESSION)).toBe("new");
	});

	test("is the only answer that touches the session", async () => {
		jar.set(SESSION, "token");
		for (const code of [400, 403, 429, 500]) {
			const sent = request();
			sent.answer({ success: false, code, message: "", data: null });
			await sent.result;
		}
		expect(jar.get(SESSION)).toBe("token");
		expect(app.visited).toEqual([]);
	});
});

// --- The user store and the route guard ---

/** Failures that say nothing about the session. */
const OUTAGES: [string, () => Promise<unknown>][] = [
	["a 500", async () => ({ success: false, code: 500, message: "Internal Server Error" })],
	["a proxy's answer", async () => "<h1>502 Bad Gateway</h1>"],
	["a proxy's empty answer", async () => undefined],
	["no answer", () => Promise.reject(new TypeError("fetch failed"))],
];

describe("useUserInfoStore", () => {
	test("holds the account, and nothing without a session or after a 401", async () => {
		const store = useUserInfoStore();
		expect((await store.use()).value).toBeNull();
		jar.set(SESSION, "token");
		expect((await store.use()).value).toEqual(ALICE);
		account.answer = async () => UNAUTHORIZED;
		await store.refresh();
		expect((await store.use()).value).toBeNull();
		expect(store.loadFailed.value).toBe(false);
	});

	test.each(OUTAGES)("keeps the loaded account after %s", async (_, answer) => {
		jar.set(SESSION, "token");
		const store = useUserInfoStore();
		await store.refresh();
		account.answer = answer;
		await store.refresh();
		expect((await store.use()).value).toEqual(ALICE);
		expect(store.loadFailed.value).toBe(true);
		account.answer = signedIn;
		await store.refresh();
		expect(store.loadFailed.value).toBe(false);
	});
});

describe("auth.global.ts", () => {
	async function open(path: string) {
		const { default: middleware } = await importFromApp("middleware/auth.global");
		return await middleware({ path, fullPath: path, hash: "" });
	}

	test("drops a token the API doesn't take", async () => {
		account.answer = async () => UNAUTHORIZED;
		jar.set(SESSION, "token").set(REMEMBER, "1");
		await open("/dashboard");
		expect(jar.size).toBe(0);
		expect(app.visited).toEqual(["/auth/login?url=%2Fdashboard"]);
	});

	test("doesn't drop it when the session got a new one meanwhile", async () => {
		account.answer = async () => {
			jar.set(SESSION, "new");
			return UNAUTHORIZED;
		};
		jar.set(SESSION, "old").set(REMEMBER, "1");
		await open("/dashboard");
		expect(Object.fromEntries(jar)).toEqual({ [SESSION]: "new", [REMEMBER]: "1" });
	});

	test.each(OUTAGES)("keeps the session after %s", async (_, answer) => {
		account.answer = answer;
		jar.set(SESSION, "token").set(REMEMBER, "1");
		expect(await open("/dashboard")).toMatchObject({ aborted: { statusCode: 503, fatal: true } });
		// Pages that need no session open as usual.
		for (const path of ["/", "/auth/login", "/invitation"]) {
			expect(await open(path)).toBeUndefined();
		}
		expect(Object.fromEntries(jar)).toEqual({ [SESSION]: "token", [REMEMBER]: "1" });
		expect(app.visited).toEqual([]);
	});

	test("forgets the user of a session that ended in another tab", async () => {
		jar.set(SESSION, "token");
		await open("/dashboard");
		jar.clear();
		await open("/auth/login");
		expect((await useUserInfoStore().use()).value).toBeNull();
	});
});

// --- useSignIn ---

test("useSignIn: a new session doesn't show the last one's user when the account can't be loaded", async () => {
	jar.set(SESSION, "old");
	await useUserInfoStore().refresh();
	account.answer = OUTAGES[0]?.[1] ?? signedIn;
	const { finish } = useSignIn();
	await finish({ token: "new" }, { remember: true, redirect: "/dashboard" });
	expect((await useUserInfoStore().use()).value).toBeNull();
	expect(app.visited).toEqual(["/dashboard"]);
	expect(Object.fromEntries(jar)).toEqual({ [SESSION]: "new", [REMEMBER]: "1" });
});

// --- The passkeys in the username field ---

describe("usePasskeys: signInByAutofill", () => {
	const ANSWER = { id: "key", rawId: "key", type: "public-key", response: {} };
	const minutes = async (count: number) => {
		jest.advanceTimersByTime(count * 60_000);
		// The next options, and what follows them.
		for (let i = 0; i < 20; i++) await Promise.resolve();
	};

	beforeEach(() => void jest.useFakeTimers());
	afterEach(() => void jest.useRealTimers());

	test("asks for new options before the API forgets the old ones, until a passkey is picked", async () => {
		const outcome = usePasskeys().signInByAutofill();
		await minutes(0);
		expect(prompt.opened).toBe(1);
		await minutes(3);
		expect(prompt.opened).toBe(1);
		await minutes(1);
		expect(prompt.opened).toBe(2);
		await minutes(4);
		expect(prompt.opened).toBe(3);
		prompt.answer(ANSWER);
		expect(await outcome).toEqual({ status: "done", data: { token: "new" } });
		await minutes(10);
		expect(prompt.opened).toBe(3);
	});

	test("ends when another prompt replaces it", async () => {
		const outcome = usePasskeys().signInByAutofill();
		await minutes(1);
		prompt.close();
		expect(await outcome).toEqual({ status: "cancelled" });
		await minutes(10);
		expect(prompt.opened).toBe(1);
	});

	test("ends on leaving the page, also before the prompt opened", async () => {
		const passkeys = usePasskeys();
		const outcome = passkeys.signInByAutofill();
		passkeys.cancel();
		expect(await outcome).toEqual({ status: "cancelled" });
		expect(prompt.opened).toBe(0);
	});
});

// --- usePageInRange ---

test("usePageInRange: goes to the last page once the list has none this far", async () => {
	const list = ref<{ items: unknown[]; total: number } | null>(null);
	const page = ref(3);
	const { page: scope } = onPage(() => usePageInRange(list, page, 25));
	const load = async (items: number, total: number) => {
		list.value = { items: Array(items).fill({}), total };
		await nextTick();
		return page.value;
	};
	expect(await load(1, 51)).toBe(3);
	expect(await load(0, 50)).toBe(2);
	// Nothing left, or it couldn't be loaded: the page stays.
	expect(await load(0, 0)).toBe(2);
	scope.stop();
});

// --- useLinkToken ---

describe("useLinkToken", () => {
	/** The visitor opens a link to the page the tab already shows: only the fragment changes. */
	function openInSameTab(hash: string) {
		browser.location.hash = hash;
		browser.dispatchEvent(new Event("hashchange"));
	}

	async function mountPage(hash: string) {
		browser.location.hash = hash;
		const link = useLinkToken();
		expect(link.ready.value).toBe(false);
		for (const hook of hooks.mounted) await hook();
		return link;
	}

	test("reads the token once mounted and takes it out of the address", async () => {
		const link = await mountPage("#token=first");
		expect(link).toMatchObject({ ready: { value: true }, token: { value: "first" } });
		expect(router.replace).toHaveBeenCalledTimes(1);
		expect(router.replace.mock.calls[0]?.[0]).toMatchObject({ hash: "" });
		for (const hook of hooks.unmounted) hook();
	});

	test("loads the page again for another link opened in the same tab", async () => {
		await mountPage("#token=first");
		openInSameTab("#token=second");
		expect(browser.location.reload).toHaveBeenCalledTimes(1);
		for (const hook of hooks.unmounted) hook();
	});

	test("also where the first link had no token", async () => {
		const link = await mountPage("");
		expect(link).toMatchObject({ ready: { value: true }, token: { value: null } });
		openInSameTab("#token=second");
		expect(browser.location.reload).toHaveBeenCalledTimes(1);
		for (const hook of hooks.unmounted) hook();
	});

	test("leaves other fragments alone, and everything once the page is gone", async () => {
		await mountPage("#token=first");
		openInSameTab("");
		openInSameTab("#section");
		for (const hook of hooks.unmounted) hook();
		openInSameTab("#token=second");
		expect(browser.location.reload).not.toHaveBeenCalled();
	});
});

// --- One prompt at a time ---

describe("oneAtATime", () => {
	test("ignores calls while one is running, and runs again afterwards, also after an error", async () => {
		const runs: string[] = [];
		const run = oneAtATime(async (name: string) => {
			runs.push(name);
			await Bun.sleep(1);
			if (name === "broken") throw new Error("broken");
			return true;
		});
		expect(await Promise.all([run("a"), run("b"), run("c")])).toEqual([true, false, false]);
		await expect(run("broken")).rejects.toThrow("broken");
		expect(await run("d")).toBe(true);
		expect(runs).toEqual(["a", "broken", "d"]);
	});
});

const CONFIRM_FIRST = {
	success: false,
	code: 403,
	message: "Confirm it's you with your second factor first",
} as const;
const DONE = { success: true, code: 200, message: "Done" } as const;

/** Calls `composable` as a page's setup would; `page.stop()` is the page going away. */
function onPage(composable: () => any) {
	const page = effectScope();
	return { page, ...page.run(composable) };
}

/** Long enough for the request for the second factor's status, and what follows it. */
const settle = () => Bun.sleep(20);

describe("useSecondFactorConfirmation: one prompt at a time", () => {
	test("a double click asks once, and the next click asks again", async () => {
		const { ensure } = onPage(useSecondFactorConfirmation);
		const clicks = [ensure(), ensure()];
		await settle();
		expect(secondFactor.requests).toBe(1);
		expect(dialogs.map((dialog) => dialog.component)).toEqual(["second factor"]);
		// While the prompt is open, too.
		expect(await ensure()).toBe(false);

		dialogs[0]?.close(true);
		expect(await Promise.all(clicks)).toEqual([true, false]);

		const next = ensure();
		await settle();
		expect(dialogs).toHaveLength(2);
		dialogs[1]?.close();
		expect(await next).toBe(false);
	});

	test("asks nothing without a second factor or right after it was confirmed", async () => {
		const { ensure } = onPage(useSecondFactorConfirmation);
		secondFactor.enabled = false;
		expect(await ensure()).toBe(true);
		Object.assign(secondFactor, { enabled: true, confirmed_until: Date.now() + 5 * 60_000 });
		expect(await ensure()).toBe(true);
		expect(dialogs).toHaveLength(0);
	});

	test("a refused request asks although this browser's clock says it is confirmed", async () => {
		secondFactor.confirmed_until = Date.now() + 5 * 60_000;
		const { withConfirmation } = onPage(useSecondFactorConfirmation);
		let confirmed = false;
		const create = mock(async () => (confirmed ? DONE : CONFIRM_FIRST));

		const clicks = [withConfirmation(create), withConfirmation(create)];
		await settle();
		expect(dialogs).toHaveLength(1);
		confirmed = true;
		dialogs[0]?.close(true);

		// The second click's refusal stands: it neither asks nor runs again.
		expect(await Promise.all(clicks)).toEqual([DONE, CONFIRM_FIRST]);
		expect(create).toHaveBeenCalledTimes(3);
	});

	test("a refusal stands when the second factor was removed meanwhile", async () => {
		secondFactor.enabled = false;
		const { withConfirmation } = onPage(useSecondFactorConfirmation);
		const create = mock(async () => CONFIRM_FIRST);
		expect(await withConfirmation(create)).toBe(CONFIRM_FIRST);
		expect(create).toHaveBeenCalledTimes(1);
		expect(dialogs).toHaveLength(0);
	});
});

describe("useCurrentPassword: one prompt at a time", () => {
	beforeEach(() => {
		secondFactor.enabled = false;
	});

	test("a double click asks once, and leaving the page closes the prompt", async () => {
		const { ask, page } = onPage(useCurrentPassword);
		const change = mock(async () => true);
		const clicks = [ask("Add a passkey", change), ask("Add a passkey", change)];
		await settle();
		expect(dialogs.map((dialog) => dialog.component)).toEqual(["password"]);
		// While the prompt is open, too.
		expect(await ask("Add a passkey", change)).toBe(false);
		expect(dialogs).toHaveLength(1);

		page.stop();
		expect(await Promise.all(clicks)).toEqual([false, false]);
		// No other prompt opens on the page that follows.
		expect(await ask("Add a passkey", change)).toBe(false);
		expect(dialogs).toHaveLength(1);
		expect(change).not.toHaveBeenCalled();
	});

	test("without a password to ask for, further clicks don't change it again", async () => {
		jar.set(SESSION, "token");
		account.answer = async () => ({ ...(await signedIn()), data: { asks_current_password: false } });
		const { ask } = onPage(useCurrentPassword);
		let finish: (done: boolean) => void = () => {};
		const change = mock(
			() =>
				new Promise<boolean>((resolve) => {
					finish = resolve;
				}),
		);
		const clicks = [ask("Remove", change), ask("Remove", change)];
		await settle();
		// The change is on its way to the API.
		expect(await ask("Remove", change)).toBe(false);
		finish(true);
		expect(await Promise.all(clicks)).toEqual([true, false]);
		expect(change).toHaveBeenCalledTimes(1);
		expect(dialogs).toHaveLength(0);
	});
});
