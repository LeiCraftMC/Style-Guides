import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "crypto";
import { and, desc, eq } from "drizzle-orm";
import { API } from "../server/lib/api";
import { APIKeyHandler, AuthUtils } from "../server/lib/api/utils/authHandler";
import { getCoarseAddress } from "../server/lib/api/utils/clientIP";
import { type CapturedEmail, EmailService } from "../server/lib/api/utils/email";
import type { AccountModel } from "../server/lib/api/versions/v1/routes/account/model";
import type { AccountSessionsModel } from "../server/lib/api/versions/v1/routes/account/sessions/model";
import type { AdminUsersModel } from "../server/lib/api/versions/v1/routes/admin/users/model";
import type { AuthModel } from "../server/lib/api/versions/v1/routes/auth/model";
import { DB } from "../server/lib/db";
import { makeAPIRequest } from "./helpers/api";
import { createMemoryTransport } from "./helpers/memory-transport";
import { type SeededUser, seedSession, seedUser } from "./helpers/seed";

const users = DB.Tables.users;

function storedUser(userID: number) {
	return DB.instance().select().from(users).where(eq(users.id, userID)).get();
}

async function newAdminToken() {
	const admin = await seedUser("admin");
	return (await seedSession(admin.id)).token;
}

/** Log in through the API, from a client address of its own, with a known user agent. */
async function login(username: string, password: string, clientIP = "203.0.113.77") {
	const res = await API.getApp().request(
		"/v1/auth/login",
		{
			method: "POST",
			headers: { "Content-Type": "application/json", "User-Agent": "accounts-test/1.0" },
			body: JSON.stringify({ username, password }),
		},
		{ clientIP },
	);
	const body = (await res.json()) as { message: string; data?: AuthModel.Login.Response };
	return { status: res.status, message: body.message, data: body.data };
}

function createKey(userID: number) {
	return APIKeyHandler.createApiKey(userID, "test key").token;
}

function tokenOf(link: string) {
	const token = new URLSearchParams(new URL(link).hash.slice(1)).get("token");
	if (!token) throw new Error(`No token in ${link}`);
	return token;
}

function lastAuditEntry(userID: number, action: string) {
	return DB.instance()
		.select()
		.from(DB.Tables.auditLog)
		.where(
			and(
				eq(DB.Tables.auditLog.target_type, "user"),
				eq(DB.Tables.auditLog.target_id, String(userID)),
				eq(DB.Tables.auditLog.action, action),
			),
		)
		.orderBy(desc(DB.Tables.auditLog.id))
		.get();
}

describe("Disabled accounts", () => {
	test("sessions end, sign-in is refused, and API keys are kept but refused until enabled", async () => {
		const adminToken = await newAdminToken();
		const user = await seedUser("admin");
		const session = await seedSession(user.id);
		const apiKey = createKey(user.id);
		await makeAPIRequest("/v1/admin/users/list", { authToken: apiKey }, 200);

		await makeAPIRequest(
			`/v1/admin/users/${user.id}/disable`,
			{ method: "POST", authToken: adminToken, body: { reason: "left the team" } },
			200,
		);

		expect(storedUser(user.id)).toMatchObject({ disabled_reason: "left the team" });
		await makeAPIRequest("/v1/account", { authToken: session.token }, 401);
		await makeAPIRequest("/v1/admin/users/list", { authToken: apiKey }, 401);
		const keyID = AuthUtils.getTokenParts(apiKey)?.id ?? "";
		expect(
			DB.instance().select().from(DB.Tables.apiKeys).where(eq(DB.Tables.apiKeys.id, keyID)).get(),
		).toBeDefined();

		// Revealed only after the right password.
		expect((await login(user.username, "not the right password")).status).toBe(401);
		const refused = await login(user.username, user.password);
		expect(refused.status).toBe(403);
		expect(refused.message).toContain("disabled");

		expect(lastAuditEntry(user.id, "user.disable")?.details).toMatchObject({
			reason: "left the team",
		});

		await makeAPIRequest(
			`/v1/admin/users/${user.id}/enable`,
			{ method: "POST", authToken: adminToken },
			200,
		);
		await makeAPIRequest("/v1/admin/users/list", { authToken: apiKey }, 200);
		expect((await login(user.username, user.password)).status).toBe(200);
	});

	test("an API key created while the account is disabled is refused until it is enabled", async () => {
		const adminToken = await newAdminToken();
		const user = await seedUser("admin");
		await makeAPIRequest(
			`/v1/admin/users/${user.id}/disable`,
			{ method: "POST", authToken: adminToken, body: {} },
			200,
		);

		const apiKey = createKey(user.id);
		await makeAPIRequest("/v1/admin/users/list", { authToken: apiKey }, 401);

		await makeAPIRequest(
			`/v1/admin/users/${user.id}/enable`,
			{ method: "POST", authToken: adminToken },
			200,
		);
		await makeAPIRequest("/v1/admin/users/list", { authToken: apiKey }, 200);
	});

	test("an admin can't disable their own account, nor one twice", async () => {
		const admin = await seedUser("admin");
		const token = (await seedSession(admin.id)).token;
		await makeAPIRequest(
			`/v1/admin/users/${admin.id}/disable`,
			{ method: "POST", authToken: token, body: {} },
			409,
		);

		const user = await seedUser("user");
		await makeAPIRequest(
			`/v1/admin/users/${user.id}/disable`,
			{ method: "POST", authToken: token, body: {} },
			200,
		);
		await makeAPIRequest(
			`/v1/admin/users/${user.id}/disable`,
			{ method: "POST", authToken: token, body: {} },
			409,
		);
	});
});

