import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { and, eq, inArray, ne } from "drizzle-orm";
import * as client from "openid-client";
import { Secret, TOTP } from "otpauth";
import { API } from "../server/lib/api";
import { AuthUtils } from "../server/lib/api/utils/authHandler";
import { type CapturedEmail, EmailService } from "../server/lib/api/utils/email";
import { OIDC } from "../server/lib/api/utils/oidc";
import type { OIDCModels } from "../server/lib/api/utils/shared-models/oidc";
import { TwoFactor } from "../server/lib/api/utils/twoFactor";
import { CURRENT_PASSWORD_MAX_FAILURES } from "../server/lib/api/versions/v1/routes/account/currentPassword";
import type { AccountModel } from "../server/lib/api/versions/v1/routes/account/model";
import type { AccountOIDCModel } from "../server/lib/api/versions/v1/routes/account/oidc/model";
import type { AdminUsersModel } from "../server/lib/api/versions/v1/routes/admin/users/model";
import type { AuthModel } from "../server/lib/api/versions/v1/routes/auth/model";
import { hashResetToken } from "../server/lib/api/versions/v1/routes/auth/reset-password";
import { DB } from "../server/lib/db";
import { ConfigHandler } from "../server/lib/utils/config";
import { requestWithSlowBody } from "./helpers/accounts";
import { makeAPIRequest } from "./helpers/api";
import { createMemoryTransport } from "./helpers/memory-transport";
import { type MockAnswer, MockOIDCProvider, type MockSignIn } from "./helpers/oidc-provider";
import { countStatuses, endSession, newClientIP, resetLink } from "./helpers/second-factor";
import { type SeededUser, seedSession, seedUser } from "./helpers/seed";

const idp = new MockOIDCProvider();
const emails: CapturedEmail[] = [];
const ISSUER = (provider: string) => `http://127.0.0.1:12540/${provider}`;
// The "slash" provider's issuer as the provider reports it; its settings spell it with a slash.
const ROOT_ISSUER = "http://127.0.0.1:12540";
const config = () =>
	ConfigHandler.getConfig() as NonNullable<ReturnType<typeof ConfigHandler.getConfig>>;

beforeAll(() => {
	EmailService.init(createMemoryTransport(emails));
	idp.start();
});

afterAll(async () => {
	await EmailService.reset();
	await idp.stop();
});

let counter = 0;
/** A subject no test used yet. */
function newSubject() {
	counter++;
	return `subject-${Date.now()}-${counter}`;
}

async function post(path: string, body: unknown, token?: string) {
	const res = await API.getApp().request(path, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			...(token ? { Authorization: `Bearer ${token}` } : {}),
		},
		body: JSON.stringify(body),
	});
	return { status: res.status, body: (await res.json()) as { message: string; data: any } };
}

function start(provider: string) {
	return makeAPIRequest<OIDCModels.Start>(
		`/v1/auth/oidc/${provider}/start`,
		{ method: "POST" },
		200,
	);
}

/** A sign-in's start from the client at `clientIP`; the raw response. */
async function startFrom(provider: string, clientIP: string) {
	return API.getApp().request(`/v1/auth/oidc/${provider}/start`, { method: "POST" }, { clientIP });
}

function callback(provider: string, query: string, binding: string, token?: string) {
	return post(`/v1/auth/oidc/${provider}/callback`, { query, binding }, token);
}

/** Sign in at `provider` as `who`; the callback's status and body. */
async function signIn(provider: string, who: MockSignIn, answer: MockAnswer = {}) {
	const started = await start(provider);
	return callback(provider, idp.authorize(started.authorization_url, who, answer), started.binding);
}

function startLink(provider: string, token: string, password?: string) {
	return post(`/v1/account/oidc/${provider}/start`, { current_password: password }, token);
}

async function linkAs(provider: string, token: string, password: string, who: MockSignIn) {
	const started = await startLink(provider, token, password);
	expect(started.status).toBe(200);
	const query = idp.authorize(started.body.data.authorization_url, who);
	return post(
		`/v1/account/oidc/${provider}/callback`,
		{ query, binding: started.body.data.binding },
		token,
	);
}

function link(userID: number, provider: string, subject: string) {
	return OIDC.createLink(userID, providerOf(provider), {
		issuer: ISSUER(provider),
		subject,
		email: null,
		emailVerified: false,
		preferredUsername: null,
		name: null,
		claims: {},
	});
}

function providerOf(id: string) {
	const provider = OIDC.find(id);
	if (!provider) throw new Error(`No provider ${id}`);
	return provider;
}

function userByID(id: number) {
	const user = DB.instance().select().from(DB.Tables.users).where(eq(DB.Tables.users.id, id)).get();
	if (!user) throw new Error("No such user");
	return user;
}

function userByEmail(email: string) {
	return DB.instance().select().from(DB.Tables.users).where(eq(DB.Tables.users.email, email)).get();
}

function linkByID(id: number) {
	return DB.instance()
		.select()
		.from(DB.Tables.oidcLinks)
		.where(eq(DB.Tables.oidcLinks.id, id))
		.get();
}

function sessionOf(token: string) {
	const id = AuthUtils.getTokenParts(token)?.id ?? "";
	return DB.instance().select().from(DB.Tables.sessions).where(eq(DB.Tables.sessions.id, id)).get();
}

function openResetLinks(userID: number) {
	return DB.instance()
		.select()
		.from(DB.Tables.passwordResets)
		.where(eq(DB.Tables.passwordResets.user_id, userID))
		.all()
		.map((row) => row.token);
}

function sessionsOfUser(userID: number) {
	return DB.instance()
		.select()
		.from(DB.Tables.sessions)
		.where(eq(DB.Tables.sessions.user_id, userID))
		.all();
}

function auditEntries(action: string, targetID: number) {
	return DB.instance()
		.select()
		.from(DB.Tables.auditLog)
		.where(
			and(eq(DB.Tables.auditLog.action, action), eq(DB.Tables.auditLog.target_id, String(targetID))),
		)
		.all();
}

/**
 * The mails to `address` about `subject`. They go out without waiting, so give them up to `waitMs`
 * (short where none should come).
 */
async function mailsTo(address: string, subject: string, waitMs = 2000) {
	const matching = () =>
		emails.filter((email) => email.to === address && email.subject.includes(subject));
	const deadline = Date.now() + waitMs;
	while (matching().length === 0 && Date.now() < deadline) await Bun.sleep(10);
	// Time for a second one to show up, if it was (wrongly) sent.
	await Bun.sleep(50);
	return matching();
}

/** Give the user a confirmed authenticator app; returns its secret. */
function addTotp(userID: number) {
	const secret = TwoFactor.createTotpSecret();
	DB.instance()
		.insert(DB.Tables.totpAuthenticators)
		.values({
			user_id: userID,
			secret: TwoFactor.encryptSecret(userID, secret),
			confirmed_at: Date.now(),
		})
		.run();
	return secret;
}

function totpCode(secret: string) {
	return new TOTP({
		secret: Secret.fromBase32(secret),
		algorithm: "SHA1",
		digits: 6,
		period: 30,
	}).generate();
}

