import { beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { API } from "../server/lib/api";
import { APIKeyHandler, AuthHandler } from "../server/lib/api/utils/authHandler";
import { EmailService } from "../server/lib/api/utils/email";
import { OIDC } from "../server/lib/api/utils/oidc";
import { TwoFactor } from "../server/lib/api/utils/twoFactor";
import type { AdminInvitationsModel } from "../server/lib/api/versions/v1/routes/admin/invitations/model";
import type { AdminUsersModel } from "../server/lib/api/versions/v1/routes/admin/users/model";
import { DB } from "../server/lib/db";
import { ConfigHandler } from "../server/lib/utils/config";
import { requestWithSlowBody, whileHashing } from "./helpers/accounts";
import { makeAPIRequest } from "./helpers/api";
import { SoftwarePasskey } from "./helpers/passkey";
import {
	addPasskey,
	enableTotp,
	endSession,
	login,
	makeConfirmationStale,
	totpCode,
} from "./helpers/second-factor";
import { seedSession, seedUser } from "./helpers/seed";

const users = DB.Tables.users;
const TEMPORARY_PASSWORD = "a temporary passphrase";

// Links come back in the answers instead of being mailed.
beforeAll(async () => {
	await EmailService.reset();
});

const config = () =>
	ConfigHandler.getConfig() as NonNullable<ReturnType<typeof ConfigHandler.getConfig>>;

function storedUser(userID: number) {
	return DB.instance().select().from(users).where(eq(users.id, userID)).get();
}

async function newAdmin() {
	const admin = await seedUser("admin");
	return { admin, token: (await seedSession(admin.id)).token };
}

interface Action {
	method: "POST" | "PUT" | "DELETE";
	path: string;
	body?: Record<string, unknown>;
}

/** An open invitation to become an admin; returns its id. */
async function inviteAdmin(token: string) {
	const { id } = await makeAPIRequest<AdminInvitationsModel.Create.Response>(
		"/v1/admin/invitations",
		{ method: "POST", authToken: token, body: { email: newAddress(), role: "admin" } },
		201,
	);
	return id;
}

/** Link the user to an identity at `issuer`; returns the link's id. */
function linkProvider(userID: number, issuer: string) {
	return DB.instance()
		.insert(DB.Tables.oidcLinks)
		.values({
			user_id: userID,
			issuer,
			subject: `subject_${randomUUID()}`,
			configured_issuer: issuer,
		})
		.returning({ id: DB.Tables.oidcLinks.id })
		.get().id;
}

/** The issuer of a configured provider that doesn't link by email. */
function configuredIssuer() {
	const provider = OIDC.providers().find((entry) => !entry.linkByEmail);
	if (!provider) throw new Error("No such provider");
	return provider.issuer;
}

async function withLocalLoginOff(run: () => Promise<void>) {
	config().AUTH_LOCAL_LOGIN = false;
	try {
		await run();
	} finally {
		config().AUTH_LOCAL_LOGIN = true;
	}
}

function confirmEmail(userID: number, email: string): Action {
	return { method: "POST", path: `/v1/admin/users/${userID}/email/confirm`, body: { email } };
}

function unlink(userID: number, linkID: number): Action {
	return { method: "DELETE", path: `/v1/admin/users/${userID}/oidc/${linkID}` };
}

/** The actions that can end in control of an account: `userID`'s, or a new admin's. */
function handingOver(userID: number, invitationID: number): Action[] {
	const user = `/v1/admin/users/${userID}`;
	return [
		confirmEmail(userID, storedUser(userID)?.email ?? ""),
		unlink(userID, linkProvider(userID, configuredIssuer())),
		{ method: "POST", path: "/v1/admin/users", body: { ...newUserBody(), role: "admin" } },
		{
			method: "POST",
			path: "/v1/admin/invitations",
			body: { email: newAddress(), role: "admin" },
		},
		{ method: "POST", path: `/v1/admin/invitations/${invitationID}/resend` },
		{ method: "PUT", path: user, body: { email: newAddress() } },
		{ method: "PUT", path: user, body: { display_name: "Promoted", role: "admin" } },
		{ method: "POST", path: `${user}/password-link` },
		{ method: "PUT", path: `${user}/password`, body: { password: TEMPORARY_PASSWORD } },
		{ method: "POST", path: `${user}/2fa/reset` },
	];
}

/** How many users, invitations, password links and provider links there are. */
function countRows() {
	return [users, DB.Tables.invitations, DB.Tables.passwordResets, DB.Tables.oidcLinks].map(
		(table) => DB.instance().select().from(table).all().length,
	);
}

function twoFactorReset(userID: number): Action {
	return { method: "POST", path: `/v1/admin/users/${userID}/2fa/reset` };
}

async function call({ method, path, body }: Action, token: string) {
	const res = await API.getApp().request(path, {
		method,
		headers: {
			...(body ? { "Content-Type": "application/json" } : {}),
			Authorization: `Bearer ${token}`,
		},
		body: body ? JSON.stringify(body) : undefined,
	});
	return { status: res.status, message: ((await res.json()) as { message: string }).message };
}

function newAddress() {
	return `typed_${randomUUID().slice(0, 8)}@example.com`;
}

function newUserBody() {
	return {
		username: `created_${randomUUID().slice(0, 8)}`,
		display_name: "Created User",
		email: newAddress(),
		role: "user",
	};
}

/** The user's last audit entry about `action`. */
function lastEntry(userID: number, action: string) {
	const log = DB.Tables.auditLog;
	return DB.instance()
		.select()
		.from(log)
		.where(
			and(eq(log.target_type, "user"), eq(log.target_id, String(userID)), eq(log.action, action)),
		)
		.orderBy(desc(log.id))
		.get();
}

function demote(userID: number) {
	// As PUT /v1/admin/users/:userId does for a role change by another admin.
	DB.instance().update(users).set({ role: "user" }).where(eq(users.id, userID)).run();
	AuthHandler.changeUserRoleInAuthContexts(userID, "user");
}

describe("What can end in control of an account", () => {
	test("is refused to an admin's API key", async () => {
		const { admin, token } = await newAdmin();
		const key = APIKeyHandler.createApiKey(admin.id, "automation").token;
		const user = await seedUser("user");
		await enableTotp(user, (await seedSession(user.id)).token);
		const actions = handingOver(user.id, await inviteAdmin(token));
		const before = { user: storedUser(user.id), rows: countRows() };

		for (const action of actions) {
			expect(await call(action, key)).toEqual({
				status: 403,
				message: "Use a signed-in session for this",
			});
		}
		expect({ user: storedUser(user.id), rows: countRows() }).toEqual(before);
		expect(TwoFactor.isEnabled(user.id)).toBe(true);
	});

	test("needs the second factor of an admin who has one, confirmed recently", async () => {
		const admin = await seedUser("admin");
		const { secret, token } = await enableTotp(admin, (await seedSession(admin.id)).token);
		const user = await seedUser("user");
		await enableTotp(user, (await seedSession(user.id)).token);
		const actions = handingOver(user.id, await inviteAdmin(token));
		const before = { user: storedUser(user.id), rows: countRows() };

		makeConfirmationStale(token);
		for (const action of actions) {
			expect(await call(action, token)).toEqual({
				status: 403,
				message: TwoFactor.CONFIRMATION_REQUIRED_MESSAGE,
			});
		}
		expect({ user: storedUser(user.id), rows: countRows() }).toEqual(before);

		await makeAPIRequest(
			"/v1/account/2fa/confirm",
			{ method: "POST", authToken: token, body: { method: "totp", code: totpCode(secret, 1) } },
			200,
		);
		for (const action of actions) {
			expect([200, 201]).toContain((await call(action, token)).status);
		}
		expect(storedUser(user.id)?.role).toBe("admin");
		expect(TwoFactor.isEnabled(user.id)).toBe(false);
	});

	test("an admin without a second factor needs only the session", async () => {
		const { token } = await newAdmin();
		const user = await seedUser("user");
		await enableTotp(user, (await seedSession(user.id)).token);
		for (const action of handingOver(user.id, await inviteAdmin(token))) {
			expect([200, 201]).toContain((await call(action, token)).status);
		}
	});

	test("an API key still creates and invites normal users, and changes the rest", async () => {
		const { admin } = await newAdmin();
		const key = APIKeyHandler.createApiKey(admin.id, "automation").token;
		const user = await seedUser("user");
		const otherAdmin = await seedUser("admin");
		const { id: invitationID } = await makeAPIRequest<AdminInvitationsModel.Create.Response>(
			"/v1/admin/invitations",
			{ method: "POST", authToken: key, body: { email: newAddress() } },
			201,
		);
		await makeAPIRequest(
			"/v1/admin/users",
			{ method: "POST", authToken: key, body: newUserBody() },
			201,
		);

		const username = `renamed_${randomUUID().slice(0, 8)}`;
		const allowed: Action[] = [
			{ method: "POST", path: `/v1/admin/invitations/${invitationID}/resend` },
			// The address and role it has already: a form sends every field.
			{
				method: "PUT",
				path: `/v1/admin/users/${user.id}`,
				body: { username, display_name: "Renamed", email: user.email.toUpperCase(), role: "user" },
			},
			{ method: "PUT", path: `/v1/admin/users/${otherAdmin.id}`, body: { role: "admin" } },
			{ method: "PUT", path: `/v1/admin/users/${otherAdmin.id}`, body: { role: "user" } },
		];
		for (const action of allowed) expect((await call(action, key)).status).toBe(200);
		expect(storedUser(user.id)).toMatchObject({ username, display_name: "Renamed" });
		expect(storedUser(otherAdmin.id)?.role).toBe("user");
	});

	test("a change counts as one by the account as it is when it is written", async () => {
		const { admin } = await newAdmin();
		const key = APIKeyHandler.createApiKey(admin.id, "automation").token;
		const user = await seedUser("admin");
		const current = newAddress();

		// Both bodies repeated what the account had when the request started.
		for (const { body, meanwhile } of [
			{ body: { role: "admin" }, meanwhile: () => demote(user.id) },
			{
				body: { email: user.email },
				meanwhile: () => {
					DB.instance().update(users).set({ email: current }).where(eq(users.id, user.id)).run();
				},
			},
		]) {
			const path = `/v1/admin/users/${user.id}`;
			const result = await requestWithSlowBody(path, { method: "PUT", token: key, body }, meanwhile);
			expect(result).toMatchObject({ bodyRead: true, status: 403 });
		}
		expect(storedUser(user.id)).toMatchObject({ role: "user", email: current });
	});
});

describe("The acting admin's own account", () => {
	test("is refused for every field and for signing out", async () => {
		const { admin, token } = await newAdmin();
		const suffix = randomUUID().slice(0, 8);

		for (const body of [
			{ display_name: "Renamed Myself" },
			{ username: `myself_${suffix}` },
			{ email: `myself_${suffix}@example.com` },
			{ role: "user" },
		]) {
			await makeAPIRequest(
				`/v1/admin/users/${admin.id}`,
				{ method: "PUT", authToken: token, body },
				409,
			);
		}
		await makeAPIRequest(
			`/v1/admin/users/${admin.id}/sign-out`,
			{ method: "POST", authToken: token, body: { include_api_keys: true } },
			409,
		);
		const linkID = linkProvider(admin.id, configuredIssuer());
		for (const action of [confirmEmail(admin.id, admin.email), unlink(admin.id, linkID)]) {
			expect((await call(action, token)).status).toBe(409);
		}
		expect(OIDC.links(admin.id)).toHaveLength(1);

		expect(storedUser(admin.id)).toMatchObject({
			email_set_by_admin: false,
			username: admin.username,
			display_name: admin.display_name,
			email: admin.email,
			role: "admin",
		});
		await makeAPIRequest("/v1/account", { authToken: token }, 200);
	});
});

describe("An admin who stops being one while the request arrives", () => {
	test("is refused when the session ends, the role goes or the API key's account is disabled", async () => {
		const ended = await newAdmin();
		const demoted = await newAdmin();
		const keyOwner = await newAdmin();
		const key = APIKeyHandler.createApiKey(keyOwner.admin.id, "automation").token;

		const cases = [
			{ token: ended.token, meanwhile: () => endSession(ended.token), status: 401 },
			{
				token: demoted.token,
				meanwhile: () => demote(demoted.admin.id),
				status: 403,
			},
			{
				token: key,
				meanwhile: () => APIKeyHandler.changeUserDisabledInApiKeys(keyOwner.admin.id, true),
				status: 401,
			},
		];

		for (const { token, meanwhile, status } of cases) {
			const body = newUserBody();
			const result = await requestWithSlowBody("/v1/admin/users", { token, body }, meanwhile);
			expect(result).toMatchObject({ bodyRead: true, status });
			expect(
				DB.instance().select().from(users).where(eq(users.username, body.username)).get(),
			).toBeUndefined();
		}
	});

	const emailOf = (userID: number) => storedUser(userID)?.email ?? "";

	/** The writes whose request can be interrupted: they read a body. */
	function writesAbout(userID: number) {
		const user = `/v1/admin/users/${userID}`;
		return [
			{ method: "PUT", path: user, body: { display_name: "Too Late" } },
			{ method: "POST", path: `${user}/disable`, body: { reason: "too late" } },
			{ method: "POST", path: `${user}/sign-out`, body: { include_api_keys: true } },
			{ method: "PUT", path: `${user}/password`, body: { password: TEMPORARY_PASSWORD } },
			{ method: "POST", path: `${user}/email/confirm`, body: { email: emailOf(userID) } },
		] as const;
	}

	test("is refused in every write about a user, and for an invitation", async () => {
		const user = await seedUser("user");
		const { token: userToken } = await seedSession(user.id);
		const before = storedUser(user.id);
		const email = newAddress();

		for (const { method, path, body } of [
			...writesAbout(user.id),
			{ method: "POST", path: "/v1/admin/invitations", body: { email } } as const,
		]) {
			const ended = await newAdmin();
			const demoted = await newAdmin();
			for (const { token, meanwhile, status } of [
				{ token: ended.token, meanwhile: () => endSession(ended.token), status: 401 },
				{ token: demoted.token, meanwhile: () => demote(demoted.admin.id), status: 403 },
			]) {
				const result = await requestWithSlowBody(path, { method, token, body }, meanwhile);
				expect({ path, ...result }).toMatchObject({ path, bodyRead: true, status });
			}
		}
		expect(storedUser(user.id)).toEqual(before);
		expect(await AuthHandler.getAuthContext(userToken)).not.toBeNull();
		expect(
			DB.instance()
				.select()
				.from(DB.Tables.invitations)
				.where(eq(DB.Tables.invitations.email, email))
				.all(),
		).toHaveLength(0);
	});

	test("is refused when it happens while a temporary password is hashed", async () => {
		const { admin, token } = await newAdmin();
		const user = await seedUser("user");
		const before = storedUser(user.id);

		const { status } = await whileHashing(
			() => demote(admin.id),
			() =>
				call(
					{
						method: "PUT",
						path: `/v1/admin/users/${user.id}/password`,
						body: { password: TEMPORARY_PASSWORD },
					},
					token,
				),
		);
		expect(status).toBe(403);
		expect(storedUser(user.id)).toEqual(before);
	});

	test("a user deleted meanwhile is not found, and nothing says it worked", async () => {
		const { token } = await newAdmin();
		const actions = [
			"user.update",
			"user.disable",
			"user.sign_out",
			"user.password_set",
			"user.email_confirm",
		];
		for (const [index, action] of actions.entries()) {
			const user = await seedUser("user");
			const write = writesAbout(user.id)[index];
			if (!write) throw new Error(`No write for ${action}`);
			const { method, path, body } = write;
			const result = await requestWithSlowBody(path, { method, token, body }, () => {
				DB.instance().delete(users).where(eq(users.id, user.id)).run();
			});
			expect({ path, ...result }).toMatchObject({ path, bodyRead: true, status: 404 });
			expect(lastEntry(user.id, action)).toBeUndefined();
		}
	});

	test("a user deleted while their temporary password is hashed is not found", async () => {
		const { token } = await newAdmin();
		const user = await seedUser("user");
		const { status } = await whileHashing(
			() => DB.instance().delete(users).where(eq(users.id, user.id)).run(),
			() =>
				call(
					{
						method: "PUT",
						path: `/v1/admin/users/${user.id}/password`,
						body: { password: TEMPORARY_PASSWORD },
					},
					token,
				),
		);
		expect(status).toBe(404);
		expect(lastEntry(user.id, "user.password_set")).toBeUndefined();
	});

	test("a change is described from the account as it is, not as the request found it", async () => {
		const { token } = await newAdmin();
		const user = await seedUser("user");
		const suffix = randomUUID().slice(0, 8);

		const result = await requestWithSlowBody(
			`/v1/admin/users/${user.id}`,
			{ method: "PUT", token, body: { username: `final_${suffix}`, role: "user" } },
			() => {
				DB.instance()
					.update(users)
					.set({ username: `interim_${suffix}`, role: "admin" })
					.where(eq(users.id, user.id))
					.run();
			},
		);
		expect(result).toMatchObject({ bodyRead: true, status: 200 });
		expect(lastEntry(user.id, "user.update")?.details).toEqual({
			username: { from: `interim_${suffix}`, to: `final_${suffix}` },
			role: { from: "admin", to: "user" },
		});
	});
});

describe("Resetting a user's second factors", () => {
	const reset = async (userID: number, token: string) => call(twoFactorReset(userID), token);

	/** A user who signs in with a passkey only: no password, no provider. */
	async function passkeyOnly(overrides: Partial<DB.Models.User> = {}) {
		const user = await seedUser("user", overrides);
		await addPasskey(user, (await seedSession(user.id)).token, new SoftwarePasskey());
		DB.instance().update(users).set({ has_password: false }).where(eq(users.id, user.id)).run();
		return user;
	}

	test("keeps a passkey that is the last way in; a temporary password gets the user back", async () => {
		const { token } = await newAdmin();
		const user = await passkeyOnly();

		const refused = await reset(user.id, token);
		expect(refused.status).toBe(409);
		expect(refused.message).toContain("Set a temporary password first");
		expect(TwoFactor.isEnabled(user.id)).toBe(true);

		// What the answer advises, up to the user's sign-in.
		await makeAPIRequest(
			`/v1/admin/users/${user.id}/password`,
			{ method: "PUT", authToken: token, body: { password: TEMPORARY_PASSWORD } },
			200,
		);
		expect((await login({ ...user, password: TEMPORARY_PASSWORD })).status).toBe(202);
		expect((await reset(user.id, token)).status).toBe(200);
		expect(TwoFactor.isEnabled(user.id)).toBe(false);
		expect((await login({ ...user, password: TEMPORARY_PASSWORD })).status).toBe(200);
	});

	test("is never refused without a passkey, whatever the user signs in with", async () => {
		const { token } = await newAdmin();
		await withLocalLoginOff(async () => {
			const user = await seedUser("user");
			await enableTotp(user, (await seedSession(user.id)).token);
			expect((await reset(user.id, token)).status).toBe(200);
			expect(TwoFactor.isEnabled(user.id)).toBe(false);
		});
	});

	test("with password sign-in off, a password is no way in; a configured provider is", async () => {
		const { token } = await newAdmin();
		await withLocalLoginOff(async () => {
			const user = await passkeyOnly();
			DB.instance().update(users).set({ has_password: true }).where(eq(users.id, user.id)).run();

			// A provider that is no longer configured doesn't sign in either.
			linkProvider(user.id, "https://gone.example.com");
			const refused = await reset(user.id, token);
			expect(refused.status).toBe(409);
			expect(refused.message).toContain("Password sign-in is off");
			expect(TwoFactor.isEnabled(user.id)).toBe(true);

			linkProvider(user.id, configuredIssuer());
			expect((await reset(user.id, token)).status).toBe(200);
		});
	});

	test("so is a provider that links by email, for an address it may link by", async () => {
		const { token } = await newAdmin();
		const unproven = await passkeyOnly();
		const verified = await passkeyOnly({ email_verified_at: Date.now() });
		const typedByAdmin = await passkeyOnly({ email_set_by_admin: true });

		const others = OIDC.providers().filter((provider) => !provider.linkByEmail);
		const providers = spyOn(OIDC, "providers").mockReturnValue(others);
		try {
			expect((await reset(verified.id, token)).status).toBe(409);
		} finally {
			providers.mockRestore();
		}

		expect((await reset(unproven.id, token)).status).toBe(409);
		expect((await reset(verified.id, token)).status).toBe(200);
		expect((await reset(typedByAdmin.id, token)).status).toBe(200);
	});
});

describe("Addresses an admin typed", () => {
	test("are marked, so a provider may link by them", async () => {
		const { token } = await newAdmin();
		const created = await makeAPIRequest<AdminUsersModel.Create.Response>(
			"/v1/admin/users",
			{ method: "POST", authToken: token, body: newUserBody() },
			201,
		);
		expect(storedUser(created.id)?.email_set_by_admin).toBe(true);

		const user = await seedUser("user");
		await makeAPIRequest(
			`/v1/admin/users/${user.id}`,
			{ method: "PUT", authToken: token, body: { display_name: "Only The Name" } },
			200,
		);
		expect(storedUser(user.id)?.email_set_by_admin).toBe(false);

		await makeAPIRequest(
			`/v1/admin/users/${user.id}`,
			{
				method: "PUT",
				authToken: token,
				body: { email: `typed_${randomUUID().slice(0, 8)}@example.com` },
			},
			200,
		);
		expect(storedUser(user.id)?.email_set_by_admin).toBe(true);
	});
});

describe("Confirming the address of an account", () => {
	test("lets a provider link by it, without calling it verified", async () => {
		const { token } = await newAdmin();
		const user = await seedUser("user");
		expect(OIDC.canLinkByEmail(user)).toBe(false);

		expect((await call(confirmEmail(user.id, user.email.toUpperCase()), token)).status).toBe(200);
		const stored = storedUser(user.id);
		expect(stored).toMatchObject({ email_set_by_admin: true, email_verified_at: null });
		expect(OIDC.canLinkByEmail(stored as DB.Models.User)).toBe(true);
		expect(lastEntry(user.id, "user.email_confirm")?.details).toEqual({ email: user.email });
	});

	test("is refused for an address that is confirmed already", async () => {
		const { token } = await newAdmin();
		for (const overrides of [{ email_verified_at: Date.now() }, { email_set_by_admin: true }]) {
			const user = await seedUser("user", overrides);
			expect(await call(confirmEmail(user.id, user.email), token)).toEqual({
				status: 409,
				message: "The address is already confirmed",
			});
			expect(lastEntry(user.id, "user.email_confirm")).toBeUndefined();
		}
	});

	test("is refused when the user changed the address since the admin looked", async () => {
		const { token } = await newAdmin();
		const user = await seedUser("user");
		const changed = newAddress();
		const { method, path, body } = confirmEmail(user.id, user.email);
		const result = await requestWithSlowBody(
			path,
			{ method: method as "POST", token, body: body ?? {} },
			() => {
				DB.instance().update(users).set({ email: changed }).where(eq(users.id, user.id)).run();
			},
		);
		expect(result).toMatchObject({ bodyRead: true, status: 409 });
		expect(result.message).toContain("another email address now");
		expect(storedUser(user.id)).toMatchObject({ email: changed, email_set_by_admin: false });
	});
});

describe("Unlinking a user's provider", () => {
	/** A user without a password, and the id of their link to a configured provider. */
	async function providerOnly(overrides: Partial<DB.Models.User> = {}) {
		const user = await seedUser("user", { has_password: false, ...overrides });
		return { user, linkID: linkProvider(user.id, configuredIssuer()) };
	}

	test("ends the sessions, cancels a pending address, and leaves the API keys", async () => {
		const { token } = await newAdmin();
		const user = await seedUser("user");
		const kept = linkProvider(user.id, "https://gone.example.com");
		const removed = linkProvider(user.id, configuredIssuer());
		const session = (await seedSession(user.id)).token;
		const key = APIKeyHandler.createApiKey(user.id, "automation").token;
		DB.instance()
			.insert(DB.Tables.emailVerifications)
			.values({
				token_hash: randomUUID(),
				user_id: user.id,
				email: newAddress(),
				purpose: "change",
				expires_at: Date.now() + 600_000,
			})
			.run();

		const detail = await makeAPIRequest<AdminUsersModel.Detail.Response>(
			`/v1/admin/users/${user.id}`,
			{ authToken: token },
			200,
		);
		expect(detail.providers.map((provider) => provider.id)).toEqual([kept, removed]);

		expect((await call(unlink(user.id, removed), token)).status).toBe(200);
		expect(OIDC.links(user.id).map((link) => link.id)).toEqual([kept]);
		expect(await AuthHandler.getAuthContext(session)).toBeNull();
		expect(await AuthHandler.getAuthContext(key)).not.toBeNull();
		expect(
			DB.instance()
				.select()
				.from(DB.Tables.emailVerifications)
				.where(eq(DB.Tables.emailVerifications.user_id, user.id))
				.all(),
		).toHaveLength(0);
		expect(lastEntry(user.id, "user.oidc_unlink")?.details).toMatchObject({ sessions_ended: 1 });
	});

	test("finds only the user's own links", async () => {
		const { token } = await newAdmin();
		const user = await seedUser("user");
		const { user: other, linkID } = await providerOnly();
		expect(await call(unlink(user.id, linkID), token)).toEqual({
			status: 404,
			message: "Link not found",
		});
		expect(OIDC.links(other.id)).toHaveLength(1);
	});

	test("keeps the last way in; a temporary password gives another", async () => {
		const { token } = await newAdmin();
		const { user, linkID } = await providerOnly();
		const session = (await seedSession(user.id)).token;

		const refused = await call(unlink(user.id, linkID), token);
		expect(refused.status).toBe(409);
		expect(refused.message).toContain("Set a temporary password first");
		expect(OIDC.links(user.id)).toHaveLength(1);
		expect(await AuthHandler.getAuthContext(session)).not.toBeNull();

		await makeAPIRequest(
			`/v1/admin/users/${user.id}/password`,
			{ method: "PUT", authToken: token, body: { password: TEMPORARY_PASSWORD } },
			200,
		);
		expect((await call(unlink(user.id, linkID), token)).status).toBe(200);
	});

	test("with password sign-in off, a confirmed address a provider links by is a way in", async () => {
		const { token } = await newAdmin();
		await withLocalLoginOff(async () => {
			const { user, linkID } = await providerOnly({ has_password: true });
			const refused = await call(unlink(user.id, linkID), token);
			expect(refused.status).toBe(409);
			expect(refused.message).toContain("Password sign-in is off");

			// What the answer advises.
			expect((await call(confirmEmail(user.id, user.email), token)).status).toBe(200);
			expect((await call(unlink(user.id, linkID), token)).status).toBe(200);
		});
	});

	test("but not for an account with a second factor, which no provider links", async () => {
		const { token } = await newAdmin();
		const user = await seedUser("user", { email_verified_at: Date.now() });
		await enableTotp(user, (await seedSession(user.id)).token);
		DB.instance().update(users).set({ has_password: false }).where(eq(users.id, user.id)).run();
		const linkID = linkProvider(user.id, configuredIssuer());
		expect((await call(unlink(user.id, linkID), token)).status).toBe(409);
		expect(OIDC.links(user.id)).toHaveLength(1);
	});

	test("removes a link to a provider that is no longer configured", async () => {
		const { token } = await newAdmin();
		const { user } = await providerOnly();
		const gone = linkProvider(user.id, "https://gone.example.com");
		expect((await call(unlink(user.id, gone), token)).status).toBe(200);
	});
});
