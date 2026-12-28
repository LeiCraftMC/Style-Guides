import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type CapturedEmail, EmailService } from "../server/lib/api/utils/email";
import { TwoFactor } from "../server/lib/api/utils/twoFactor";
import type { TwoFactorModel } from "../server/lib/api/versions/v1/routes/account/two-factor/model";
import type { AuthModel } from "../server/lib/api/versions/v1/routes/auth/model";
import { makeAPIRequest } from "./helpers/api";
import { createMemoryTransport } from "./helpers/memory-transport";
import { SoftwarePasskey } from "./helpers/passkey";
import {
	addPasskey,
	countStatuses,
	enableTotp,
	login,
	newClientIP,
	type PasskeyOptions,
	post,
	resetLink,
	startSignIn,
	totpCode,
	wrongTotpCode,
} from "./helpers/second-factor";
import { type SeededUser, seedSession, seedUser } from "./helpers/seed";

// The account's limit of wrong typed codes (authenticator app, recovery code), shared by the
// sign-in's second step, the password reset and the confirmation of sensitive actions; and the
// sign-ins and challenges the server keeps in memory (docs/10 › Two-factor authentication).

const emails: CapturedEmail[] = [];
const NEW_PASSWORD = "a brand new long passphrase";
const LIMIT = TwoFactor.MAX_CODE_FAILURES;

beforeAll(() => {
	EmailService.init(createMemoryTransport(emails));
});

afterAll(async () => {
	await EmailService.reset();
});

/** A user with an authenticator app, and the session that set it up. */
async function withTotp() {
	const user = await seedUser("user");
	const totp = await enableTotp(user, (await seedSession(user.id)).token);
	return { user, ...totp };
}

function secondStep(token: string, code: string, clientIP?: string) {
	return post("/v1/auth/login/second-factor", { token, method: "totp", code }, { clientIP });
}

function resetWithCode(link: string, code: string) {
	return post("/v1/auth/reset-password", {
		reset_token: link,
		new_password: NEW_PASSWORD,
		second_factor: { method: "totp", code },
	});
}

function confirmWithCode(token: string, code: string, method = "totp") {
	return post("/v1/account/2fa/confirm", { method, code }, { token });
}

/** The "someone is guessing" mails `user` got; they go out in the background, so wait a moment. */
async function guessingMails(user: SeededUser) {
	const mails = () =>
		emails.filter(
			(email) => email.to === user.email && email.subject.includes("guessing your second factor"),
		);
	for (let attempt = 0; attempt < 20 && mails().length === 0; attempt++) await Bun.sleep(10);
	// Long enough for a second one to show up, if one were sent.
	await Bun.sleep(100);
	return mails();
}