describe("Providers", () => {
	test("GET /v1/auth/methods lists the configured providers", async () => {
		const methods = await makeAPIRequest<AuthModel.Methods.Response>("/v1/auth/methods", {}, 200);
		expect(methods.providers).toEqual([
			{ id: "basic", name: "Basic IdP" },
			{ id: "jit", name: "JIT IdP" },
			{ id: "strict", name: "Strict IdP" },
			{ id: "sync", name: "Sync IdP" },
			{ id: "skiprole", name: "Skip-role IdP" },
			{ id: "managed", name: "Managed IdP" },
			{ id: "slash", name: "Slash IdP" },
		]);
	});

	test("the start sends the browser to the provider with PKCE, state and nonce", async () => {
		const started = await start("basic");
		const url = new URL(started.authorization_url);
		expect(`${url.origin}${url.pathname}`).toBe(`${ISSUER("basic")}/authorize`);
		expect(url.searchParams.get("client_id")).toBe("test-client");
		expect(url.searchParams.get("response_type")).toBe("code");
		expect(url.searchParams.get("redirect_uri")).toBe(`${config().APP_URL}/oidc/callback/basic`);
		expect(url.searchParams.get("scope")).toBe("openid profile email");
		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
		expect(url.searchParams.get("code_challenge")).toBeTruthy();
		expect(url.searchParams.get("state")).toBeTruthy();
		expect(url.searchParams.get("nonce")).toBeTruthy();
		expect(started.binding.length).toBeGreaterThanOrEqual(43);
	});

	test("an unknown provider is a 404", async () => {
		await makeAPIRequest("/v1/auth/oidc/nope/start", { method: "POST" }, 404);
	});

	test("the settings are checked", () => {
		const valid = {
			id: "corp",
			name: "Corp",
			issuer: "https://sso.example.com",
			clientId: "app",
		};
		const parsed = OIDC.ProviderSettings.parse({ ...valid, scopes: ["email", "groups"] });
		// "openid" is always asked for.
		expect(parsed.scopes).toEqual(["openid", "email", "groups"]);
		expect(parsed.createUsers).toBe(false);
		expect(parsed.syncUsername).toBe(false);

		for (const issuer of ["http://sso.example.com", "ftp://localhost", "not a url"]) {
			expect(OIDC.ProviderSettings.safeParse({ ...valid, issuer }).success).toBe(false);
		}
		expect(
			OIDC.ProviderSettings.safeParse({ ...valid, issuer: "http://localhost:8080" }).success,
		).toBe(true);
		// A typo is an error, not a setting that silently does nothing.
		expect(OIDC.ProviderSettings.safeParse({ ...valid, createUser: true }).success).toBe(false);
		expect(OIDC.ProviderSettings.safeParse({ ...valid, id: "Corp SSO" }).success).toBe(false);
		// So is the username without the rest of the profile.
		expect(OIDC.ProviderSettings.safeParse({ ...valid, syncUsername: true }).success).toBe(false);
		expect(
			OIDC.ProviderSettings.safeParse({ ...valid, syncProfile: true, syncUsername: true }).success,
		).toBe(true);
	});

	test("usernames come from the provider's username, email or name", () => {
		expect(OIDC.sanitizeUsername("Jürgen Müller")).toBe("jurgen-muller");
		expect(OIDC.sanitizeUsername("john.doe+test")).toBe("john.doe-test");
		expect(OIDC.sanitizeUsername("..--Weird__Name--..")).toBe("weird__name");
		expect(OIDC.sanitizeUsername("张伟")).toBe("");
		expect(
			OIDC.usernameFrom({ preferredUsername: "jane@corp.example", email: null, name: null }),
		).toBe("jane");
		expect(
			OIDC.usernameFrom({ preferredUsername: "张伟", email: "zw@example.com", name: null }),
		).toBe("zw");
		expect(OIDC.usernameFrom({ preferredUsername: null, email: null, name: "张伟" })).toBeNull();
	});

	test("a provider that doesn't answer, or answers with a server error, can't be reached (502)", () => {
		const provider = providerOf("basic");
		// What fetch and openid-client throw: no connection, no answer in time, a 5xx without an
		// OAuth error in it.
		const timedOut = Object.assign(new client.ClientError("operation timed out"), {
			code: "OAUTH_TIMEOUT",
		});
		const serverError = new client.ClientError("unexpected HTTP response status code", {
			cause: new Response(null, { status: 503 }),
		});
		for (const error of [new TypeError("fetch failed"), timedOut, serverError]) {
			expect(OIDC.failureOf(provider, error)).toBe("unreachable");
		}
		expect(OIDC.describeFailure(provider, "unreachable", "sign-in").status).toBe(502);

		// A 4xx is the provider turning down what the app sent: the sign-in failed.
		const refused = new client.ClientError("unexpected HTTP response status code", {
			cause: new Response(null, { status: 400 }),
		});
		expect(OIDC.failureOf(provider, refused)).toBe("failed");
		expect(OIDC.describeFailure(provider, "failed", "sign-in").status).toBe(400);
	});
});

describe("Sign-in", () => {
	test("signs in the linked account, the provider standing in for the second factor", async () => {
		const user = await seedUser();
		const subject = newSubject();
		const { id: linkID } = link(user.id, "basic", subject);

		const { status, body } = await signIn("basic", { sub: subject, claims: { email: user.email } });
		expect(status).toBe(200);
		const session = body.data as AuthModel.Login.Response;
		expect(session.user_id).toBe(user.id);
		expect(sessionOf(session.token)?.second_factor_at).toBeNumber();

		const account = await makeAPIRequest<{ username: string }>(
			"/v1/account",
			{ authToken: session.token },
			200,
		);
		expect(account.username).toBe(user.username);

		const stored = linkByID(linkID);
		expect(stored?.last_used_at).toBeNumber();
		expect(stored?.email).toBe(user.email.toLowerCase());
		const logins = DB.instance()
			.select()
			.from(DB.Tables.auditLog)
			.where(
				and(eq(DB.Tables.auditLog.action, "auth.login"), eq(DB.Tables.auditLog.actor_user_id, user.id)),
			)
			.all();
		expect(logins.at(-1)?.details).toEqual({ method: "oidc", provider: "basic" });
	});

	test("refuses an identity no account is linked to", async () => {
		const { status, body } = await signIn("basic", {
			sub: newSubject(),
			claims: { email: "nobody@example.com", email_verified: true },
		});
		expect(status).toBe(403);
		expect(body.message).toContain("link Basic IdP in your security settings");
	});

	test("only the browser that started a sign-in can finish it", async () => {
		const user = await seedUser();
		const subject = newSubject();
		link(user.id, "basic", subject);

		const started = await start("basic");
		const query = idp.authorize(started.authorization_url, { sub: subject });
		// Someone else's callback URL, opened in this browser (login CSRF): another binding.
		expect((await callback("basic", query, "another-browsers-binding")).status).toBe(400);
		expect((await callback("jit", query, started.binding)).status).toBe(400);

		expect((await callback("basic", query, started.binding)).status).toBe(200);
		// It works once.
		expect((await callback("basic", query, started.binding)).status).toBe(400);
	});

	test("refuses an answer from another issuer, and a cancelled sign-in", async () => {
		const user = await seedUser();
		const subject = newSubject();
		link(user.id, "basic", subject);

		const started = await start("basic");
		const query = idp
			.authorize(started.authorization_url, { sub: subject })
			.replace(encodeURIComponent(ISSUER("basic")), encodeURIComponent(ISSUER("jit")));
		const mixedUp = await callback("basic", query, started.binding);
		expect(mixedUp.status).toBe(400);
		expect(mixedUp.body.message).toContain("didn't work");

		const cancelled = await signIn("basic", { sub: subject }, { error: "access_denied" });
		expect(cancelled.status).toBe(400);
		expect(cancelled.body.message).toContain("cancelled");
	});

	test("refuses a disabled account, and a signed-in session", async () => {
		const user = await seedUser("user", { disabled_at: Date.now() });
		const subject = newSubject();
		link(user.id, "basic", subject);
		expect((await signIn("basic", { sub: subject })).status).toBe(403);

		const other = await seedUser();
		const { token } = await seedSession(other.id);
		const started = await start("basic");
		const query = idp.authorize(started.authorization_url, { sub: subject });
		expect((await callback("basic", query, started.binding, token)).status).toBe(403);
	});

	test("the request is bounded", async () => {
		// At the bounds the route answers (no such sign-in); past them it never runs.
		const atBounds = await callback("basic", `?state=${"s".repeat(8185)}`, "b".repeat(256));
		expect(atBounds.status).toBe(400);
		expect(atBounds.body.message).toContain("expired");
		for (const [query, binding] of [
			[`?state=${"s".repeat(8186)}`, "binding"],
			["?state=s", "b".repeat(257)],
		] as const) {
			const refused = await callback("basic", query, binding);
			expect(refused.status).toBe(400);
			expect(refused.body.message ?? "").not.toContain("expired");
		}
	});
});

test("a stale session cookie doesn't stand in the way", async () => {
	const user = await seedUser();
	const subject = newSubject();
	link(user.id, "basic", subject);

	const stale = "not-a-session-anymore";
	const started = await post("/v1/auth/oidc/basic/start", {}, stale);
	expect(started.status).toBe(200);
	const query = idp.authorize(started.body.data.authorization_url, { sub: subject });
	const finished = await callback("basic", query, started.body.data.binding, stale);
	expect(finished.status).toBe(200);
});