describe("Temporary passwords", () => {
	const temporaryPassword = "a temporary passphrase";

	async function setTemporaryPassword(user: SeededUser) {
		await makeAPIRequest(
			`/v1/admin/users/${user.id}/password`,
			{ method: "PUT", authToken: await newAdminToken(), body: { password: temporaryPassword } },
			200,
		);
	}

	test("end sessions and API keys, and must be changed before anything else", async () => {
		const user = await seedUser("user");
		const oldSession = await seedSession(user.id);
		createKey(user.id);

		await setTemporaryPassword(user);

		await makeAPIRequest("/v1/account", { authToken: oldSession.token }, 401);
		expect(
			DB.instance()
				.select()
				.from(DB.Tables.apiKeys)
				.where(eq(DB.Tables.apiKeys.user_id, user.id))
				.all(),
		).toHaveLength(0);

		const signedIn = await login(user.username, temporaryPassword);
		expect(signedIn.status).toBe(200);
		expect(signedIn.data?.password_change_required).toBe(true);
		const token = signedIn.data?.token ?? "";

		const account = await makeAPIRequest<{ password_change_required: boolean }>(
			"/v1/account",
			{ authToken: token },
			200,
		);
		expect(account.password_change_required).toBe(true);
		await makeAPIRequest("/v1/account/apikeys", { authToken: token }, 403);

		const changed = await makeAPIRequest<AccountModel.UpdatePassword.Response>(
			"/v1/account/password",
			{
				method: "PUT",
				authToken: token,
				body: { current_password: temporaryPassword, new_password: "a passphrase of my own" },
			},
			200,
		);

		// The same session goes on, with a new token and without the restriction.
		await makeAPIRequest("/v1/account/apikeys", { authToken: changed.session_token }, 200);
		expect(storedUser(user.id)?.temporary_password_expires_at).toBeNull();
	});

	test("an expired one is refused, after the right password only", async () => {
		const user = await seedUser("user");
		await setTemporaryPassword(user);
		DB.instance()
			.update(users)
			.set({ temporary_password_expires_at: Date.now() - 1000 })
			.where(eq(users.id, user.id))
			.run();

		expect((await login(user.username, "not the right password")).status).toBe(401);
		const refused = await login(user.username, temporaryPassword);
		expect(refused.status).toBe(403);
		expect(refused.message).toContain("expired");
	});

	test("admins set their own password in their settings, not here", async () => {
		const admin = await seedUser("admin");
		const token = (await seedSession(admin.id)).token;
		await makeAPIRequest(
			`/v1/admin/users/${admin.id}/password`,
			{ method: "PUT", authToken: token, body: { password: temporaryPassword } },
			409,
		);
	});
});