describe("Wrong codes per account", () => {
	test("sent at once to the sign-in's second step, at most 5 are checked", async () => {
		const { user, secret } = await withTotp();
		const pending: string[] = [];
		for (let i = 0; i < TwoFactor.SIGN_IN_MAX_PENDING_PER_CLIENT; i++) {
			pending.push((await startSignIn(user)).token);
		}

		const wrong = wrongTotpCode(secret);
		const counts = await countStatuses(
			pending.flatMap((token) => [
				secondStep(token, wrong),
				secondStep(token, wrong),
				secondStep(token, wrong),
			]),
		);
		expect(counts).toEqual({ 401: LIMIT, 429: 3 * pending.length - LIMIT });

		// The right code is blocked too now.
		const res = await secondStep(pending[0] ?? "", totpCode(secret, 1));
		expect(res.status).toBe(429);
		expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
	});

	test("sent at once to a password reset, at most 5 are checked", async () => {
		const { user, secret } = await withTotp();
		const link = resetLink(user);

		const wrong = wrongTotpCode(secret);
		const counts = await countStatuses(Array.from({ length: 12 }, () => resetWithCode(link, wrong)));
		expect(counts).toEqual({ 401: LIMIT, 429: 12 - LIMIT });

		expect((await resetWithCode(link, totpCode(secret, 1))).status).toBe(429);
		// The password is as it was.
		expect((await login(user)).status).toBe(202);
	});

	test("sent at once to a confirmation, at most 5 are checked", async () => {
		const { secret, token } = await withTotp();

		const wrong = wrongTotpCode(secret);
		const counts = await countStatuses(
			Array.from({ length: 12 }, () => confirmWithCode(token, wrong)),
		);
		// A wrong code answers 400 here: the frontend signs out on every 401.
		expect(counts).toEqual({ 400: LIMIT, 429: 12 - LIMIT });
		expect((await confirmWithCode(token, totpCode(secret, 1))).status).toBe(429);
		// The session stays signed in.
		await makeAPIRequest("/v1/account", { authToken: token }, 200);
	});

	test("the sign-in, the password reset and the confirmation share one count", async () => {
		const { user, secret, token, recoveryCodes } = await withTotp();
		const wrong = wrongTotpCode(secret);
		const pending = await startSignIn(user);
		const link = resetLink(user);

		expect((await secondStep(pending.token, wrong)).status).toBe(401);
		expect((await secondStep(pending.token, wrong)).status).toBe(401);
		expect((await resetWithCode(link, wrong)).status).toBe(401);
		expect((await resetWithCode(link, wrong)).status).toBe(401);
		expect((await confirmWithCode(token, wrong)).status).toBe(400);

		// The fifth used it up, wherever the right code comes now; a recovery code too.
		const right = totpCode(secret, 1);
		expect((await secondStep(pending.token, right)).status).toBe(429);
		expect((await resetWithCode(link, right)).status).toBe(429);
		expect((await confirmWithCode(token, right)).status).toBe(429);
		expect((await confirmWithCode(token, recoveryCodes[0] ?? "", "recovery_code")).status).toBe(429);
	});

	test("the owner hears of it once", async () => {
		const { user, secret, token } = await withTotp();
		const wrong = wrongTotpCode(secret);

		await countStatuses(Array.from({ length: 12 }, () => resetWithCode(resetLink(user), wrong)));
		await countStatuses(Array.from({ length: 5 }, () => confirmWithCode(token, wrong)));

		const mails = await guessingMails(user);
		expect(mails).toHaveLength(1);
		expect(mails[0]?.html).toContain("passkey");
	});

	test("a passkey still works after the limit", async () => {
		const { user, secret, token } = await withTotp();
		const passkey = new SoftwarePasskey();
		await addPasskey(user, token, passkey);

		const wrong = wrongTotpCode(secret);
		await countStatuses(Array.from({ length: LIMIT + 2 }, () => confirmWithCode(token, wrong)));
		expect((await confirmWithCode(token, totpCode(secret, 1))).status).toBe(429);

		// A confirmation.
		const confirmOptions = await makeAPIRequest<PasskeyOptions>(
			"/v1/account/2fa/confirm/passkey/options",
			{ method: "POST", authToken: token },
			200,
		);
		await makeAPIRequest<TwoFactorModel.Confirm.Response>(
			"/v1/account/2fa/confirm/passkey",
			{ method: "POST", authToken: token, body: { response: passkey.authenticate(confirmOptions) } },
			200,
		);

		// A sign-in.
		const pending = await startSignIn(user);
		expect((await secondStep(pending.token, totpCode(secret, 1))).status).toBe(429);
		const signInOptions = await makeAPIRequest<PasskeyOptions>(
			"/v1/auth/login/second-factor/passkey/options",
			{ method: "POST", body: { token: pending.token } },
			200,
		);
		await makeAPIRequest(
			"/v1/auth/login/second-factor/passkey",
			{
				method: "POST",
				body: { token: pending.token, response: passkey.authenticate(signInOptions) },
			},
			200,
		);

		// A password reset.
		const link = resetLink(user);
		expect((await resetWithCode(link, totpCode(secret, 1))).status).toBe(429);
		const resetOptions = await makeAPIRequest<PasskeyOptions>(
			"/v1/auth/reset-password/second-factor/passkey/options",
			{ method: "POST", body: { reset_token: link } },
			200,
		);
		await makeAPIRequest(
			"/v1/auth/reset-password",
			{
				method: "POST",
				body: {
					reset_token: link,
					new_password: NEW_PASSWORD,
					second_factor: { method: "passkey", response: passkey.authenticate(resetOptions) },
				},
			},
			200,
		);
	});

	test("a client takes 10 wrong codes across accounts", async () => {
		const clientIP = newClientIP();
		for (let account = 0; account < 2; account++) {
			const { user, secret } = await withTotp();
			const pending = await startSignIn(user);
			for (let i = 0; i < LIMIT; i++) {
				expect((await secondStep(pending.token, wrongTotpCode(secret), clientIP)).status).toBe(401);
			}
		}

		// A third account: its own count is untouched, the client's is used up.
		const { user, secret } = await withTotp();
		const pending = await startSignIn(user);
		expect((await secondStep(pending.token, totpCode(secret, 1), clientIP)).status).toBe(429);
		expect((await secondStep(pending.token, totpCode(secret, 1), newClientIP())).status).toBe(200);
	});

	test("typos while setting up an app don't lock the account", async () => {
		const user = await seedUser("user");
		const passkey = new SoftwarePasskey();
		const added = await addPasskey(user, (await seedSession(user.id)).token, passkey);
		const token = added.session_token ?? "";
		const setup = await makeAPIRequest<TwoFactorModel.TotpSetup.Response>(
			"/v1/account/2fa/totp",
			{ method: "POST", authToken: token, body: { current_password: user.password } },
			200,
		);

		// The setup has a small limit of its own...
		const counts = await countStatuses(
			Array.from({ length: 12 }, () =>
				post("/v1/account/2fa/totp/confirm", { code: wrongTotpCode(setup.secret) }, { token }),
			),
		);
		expect(counts).toEqual({ 400: 10, 429: 2 });

		// ...and the account's typed codes still work.
		const recoveryCode = added.recovery_codes?.[0] ?? "";
		expect((await confirmWithCode(token, recoveryCode, "recovery_code")).status).toBe(200);
	});
});