describe("A provider that fails", () => {
	test("is unreachable (502) while it answers with server errors, not a failed sign-in", async () => {
		const user = await seedUser();
		const subject = newSubject();
		link(user.id, "basic", subject);

		const outages: MockAnswer[] = [
			{ tokenStatus: 500 },
			{ tokenStatus: 503 },
			{ userinfoStatus: 502 },
			// What an authorization endpoint sends back instead of its 500 and 503 (RFC 6749 §4.1.2.1).
			{ error: "server_error" },
			{ error: "temporarily_unavailable" },
		];
		for (const answer of outages) {
			const { status, body } = await signIn("basic", { sub: subject }, answer);
			expect(status).toBe(502);
			expect(body.message).toContain("can't be reached");
		}
		// Back again, it signs in.
		expect((await signIn("basic", { sub: subject })).status).toBe(200);
	});

	test("is unreachable (502) when it doesn't answer in time", async () => {
		const user = await seedUser();
		const subject = newSubject();
		const { id: linkID } = link(user.id, "basic", subject);

		const started = await start("basic");
		const query = idp.authorize(started.authorization_url, { sub: subject }, { tokenDelayMs: 1000 });
		// The app waits 50 ms for each answer of the provider here, not OIDC.REQUEST_TIMEOUT_S.
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		const spy = spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(50));
		try {
			const { status, body } = await callback("basic", query, started.binding);
			expect(status).toBe(502);
			expect(body.message).toContain("can't be reached");
		} finally {
			spy.mockRestore();
		}
		expect(linkByID(linkID)?.last_used_at).toBeNull();
	});

	test("is unreachable (502) when its answer breaks off or never ends", async () => {
		const user = await seedUser();
		const subject = newSubject();
		link(user.id, "basic", subject);

		const timeout = AbortSignal.timeout.bind(AbortSignal);
		const spy = spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(200));
		try {
			for (const how of ["stalls", "breaks"] as const) {
				for (const answer of [{ tokenBody: how }, { userinfoBody: how }]) {
					const { status, body } = await signIn("basic", { sub: subject }, answer);
					expect(status).toBe(502);
					expect(body.message).toContain("can't be reached");
				}
			}
		} finally {
			spy.mockRestore();
		}
		expect((await signIn("basic", { sub: subject })).status).toBe(200);
	});

	test("an answer that fails the checks is a failed sign-in (400)", async () => {
		const user = await seedUser();
		const subject = newSubject();
		link(user.id, "basic", subject);

		// An ID token for another sign-in (another nonce), and a code the provider turns down.
		for (const answer of [{ nonce: "someone-elses-nonce" }, { tokenStatus: 400 }]) {
			const { status, body } = await signIn("basic", { sub: subject }, answer);
			expect(status).toBe(400);
			expect(body.message).toContain("didn't work");
		}
		expect(linkByID(OIDC.links(user.id)[0]?.id ?? 0)?.last_used_at).toBeNull();
	});
});

describe("New accounts", () => {
	test("creates an account without a password from the provider's profile", async () => {
		const subject = newSubject();
		const email = `new.person.${counter}@example.com`;
		const { status, body } = await signIn("jit", {
			sub: subject,
			claims: { email, email_verified: true, preferred_username: "New Person", name: "New Person" },
		});
		expect(status).toBe(200);

		const user = userByID((body.data as AuthModel.Login.Response).user_id);
		expect(user.email).toBe(email);
		expect(user.username).toMatch(/^new-person(-\d+)?$/);
		expect(user.display_name).toBe("New Person");
		expect(user.has_password).toBe(false);
		expect(user.email_verified_at).not.toBeNull();
		expect(user.email_set_by_admin).toBe(false);
		expect(user.role).toBe("user");
		expect(OIDC.findLink({ issuer: ISSUER("jit"), subject })?.user_id).toBe(user.id);
		expect(auditEntries("account.signup", user.id)).toHaveLength(1);

		// Signing in again finds the same account.
		const again = await signIn("jit", { sub: subject, claims: { email, email_verified: true } });
		expect((again.body.data as AuthModel.Login.Response).user_id).toBe(user.id);
	});

	test("an address the provider didn't verify stays unverified", async () => {
		const { status, body } = await signIn("strict", {
			sub: newSubject(),
			claims: { email: `unconfirmed.${counter}@example.org`, email_verified: false, app_role: "user" },
		});
		expect(status).toBe(200);
		const user = userByID((body.data as AuthModel.Login.Response).user_id);
		expect(user.email_verified_at).toBeNull();
		expect(user.email_set_by_admin).toBe(false);
	});

	test("gives a short or taken username a number", async () => {
		const first = await signIn("jit", {
			sub: newSubject(),
			claims: {
				email: `jdoe.a.${counter}@example.com`,
				email_verified: true,
				preferred_username: "jdoe",
			},
		});
		const second = await signIn("jit", {
			sub: newSubject(),
			claims: {
				email: `jdoe.b.${counter}@example.com`,
				email_verified: true,
				preferred_username: "jdoe",
			},
		});
		const names = [first, second].map(
			({ body }) => userByID((body.data as AuthModel.Login.Response).user_id).username,
		);
		expect(names[0]).toMatch(/^jdoe-\d+$/);
		expect(names[1]).toMatch(/^jdoe-\d+$/);
		expect(names[0]).not.toBe(names[1]);
	});

	test("the role follows the claims, also those only the userinfo has", async () => {
		const { body } = await signIn("jit", {
			sub: newSubject(),
			claims: { email: `boss.${counter}@example.com`, email_verified: true },
			userinfo: { groups: ["staff", "admins"] },
		});
		expect(userByID((body.data as AuthModel.Login.Response).user_id).role).toBe("admin");
	});

	test("only verified addresses at the provider's domains", async () => {
		const elsewhere = await signIn("jit", {
			sub: newSubject(),
			claims: { email: `someone.${counter}@other.example`, email_verified: true },
		});
		expect(elsewhere.status).toBe(403);
		expect(userByEmail(`someone.${counter}@other.example`)).toBeUndefined();

		const unverified = await signIn("jit", {
			sub: newSubject(),
			claims: { email: `unverified.${counter}@example.com`, email_verified: false },
		});
		expect(unverified.status).toBe(403);

		const noEmail = await signIn("jit", { sub: newSubject(), claims: { name: "No Email" } });
		expect(noEmail.status).toBe(403);
		expect(noEmail.body.message).toContain("didn't share an email address");
	});

	test("refuses an address an account has, when the provider doesn't link by email", async () => {
		const user = await seedUser("user", { email: `taken.${counter}@example.com` });
		const { status, body } = await signIn("jit", {
			sub: newSubject(),
			claims: { email: user.email, email_verified: true },
		});
		expect(status).toBe(409);
		expect(body.message).toContain("link JIT IdP");
	});

	test("a strict provider gives access only with a role", async () => {
		const noRole = await signIn("strict", {
			sub: newSubject(),
			claims: { email: `norole.${counter}@example.com`, email_verified: true },
		});
		expect(noRole.status).toBe(403);
		expect(noRole.body.message).toContain("no access");

		const subject = newSubject();
		const admin = await signIn("strict", {
			sub: subject,
			claims: { email: `strictadmin.${counter}@example.com`, email_verified: true, app_role: "Admin" },
		});
		expect(admin.status).toBe(200);
		const userID = (admin.body.data as AuthModel.Login.Response).user_id;
		expect(userByID(userID).role).toBe("admin");

		// Later without one: refused, and the role stays.
		expect((await signIn("strict", { sub: subject, claims: { app_role: "nobody" } })).status).toBe(
			403,
		);
		expect(userByID(userID).role).toBe("admin");
	});

	test("skipRoleSync gives the role once; a strict provider then refuses only new accounts", async () => {
		const subject = newSubject();
		const { body } = await signIn("skiprole", {
			sub: subject,
			claims: { email: `skip.${counter}@example.com`, email_verified: true, app_role: "admin" },
		});
		const userID = (body.data as AuthModel.Login.Response).user_id;
		expect(userByID(userID).role).toBe("admin");

		await signIn("skiprole", { sub: subject, claims: { app_role: "user" } });
		expect(userByID(userID).role).toBe("admin");
		// No role in the claims: the account keeps the one it has.
		expect((await signIn("skiprole", { sub: subject, claims: { app_role: "nobody" } })).status).toBe(
			200,
		);
		expect(userByID(userID).role).toBe("admin");

		const newcomer = await signIn("skiprole", {
			sub: newSubject(),
			claims: { email: `skip.new.${counter}@example.com`, email_verified: true, app_role: "nobody" },
		});
		expect(newcomer.status).toBe(403);
	});
});

describe("Roles of linked accounts", () => {
	test("the role follows the provider at every sign-in, also in open sessions", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);
		const subject = newSubject();
		link(user.id, "jit", subject);

		await signIn("jit", { sub: subject, claims: { groups: ["admins"] } });
		expect(userByID(user.id).role).toBe("admin");
		expect(sessionOf(token)?.user_role).toBe("admin");

		await signIn("jit", { sub: subject, claims: { groups: [] } });
		expect(userByID(user.id).role).toBe("user");
		expect(auditEntries("user.update", user.id).map((entry) => entry.actor_type)).toEqual([
			"system",
			"system",
		]);
	});

	test("an admin the provider demotes loses the invitations they sent", async () => {
		// Another admin stays, so this one isn't the last.
		await seedUser("admin");
		const admin = await seedUser("admin");
		const subject = newSubject();
		link(admin.id, "jit", subject);
		const validForMs = 7 * 24 * 60 * 60 * 1000;
		const invitation = DB.instance()
			.insert(DB.Tables.invitations)
			.values({
				token_hash: `invitation-${subject}`,
				email: `invited.${counter}@example.com`,
				invited_by: admin.id,
				valid_for_ms: validForMs,
				expires_at: Date.now() + validForMs,
			})
			.returning()
			.get();

		expect((await signIn("jit", { sub: subject, claims: { groups: [] } })).status).toBe(200);
		expect(userByID(admin.id).role).toBe("user");
		const stored = DB.instance()
			.select()
			.from(DB.Tables.invitations)
			.where(eq(DB.Tables.invitations.id, invitation.id))
			.get();
		expect(stored).toBeUndefined();
		// Revoked by the server: no one in the request asked for it.
		expect(auditEntries("invitation.revoke", invitation.id)).toEqual([
			expect.objectContaining({
				actor_type: "system",
				actor_user_id: null,
				target_label: invitation.email,
				details: { reason: "inviter_demoted" },
			}),
		]);
	});

	describe("the last active admin", () => {
		let otherAdmins: number[] = [];
		let soleAdmin: SeededUser;

		beforeAll(async () => {
			soleAdmin = await seedUser("admin");
			otherAdmins = DB.instance()
				.select({ id: DB.Tables.users.id })
				.from(DB.Tables.users)
				.where(and(eq(DB.Tables.users.role, "admin"), ne(DB.Tables.users.id, soleAdmin.id)))
				.all()
				.map((row) => row.id);
			DB.instance()
				.update(DB.Tables.users)
				.set({ role: "user" })
				.where(inArray(DB.Tables.users.id, otherAdmins))
				.run();
		});

		afterAll(() => {
			DB.instance()
				.update(DB.Tables.users)
				.set({ role: "admin" })
				.where(inArray(DB.Tables.users.id, otherAdmins))
				.run();
		});

		test("stays an admin", async () => {
			const subject = newSubject();
			link(soleAdmin.id, "jit", subject);
			expect((await signIn("jit", { sub: subject, claims: { groups: [] } })).status).toBe(200);
			expect(userByID(soleAdmin.id).role).toBe("admin");
		});
	});
});