describe("Password links", () => {
	const emails: CapturedEmail[] = [];

	afterAll(async () => {
		await EmailService.reset();
	});

	test("without email the link comes back to the admin, and it sets the password", async () => {
		await EmailService.reset();
		const user = await seedUser("user");

		const link = await makeAPIRequest<AdminUsersModel.PasswordLink>(
			`/v1/admin/users/${user.id}/password-link`,
			{ method: "POST", authToken: await newAdminToken() },
			200,
		);
		expect(link.email_sent).toBe(false);
		expect(link.link).toContain("/auth/reset-password#token=");

		// The current password works until the link is used.
		expect((await login(user.username, user.password)).status).toBe(200);

		await makeAPIRequest(
			"/v1/auth/reset-password",
			{
				method: "POST",
				body: { reset_token: tokenOf(link.link ?? ""), new_password: "chosen with the link" },
			},
			200,
		);
		expect((await login(user.username, "chosen with the link")).status).toBe(200);
	});

	test("with email it is mailed, not returned", async () => {
		EmailService.init(createMemoryTransport(emails));
		const user = await seedUser("user");

		const link = await makeAPIRequest<AdminUsersModel.PasswordLink>(
			`/v1/admin/users/${user.id}/password-link`,
			{ method: "POST", authToken: await newAdminToken() },
			200,
		);
		expect(link).toMatchObject({ email_sent: true, link: null });
		const email = emails.at(-1);
		expect(email?.to).toBe(user.email);
		expect(email?.subject).toContain("Set your password");
		expect(email?.html).toContain("/auth/reset-password#token=");
		await EmailService.reset();
	});

	test("a disabled account gets none", async () => {
		const adminToken = await newAdminToken();
		const user = await seedUser("user");
		await makeAPIRequest(
			`/v1/admin/users/${user.id}/disable`,
			{ method: "POST", authToken: adminToken, body: {} },
			200,
		);
		await makeAPIRequest(
			`/v1/admin/users/${user.id}/password-link`,
			{ method: "POST", authToken: adminToken },
			409,
		);
	});
});

describe("Creating users", () => {
	beforeAll(async () => {
		await EmailService.reset();
	});

	const newUser = () => {
		const id = randomUUID().slice(0, 8);
		return {
			username: `new_${id}`,
			display_name: "New User",
			email: `new_${id}@example.com`,
			role: "user" as const,
		};
	};

	test("without a password the user gets a link to choose one", async () => {
		const body = newUser();
		const created = await makeAPIRequest<AdminUsersModel.Create.Response>(
			"/v1/admin/users",
			{ method: "POST", authToken: await newAdminToken(), body },
			201,
		);
		expect(created.password_link?.email_sent).toBe(false);

		await makeAPIRequest(
			"/v1/auth/reset-password",
			{
				method: "POST",
				body: {
					reset_token: tokenOf(created.password_link?.link ?? ""),
					new_password: "my very first password",
				},
			},
			200,
		);
		expect((await login(body.username, "my very first password")).status).toBe(200);
	});

	test("a password given by the admin is temporary", async () => {
		const body = newUser();
		const created = await makeAPIRequest<AdminUsersModel.Create.Response>(
			"/v1/admin/users",
			{
				method: "POST",
				authToken: await newAdminToken(),
				body: { ...body, password: "picked by the admin" },
			},
			201,
		);
		expect(created.password_link).toBeNull();

		const signedIn = await login(body.username, "picked by the admin");
		expect(signedIn.data?.password_change_required).toBe(true);
	});

	test("conflicts say which field is taken", async () => {
		const adminToken = await newAdminToken();
		const existing = await seedUser("user");
		const sameName = await API.getApp().request("/v1/admin/users", {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
			body: JSON.stringify({ ...newUser(), username: existing.username }),
		});
		expect(sameName.status).toBe(409);
		expect(((await sameName.json()) as { message: string }).message).toBe("Username already in use");

		const sameEmail = await API.getApp().request("/v1/admin/users", {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
			body: JSON.stringify({ ...newUser(), email: existing.email.toUpperCase() }),
		});
		expect(sameEmail.status).toBe(409);
		expect(((await sameEmail.json()) as { message: string }).message).toBe("Email already in use");
	});
});

describe("Signing a user out everywhere", () => {
	test("ends the sessions, and with include_api_keys deletes the keys", async () => {
		const adminToken = await newAdminToken();
		const user = await seedUser("user");
		const session = await seedSession(user.id);
		createKey(user.id);

		const first = await makeAPIRequest<AdminUsersModel.SignOut.Response>(
			`/v1/admin/users/${user.id}/sign-out`,
			{ method: "POST", authToken: adminToken, body: {} },
			200,
		);
		expect(first).toEqual({ sessions: 1, api_keys: 0 });
		await makeAPIRequest("/v1/account", { authToken: session.token }, 401);

		const second = await makeAPIRequest<AdminUsersModel.SignOut.Response>(
			`/v1/admin/users/${user.id}/sign-out`,
			{ method: "POST", authToken: adminToken, body: { include_api_keys: true } },
			200,
		);
		expect(second).toEqual({ sessions: 0, api_keys: 1 });
	});
});

