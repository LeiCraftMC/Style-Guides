import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { type CapturedEmail, EmailService } from "../server/lib/api/utils/email";
import { OIDC } from "../server/lib/api/utils/oidc";
import type { OIDCModels } from "../server/lib/api/utils/shared-models/oidc";
import {
	CURRENT_PASSWORD_MAX_FAILURES,
	RECENT_SIGN_IN_MS,
} from "../server/lib/api/versions/v1/routes/account/currentPassword";
import type { AccountModel } from "../server/lib/api/versions/v1/routes/account/model";
import type { AuthModel } from "../server/lib/api/versions/v1/routes/auth/model";
import { DB } from "../server/lib/db";
import { ConfigHandler } from "../server/lib/utils/config";
import { makeAPIRequest } from "./helpers/api";
import { createMemoryTransport } from "./helpers/memory-transport";
import { MockOIDCProvider } from "./helpers/oidc-provider";
import { post, sessionID } from "./helpers/second-factor";
import { type SeededUser, seedSession, seedUser } from "./helpers/seed";

const emails: CapturedEmail[] = [];
const idp = new MockOIDCProvider();
const config = () =>
	ConfigHandler.getConfig() as NonNullable<ReturnType<typeof ConfigHandler.getConfig>>;

let admin: SeededUser;
let adminToken: string;

/** Make the session's sign-in, and a second factor it proved, older than a confirmation accepts. */
function ageSession(token: string, secondFactorAt: number | null = null) {
	DB.instance()
		.update(DB.Tables.sessions)
		.set({
			created_at: Date.now() - RECENT_SIGN_IN_MS - 1000,
			second_factor_at: secondFactorAt,
		})
		.where(eq(DB.Tables.sessions.id, sessionID(token)))
		.run();
}

beforeAll(async () => {
	EmailService.init(createMemoryTransport(emails));
	idp.start();
	admin = await seedUser("admin");
	adminToken = (await seedSession(admin.id)).token;
	config().AUTH_LOCAL_LOGIN = false;
});

afterAll(async () => {
	config().AUTH_LOCAL_LOGIN = true;
	config().AUTH_REGISTRATION = "closed";
	await EmailService.reset();
	await idp.stop();
});