describe("Linking by email", () => {
	/** Sign in at the provider that links by email, with an address it says it verified. */
	function signInWith(email: string, subject = newSubject()) {
		return signIn("sync", { sub: subject, claims: { email, email_verified: true } });
	}

	test("links an account whose owner verified its address, and tells them", async () => {
		const user = await seedUser("user", {
			email: `verified.${counter}@example.com`,
			email_verified_at: Date.now(),
		});
		const subject = newSubject();
		const { status, body } = await signInWith(user.email, subject);
		expect(status).toBe(200);
		expect((body.data as AuthModel.Login.Response).user_id).toBe(user.id);
		expect(OIDC.findLink({ issuer: ISSUER("sync"), subject })?.user_id).toBe(user.id);
		expect(await mailsTo(user.email, "Sync IdP was linked")).toHaveLength(1);
	});

	test("links an account whose address an admin entered", async () => {
		const user = await seedUser("user", {
			email: `entered.${counter}@example.com`,
			email_set_by_admin: true,
		});
		const { status, body } = await signInWith(user.email);
		expect(status).toBe(200);
		expect((body.data as AuthModel.Login.Response).user_id).toBe(user.id);
	});

	test("doesn't link an address nobody verified", async () => {
		// Set by the user without a confirmation, e.g. while email is off.
		const typedIn = await seedUser("user", { email: `typed.${counter}@example.com` });
		const refused = await signInWith(typedIn.email);
		expect(refused.status).toBe(409);
		expect(refused.body.message).toContain("link Sync IdP");
		expect(OIDC.links(typedIn.id)).toHaveLength(0);

		// An account another provider made from an address it didn't verify: someone else's,
		// perhaps, whose sign-in must not land in it.
		const address = `claimed.${counter}@example.org`;
		const created = await signIn("strict", {
			sub: newSubject(),
			claims: { email: address, email_verified: false, app_role: "user" },
		});
		const claimer = userByID((created.body.data as AuthModel.Login.Response).user_id);
		expect((await signInWith(address)).status).toBe(409);
		expect(OIDC.links(claimer.id).map((entry) => entry.issuer)).toEqual([ISSUER("strict")]);

		// The first admin's placeholder address, which nobody receives mail at.
		const admin = DB.instance()
			.select()
			.from(DB.Tables.users)
			.where(eq(DB.Tables.users.username, "admin"))
			.get();
		if (!admin) throw new Error("No initial admin");
		expect(admin).toMatchObject({ email_verified_at: null, email_set_by_admin: false });
		expect((await signInWith(admin.email)).status).toBe(409);
		expect(OIDC.links(admin.id)).toHaveLength(0);
	});

	test("doesn't link an account with a second factor, or an address the provider didn't verify", async () => {
		const guarded = await seedUser("user", {
			email: `guarded.${counter}@example.com`,
			email_verified_at: Date.now(),
		});
		addTotp(guarded.id);
		const withFactor = await signInWith(guarded.email);
		expect(withFactor.status).toBe(409);
		expect(OIDC.links(guarded.id)).toHaveLength(0);

		const plain = await seedUser("user", {
			email: `plain.${counter}@example.com`,
			email_verified_at: Date.now(),
		});
		const unverified = await signIn("sync", {
			sub: newSubject(),
			claims: { email: plain.email, email_verified: false },
		});
		expect(unverified.status).toBe(403);
		expect(OIDC.links(plain.id)).toHaveLength(0);
	});
});

describe("An admin helping someone back in", () => {
	const signInAs = (email: string, sub: string) =>
		signIn("sync", { sub, claims: { email, email_verified: true } });

	test("confirms an address the provider was refused for, then unlinks an old identity", async () => {
		const admin = await seedUser("admin");
		const authToken = (await seedSession(admin.id)).token;
		const user = await seedUser("user", { email: `helped.${counter}@example.com` });

		const first = newSubject();
		expect((await signInAs(user.email, first)).status).toBe(409);
		await makeAPIRequest(
			`/v1/admin/users/${user.id}/email/confirm`,
			{ method: "POST", authToken, body: { email: user.email } },
			200,
		);
		const signedIn = await signInAs(user.email, first);
		expect(signedIn.status).toBe(200);
		const session = signedIn.body.data as AuthModel.Login.Response;
		expect(session.user_id).toBe(user.id);

		// The provider made their account anew: the old link stands in the way of the new one.
		const second = newSubject();
		expect((await signInAs(user.email, second)).status).toBe(409);
		const old = OIDC.links(user.id)[0];
		if (!old) throw new Error("Not linked");
		await makeAPIRequest(
			`/v1/admin/users/${user.id}/oidc/${old.id}`,
			{ method: "DELETE", authToken },
			200,
		);
		expect(sessionOf(session.token)).toBeUndefined();
		expect(await mailsTo(user.email, "An administrator unlinked Sync IdP")).toHaveLength(1);

		expect((await signInAs(user.email, second)).status).toBe(200);
		expect(OIDC.links(user.id).map((entry) => entry.subject)).toEqual([second]);
	});
});