describe("Sign-ins waiting for the second factor", () => {
	test("a client keeps a few per account; one more drops that client's own oldest", async () => {
		const other = await withTotp();
		const othersSignIn = await startSignIn(other.user);

		const { user, secret } = await withTotp();
		const tokens: string[] = [];
		for (let i = 0; i <= TwoFactor.SIGN_IN_MAX_PENDING_PER_CLIENT; i++) {
			tokens.push((await startSignIn(user)).token);
		}

		const right = totpCode(secret, 1);
		expect((await secondStep(tokens[0] ?? "", right)).status).toBe(400);
		expect((await secondStep(tokens.at(-1) ?? "", right)).status).toBe(200);
		// Someone else's sign-in is untouched.
		expect((await secondStep(othersSignIn.token, totpCode(other.secret, 1))).status).toBe(200);
	});

	test("someone else who knows the password can't end the owner's sign-in", async () => {
		const { user, secret } = await withTotp();
		const owner = newClientIP();
		const pending = await login(user, { clientIP: owner });
		expect(pending.status).toBe(202);
		const { token } = (pending.body.data as AuthModel.SecondFactor.Pending).second_factor;

		const stranger = newClientIP();
		for (let i = 0; i <= TwoFactor.SIGN_IN_MAX_PENDING_PER_CLIENT; i++) {
			expect((await login(user, { clientIP: stranger })).status).toBe(202);
		}
		expect((await secondStep(token, totpCode(secret, 1), owner)).status).toBe(200);
	});

	test("one account filling the whole store pushes out only its own sign-ins", async () => {
		const { user, secret } = await withTotp();
		const pending = await startSignIn(user);

		// Someone who knows another account's password, from as many clients.
		const flooded = await seedUser("user");
		for (let i = 0; i < TwoFactor.SIGN_IN_MAX_PENDING; i++) {
			TwoFactor.startSignIn({ userID: flooded.id, passwordHash: "" }, `client-${i}`);
		}

		expect((await secondStep(pending.token, totpCode(secret, 1))).status).toBe(200);
	});
});

describe("Input sizes", () => {
	test("what becomes a rate-limit key or a hash's input is bounded", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);
		const long = (length: number) => "x".repeat(length);

		// Generous, so any name or password from older rules still gets an answer.
		expect((await post("/v1/auth/login", { username: long(256), password: "x" })).status).toBe(401);
		expect(
			(await post("/v1/auth/login", { username: user.username, password: long(1024) })).status,
		).toBe(401);
		expect((await post("/v1/auth/login", { username: long(257), password: "x" })).status).toBe(400);
		expect(
			(await post("/v1/auth/login", { username: user.username, password: long(1025) })).status,
		).toBe(400);

		const domain = "@example.com";
		const longest = `${long(254 - domain.length)}${domain}`;
		expect((await post("/v1/auth/reset-password/request", { email: longest })).status).toBe(200);
		const tooLong = `${long(255 - domain.length)}${domain}`;
		expect((await post("/v1/auth/reset-password/request", { email: tooLong })).status).toBe(400);
		expect(
			(await post("/v1/auth/reset-password", { reset_token: long(513), new_password: NEW_PASSWORD }))
				.status,
		).toBe(400);
		expect(
			(await post("/v1/auth/reset-password/second-factor/passkey/options", { reset_token: long(513) }))
				.status,
		).toBe(400);
		expect(
			(
				await post("/v1/auth/login/second-factor", { token: long(257), method: "totp", code: "123456" })
			).status,
		).toBe(400);
		expect(
			(await post("/v1/auth/login/second-factor/passkey/options", { token: long(257) })).status,
		).toBe(400);

		for (const path of [
			"/v1/account/2fa/totp",
			"/v1/account/2fa/recovery-codes",
			"/v1/account/passkeys/options",
		]) {
			expect((await post(path, { current_password: long(1025) }, { token })).status).toBe(400);
		}
	});
});
