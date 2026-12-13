import { describe, expect, test } from "bun:test";
import { randomUUID } from "crypto";
import { eq } from "drizzle-orm";
import { API } from "../server/lib/api";
import { AuthUtils } from "../server/lib/api/utils/authHandler";
import { Passkeys } from "../server/lib/api/utils/passkeys";
import { TwoFactor } from "../server/lib/api/utils/twoFactor";
import type { AccountPasskeysModel } from "../server/lib/api/versions/v1/routes/account/passkeys/model";
import type { TwoFactorModel } from "../server/lib/api/versions/v1/routes/account/two-factor/model";
import type { AuthModel } from "../server/lib/api/versions/v1/routes/auth/model";
import { hashResetToken } from "../server/lib/api/versions/v1/routes/auth/reset-password";
import type { ResetPasswordModel } from "../server/lib/api/versions/v1/routes/auth/reset-password/model";
import { DB } from "../server/lib/db";
import { ConfigHandler } from "../server/lib/utils/config";
import { makeAPIRequest } from "./helpers/api";
import { SoftwarePasskey } from "./helpers/passkey";
import { type SeededUser, seedSession, seedUser } from "./helpers/seed";

const config = () =>
	ConfigHandler.getConfig() as NonNullable<ReturnType<typeof ConfigHandler.getConfig>>;

type Options = { challenge: string; user: { id: string }; allowCredentials?: { id: string }[] };

/** Add a passkey to the account of `token`; returns the API's answer. */
async function addPasskey(
	user: SeededUser,
	token: string,
	passkey: SoftwarePasskey,
	name = "Laptop",
) {
	const options = await makeAPIRequest<Options>(
		"/v1/account/passkeys/options",
		{ method: "POST", authToken: token, body: { current_password: user.password } },
		200,
	);
	return makeAPIRequest<AccountPasskeysModel.Create.Response>(
		"/v1/account/passkeys",
		{ method: "POST", authToken: token, body: { response: passkey.register(options), name } },
		200,
	);
}

async function signInOptions() {
	return makeAPIRequest<Options>("/v1/auth/passkey/options", { method: "POST" }, 200);
}

function signInWithPasskey(response: unknown, expectedCode: number) {
	return makeAPIRequest<AuthModel.Login.Response>(
		"/v1/auth/passkey",
		{ method: "POST", body: { response } },
		expectedCode,
	);
}

async function login(user: SeededUser) {
	const res = await API.getApp().request("/v1/auth/login", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ username: user.username, password: user.password }),
	});
	return { status: res.status, body: (await res.json()) as { data: any } };
}