describe("Profiles kept in step", () => {
	test("syncProfile keeps the display name and email, not the username", async () => {
		const user = await seedUser("user", {
			email: `synced.${counter}@example.com`,
			email_verified_at: Date.now(),
		});
		const subject = newSubject();
		const { status } = await signIn("sync", {
			sub: subject,
			claims: {
				email: user.email,
				email_verified: true,
				preferred_username: `Synced.Name.${counter}`,
				name: "Synced Name",
			},
		});
		expect(status).toBe(200);
		expect(userByID(user.id)).toMatchObject({ username: user.username, display_name: "Synced Name" });

		// Those two are locked in the app; the username isn't.
		const { token } = await seedSession(user.id);
		const account = await makeAPIRequest<AccountModel.GetInfo.Response>(
			"/v1/account",
			{ authToken: token },
			200,
		);
		expect(account.profile_managed_by).toBe("Sync IdP");
		expect(account.profile_managed_fields).toEqual(["display_name", "email"]);
		await makeAPIRequest(
			"/v1/account",
			{ method: "PUT", authToken: token, body: { display_name: "Something Else" } },
			403,
		);
		const renamed = `renamed_${counter}`;
		await makeAPIRequest(
			"/v1/account",
			{
				method: "PUT",
				authToken: token,
				body: { username: renamed, current_password: user.password },
			},
			200,
		);
		expect(userByID(user.id).username).toBe(renamed);
	});

	test("with syncUsername the username follows too", async () => {
		const user = await seedUser();
		const subject = newSubject();
		link(user.id, "managed", subject);
		const { status } = await signIn("managed", {
			sub: subject,
			claims: { preferred_username: `Managed.Name.${counter}`, name: "Managed Name" },
		});
		expect(status).toBe(200);
		expect(userByID(user.id).username).toBe(`managed.name.${counter}`);
		// The provider gave no address, so the user's stays theirs to change.
		expect(OIDC.lockedProfileFields(user.id).fields).toEqual(["username", "display_name"]);

		const email = `managed.${counter}@example.com`;
		await signIn("managed", { sub: subject, claims: { email, email_verified: true } });
		expect(userByID(user.id).email).toBe(email);
		expect(OIDC.lockedProfileFields(user.id).fields).toEqual(["username", "display_name", "email"]);
	});

	test("a new address is verified only if the provider says so, and the old one is told", async () => {
		const first = `before.move.${counter}@example.com`;
		const user = await seedUser("user", {
			email: first,
			email_verified_at: Date.now(),
			email_set_by_admin: true,
		});
		const subject = newSubject();
		link(user.id, "sync", subject);

		const second = `moved.${counter}@example.com`;
		await signIn("sync", { sub: subject, claims: { email: second, email_verified: false } });
		expect(userByID(user.id)).toMatchObject({
			email: second,
			email_verified_at: null,
			email_set_by_admin: false,
		});
		const notices = await mailsTo(first, "Your email address was changed");
		expect(notices).toHaveLength(1);
		expect(notices[0]?.html).toContain(second);
		expect(notices[0]?.html).toContain("Your address at Sync IdP changed");

		const third = `moved.again.${counter}@example.com`;
		await signIn("sync", { sub: subject, claims: { email: third, email_verified: true } });
		const moved = userByID(user.id);
		expect(moved.email).toBe(third);
		expect(moved.email_verified_at).toBeNumber();
		expect(await mailsTo(second, "Your email address was changed")).toHaveLength(1);
	});

	/** Who signs in at a provider with `email`, verified there. */
	function person(email: string, subject = newSubject()) {
		return { sub: subject, claims: { email, email_verified: true, name: "Synced Name" } };
	}

	test("two providers with different addresses don't take turns", async () => {
		const work = `work.${counter}@example.com`;
		const home = `home.${counter}@example.com`;
		const user = await seedUser("user", { email: work, email_verified_at: Date.now() });
		const { token } = await seedSession(user.id);
		const atWork = person(work);
		const atHome = person(home);
		expect((await linkAs("sync", token, user.password, atWork)).status).toBe(200);
		expect((await linkAs("slash", token, user.password, atHome)).status).toBe(200);
		// The one linked last, and the old address heard of it.
		expect(userByID(user.id).email).toBe(home);
		expect(await mailsTo(work, "Your email address was changed")).toHaveLength(1);

		const reset = resetLink(user);
		for (const [provider, who] of [
			["sync", atWork],
			["slash", atHome],
			["sync", atWork],
		] as const) {
			expect((await signIn(provider, who)).status).toBe(200);
			expect(userByID(user.id).email).toBe(home);
		}
		expect(openResetLinks(user.id)).toEqual([hashResetToken(reset)]);
		expect(await mailsTo(work, "Your email address was changed", 100)).toHaveLength(1);
		expect(await mailsTo(home, "Your email address was changed", 100)).toHaveLength(0);

		// A real change at either provider still arrives.
		const newWork = `new.${work}`;
		await signIn("sync", person(newWork, atWork.sub));
		expect(userByID(user.id).email).toBe(newWork);
	});

	test("an address an admin set stays until the provider has another one", async () => {
		const old = `corrected.${counter}@example.com`;
		const user = await seedUser("user", { email: old, email_verified_at: Date.now() });
		const { token } = await seedSession(user.id);
		const who = person(old);
		expect((await linkAs("sync", token, user.password, who)).status).toBe(200);

		const admin = await seedUser("admin");
		const byAdmin = `by.admin.${counter}@example.com`;
		await makeAPIRequest(
			`/v1/admin/users/${user.id}`,
			{
				method: "PUT",
				authToken: (await seedSession(admin.id)).token,
				body: { email: byAdmin },
			},
			200,
		);
		expect((await signIn("sync", who)).status).toBe(200);
		expect(userByID(user.id)).toMatchObject({ email: byAdmin, email_set_by_admin: true });

		const changed = `changed.${counter}@example.com`;
		await signIn("sync", person(changed, who.sub));
		expect(userByID(user.id)).toMatchObject({ email: changed, email_set_by_admin: false });
	});

	test("an address another account has is taken once it is free", async () => {
		const old = `waits.${counter}@example.com`;
		const wanted = `occupied.${counter}@example.com`;
		const user = await seedUser("user", { email: old, email_verified_at: Date.now() });
		const { token } = await seedSession(user.id);
		const who = person(old);
		expect((await linkAs("sync", token, user.password, who)).status).toBe(200);
		const other = await seedUser("user", { email: wanted });

		for (let i = 0; i < 2; i++) {
			expect((await signIn("sync", person(wanted, who.sub))).status).toBe(200);
			expect(userByID(user.id).email).toBe(old);
		}
		DB.instance().delete(DB.Tables.users).where(eq(DB.Tables.users.id, other.id)).run();
		await signIn("sync", person(wanted, who.sub));
		expect(userByID(user.id).email).toBe(wanted);
	});

	test("linking cancels a change of address the user asked for", async () => {
		const email = `pending.${counter}@example.com`;
		const wanted = `wanted.${counter}@example.com`;
		const user = await seedUser("user", { email, email_verified_at: Date.now() });
		const { token } = await seedSession(user.id);
		await makeAPIRequest(
			"/v1/account",
			{
				method: "PUT",
				authToken: token,
				body: { email: wanted, current_password: user.password },
			},
			200,
		);
		const pending = () =>
			DB.instance()
				.select()
				.from(DB.Tables.emailVerifications)
				.where(eq(DB.Tables.emailVerifications.user_id, user.id))
				.all();
		expect(pending()).toHaveLength(1);

		// The provider has the address the account has, and keeps it from now on.
		expect((await linkAs("sync", token, user.password, person(email))).status).toBe(200);
		expect(pending()).toHaveLength(0);
	});
});