describe("GET /v1/admin/users/list", () => {
	const marker = `list_${randomUUID().slice(0, 8)}`;
	let adminToken: string;
	let seeded: SeededUser[];

	beforeAll(async () => {
		adminToken = await newAdminToken();
		seeded = [];
		for (const name of ["charlie", "alpha", "bravo"]) {
			seeded.push(await seedUser("user", { username: `${marker}_${name}` }));
		}
	});

	const list = (query: string) =>
		makeAPIRequest<AdminUsersModel.List.Response>(
			`/v1/admin/users/list?search=${marker}&${query}`,
			{ authToken: adminToken },
			200,
		);

	test("pages with the total of all matches", async () => {
		const page1 = await list("limit=2");
		expect(page1.items).toHaveLength(2);
		expect(page1.total).toBe(3);
		const page2 = await list("limit=2&offset=2");
		expect(page2.items).toHaveLength(1);
		expect(page2.total).toBe(3);
	});

	test("sorts", async () => {
		const sorted = await list("sort=username&order=asc");
		expect(sorted.items.map((user) => user.username)).toEqual([
			`${marker}_alpha`,
			`${marker}_bravo`,
			`${marker}_charlie`,
		]);
	});

	test("filters by status and by verified email", async () => {
		const [first, second] = seeded as [SeededUser, SeededUser, SeededUser];
		await makeAPIRequest(
			`/v1/admin/users/${first.id}/disable`,
			{ method: "POST", authToken: adminToken, body: {} },
			200,
		);
		DB.instance()
			.update(users)
			.set({ email_verified_at: Date.now() })
			.where(eq(users.id, second.id))
			.run();

		expect((await list("status=disabled")).items.map((user) => user.id)).toEqual([first.id]);
		expect((await list("status=active")).total).toBe(2);
		expect((await list("verified=true")).items.map((user) => user.id)).toEqual([second.id]);
		expect((await list("verified=false")).total).toBe(2);
		await makeAPIRequest(`/v1/admin/users/list?verified=yes`, { authToken: adminToken }, 400);
	});

	test("the deprecated list still answers with an array", async () => {
		const all = await makeAPIRequest<unknown>(
			`/v1/admin/users?search=${marker}`,
			{ authToken: adminToken },
			200,
		);
		expect(Array.isArray(all)).toBe(true);
	});
});

describe("GET /v1/admin/users/:userId", () => {
	test("counts the user's sessions and API keys", async () => {
		const user = await seedUser("user");
		await seedSession(user.id);
		await seedSession(user.id);
		createKey(user.id);

		const detail = await makeAPIRequest<AdminUsersModel.Detail.Response>(
			`/v1/admin/users/${user.id}`,
			{ authToken: await newAdminToken() },
			200,
		);
		expect(detail).toMatchObject({ active_sessions: 2, api_keys: 1 });
	});
});

describe("Own sessions", () => {
	test("lists them with the current one marked and only the client's network", async () => {
		const user = await seedUser("user");
		const signedIn = await login(user.username, user.password, "203.0.113.77");
		const token = signedIn.data?.token ?? "";
		await seedSession(user.id);

		const sessions = await makeAPIRequest<AccountSessionsModel.GetAll.Response>(
			"/v1/account/sessions",
			{ authToken: token },
			200,
		);
		expect(sessions).toHaveLength(2);
		const current = sessions.find((session) => session.current);
		expect(current).toMatchObject({ ip: "203.0.113.0/24", user_agent: "accounts-test/1.0" });
		expect(storedUser(user.id)?.last_login_at).toBeNumber();
	});

	test("signs out one session, but never another user's", async () => {
		const user = await seedUser("user");
		const current = await seedSession(user.id);
		const other = await seedSession(user.id);
		const stranger = await seedSession((await seedUser("user")).id);
		const idOf = (token: string) => AuthUtils.getTokenParts(token)?.id ?? "";

		await makeAPIRequest(
			`/v1/account/sessions/${idOf(stranger.token)}`,
			{ method: "DELETE", authToken: current.token },
			404,
		);
		await makeAPIRequest("/v1/account", { authToken: stranger.token }, 200);

		await makeAPIRequest(
			`/v1/account/sessions/${idOf(other.token)}`,
			{ method: "DELETE", authToken: current.token },
			200,
		);
		await makeAPIRequest("/v1/account", { authToken: other.token }, 401);
		await makeAPIRequest("/v1/account", { authToken: current.token }, 200);
	});

	test("signs out all others", async () => {
		const user = await seedUser("user");
		const current = await seedSession(user.id);
		const others = [await seedSession(user.id), await seedSession(user.id)];

		const result = await makeAPIRequest<AccountSessionsModel.RevokeOthers.Response>(
			"/v1/account/sessions",
			{ method: "DELETE", authToken: current.token },
			200,
		);
		expect(result.revoked).toBe(2);
		for (const other of others) {
			await makeAPIRequest("/v1/account", { authToken: other.token }, 401);
		}
		await makeAPIRequest("/v1/account", { authToken: current.token }, 200);
	});
});

