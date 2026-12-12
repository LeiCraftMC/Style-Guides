import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { type CapturedEmail, EmailService } from "../server/lib/api/utils/email";
import { OIDC } from "../server/lib/api/utils/oidc";
import type { OIDCModels } from "../server/lib/api/utils/shared-models/oidc";
import type { AuthModel } from "../server/lib/api/versions/v1/routes/auth/model";
import { DB } from "../server/lib/db";
import { ConfigHandler } from "../server/lib/utils/config";
import { makeAPIRequest } from "./helpers/api";
import { createMemoryTransport } from "./helpers/memory-transport";
import { MockOIDCProvider } from "./helpers/oidc-provider";
import { type SeededUser, seedSession, seedUser } from "./helpers/seed";

const emails: CapturedEmail[] = [];
const idp = new MockOIDCProvider();
const config = () =>
	ConfigHandler.getConfig() as NonNullable<ReturnType<typeof ConfigHandler.getConfig>>;

let admin: SeededUser;
let adminToken: string;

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
			{
				method: "POST",
				body: {
					username: "local_off_signup",
					display_name: "Someone",
					email: "local.off@example.com",
					password: "my own long passphrase",
				},
			},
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
	});

	test("providers still sign in, and a password no longer counts as a way to", async () => {
		const user = await seedUser();
		const subject = `local-off-${Date.now()}`;
		const link = OIDC.createLink(user.id, {
			issuer: "http://127.0.0.1:12540/basic",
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
		await makeAPIRequest(
			`/v1/account/oidc/${link.id}/remove`,
			{ method: "POST", authToken: session.token, body: { current_password: user.password } },
			409,
		);
	});
});