describe("Resetting the password of an account made from an unconfirmed address", () => {
	const password = "the owner's own long passphrase";

	function unverified(email: string, subject = newSubject()) {
		return { sub: subject, claims: { email, email_verified: false, app_role: "user" } };
	}

	/** Ask for a reset link and use the one that was mailed. */
	async function resetByMail(email: string) {
		await makeAPIRequest("/v1/auth/reset-password/request", { method: "POST", body: { email } }, 200);
		const [mail] = await mailsTo(email, "Password Reset Request");
		const token = mail?.html.match(/#token=([0-9a-f]+)/)?.[1];
		if (!token) throw new Error("No reset link");
		await makeAPIRequest(
			"/v1/auth/reset-password",
			{ method: "POST", body: { reset_token: token, new_password: password } },
			200,
		);
	}

	test("shuts out whoever made it, and tells the owner", async () => {
		const email = `victim.${counter}@example.org`;
		const stranger = unverified(email);
		const created = await signIn("strict", stranger);
		const session = created.body.data as AuthModel.Login.Response;

		await resetByMail(email);
		expect(OIDC.links(session.user_id)).toHaveLength(0);
		expect(sessionsOfUser(session.user_id)).toHaveLength(0);
		expect(userByID(session.user_id)).toMatchObject({ has_password: true });
		expect(userByID(session.user_id).email_verified_at).toBeNumber();
		// The provider's next sign-in doesn't get in, nor does it make a second account.
		expect((await signIn("strict", stranger)).status).toBe(409);

		const [notice] = await mailsTo(email, "A password was set");
		expect(notice?.html).toContain("Strict IdP can&#39;t sign in to the account anymore");
		const [entry] = DB.instance()
			.select()
			.from(DB.Tables.auditLog)
			.where(
				and(
					eq(DB.Tables.auditLog.action, "oidc_link.delete"),
					eq(DB.Tables.auditLog.target_label, "Strict IdP"),
				),
			)
			.all();
		expect(entry?.details).toEqual({ provider: "strict", reason: "unconfirmed_address" });
	});

	test("keeps the providers of an address that was verified or entered by an admin", async () => {
		for (const known of [{ email_verified_at: Date.now() }, { email_set_by_admin: true }]) {
			const user = await seedUser("user", { email: `known.${newSubject()}@example.com`, ...known });
			link(user.id, "strict", newSubject());
			await resetByMail(user.email);
			expect(OIDC.links(user.id)).toHaveLength(1);
			expect(userByID(user.id).email_verified_at).toBeNumber();
			const [notice] = await mailsTo(user.email, "Your password was reset");
			expect(notice?.html).not.toContain("Nobody had confirmed");
		}
	});

	test("a link an admin passed on proves nothing about the address", async () => {
		const user = await seedUser("user", { email: `by.hand.${counter}@example.com` });
		link(user.id, "strict", newSubject());
		const token = resetLink(user, "setup");
		await makeAPIRequest(
			"/v1/auth/reset-password",
			{ method: "POST", body: { reset_token: token, new_password: password } },
			200,
		);
		expect(OIDC.links(user.id)).toHaveLength(1);
		expect(userByID(user.id).email_verified_at).toBeNull();
	});
});

describe("The account's own second factor", () => {
	test("is asked for after a provider sign-in when the user wants it", async () => {
		const user = await seedUser();
		const secret = addTotp(user.id);
		const subject = newSubject();
		link(user.id, "basic", subject);

		// Off by default: the provider's sign-in is enough.
		expect((await signIn("basic", { sub: subject })).status).toBe(200);

		DB.instance()
			.update(DB.Tables.users)
			.set({ second_factor_after_oidc: true })
			.where(eq(DB.Tables.users.id, user.id))
			.run();
		const pending = await signIn("basic", { sub: subject });
		expect(pending.status).toBe(202);
		const { second_factor } = pending.body.data as AuthModel.SecondFactor.Pending;
		expect(second_factor.methods).toContain("totp");

		const session = await makeAPIRequest<AuthModel.Login.Response>(
			"/v1/auth/login/second-factor",
			{ method: "POST", body: { token: second_factor.token, method: "totp", code: totpCode(secret) } },
			200,
		);
		expect(sessionOf(session.token)?.password_change_required).toBe(false);
		const logins = DB.instance()
			.select()
			.from(DB.Tables.auditLog)
			.where(
				and(eq(DB.Tables.auditLog.action, "auth.login"), eq(DB.Tables.auditLog.actor_user_id, user.id)),
			)
			.all();
		expect(logins.at(-1)?.details).toEqual({
			second_factor: "totp",
			method: "oidc",
			provider: "basic",
		});
	});

	test("AUTH_OIDC_REQUIRE_LOCAL_2FA asks everyone with one", async () => {
		const user = await seedUser();
		addTotp(user.id);
		const subject = newSubject();
		link(user.id, "basic", subject);

		config().AUTH_OIDC_REQUIRE_LOCAL_2FA = true;
		try {
			expect((await signIn("basic", { sub: subject })).status).toBe(202);
		} finally {
			config().AUTH_OIDC_REQUIRE_LOCAL_2FA = false;
		}
	});

	test("until it is given, the provider's sign-in changes nothing", async () => {
		const user = await seedUser("user", { second_factor_after_oidc: true });
		const secret = addTotp(user.id);
		const subject = newSubject();
		const { id: linkID } = link(user.id, "managed", subject);
		const before = userByID(user.id);
		const linkBefore = linkByID(linkID);

		// Someone with the provider account, and nothing else: a new name, address and role.
		const takeover = `took.over.${counter}@example.com`;
		const pending = await signIn("managed", {
			sub: subject,
			claims: {
				email: takeover,
				email_verified: true,
				preferred_username: `taken-${counter}`,
				name: "Someone Else",
				groups: ["admins"],
			},
		});
		expect(pending.status).toBe(202);
		expect(userByID(user.id)).toEqual(before);
		expect(linkByID(linkID)).toEqual(linkBefore);
		expect(sessionsOfUser(user.id)).toHaveLength(0);
		expect(auditEntries("user.update", user.id)).toHaveLength(0);
		expect(auditEntries("account.update", user.id)).toHaveLength(0);
		expect(await mailsTo(before.email, "Your email address was changed", 100)).toHaveLength(0);

		// The second factor applies it all, to the account as it is then.
		const { second_factor } = pending.body.data as AuthModel.SecondFactor.Pending;
		const session = await makeAPIRequest<AuthModel.Login.Response>(
			"/v1/auth/login/second-factor",
			{ method: "POST", body: { token: second_factor.token, method: "totp", code: totpCode(secret) } },
			200,
		);
		expect(session.user_id).toBe(user.id);
		expect(userByID(user.id)).toMatchObject({
			username: `taken-${counter}`,
			display_name: "Someone Else",
			email: takeover,
			role: "admin",
		});
		expect(linkByID(linkID)?.last_used_at).toBeNumber();
		expect(auditEntries("user.update", user.id)).toHaveLength(1);
		expect(auditEntries("account.update", user.id)).toHaveLength(1);
		expect(await mailsTo(before.email, "Your email address was changed")).toHaveLength(1);
	});

	test("a link removed before it is given ends the sign-in, and uses up no recovery code", async () => {
		const user = await seedUser("user", { second_factor_after_oidc: true });
		const secret = addTotp(user.id);
		const [code = ""] = TwoFactor.createRecoveryCodes(user.id);
		const subject = newSubject();
		const { id: linkID } = link(user.id, "managed", subject);
		const pending = await signIn("managed", {
			sub: subject,
			claims: { name: "Not Applied", groups: ["admins"] },
		});
		expect(pending.status).toBe(202);

		// The owner unlinks it meanwhile, in another session.
		const { token } = await seedSession(user.id);
		await makeAPIRequest(
			"/v1/account/2fa/confirm",
			{ method: "POST", authToken: token, body: { method: "totp", code: totpCode(secret) } },
			200,
		);
		const password = { current_password: user.password };
		expect((await post(`/v1/account/oidc/${linkID}/remove`, password, token)).status).toBe(200);

		const { second_factor } = pending.body.data as AuthModel.SecondFactor.Pending;
		const refused = await post("/v1/auth/login/second-factor", {
			token: second_factor.token,
			method: "recovery_code",
			code,
		});
		expect(refused.status).toBe(400);
		expect(refused.body.message).toContain("expired");
		expect(userByID(user.id)).toMatchObject({ display_name: user.display_name, role: "user" });
		expect(sessionsOfUser(user.id)).toHaveLength(1);
		expect(TwoFactor.findSignIn(second_factor.token)).toBeNull();
		expect(TwoFactor.recoveryCodesLeft(user.id)).toBe(TwoFactor.RECOVERY_CODE_COUNT);
		expect(auditEntries("auth.login", user.id).at(-1)).toMatchObject({
			outcome: "denied",
			details: { method: "oidc", provider: "managed", reason: "provider_link_gone" },
		});
	});

	test("turning it off needs the password", async () => {
		const user = await seedUser();
		const { token } = await seedSession(user.id);

		await makeAPIRequest(
			"/v1/account/oidc/second-factor",
			{ method: "PUT", authToken: token, body: { enabled: true } },
			200,
		);
		const listed = await makeAPIRequest<AccountOIDCModel.GetAll.Response>(
			"/v1/account/oidc",
			{ authToken: token },
			200,
		);
		expect(listed.second_factor).toEqual({ enabled: true, required: false });

		await makeAPIRequest(
			"/v1/account/oidc/second-factor",
			{ method: "PUT", authToken: token, body: { enabled: false } },
			400,
		);
		await makeAPIRequest(
			"/v1/account/oidc/second-factor",
			{ method: "PUT", authToken: token, body: { enabled: false, current_password: user.password } },
			200,
		);
		expect(userByID(user.id).second_factor_after_oidc).toBe(false);
	});
});

describe("An issuer setting that isn't what the provider reports", () => {
	const TENANT_ID = "11111111-2222-3333-4444-555555555555";
	const TENANT = `https://login.microsoftonline.com/${TENANT_ID}/v2.0`;
	const TENANT_BY_DOMAIN = "https://login.microsoftonline.com/contoso.onmicrosoft.com/v2.0";
	const ORGANIZATIONS = "https://login.microsoftonline.com/organizations/v2.0";
	const B2C = "https://contoso.b2clogin.com/contoso.onmicrosoft.com/B2C_1_signin/v2.0";
	const B2C_REPORTED = `https://contoso.b2clogin.com/${TENANT_ID}/v2.0/`;

	const settings: { from: string; issuer: string; reported: string }[] = [
		{ from: "a trailing slash", issuer: `${ROOT_ISSUER}/`, reported: ROOT_ISSUER },
		{
			from: "a pasted .well-known URL",
			issuer: `${ISSUER("pasted")}/.well-known/openid-configuration`,
			reported: ISSUER("pasted"),
		},
		{ from: "Entra ID by a tenant's domain name", issuer: TENANT_BY_DOMAIN, reported: TENANT },
		{ from: "Entra ID for any organization", issuer: ORGANIZATIONS, reported: TENANT },
		{ from: "Azure AD B2C", issuer: B2C, reported: B2C_REPORTED },
	];

	let fetchSpy: ReturnType<typeof spyOn>;
	let providersSpy: ReturnType<typeof spyOn>;

	beforeAll(() => {
		idp.reportIssuer(TENANT_BY_DOMAIN, TENANT);
		idp.reportIssuer(ORGANIZATIONS, "https://login.microsoftonline.com/{tenantid}/v2.0", TENANT);
		idp.reportIssuer(B2C, B2C_REPORTED);
		// The mock provider answers for the ones that aren't on this machine.
		const realFetch = globalThis.fetch;
		fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
			...args: ConstructorParameters<typeof Request>
		) => {
			const request = new Request(...args);
			return request.url.startsWith("https://") ? idp.handle(request) : realFetch(request);
		}) as typeof fetch);
		providersSpy = spyOn(OIDC, "providers");
	});

	afterAll(() => {
		fetchSpy.mockRestore();
		providersSpy.mockRestore();
	});

	/** The provider the AUTH_OIDC_* settings give with this issuer, under an id of its own. */
	function configured(issuer: string) {
		counter++;
		const [provider] = OIDC.fromConfig({
			...config(),
			AUTH_OIDC_PROVIDERS_FILE: undefined,
			AUTH_OIDC_ID: `issuer-${counter}`,
			AUTH_OIDC_ISSUER: issuer,
			AUTH_OIDC_CLIENT_ID: "test-client",
			AUTH_OIDC_CLIENT_SECRET: "test-client-secret",
			AUTH_OIDC_LINK_BY_EMAIL: true,
			AUTH_OIDC_SYNC_PROFILE: true,
		});
		if (!provider) throw new Error("No provider");
		return provider;
	}

	/** Someone of the tenant; Entra ID's tokens name it in `tid` too. */
	function person(sub = newSubject(), claims: Record<string, unknown> = {}): MockSignIn {
		return { sub, claims: { tid: TENANT_ID, ...claims } };
	}

	/** Make these the configured providers, as after a restart with new settings. */
	function useProviders(...providers: OIDC.Provider[]) {
		providersSpy.mockReturnValue(providers);
	}

	for (const { from, issuer, reported } of settings) {
		test(`${from}: the link belongs to the provider`, async () => {
			const provider = configured(issuer);
			useProviders(provider);
			const user = await seedUser("user", { email_verified_at: Date.now() });
			const { token } = await seedSession(user.id);
			const subject = newSubject();

			const linked = await linkAs(provider.id, token, user.password, person(subject));
			expect(linked.status).toBe(200);
			expect(linked.body.data).toMatchObject({ provider: provider.id, name: provider.name });
			expect(OIDC.links(user.id)).toEqual([
				expect.objectContaining({ issuer: reported, configured_issuer: issuer }),
			]);

			// It signs in to the account, and the account keeps to one identity of the provider.
			const { status, body } = await signIn(provider.id, person(subject));
			expect(status).toBe(200);
			expect((body.data as AuthModel.Login.Response).user_id).toBe(user.id);
			expect((await startLink(provider.id, token, user.password)).status).toBe(409);
			const sameEmail = await signIn(
				provider.id,
				person(newSubject(), { email: user.email, email_verified: true }),
			);
			expect(sameEmail.status).toBe(409);
			expect(sameEmail.body.message).toContain("linked to another");

			// The profile it keeps in step is locked; this provider gave no address.
			const account = await makeAPIRequest<AccountModel.GetInfo.Response>(
				"/v1/account",
				{ authToken: token },
				200,
			);
			expect(account.profile_managed_by).toBe(provider.name);
			expect(account.profile_managed_fields).toEqual(["display_name"]);

			// It counts as a way to sign in, for the user and for an admin.
			DB.instance()
				.update(DB.Tables.users)
				.set({ has_password: false })
				.where(eq(DB.Tables.users.id, user.id))
				.run();
			addTotp(user.id);
			expect(OIDC.canSignInWithout(userByID(user.id), {})).toBe(true);
			const { token: adminToken } = await seedSession((await seedUser("admin")).id);
			const detail = await makeAPIRequest<AdminUsersModel.Detail.Response>(
				`/v1/admin/users/${user.id}`,
				{ authToken: adminToken },
				200,
			);
			expect(detail.providers.map((entry) => entry.name)).toEqual([provider.name]);
			expect((await post(`/v1/admin/users/${user.id}/2fa/reset`, {}, adminToken)).status).toBe(200);
		});
	}

	test("links keep their provider when the setting names it another way", async () => {
		const byDomain = configured(TENANT_BY_DOMAIN);
		useProviders(byDomain);
		const user = await seedUser();
		const { token } = await seedSession(user.id);
		const subject = newSubject();
		const linked = await linkAs(byDomain.id, token, user.password, person(subject));
		expect(linked.status).toBe(200);
		const configuredIssuer = () => linkByID(linked.body.data.id)?.configured_issuer;
		const provider = () => OIDC.providerOf(OIDC.links(user.id)[0] as DB.Models.OidcLink);

		// By the tenant's id: that is what the provider reports.
		const byID = configured(TENANT);
		useProviders(byID);
		expect(provider()?.id).toBe(byID.id);
		expect((await signIn(byID.id, person(subject))).status).toBe(200);
		expect(configuredIssuer()).toBe(TENANT);

		// Neither the last setting nor the reported issuer: known again after the next sign-in.
		const byOrganizations = configured(ORGANIZATIONS);
		useProviders(byOrganizations);
		expect(provider()).toBeNull();
		expect((await signIn(byOrganizations.id, person(subject))).status).toBe(200);
		expect(configuredIssuer()).toBe(ORGANIZATIONS);
		expect(provider()?.id).toBe(byOrganizations.id);

		// Another provider in its place: the link belongs to none.
		useProviders(configured(ISSUER("basic")));
		expect(provider()).toBeNull();
		expect(OIDC.lockedProfileFields(user.id)).toEqual({ provider: null, fields: [] });
		expect(OIDC.canSignInWithout({ id: user.id, has_password: false }, {})).toBe(false);
	});

	test("two settings for one provider link one identity of it", async () => {
		const byDomain = configured(TENANT_BY_DOMAIN);
		const byID = configured(TENANT);
		useProviders(byDomain, byID);
		const user = await seedUser();
		const { token } = await seedSession(user.id);
		expect((await linkAs(byDomain.id, token, user.password, person())).status).toBe(200);
		expect(OIDC.providerOf(OIDC.links(user.id)[0] as DB.Models.OidcLink)?.id).toBe(byDomain.id);

		const second = await linkAs(byID.id, token, user.password, person());
		expect(second.status).toBe(409);
		expect(OIDC.links(user.id)).toHaveLength(1);
	});

	test("people of different tenants are different people, whatever their subject", async () => {
		const provider = configured(ORGANIZATIONS);
		useProviders(provider);
		const user = await seedUser();
		const subject = newSubject();
		OIDC.createLink(user.id, provider, {
			issuer: "https://login.microsoftonline.com/99999999-2222-3333-4444-555555555555/v2.0",
			subject,
			email: null,
			emailVerified: false,
			preferredUsername: null,
			name: null,
			claims: {},
		});
		expect((await signIn(provider.id, person(subject))).status).toBe(403);
	});

	test("two providers with one issuer, however it is spelled, are a bad setting", () => {
		expect(() =>
			OIDC.fromConfig({ ...config(), AUTH_OIDC_ISSUER: ROOT_ISSUER, AUTH_OIDC_CLIENT_ID: "app" }),
		).toThrow("Two OIDC providers have the issuer");
	});
});