describe("Passkeys", () => {
	test("adding one takes the password; the first is a second factor with recovery codes", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);
		const { token: otherToken } = await seedSession(user.id);
		const passkey = new SoftwarePasskey();

		await makeAPIRequest(
			"/v1/account/passkeys/options",
			{ method: "POST", authToken: token, body: { current_password: "not the password" } },
			400,
		);
		const added = await addPasskey(user, token, passkey);
		expect(added.passkey).toMatchObject({ id: passkey.id, name: "Laptop", backed_up: true });
		expect(added.recovery_codes).toHaveLength(TwoFactor.RECOVERY_CODE_COUNT);

		// The other session signed in without it.
		await makeAPIRequest("/v1/account", { authToken: otherToken }, 401);
		const list = await makeAPIRequest<AccountPasskeysModel.GetAll.Response>(
			"/v1/account/passkeys",
			{ authToken: token },
			200,
		);
		expect(list.map((entry) => entry.id)).toEqual([passkey.id]);

		// The same authenticator can't be added twice.
		const again = await makeAPIRequest<Options>(
			"/v1/account/passkeys/options",
			{ method: "POST", authToken: token, body: { current_password: user.password } },
			200,
		);
		await makeAPIRequest(
			"/v1/account/passkeys",
			{ method: "POST", authToken: token, body: { response: passkey.register(again) } },
			409,
		);
	});

	test("a passkey signs in on its own, once per challenge", async () => {
		const user = await seedUser("user");
		const passkey = new SoftwarePasskey();
		await addPasskey(user, (await seedSession(user.id)).token, passkey);

		const response = passkey.authenticate(await signInOptions());
		const session = await signInWithPasskey(response, 200);
		expect(session.user_id).toBe(user.id);
		await makeAPIRequest("/v1/account", { authToken: session.token }, 200);

		// It counts as the second factor too.
		const sessionID = AuthUtils.getTokenParts(session.token)?.id ?? "";
		const row = DB.instance()
			.select()
			.from(DB.Tables.sessions)
			.where(eq(DB.Tables.sessions.id, sessionID))
			.get();
		expect(row?.second_factor_at).toBeNumber();

		await signInWithPasskey(response, 401);
	});

	test("without user verification, or from another site, a passkey doesn't count", async () => {
		const user = await seedUser("user");
		const passkey = new SoftwarePasskey();
		await addPasskey(user, (await seedSession(user.id)).token, passkey);

		await signInWithPasskey(
			passkey.authenticate(await signInOptions(), { userVerified: false }),
			401,
		);

		const phished = new SoftwarePasskey("https://evil.example", "evil.example");
		await signInWithPasskey(phished.authenticate(await signInOptions()), 401);
	});

	test("after a password, a passkey can be the second factor", async () => {
		const user = await seedUser("user");
		const passkey = new SoftwarePasskey();
		await addPasskey(user, (await seedSession(user.id)).token, passkey);

		const { status, body } = await login(user);
		expect(status).toBe(202);
		const pending = (body.data as AuthModel.SecondFactor.Pending).second_factor;
		expect(pending.methods).toEqual(["passkey", "recovery_code"]);

		const options = await makeAPIRequest<Options>(
			"/v1/auth/login/second-factor/passkey/options",
			{ method: "POST", body: { token: pending.token } },
			200,
		);
		expect(options.allowCredentials?.map((credential) => credential.id)).toEqual([passkey.id]);

		// An answer counts only for what it was asked for.
		await signInWithPasskey(passkey.authenticate(options), 401);
		const fresh = await makeAPIRequest<Options>(
			"/v1/auth/login/second-factor/passkey/options",
			{ method: "POST", body: { token: pending.token } },
			200,
		);
		const session = await makeAPIRequest<AuthModel.Login.Response>(
			"/v1/auth/login/second-factor/passkey",
			{ method: "POST", body: { token: pending.token, response: passkey.authenticate(fresh) } },
			200,
		);
		expect(session.user_id).toBe(user.id);
	});

	test("another user's passkey is no second factor", async () => {
		const user = await seedUser("user");
		await addPasskey(user, (await seedSession(user.id)).token, new SoftwarePasskey());
		const other = await seedUser("user");
		const otherPasskey = new SoftwarePasskey();
		await addPasskey(other, (await seedSession(other.id)).token, otherPasskey);

		const pending = (await login(user)).body.data
			.second_factor as AuthModel.SecondFactor.Pending["second_factor"];
		const options = await makeAPIRequest<Options>(
			"/v1/auth/login/second-factor/passkey/options",
			{ method: "POST", body: { token: pending.token } },
			200,
		);
		await makeAPIRequest(
			"/v1/auth/login/second-factor/passkey",
			{ method: "POST", body: { token: pending.token, response: otherPasskey.authenticate(options) } },
			401,
		);
	});

	test("a passkey confirms sensitive actions", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);
		const passkey = new SoftwarePasskey();
		await addPasskey(user, token, passkey);
		DB.instance()
			.update(DB.Tables.sessions)
			.set({ second_factor_at: Date.now() - TwoFactor.CONFIRMATION_TTL_MS - 1000 })
			.where(eq(DB.Tables.sessions.id, AuthUtils.getTokenParts(token)?.id ?? ""))
			.run();

		await makeAPIRequest(
			"/v1/account/apikeys",
			{ method: "POST", authToken: token, body: { description: "script", expires_at: "7d" } },
			403,
		);
		const options = await makeAPIRequest<Options>(
			"/v1/account/2fa/confirm/passkey/options",
			{ method: "POST", authToken: token },
			200,
		);
		const confirmed = await makeAPIRequest<TwoFactorModel.Confirm.Response>(
			"/v1/account/2fa/confirm/passkey",
			{ method: "POST", authToken: token, body: { response: passkey.authenticate(options) } },
			200,
		);
		expect(confirmed.confirmed_until).toBeGreaterThan(Date.now());
		await makeAPIRequest(
			"/v1/account/apikeys",
			{ method: "POST", authToken: token, body: { description: "script", expires_at: "7d" } },
			200,
		);
	});

	test("renaming and removing; the last second factor takes the recovery codes with it", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);
		const passkey = new SoftwarePasskey();
		await addPasskey(user, token, passkey);

		await makeAPIRequest(
			`/v1/account/passkeys/${passkey.id}`,
			{ method: "PATCH", authToken: token, body: { name: "Phone" } },
			200,
		);
		const stranger = await seedUser("user");
		await makeAPIRequest(
			`/v1/account/passkeys/${passkey.id}`,
			{ method: "PATCH", authToken: (await seedSession(stranger.id)).token, body: { name: "Mine" } },
			404,
		);

		await makeAPIRequest(
			`/v1/account/passkeys/${passkey.id}/remove`,
			{ method: "POST", authToken: token, body: { current_password: user.password } },
			200,
		);
		expect(Passkeys.count(user.id)).toBe(0);
		expect(TwoFactor.recoveryCodesLeft(user.id)).toBe(0);
		expect((await login(user)).status).toBe(200);
	});

	test("a required second factor stays, and an admin's reset removes passkeys", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);
		const passkey = new SoftwarePasskey();
		await addPasskey(user, token, passkey);

		config().AUTH_REQUIRE_2FA = "all";
		try {
			await makeAPIRequest(
				`/v1/account/passkeys/${passkey.id}/remove`,
				{ method: "POST", authToken: token, body: { current_password: user.password } },
				409,
			);
		} finally {
			config().AUTH_REQUIRE_2FA = "none";
		}

		const admin = await seedUser("admin");
		await makeAPIRequest(
			`/v1/admin/users/${user.id}/2fa/reset`,
			{ method: "POST", authToken: (await seedSession(admin.id)).token },
			200,
		);
		expect(Passkeys.count(user.id)).toBe(0);
		await signInWithPasskey(passkey.authenticate(await signInOptions()), 401);
	});

	test("a passkey answers a reset link's second factor", async () => {
		const user = await seedUser("user");
		const passkey = new SoftwarePasskey();
		await addPasskey(user, (await seedSession(user.id)).token, passkey);
		const link = `reset_${randomUUID().replace(/-/g, "")}`;
		DB.instance()
			.insert(DB.Tables.passwordResets)
			.values({ token: hashResetToken(link), user_id: user.id, expires_at: Date.now() + 600_000 })
			.run();
		const body = { reset_token: link, new_password: "a brand new long passphrase" };

		const asked = await makeAPIRequest<ResetPasswordModel.Reset.SecondFactorRequired>(
			"/v1/auth/reset-password",
			{ method: "POST", body },
			202,
		);
		expect(asked.second_factor.methods).toEqual(["passkey", "recovery_code"]);

		await makeAPIRequest(
			"/v1/auth/reset-password/second-factor/passkey/options",
			{ method: "POST", body: { reset_token: "not a link" } },
			400,
		);
		const options = await makeAPIRequest<Options>(
			"/v1/auth/reset-password/second-factor/passkey/options",
			{ method: "POST", body: { reset_token: link } },
			200,
		);
		expect(options.allowCredentials?.map((credential) => credential.id)).toEqual([passkey.id]);

		// An answer counts only for what it was asked for.
		await makeAPIRequest(
			"/v1/auth/reset-password",
			{
				method: "POST",
				body: {
					...body,
					second_factor: { method: "passkey", response: passkey.authenticate(await signInOptions()) },
				},
			},
			401,
		);
		await makeAPIRequest(
			"/v1/auth/reset-password",
			{
				method: "POST",
				body: {
					...body,
					second_factor: { method: "passkey", response: passkey.authenticate(options) },
				},
			},
			200,
		);
		expect((await login({ ...user, password: body.new_password })).status).toBe(202);
	});

	test("a disabled account can't sign in with its passkey", async () => {
		const user = await seedUser("user");
		const passkey = new SoftwarePasskey();
		await addPasskey(user, (await seedSession(user.id)).token, passkey);
		DB.instance()
			.update(DB.Tables.users)
			.set({ disabled_at: Date.now() })
			.where(eq(DB.Tables.users.id, user.id))
			.run();

		await signInWithPasskey(passkey.authenticate(await signInOptions()), 403);
	});
});