describe("Password sign-in turned off (AUTH_LOCAL_LOGIN=false)", () => {
	test("a password signs nobody in", async () => {
		const user = await seedUser();
		await makeAPIRequest(
			"/v1/auth/login",
			{ method: "POST", body: { username: user.username, password: user.password } },
			403,
		);
	});

	test("the login page learns it, and sign-ups are closed", async () => {
		config().AUTH_REGISTRATION = "open";
		const off = await makeAPIRequest<AuthModel.Methods.Response>("/v1/auth/methods", {}, 200);
		expect(off.local_login).toBe(false);
		expect(off.registration).toBe("closed");
		await makeAPIRequest(
			"/v1/auth/signup",
			{ method: "POST", body: { email: "local.off@example.com" } },
			403,
		);

		config().AUTH_LOCAL_LOGIN = true;
		try {
			const on = await makeAPIRequest<AuthModel.Methods.Response>("/v1/auth/methods", {}, 200);
			expect(on.local_login).toBe(true);
			expect(on.registration).toBe("open");
		} finally {
			config().AUTH_LOCAL_LOGIN = false;
			config().AUTH_REGISTRATION = "closed";
		}
	});

	test("no password resets, invitations or password links", async () => {
		const user = await seedUser();
		await makeAPIRequest(
			"/v1/auth/reset-password/request",
			{ method: "POST", body: { email: user.email } },
			403,
		);
		await makeAPIRequest(
			"/v1/auth/reset-password",
			{
				method: "POST",
				body: { reset_token: "x".repeat(128), new_password: "a long new passphrase" },
			},
			403,
		);
		await makeAPIRequest(
			"/v1/auth/invitations/inspect",
			{ method: "POST", body: { token: "x".repeat(64) } },
			403,
		);
		await makeAPIRequest(
			"/v1/admin/invitations",
			{
				method: "POST",
				authToken: adminToken,
				body: { email: "invited.off@example.com", role: "user", valid_for_days: 7 },
			},
			403,
		);
		await makeAPIRequest(
			`/v1/admin/users/${user.id}/password-link`,
			{ method: "POST", authToken: adminToken },
			403,
		);
		await makeAPIRequest(
			`/v1/admin/users/${user.id}/password`,
			{ method: "PUT", authToken: adminToken, body: { password: "a long temporary passphrase" } },
			403,
		);
		expect(emails.filter((email) => email.to === user.email)).toHaveLength(0);
	});

	test("a sign-up from before can't be approved: its account couldn't sign in", async () => {
		const email = `waiting.${randomUUID().slice(0, 8)}@example.com`;
		const signup = DB.instance()
			.insert(DB.Tables.signups)
			.values({
				username: `waiting_${randomUUID().slice(0, 8)}`,
				display_name: "Waiting",
				email,
				password_hash: "unusable",
				expires_at: Date.now() + 60_000,
			})
			.returning()
			.get();
		const decide = (decision: string, expectedCode: number) =>
			makeAPIRequest(
				`/v1/admin/signups/${signup.id}/${decision}`,
				{ method: "POST", authToken: adminToken },
				expectedCode,
			);
		await decide("approve", 403);
		expect(emails.filter((mail) => mail.to === email)).toHaveLength(0);
		await decide("reject", 200);
	});

	test("admins create users without a password, for a provider to link", async () => {
		await makeAPIRequest(
			"/v1/admin/users",
			{
				method: "POST",
				authToken: adminToken,
				body: {
					username: "with_password_off",
					display_name: "Someone",
					email: "with.password.off@example.com",
					role: "user",
					password: "a long temporary passphrase",
				},
			},
			400,
		);

		const created = await makeAPIRequest<{ id: number; password_link: unknown }>(
			"/v1/admin/users",
			{
				method: "POST",
				authToken: adminToken,
				body: {
					username: "without_password_off",
					display_name: "Someone",
					email: "without.password.off@example.com",
					role: "user",
				},
			},
			201,
		);
		expect(created.password_link).toBeNull();
		const user = DB.instance()
			.select()
			.from(DB.Tables.users)
			.where(eq(DB.Tables.users.id, created.id))
			.get();
		expect(user?.has_password).toBe(false);
		expect(
			DB.instance()
				.select()
				.from(DB.Tables.passwordResets)
				.where(eq(DB.Tables.passwordResets.user_id, created.id))
				.all(),
		).toHaveLength(0);
		const entry = DB.instance()
			.select()
			.from(DB.Tables.auditLog)
			.where(
				and(
					eq(DB.Tables.auditLog.action, "user.create"),
					eq(DB.Tables.auditLog.target_id, String(created.id)),
				),
			)
			.get();
		expect(entry?.details).toEqual({ role: "user", password: "none" });

		// An admin entered the address, so a provider that links by email links this account.
		const started = await makeAPIRequest<OIDCModels.Start>(
			"/v1/auth/oidc/sync/start",
			{ method: "POST" },
			200,
		);
		const session = await makeAPIRequest<AuthModel.Login.Response>(
			"/v1/auth/oidc/sync/callback",
			{
				method: "POST",
				body: {
					query: idp.authorize(started.authorization_url, {
						sub: `admin-created-${Date.now()}`,
						claims: { email: "without.password.off@example.com", email_verified: true },
					}),
					binding: started.binding,
				},
			},
			200,
		);
		expect(session.user_id).toBe(created.id);
	});

	test("nothing asks for an old password: a recent sign-in confirms", async () => {
		const user = await seedUser();
		const { token } = await seedSession(user.id);
		const account = await makeAPIRequest<AccountModel.GetInfo.Response>(
			"/v1/account",
			{ authToken: token },
			200,
		);
		expect(account).toMatchObject({ has_password: true, asks_current_password: false });

		const rename = (body: Record<string, unknown>, expectedCode: number) =>
			makeAPIRequest(
				"/v1/account",
				{
					method: "PUT",
					authToken: token,
					body: { username: `renamed_${randomUUID().slice(0, 8)}`, ...body },
				},
				expectedCode,
			);
		await rename({}, 200);
		// One sent anyway isn't checked, so it isn't a guess either.
		for (let attempt = 0; attempt <= CURRENT_PASSWORD_MAX_FAILURES; attempt++) {
			await rename({ current_password: "no longer known" }, 200);
		}
		await makeAPIRequest("/v1/account/2fa/totp", { method: "POST", authToken: token, body: {} }, 200);

		// Not even the right password stands in for a recent sign-in; a second factor does.
		ageSession(token);
		await rename({ current_password: user.password }, 403);
		// The frontend offers to sign out and in again for one of these texts only: without a passkey
		// or a provider, that would lock the user out.
		const refusal = async () => {
			const res = await post("/v1/account/delete", {}, { token });
			return ((await res.json()) as { message: string }).message;
		};
		expect(await refusal()).toContain("Ask an administrator");
		const provider = OIDC.find("basic");
		if (!provider) throw new Error("No provider basic");
		const link = OIDC.createLink(user.id, provider, {
			issuer: provider.issuer,
			subject: randomUUID(),
			email: null,
			emailVerified: false,
			preferredUsername: null,
			name: null,
			claims: {},
		});
		expect(await refusal()).toBe("Sign in again to confirm it's you");
		DB.instance().delete(DB.Tables.oidcLinks).where(eq(DB.Tables.oidcLinks.id, link.id)).run();
		await makeAPIRequest(
			"/v1/account/delete",
			{ method: "POST", authToken: token, body: { current_password: user.password } },
			403,
		);
		ageSession(token, Date.now());
		await rename({}, 200);
		await makeAPIRequest("/v1/account/delete", { method: "POST", authToken: token, body: {} }, 200);
		expect(
			DB.instance().select().from(DB.Tables.users).where(eq(DB.Tables.users.id, user.id)).get(),
		).toBeUndefined();
	});

	test("providers still sign in, and a password no longer counts as a way to", async () => {
		const user = await seedUser();
		const subject = `local-off-${Date.now()}`;
		const provider = OIDC.find("basic");
		if (!provider) throw new Error("No provider basic");
		const link = OIDC.createLink(user.id, provider, {
			issuer: provider.issuer,
			subject,
			email: null,
			emailVerified: false,
			preferredUsername: null,
			name: null,
			claims: {},
		});

		const started = await makeAPIRequest<OIDCModels.Start>(
			"/v1/auth/oidc/basic/start",
			{ method: "POST" },
			200,
		);
		const session = await makeAPIRequest<AuthModel.Login.Response>(
			"/v1/auth/oidc/basic/callback",
			{
				method: "POST",
				body: {
					query: idp.authorize(started.authorization_url, { sub: subject }),
					binding: started.binding,
				},
			},
			200,
		);
		expect(session.user_id).toBe(user.id);

		// The link is how this account signs in now; its password doesn't.
		expect(OIDC.canSignInWithout(user, { linkID: link.id })).toBe(false);
		const removal = await post(
			`/v1/account/oidc/${link.id}/remove`,
			{ current_password: user.password },
			{ token: session.token },
		);
		expect(removal.status).toBe(409);
		expect(((await removal.json()) as { message: string }).message).toBe(
			"This is how you sign in. Add a passkey or link another provider first.",
		);
	});
});