describe("Flows in memory", () => {
	test("a client starts 30 sign-ins a minute, also all at once", async () => {
		const clientIP = newClientIP();
		const counts = await countStatuses(
			Array.from({ length: 40 }, () => startFrom("basic", clientIP)),
		);
		expect(counts).toEqual({ 200: 30, 429: 10 });
		// Another client isn't held up.
		expect((await startFrom("basic", newClientIP())).status).toBe(200);
	});

	test("people behind one address don't end each other's sign-ins", async () => {
		const provider = providerOf("basic");
		const user = await seedUser();
		const subject = newSubject();
		link(user.id, "basic", subject);

		const clientKey = `client-${newSubject()}`;
		const first = await OIDC.start(provider, { purpose: "sign-in", client: clientKey });
		for (let n = 0; n < 50; n++) {
			await OIDC.start(provider, { purpose: "sign-in", client: clientKey });
		}

		const res = await callback(
			"basic",
			idp.authorize(first.authorization_url, { sub: subject }),
			first.binding,
		);
		expect(res.status).toBe(200);
	});

	test("a flood of starts ends its own sign-ins, not those of other clients", async () => {
		const user = await seedUser();
		const subject = newSubject();
		link(user.id, "basic", subject);
		const finish = async (res: Response) => {
			const { data } = (await res.json()) as { data: OIDCModels.Start };
			const query = idp.authorize(data.authorization_url, { sub: subject });
			return (await callback("basic", query, data.binding)).status;
		};
		const waiting = await startFrom("basic", "198.51.100.7");

		// More than the store holds, 30 at a time: from the /64s of one IPv6 /48, and from clients
		// whose address isn't known, which have no limit per minute.
		const flood: Response[] = [];
		for (let round = 0; round * 30 <= OIDC.MAX_FLOWS; round++) {
			const clientIP = round % 2 === 0 ? `2001:db8:f100:${round.toString(16)}::1` : "unknown";
			flood.push(
				...(await Promise.all(Array.from({ length: 30 }, () => startFrom("basic", clientIP)))),
			);
		}
		expect(flood.every((res) => res.status === 200)).toBe(true);

		expect(await finish(waiting)).toBe(200);
		expect(await finish(flood[0] as Response)).toBe(400);
		// New sign-ins still start, and finish.
		expect(await finish(await startFrom("basic", "203.0.113.9"))).toBe(200);
	}, 60_000);

	test("a session starts 10 links a minute, also all at once, and keeps its 5 newest", async () => {
		// No password of its own: a recent sign-in confirms, so no hash slows the starts down.
		const user = await seedUser("user", { has_password: false });
		const { token } = await seedSession(user.id);

		const starts = await Promise.all(Array.from({ length: 15 }, () => startLink("basic", token)));
		const started = starts.filter((res) => res.status === 200);
		expect(started).toHaveLength(10);
		expect(starts.filter((res) => res.status === 429)).toHaveLength(5);

		// The 5 oldest are gone; of the rest, the first to finish links and the others find it linked.
		const finished = [];
		for (const { body } of started) {
			const query = idp.authorize(body.data.authorization_url, { sub: newSubject() });
			finished.push(
				(await post("/v1/account/oidc/basic/callback", { query, binding: body.data.binding }, token))
					.status,
			);
		}
		expect(finished.filter((status) => status === 400)).toHaveLength(5);
		expect(finished.filter((status) => status === 200)).toHaveLength(1);
		expect(finished.filter((status) => status === 409)).toHaveLength(4);
	});
});

