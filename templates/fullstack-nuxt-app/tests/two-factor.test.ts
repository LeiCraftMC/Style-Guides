import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { AuthHandler } from "../server/lib/api/utils/authHandler";
import { type CapturedEmail, EmailService } from "../server/lib/api/utils/email";
import { Passkeys } from "../server/lib/api/utils/passkeys";
import { TwoFactor } from "../server/lib/api/utils/twoFactor";
import type { AccountAPIKeysModel } from "../server/lib/api/versions/v1/routes/account/apikeys/model";
import type { TwoFactorModel } from "../server/lib/api/versions/v1/routes/account/two-factor/model";
import type { AuthModel } from "../server/lib/api/versions/v1/routes/auth/model";
import type { ResetPasswordModel } from "../server/lib/api/versions/v1/routes/auth/reset-password/model";
import { DB } from "../server/lib/db";
import { ConfigHandler } from "../server/lib/utils/config";
import { makeAPIRequest } from "./helpers/api";
import { createMemoryTransport } from "./helpers/memory-transport";
import { SoftwarePasskey } from "./helpers/passkey";
import {
	addPasskey,
	enableTotp,
	endSession,
	login,
	makeConfirmationStale,
	newClientIP,
	type PasskeyOptions,
	post,
	resetLink,
	sessionID,
	startSignIn,
	totpCode,
	wrongTotpCode,
} from "./helpers/second-factor";
import { seedSession, seedUser } from "./helpers/seed";

const emails: CapturedEmail[] = [];
const config = () =>
	ConfigHandler.getConfig() as NonNullable<ReturnType<typeof ConfigHandler.getConfig>>;

beforeAll(() => {
	EmailService.init(createMemoryTransport(emails));
});

afterAll(async () => {
	await EmailService.reset();
});

function secondStep(
	token: string,
	method: "totp" | "recovery_code",
	code: string,
	expectedCode: number,
) {
	return makeAPIRequest<AuthModel.Login.Response>(
		"/v1/auth/login/second-factor",
		{ method: "POST", body: { token, method, code } },
		expectedCode,
	);
}

function resetPassword(body: ResetPasswordModel.Reset.Body, expectedCode: number) {
	return makeAPIRequest<ResetPasswordModel.Reset.SecondFactorRequired>(
		"/v1/auth/reset-password",
		{ method: "POST", body },
		expectedCode,
	);
}

function status(token: string) {
	return makeAPIRequest<TwoFactorModel.Status.Response>(
		"/v1/account/2fa",
		{ authToken: token },
		200,
	);
}

function startTotpSetup(password: string, token: string, expectedCode = 200) {
	return makeAPIRequest<TwoFactorModel.TotpSetup.Response>(
		"/v1/account/2fa/totp",
		{ method: "POST", authToken: token, body: { current_password: password } },
		expectedCode,
	);
}

function confirmTotpSetup(code: string, token: string, expectedCode: number) {
	return makeAPIRequest<TwoFactorModel.TotpConfirm.Response>(
		"/v1/account/2fa/totp/confirm",
		{ method: "POST", authToken: token, body: { code } },
		expectedCode,
	);
}