describe("getCoarseAddress", () => {
	test("keeps the IPv4 /24 and the IPv6 /48", () => {
		expect(getCoarseAddress("203.0.113.77")).toBe("203.0.113.0/24");
		expect(getCoarseAddress("2001:db8:1:2:3::1")).toBe("2001:db8:1::/48");
	});
});

describe("Profile changes", () => {
	function update(token: string, body: Record<string, unknown>, expectedCode: number) {
		return makeAPIRequest("/v1/account", { method: "PUT", authToken: token, body }, expectedCode);
	}

	test("the display name needs no password; the username and email do", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);

		const account = await makeAPIRequest<AccountModel.GetInfo.Response>(
			"/v1/account",
			{ authToken: token },
			200,
		);
		expect(account.asks_current_password).toBe(true);

		await update(token, { display_name: "New Name" }, 200);
		expect(storedUser(user.id)?.display_name).toBe("New Name");

		// The same values again change nothing, so they need nothing.
		await update(token, { username: user.username, email: user.email.toUpperCase() }, 200);

		const username = `renamed_${randomUUID().slice(0, 8)}`;
		await update(token, { username }, 400);
		await update(token, { email: `moved_${randomUUID().slice(0, 8)}@example.com` }, 400);
		expect(storedUser(user.id)?.username).toBe(user.username);

		await update(token, { username, current_password: user.password }, 200);
		expect(storedUser(user.id)?.username).toBe(username);
	});

	test("a password sent anyway has to be right", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);
		await update(token, { display_name: "Renamed", current_password: "not the password" }, 400);
		expect(storedUser(user.id)?.display_name).toBe(user.display_name);
	});
});

describe("Accounts without a password", () => {
	/** A user who signs in with a passkey or a provider only. */
	async function passwordless() {
		const user = await seedUser("user");
		DB.instance().update(users).set({ has_password: false }).where(eq(users.id, user.id)).run();
		const { token } = await seedSession(user.id);
		return { user, token };
	}

	/** Make the session's sign-in older than a confirmation accepts. */
	function ageSession(token: string) {
		DB.instance()
			.update(DB.Tables.sessions)
			.set({ created_at: Date.now() - 11 * 60 * 1000, second_factor_at: null })
			.where(eq(DB.Tables.sessions.id, AuthUtils.getTokenParts(token)?.id ?? ""))
			.run();
	}

	test("a password doesn't sign in, and a recent sign-in stands in for it", async () => {
		const { user, token } = await passwordless();
		expect((await login(user.username, user.password)).status).toBe(401);
		const account = await makeAPIRequest<AccountModel.GetInfo.Response>(
			"/v1/account",
			{ authToken: token },
			200,
		);
		expect(account).toMatchObject({ has_password: false, asks_current_password: false });

		const email = `fresh_${randomUUID().slice(0, 8)}@example.com`;
		await makeAPIRequest("/v1/account", { method: "PUT", authToken: token, body: { email } }, 200);

		ageSession(token);
		await makeAPIRequest(
			"/v1/account",
			{ method: "PUT", authToken: token, body: { username: `aged_${randomUUID().slice(0, 8)}` } },
			403,
		);
		// The display name never needed it.
		await makeAPIRequest(
			"/v1/account",
			{ method: "PUT", authToken: token, body: { display_name: "Still Me" } },
			200,
		);
	});

	test("its first password needs a recent sign-in, and then signs in", async () => {
		const { user, token } = await passwordless();
		const password = "my first own passphrase";

		ageSession(token);
		await makeAPIRequest(
			"/v1/account/password",
			{ method: "PUT", authToken: token, body: { new_password: password } },
			403,
		);

		const { token: fresh } = await seedSession(user.id);
		const set = await makeAPIRequest<AccountModel.UpdatePassword.Response>(
			"/v1/account/password",
			{ method: "PUT", authToken: fresh, body: { new_password: password } },
			200,
		);
		expect(storedUser(user.id)?.has_password).toBe(true);
		expect((await login(user.username, password)).status).toBe(200);
		// Now the password is needed, as for any account.
		await makeAPIRequest(
			"/v1/account/password",
			{
				method: "PUT",
				authToken: set.session_token,
				body: { new_password: "and yet another passphrase" },
			},
			400,
		);
	});
});