describe("Linking", () => {
	test("links a provider after the password, and signs in with it", async () => {
		const user = await seedUser();
		const { token } = await seedSession(user.id);
		expect((await startLink("basic", token)).status).toBe(400);

		const subject = newSubject();
		const linked = await linkAs("basic", token, user.password, {
			sub: subject,
			claims: { email: "work@example.com" },
		});
		expect(linked.status).toBe(200);
		expect(linked.body.data).toMatchObject({
			provider: "basic",
			name: "Basic IdP",
			email: "work@example.com",
		});

		const listed = await makeAPIRequest<AccountOIDCModel.GetAll.Response>(
			"/v1/account/oidc",
			{ authToken: token },
			200,
		);
		expect(listed.links.map((entry) => entry.provider)).toEqual(["basic"]);
		expect((await startLink("basic", token, user.password)).status).toBe(409);

		const { body } = await signIn("basic", { sub: subject });
		expect((body.data as AuthModel.Login.Response).user_id).toBe(user.id);
	});

	test("a link finishes only in the session that started it", async () => {
		const user = await seedUser();
		const { token } = await seedSession(user.id);
		const { token: otherToken } = await seedSession(user.id);

		const started = await startLink("basic", token, user.password);
		const query = idp.authorize(started.body.data.authorization_url, { sub: newSubject() });
		const elsewhere = await post(
			"/v1/account/oidc/basic/callback",
			{ query, binding: started.body.data.binding },
			otherToken,
		);
		expect(elsewhere.status).toBe(400);
		expect(OIDC.links(user.id)).toHaveLength(0);
	});

	test("a session that ends while the provider answers links nothing", async () => {
		const user = await seedUser();
		const { token } = await seedSession(user.id);

		const started = await startLink("basic", token, user.password);
		// Signed out elsewhere while the app exchanges the code.
		const query = idp.authorize(
			started.body.data.authorization_url,
			{ sub: newSubject() },
			{ onToken: () => endSession(token) },
		);
		const finished = await post(
			"/v1/account/oidc/basic/callback",
			{ query, binding: started.body.data.binding },
			token,
		);
		expect(finished.status).toBe(401);
		expect(OIDC.links(user.id)).toHaveLength(0);
	});

	test("linking with syncProfile tells the old address of both changes", async () => {
		const user = await seedUser("user", { email: `link.sync.${counter}@example.com` });
		const { token } = await seedSession(user.id);
		const providerEmail = `at.sync.${counter}@example.com`;

		const linked = await linkAs("sync", token, user.password, {
			sub: newSubject(),
			claims: { email: providerEmail, email_verified: true, name: "Linked Name" },
		});
		expect(linked.status).toBe(200);
		expect(userByID(user.id)).toMatchObject({ email: providerEmail, display_name: "Linked Name" });
		expect(await mailsTo(user.email, "Sync IdP was linked")).toHaveLength(1);
		// Nothing changed at the provider: linking it replaced the address.
		const [notice, ...more] = await mailsTo(user.email, "Your email address was changed");
		expect(more).toHaveLength(0);
		expect(notice?.html).toContain("Sync IdP was linked to your account");
		expect(notice?.html).toContain(providerEmail);
		expect(notice?.html).not.toContain("Your address at Sync IdP changed");
		expect(await mailsTo(providerEmail, "Sync IdP was linked", 100)).toHaveLength(0);
	});

	test("an identity links to one account only", async () => {
		const owner = await seedUser();
		const subject = newSubject();
		link(owner.id, "basic", subject);

		const user = await seedUser();
		const { token } = await seedSession(user.id);
		const taken = await linkAs("basic", token, user.password, { sub: subject });
		expect(taken.status).toBe(409);
		expect(taken.body.message).toContain("linked to another account");
	});

	test("without a recent second factor, the password isn't even checked", async () => {
		const user = await seedUser("user", { second_factor_after_oidc: true });
		const secret = addTotp(user.id);
		const { id: linkID } = link(user.id, "basic", newSubject());
		// A session that hasn't confirmed the second factor.
		const { token } = await seedSession(user.id);
		const remove = (password: string) =>
			post(`/v1/account/oidc/${linkID}/remove`, { current_password: password }, token);
		const turnOff = (password: string, status: number) =>
			makeAPIRequest(
				"/v1/account/oidc/second-factor",
				{ method: "PUT", authToken: token, body: { enabled: false, current_password: password } },
				status,
			);

		// More guesses than the account takes: none is checked, so none counts against it.
		for (let attempt = 0; attempt <= CURRENT_PASSWORD_MAX_FAILURES; attempt++) {
			const guess = `wrong guess ${attempt}`;
			expect((await startLink("jit", token, guess)).status).toBe(403);
			expect((await remove(guess)).status).toBe(403);
			await turnOff(guess, 403);
		}

		await makeAPIRequest(
			"/v1/account/2fa/confirm",
			{ method: "POST", authToken: token, body: { method: "totp", code: totpCode(secret) } },
			200,
		);
		expect((await startLink("jit", token, user.password)).status).toBe(200);
		expect((await remove(user.password)).status).toBe(200);
		await turnOff(user.password, 200);
		expect(await mailsTo(user.email, "Someone is guessing your password", 100)).toHaveLength(0);
	});

	test("the current password is bounded", async () => {
		const user = await seedUser();
		const { token } = await seedSession(user.id);
		// Generous, so a password from older rules still gets checked; past it the route never runs.
		const atBound = await startLink("basic", token, "x".repeat(1024));
		expect(atBound.status).toBe(400);
		expect(atBound.body.message).toContain("incorrect");
		const refused = await startLink("basic", token, "x".repeat(1025));
		expect(refused.status).toBe(400);
		expect(refused.body.message ?? "").not.toContain("incorrect");
	});

	test("unlinking keeps a way to sign in", async () => {
		// An account from a provider: no password, one link.
		const { body } = await signIn("jit", {
			sub: newSubject(),
			claims: { email: `unlink.${counter}@example.com`, email_verified: true },
		});
		const session = body.data as AuthModel.Login.Response;
		const [only] = OIDC.links(session.user_id);
		if (!only) throw new Error("No link");

		// A recent sign-in stands in for the password it doesn't have.
		const refused = await post(`/v1/account/oidc/${only.id}/remove`, {}, session.token);
		expect(refused.status).toBe(409);
		expect(refused.body.message).toContain("Set a password");
		expect(OIDC.canSignInWithout(userByID(session.user_id), { linkID: only.id })).toBe(false);

		const user = await seedUser();
		const { token } = await seedSession(user.id);
		const linked = await linkAs("basic", token, user.password, { sub: newSubject() });
		const removed = await post(
			`/v1/account/oidc/${linked.body.data.id}/remove`,
			{ current_password: user.password },
			token,
		);
		expect(removed.status).toBe(200);
		expect(OIDC.links(user.id)).toHaveLength(0);
		const deletions = DB.instance()
			.select()
			.from(DB.Tables.auditLog)
			.where(
				and(
					eq(DB.Tables.auditLog.action, "oidc_link.delete"),
					eq(DB.Tables.auditLog.actor_user_id, user.id),
				),
			)
			.all();
		expect(deletions).toHaveLength(1);
	});

	test("unlinking and turning the second factor off need a session that still stands", async () => {
		const user = await seedUser("user", { second_factor_after_oidc: true });
		const { id: linkID } = link(user.id, "basic", newSubject());

		// The session ends while the request body is still arriving, after the token was checked.
		const { token } = await seedSession(user.id);
		const removed = await requestWithSlowBody(
			`/v1/account/oidc/${linkID}/remove`,
			{ token, body: { current_password: user.password } },
			() => endSession(token),
		);
		expect(removed.bodyRead).toBe(true);
		expect(removed.status).toBe(401);
		expect(linkByID(linkID)).toBeDefined();

		const { token: other } = await seedSession(user.id);
		const turnedOff = await requestWithSlowBody(
			"/v1/account/oidc/second-factor",
			{ method: "PUT", token: other, body: { enabled: false, current_password: user.password } },
			() => endSession(other),
		);
		expect(turnedOff.status).toBe(401);
		expect(userByID(user.id).second_factor_after_oidc).toBe(true);
	});
});