describe("Two-factor authentication", () => {
	test("setting up an authenticator app takes the password and a right code", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);
		const { token: otherToken } = await seedSession(user.id);

		await startTotpSetup("not the password", token, 400);
		const setup = await startTotpSetup(user.password, token);
		expect(setup.uri).toStartWith("otpauth://totp/");

		// Stored encrypted, bound to the user.
		const row = DB.instance()
			.select()
			.from(DB.Tables.totpAuthenticators)
			.where(eq(DB.Tables.totpAuthenticators.user_id, user.id))
			.get();
		expect(row?.secret).not.toContain(setup.secret);
		expect(TwoFactor.decryptSecret(user.id, row?.secret ?? "")).toBe(setup.secret);
		expect(TwoFactor.decryptSecret(user.id + 1, row?.secret ?? "")).toBeNull();

		await confirmTotpSetup(wrongTotpCode(setup.secret), token, 400);
		const confirmed = await confirmTotpSetup(totpCode(setup.secret), token, 200);
		expect(confirmed.recovery_codes).toHaveLength(TwoFactor.RECOVERY_CODE_COUNT);
		for (const code of confirmed.recovery_codes ?? []) {
			expect(code).toMatch(/^[a-z2-7]{4}(-[a-z2-7]{4}){3}$/);
		}

		// The other session signed in without it; this one just proved it, under a new token.
		await makeAPIRequest("/v1/account", { authToken: otherToken }, 401);
		const newToken = confirmed.session_token ?? "";
		expect(await status(newToken)).toMatchObject({
			enabled: true,
			totp: { available: true, enabled: true },
			recovery_codes_left: TwoFactor.RECOVERY_CODE_COUNT,
		});
		expect((await status(newToken)).confirmed_until).toBeGreaterThan(Date.now());
	});

	test("the first second factor gives the session a new token; the old one stops working", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);
		const apiKey = await makeAPIRequest<AccountAPIKeysModel.Create.Response>(
			"/v1/account/apikeys",
			{ method: "POST", authToken: token, body: { description: "script", expires_at: "7d" } },
			200,
		);
		const before = DB.instance()
			.select()
			.from(DB.Tables.sessions)
			.where(eq(DB.Tables.sessions.id, sessionID(token)))
			.get();

		const setup = await startTotpSetup(user.password, token);
		const res = await post(
			"/v1/account/2fa/totp/confirm",
			{ code: totpCode(setup.secret) },
			{ token },
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			message: string;
			data: TwoFactorModel.TotpConfirm.Response;
		};
		const newToken = body.data.session_token;
		if (!newToken) throw new Error("No new session token");
		expect(newToken).not.toBe(token);

		await makeAPIRequest("/v1/account", { authToken: token }, 401);
		await makeAPIRequest("/v1/account", { authToken: newToken }, 200);
		// API keys keep working, and the answer says to look at them.
		expect(body.message).toContain("API keys");
		const keyContext = await AuthHandler.getAuthContext(apiKey.token);
		expect(keyContext !== null && (await AuthHandler.isValidAuthContext(keyContext))).toBe(true);

		// The same session under another token: when it started, and the second factor it proved.
		const after = DB.instance()
			.select()
			.from(DB.Tables.sessions)
			.where(eq(DB.Tables.sessions.id, sessionID(newToken)))
			.get();
		expect(after?.created_at).toBe(before?.created_at ?? -1);
		expect(after?.second_factor_at).toBeNumber();
		await makeAPIRequest(
			"/v1/account/2fa/recovery-codes",
			{ method: "POST", authToken: newToken, body: { current_password: user.password } },
			200,
		);
	});

	test("signing in takes the second factor, and each code works once", async () => {
		const user = await seedUser("user");
		const { secret } = await enableTotp(user, (await seedSession(user.id)).token);

		const pending = await startSignIn(user);
		expect(pending.methods).toEqual(["totp", "recovery_code"]);
		await secondStep(pending.token, "totp", wrongTotpCode(secret), 401);

		const session = await secondStep(pending.token, "totp", totpCode(secret, 1), 200);
		await makeAPIRequest("/v1/account", { authToken: session.token }, 200);
		// The sign-in is used up, and so is the code.
		await secondStep(pending.token, "totp", totpCode(secret, 1), 400);
		await secondStep((await startSignIn(user)).token, "totp", totpCode(secret, 1), 401);
	});

	test("a recovery code signs in once", async () => {
		const user = await seedUser("user");
		const { recoveryCodes } = await enableTotp(user, (await seedSession(user.id)).token);
		const [code] = recoveryCodes;
		if (!code) throw new Error("No recovery code");

		const session = await secondStep(
			(await startSignIn(user)).token,
			"recovery_code",
			code.toUpperCase(),
			200,
		);
		await secondStep((await startSignIn(user)).token, "recovery_code", code, 401);
		expect((await status(session.token)).recovery_codes_left).toBe(TwoFactor.RECOVERY_CODE_COUNT - 1);
	});

	test("wrong codes end the sign-in, and the owner hears of them", async () => {
		const user = await seedUser("user");
		const { secret } = await enableTotp(user, (await seedSession(user.id)).token);
		const wrong = wrongTotpCode(secret);

		const pending = await startSignIn(user);
		for (let i = 0; i < TwoFactor.SIGN_IN_MAX_ATTEMPTS; i++) {
			await secondStep(pending.token, "totp", wrong, 401);
		}
		await secondStep(pending.token, "totp", totpCode(secret, 1), 400);

		// The account's limit is reached: someone got past its password.
		for (let attempt = 0; attempt < 50; attempt++) {
			if (emails.some((email) => email.to === user.email)) break;
			await Bun.sleep(10);
		}
		const mail = emails.find(
			(email) => email.to === user.email && email.subject.includes("guessing your second factor"),
		);
		expect(mail).toBeDefined();
		await secondStep((await startSignIn(user)).token, "totp", totpCode(secret, 1), 429);
	});

	test("sensitive actions need the second factor confirmed recently", async () => {
		const user = await seedUser("user");
		const { secret, recoveryCodes, token } = await enableTotp(
			user,
			(await seedSession(user.id)).token,
		);
		makeConfirmationStale(token);

		await makeAPIRequest(
			"/v1/account/apikeys",
			{ method: "POST", authToken: token, body: { description: "script", expires_at: "7d" } },
			403,
		);
		await makeAPIRequest(
			"/v1/account/2fa/recovery-codes",
			{ method: "POST", authToken: token, body: { current_password: user.password } },
			403,
		);
		await makeAPIRequest(
			"/v1/account/delete",
			{ method: "POST", authToken: token, body: { current_password: user.password } },
			403,
		);

		const confirmed = await makeAPIRequest<TwoFactorModel.Confirm.Response>(
			"/v1/account/2fa/confirm",
			{ method: "POST", authToken: token, body: { method: "totp", code: totpCode(secret, 1) } },
			200,
		);
		expect(confirmed.confirmed_until).toBeGreaterThan(Date.now());

		const renewed = await makeAPIRequest<TwoFactorModel.RecoveryCodes.Response>(
			"/v1/account/2fa/recovery-codes",
			{ method: "POST", authToken: token, body: { current_password: user.password } },
			200,
		);
		expect(renewed.recovery_codes).toHaveLength(TwoFactor.RECOVERY_CODE_COUNT);
		// The old codes stopped working.
		await secondStep((await startSignIn(user)).token, "recovery_code", recoveryCodes[0] ?? "", 401);
		await makeAPIRequest(
			"/v1/account/apikeys",
			{ method: "POST", authToken: token, body: { description: "script", expires_at: "7d" } },
			200,
		);
	});

	test("without a recent second factor, the password isn't even checked", async () => {
		const user = await seedUser("user");
		const { secret, token } = await enableTotp(user, (await seedSession(user.id)).token);
		makeConfirmationStale(token);

		// Wrong passwords from an unconfirmed session are refused before the password is checked:
		// they tell nothing about it and don't count against the account.
		for (let i = 0; i < 4; i++) {
			for (const path of [
				"/v1/account/2fa/totp",
				"/v1/account/2fa/totp/disable",
				"/v1/account/2fa/recovery-codes",
			]) {
				await makeAPIRequest(
					path,
					{ method: "POST", authToken: token, body: { current_password: `wrong guess ${i}` } },
					403,
				);
			}
		}

		await makeAPIRequest(
			"/v1/account/2fa/confirm",
			{ method: "POST", authToken: token, body: { method: "totp", code: totpCode(secret, 1) } },
			200,
		);
		await makeAPIRequest(
			"/v1/account/2fa/recovery-codes",
			{ method: "POST", authToken: token, body: { current_password: user.password } },
			200,
		);
	});

	test("removing the app turns two-factor off, recovery codes included", async () => {
		const user = await seedUser("user");
		const { token } = await enableTotp(user, (await seedSession(user.id)).token);

		await makeAPIRequest(
			"/v1/account/2fa/totp/disable",
			{ method: "POST", authToken: token, body: { current_password: user.password } },
			200,
		);
		expect(await status(token)).toMatchObject({ enabled: false, recovery_codes_left: 0 });
		expect((await login(user)).status).toBe(200);
	});

	test("an authenticator app setup waits 15 minutes for its first code", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);
		const setup = await startTotpSetup(user.password, token);

		DB.instance()
			.update(DB.Tables.totpAuthenticators)
			.set({ created_at: Date.now() - TwoFactor.TOTP_SETUP_TTL_MS - 1000 })
			.where(eq(DB.Tables.totpAuthenticators.user_id, user.id))
			.run();
		await confirmTotpSetup(totpCode(setup.secret), token, 409);
		// The stale secret is gone: setup starts over with a new one.
		expect(TwoFactor.isEnabled(user.id)).toBe(false);
		expect(
			DB.instance()
				.select()
				.from(DB.Tables.totpAuthenticators)
				.where(eq(DB.Tables.totpAuthenticators.user_id, user.id))
				.get(),
		).toBeUndefined();
		await confirmTotpSetup(totpCode(setup.secret, 1), token, 409);

		const again = await startTotpSetup(user.password, token);
		expect(again.secret).not.toBe(setup.secret);
		const confirmed = await confirmTotpSetup(totpCode(again.secret), token, 200);
		expect(confirmed.session_token).toBeString();
	});

	test("typos while setting up an app have their own limit", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);
		const setup = await startTotpSetup(user.password, token);
		const wrong = wrongTotpCode(setup.secret);

		for (let i = 0; i < 10; i++) await confirmTotpSetup(wrong, token, 400);
		await confirmTotpSetup(totpCode(setup.secret), token, 429);
		// Nothing counted against the account's limit of wrong codes.
		const attempt = TwoFactor.tryCodeAttempt(user.id);
		expect(attempt).not.toBeNull();
		attempt?.release();
	});

	test("a session that ended meanwhile turns no authenticator app on", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);
		const setup = await startTotpSetup(user.password, token);

		// Signed out after the request was let in, before its transaction.
		const isTotpAvailable = TwoFactor.isTotpAvailable.bind(TwoFactor);
		const spy = spyOn(TwoFactor, "isTotpAvailable").mockImplementationOnce(() => {
			endSession(token);
			return isTotpAvailable();
		});
		try {
			await confirmTotpSetup(totpCode(setup.secret), token, 401);
		} finally {
			spy.mockRestore();
		}
		expect(TwoFactor.isEnabled(user.id)).toBe(false);
	});

	test("AUTH_REQUIRE_2FA keeps a session to the setup until it has a second factor", async () => {
		config().AUTH_REQUIRE_2FA = "all";
		try {
			const user = await seedUser("user");
			const { body } = await login(user);
			const signedIn = body.data.token as string;

			const account = await makeAPIRequest<{ second_factor_setup_required: boolean }>(
				"/v1/account",
				{ authToken: signedIn },
				200,
			);
			expect(account.second_factor_setup_required).toBe(true);
			await makeAPIRequest("/v1/account/sessions", { authToken: signedIn }, 403);
			// What anyone may do still works.
			await makeAPIRequest("/v1/auth/methods", { authToken: signedIn }, 200);

			const { token } = await enableTotp(user, signedIn);
			await makeAPIRequest("/v1/account/sessions", { authToken: token }, 200);

			// The last second factor stays.
			await makeAPIRequest(
				"/v1/account/2fa/totp/disable",
				{ method: "POST", authToken: token, body: { current_password: user.password } },
				409,
			);

			config().AUTH_REQUIRE_2FA = "admins";
			const plain = await seedUser("user");
			const { token: plainToken } = await seedSession(plain.id);
			await makeAPIRequest("/v1/account/sessions", { authToken: plainToken }, 200);
		} finally {
			config().AUTH_REQUIRE_2FA = "none";
		}
	});

	test("an admin resets a user's second factor, and the user's sessions end", async () => {
		const admin = await seedUser("admin");
		const { token: adminToken } = await seedSession(admin.id);
		const user = await seedUser("user");
		const { token } = await enableTotp(user, (await seedSession(user.id)).token);

		await makeAPIRequest(
			`/v1/admin/users/${admin.id}/2fa/reset`,
			{ method: "POST", authToken: adminToken },
			409,
		);
		await makeAPIRequest("/v1/account", { authToken: token }, 200);
		await makeAPIRequest(
			`/v1/admin/users/${user.id}/2fa/reset`,
			{ method: "POST", authToken: adminToken },
			200,
		);
		await makeAPIRequest("/v1/account", { authToken: token }, 401);
		expect((await login(user)).status).toBe(200);
		await makeAPIRequest(
			`/v1/admin/users/${user.id}/2fa/reset`,
			{ method: "POST", authToken: adminToken },
			409,
		);

		const entry = DB.instance()
			.select()
			.from(DB.Tables.auditLog)
			.where(eq(DB.Tables.auditLog.action, "user.two_factor_reset"))
			.all()
			.find((row) => row.target_id === String(user.id));
		expect(entry?.actor_user_id).toBe(admin.id);
	});

	test("without its key, TOTP is off, and recovery codes still sign in", async () => {
		const user = await seedUser("user");
		const { recoveryCodes, token } = await enableTotp(user, (await seedSession(user.id)).token);
		const key = config().AUTH_SECRET_KEY;

		config().AUTH_SECRET_KEY = undefined;
		try {
			expect((await status(token)).totp.available).toBe(false);
			await startTotpSetup(user.password, token, 409);
			const pending = await startSignIn(user);
			expect(pending.methods).toEqual(["recovery_code"]);
			await secondStep(pending.token, "recovery_code", recoveryCodes[0] ?? "", 200);

			// Nothing left to check: an admin has to reset it.
			DB.instance()
				.update(DB.Tables.recoveryCodes)
				.set({ used_at: Date.now() })
				.where(eq(DB.Tables.recoveryCodes.user_id, user.id))
				.run();
			expect((await login(user)).status).toBe(403);
		} finally {
			config().AUTH_SECRET_KEY = key;
		}
	});

	test("a changed key can't read the old secrets", async () => {
		const user = await seedUser("user");
		await enableTotp(user, (await seedSession(user.id)).token);
		const key = config().AUTH_SECRET_KEY;

		config().AUTH_SECRET_KEY = "another-secret-key-that-is-long-enough-9876543210";
		try {
			expect(TwoFactor.methods(user.id)).toEqual(["recovery_code"]);
		} finally {
			config().AUTH_SECRET_KEY = key;
		}
		expect(TwoFactor.methods(user.id)).toEqual(["totp", "recovery_code"]);
	});

	test("a reset link on an account with a second factor needs it too", async () => {
		const user = await seedUser("user");
		const { secret, recoveryCodes } = await enableTotp(user, (await seedSession(user.id)).token);
		const newPassword = "a brand new long passphrase";
		const link = resetLink(user);

		// The link alone changes nothing; it learns the account's methods.
		const asked = await resetPassword({ reset_token: link, new_password: newPassword }, 202);
		expect(asked.second_factor.methods).toEqual(["totp", "recovery_code"]);
		expect((await login(user)).status).toBe(202);

		await resetPassword(
			{
				reset_token: link,
				new_password: newPassword,
				second_factor: { method: "totp", code: wrongTotpCode(secret) },
			},
			401,
		);
		await resetPassword(
			{
				reset_token: link,
				new_password: newPassword,
				second_factor: { method: "totp", code: totpCode(secret, 1) },
			},
			200,
		);

		// The new password signs in, and still asks for the second factor.
		const pending = await startSignIn({ ...user, password: newPassword });
		expect(pending.methods).toEqual(["totp", "recovery_code"]);

		// A recovery code answers the next link, once.
		const recoveryCode = recoveryCodes[0] ?? "";
		await resetPassword(
			{
				reset_token: resetLink(user),
				new_password: "another long passphrase",
				second_factor: { method: "recovery_code", code: recoveryCode },
			},
			200,
		);
		expect(TwoFactor.recoveryCodesLeft(user.id)).toBe(TwoFactor.RECOVERY_CODE_COUNT - 1);
		await resetPassword(
			{
				reset_token: resetLink(user),
				new_password: "yet another long passphrase",
				second_factor: { method: "recovery_code", code: recoveryCode },
			},
			401,
		);
	});

	test("wrong second factors at a reset are limited per account", async () => {
		const user = await seedUser("user");
		const { secret } = await enableTotp(user, (await seedSession(user.id)).token);
		const wrong = wrongTotpCode(secret);
		const body = { reset_token: resetLink(user), new_password: "a brand new long passphrase" };

		for (let i = 0; i < TwoFactor.MAX_CODE_FAILURES; i++) {
			await resetPassword({ ...body, second_factor: { method: "totp", code: wrong } }, 401);
		}
		await resetPassword(
			{ ...body, second_factor: { method: "totp", code: totpCode(secret, 1) } },
			429,
		);
		// The password is as it was.
		expect((await login(user)).status).toBe(202);
	});

	test("a sign-in that can't finish any more uses up no second factor", async () => {
		const user = await seedUser("user");
		const { recoveryCodes, token } = await enableTotp(user, (await seedSession(user.id)).token);
		const passkey = new SoftwarePasskey();
		await addPasskey(user, token, passkey);
		const stored = () =>
			DB.instance().select().from(DB.Tables.users).where(eq(DB.Tables.users.id, user.id)).get();
		const passwordHash = stored()?.password_hash ?? "";

		// As a provider sign-in whose link was removed between the steps.
		const startProviderSignIn = () =>
			TwoFactor.startSignIn({
				userID: user.id,
				passwordHash,
				provider: "mock",
				complete: (tx, { id }) => {
					tx
						.update(DB.Tables.users)
						.set({ display_name: "From the provider" })
						.where(eq(DB.Tables.users.id, id))
						.run();
					return null;
				},
			}).token;
		const clientIP = newClientIP();
		const code = recoveryCodes[0] ?? "";

		const withCode = startProviderSignIn();
		const body = { token: withCode, method: "recovery_code", code };
		expect((await post("/v1/auth/login/second-factor", body, { clientIP })).status).toBe(400);
		// It is over: the same code isn't checked again.
		expect(TwoFactor.findSignIn(withCode)).toBeNull();

		const withPasskey = startProviderSignIn();
		const options = await makeAPIRequest<PasskeyOptions>(
			"/v1/auth/login/second-factor/passkey/options",
			{ method: "POST", body: { token: withPasskey } },
			200,
		);
		const res = await post(
			"/v1/auth/login/second-factor/passkey",
			{ token: withPasskey, response: passkey.authenticate(options) },
			{ clientIP },
		);
		expect(res.status).toBe(400);

		// Nothing stayed: not the code's use, not the passkey's, not what `complete` wrote.
		expect(TwoFactor.recoveryCodesLeft(user.id)).toBe(TwoFactor.RECOVERY_CODE_COUNT);
		expect(Passkeys.list(user.id)[0]?.last_used_at).toBeNull();
		expect(stored()?.display_name).not.toBe("From the provider");

		const entries = DB.instance()
			.select()
			.from(DB.Tables.auditLog)
			.where(eq(DB.Tables.auditLog.target_id, String(user.id)))
			.all()
			.filter((row) => row.action === "auth.login");
		expect(entries.map(({ outcome, details }) => ({ outcome, details }))).toEqual(
			Array.from({ length: 2 }, () => ({
				outcome: "denied",
				details: { method: "oidc", provider: "mock", reason: "provider_link_gone" },
			})),
		);

		await secondStep((await startSignIn(user)).token, "recovery_code", code, 200);
	});

	test("a password changed between the steps ends the sign-in", async () => {
		const user = await seedUser("user");
		const { secret } = await enableTotp(user, (await seedSession(user.id)).token);

		const pending = await startSignIn(user);
		DB.instance()
			.update(DB.Tables.users)
			.set({ password_hash: await Bun.password.hash("a completely different passphrase") })
			.where(eq(DB.Tables.users.id, user.id))
			.run();
		await secondStep(pending.token, "totp", totpCode(secret, 1), 400);
	});
});
