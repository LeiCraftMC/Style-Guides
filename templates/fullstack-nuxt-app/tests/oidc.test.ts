import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, inArray, ne } from "drizzle-orm";
import { Secret, TOTP } from "otpauth";
import { API } from "../server/lib/api";
import { AuthUtils } from "../server/lib/api/utils/authHandler";
import { OIDC } from "../server/lib/api/utils/oidc";
import type { OIDCModels } from "../server/lib/api/utils/shared-models/oidc";
import { TwoFactor } from "../server/lib/api/utils/twoFactor";
import type { AccountOIDCModel } from "../server/lib/api/versions/v1/routes/account/oidc/model";
import type { AuthModel } from "../server/lib/api/versions/v1/routes/auth/model";
import { DB } from "../server/lib/db";
import { ConfigHandler } from "../server/lib/utils/config";
import { makeAPIRequest } from "./helpers/api";
import { MockOIDCProvider, type MockSignIn } from "./helpers/oidc-provider";
import { type SeededUser, seedSession, seedUser } from "./helpers/seed";

const idp = new MockOIDCProvider();
const ISSUER = (provider: string) => `http://127.0.0.1:12540/${provider}`;
const config = () =>
	ConfigHandler.getConfig() as NonNullable<ReturnType<typeof ConfigHandler.getConfig>>;

beforeAll(() => idp.start());
afterAll(() => idp.stop());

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

function callback(provider: string, query: string, binding: string, token?: string) {
	return post(`/v1/auth/oidc/${provider}/callback`, { query, binding }, token);
}

/** Sign in at `provider` as `who`; the callback's status and body. */
async function signIn(provider: string, who: MockSignIn, options: { error?: string } = {}) {
	const started = await start(provider);
	return callback(provider, idp.authorize(started.authorization_url, who, options), started.binding);
}

function link(userID: number, provider: string, subject: string) {
	return OIDC.createLink(userID, {
		issuer: ISSUER(provider),
		subject,
		email: null,
		emailVerified: false,
		preferredUsername: null,
		name: null,
		claims: {},
	});
}

function userByID(id: number) {
	const user = DB.instance().select().from(DB.Tables.users).where(eq(DB.Tables.users.id, id)).get();
	if (!user) throw new Error("No such user");
	return user;
}

function userByEmail(email: string) {
	return DB.instance().select().from(DB.Tables.users).where(eq(DB.Tables.users.email, email)).get();
}

function sessionOf(token: string) {
	const id = AuthUtils.getTokenParts(token)?.id ?? "";
	return DB.instance().select().from(DB.Tables.sessions).where(eq(DB.Tables.sessions.id, id)).get();
}

function auditEntries(action: string, userID: number) {
	return DB.instance()
		.select()
		.from(DB.Tables.auditLog)
		.where(
			and(eq(DB.Tables.auditLog.action, action), eq(DB.Tables.auditLog.target_id, String(userID))),
		)
		.all();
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

		for (const issuer of ["http://sso.example.com", "ftp://localhost", "not a url"]) {
			expect(OIDC.ProviderSettings.safeParse({ ...valid, issuer }).success).toBe(false);
		}
		expect(
			OIDC.ProviderSettings.safeParse({ ...valid, issuer: "http://localhost:8080" }).success,
		).toBe(true);
		// A typo is an error, not a setting that silently does nothing.
		expect(OIDC.ProviderSettings.safeParse({ ...valid, createUser: true }).success).toBe(false);
		expect(OIDC.ProviderSettings.safeParse({ ...valid, id: "Corp SSO" }).success).toBe(false);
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

	test("a provider that doesn't answer is a 502", () => {
		const provider = OIDC.find("basic");
		if (!provider) throw new Error("No provider");
		const failure = OIDC.failureOf(provider, new TypeError("fetch failed"));
		expect(failure).toBe("unreachable");
		expect(OIDC.describeFailure(provider, failure, "sign-in").status).toBe(502);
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
		expect(sessionOf(session.token)?.second_factor_at).not.toBeNull();

		const account = await makeAPIRequest<{ username: string }>(
			"/v1/account",
			{ authToken: session.token },
			200,
		);
		expect(account.username).toBe(user.username);

		const stored = DB.instance()
			.select()
			.from(DB.Tables.oidcLinks)
			.where(eq(DB.Tables.oidcLinks.id, linkID))
			.get();
		expect(stored?.last_used_at).not.toBeNull();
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
		expect(body.message).toContain("link it in your security settings");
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
		expect(user.role).toBe("user");
		expect(OIDC.findLink({ issuer: ISSUER("jit"), subject })?.user_id).toBe(user.id);
		expect(auditEntries("account.signup", user.id)).toHaveLength(1);

		// Signing in again finds the same account.
		const again = await signIn("jit", { sub: subject, claims: { email, email_verified: true } });
		expect((again.body.data as AuthModel.Login.Response).user_id).toBe(user.id);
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

	test("skipRoleSync gives the role once", async () => {
		const subject = newSubject();
		const { body } = await signIn("skiprole", {
			sub: subject,
			claims: { email: `skip.${counter}@example.com`, email_verified: true, app_role: "admin" },
		});
		const userID = (body.data as AuthModel.Login.Response).user_id;
		expect(userByID(userID).role).toBe("admin");

		await signIn("skiprole", { sub: subject, claims: { app_role: "user" } });
		expect(userByID(userID).role).toBe("admin");
	});
});

describe("Roles and profiles of linked accounts", () => {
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

	test("links an account by its verified email, and keeps its profile in step", async () => {
		const user = await seedUser("user", { email: `synced.${counter}@example.com` });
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
		expect(OIDC.findLink({ issuer: ISSUER("sync"), subject })?.user_id).toBe(user.id);
		const synced = userByID(user.id);
		expect(synced.username).toBe(`synced.name.${counter}`);
		expect(synced.display_name).toBe("Synced Name");

		// Locked in the app.
		const { token } = await seedSession(user.id);
		const account = await makeAPIRequest<{ profile_managed_by: string | null }>(
			"/v1/account",
			{ authToken: token },
			200,
		);
		expect(account.profile_managed_by).toBe("Sync IdP");
		await makeAPIRequest(
			"/v1/account",
			{ method: "PUT", authToken: token, body: { display_name: "Something Else" } },
			403,
		);

		// A new address at the provider follows; the old one's reset links go.
		await signIn("sync", {
			sub: subject,
			claims: { email: `moved.${counter}@example.com`, email_verified: false, name: "Synced Name" },
		});
		const moved = userByID(user.id);
		expect(moved.email).toBe(`moved.${counter}@example.com`);
		expect(moved.email_verified_at).toBeNull();
	});

	test("doesn't link by email an account with a second factor, or an unverified address", async () => {
		const guarded = await seedUser("user", { email: `guarded.${counter}@example.com` });
		addTotp(guarded.id);
		const withFactor = await signIn("sync", {
			sub: newSubject(),
			claims: { email: guarded.email, email_verified: true },
		});
		expect(withFactor.status).toBe(409);
		expect(OIDC.links(guarded.id)).toHaveLength(0);

		const plain = await seedUser("user", { email: `plain.${counter}@example.com` });
		const unverified = await signIn("sync", {
			sub: newSubject(),
			claims: { email: plain.email, email_verified: false },
		});
		expect(unverified.status).toBe(403);
		expect(OIDC.links(plain.id)).toHaveLength(0);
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

describe("Linking", () => {
	async function startLink(provider: string, token: string, password?: string) {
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
});
