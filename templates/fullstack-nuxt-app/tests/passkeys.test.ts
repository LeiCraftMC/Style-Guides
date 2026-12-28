import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { AuthUtils } from "../server/lib/api/utils/authHandler";
import { getClientRateLimitKey } from "../server/lib/api/utils/clientIP";
import { Passkeys } from "../server/lib/api/utils/passkeys";
import { TwoFactor } from "../server/lib/api/utils/twoFactor";
import type { AccountPasskeysModel } from "../server/lib/api/versions/v1/routes/account/passkeys/model";
import type { TwoFactorModel } from "../server/lib/api/versions/v1/routes/account/two-factor/model";
import type { AuthModel } from "../server/lib/api/versions/v1/routes/auth/model";
import type { ResetPasswordModel } from "../server/lib/api/versions/v1/routes/auth/reset-password/model";
import { DB } from "../server/lib/db";
import { ConfigHandler } from "../server/lib/utils/config";
import { makeAPIRequest } from "./helpers/api";
import { SoftwarePasskey } from "./helpers/passkey";
import {
	addPasskey,
	countStatuses,
	enableTotp,
	endSession,
	login,
	makeConfirmationStale,
	newClientIP,
	type PasskeyOptions,
	post,
	resetLink,
	startSignIn,
} from "./helpers/second-factor";
import { type SeededUser, seedSession, seedUser } from "./helpers/seed";

const config = () =>
	ConfigHandler.getConfig() as NonNullable<ReturnType<typeof ConfigHandler.getConfig>>;

async function signInOptions() {
	return makeAPIRequest<PasskeyOptions>("/v1/auth/passkey/options", { method: "POST" }, 200);
}

/** The options as a client at `clientIP` gets them; they count against its network. */
async function signInOptionsAt(clientIP: string) {
	const res = await post("/v1/auth/passkey/options", null, { clientIP });
	expect(res.status).toBe(200);
	return ((await res.json()) as { data: PasskeyOptions }).data;
}

/** A well-formed answer to a challenge the server never made. */
function madeUpAnswer(passkey = new SoftwarePasskey()) {
	return passkey.authenticate({ challenge: "bWFkZSB1cA" });
}

function signInWithPasskey(response: unknown, expectedCode: number) {
	return makeAPIRequest<AuthModel.Login.Response>(
		"/v1/auth/passkey",
		{ method: "POST", body: { response } },
		expectedCode,
	);
}

/** A user whose first second factor is `passkey`; returns the session's token after it. */
async function withPasskey(passkey = new SoftwarePasskey()) {
	const user = await seedUser("user");
	const added = await addPasskey(user, (await seedSession(user.id)).token, passkey);
	return { user, passkey, token: added.session_token ?? "" };
}

function confirmOptions(token: string, expectedCode = 200) {
	return makeAPIRequest<PasskeyOptions>(
		"/v1/account/2fa/confirm/passkey/options",
		{ method: "POST", authToken: token },
		expectedCode,
	);
}

function confirmWithPasskey(token: string, response: unknown, expectedCode: number) {
	return makeAPIRequest<TwoFactorModel.Confirm.Response>(
		"/v1/account/2fa/confirm/passkey",
		{ method: "POST", authToken: token, body: { response } },
		expectedCode,
	);
}

function passkeyCount(user: SeededUser) {
	return Passkeys.count(user.id);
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

		// The other session signed in without it; this one goes on under a new token.
		await makeAPIRequest("/v1/account", { authToken: otherToken }, 401);
		await makeAPIRequest("/v1/account", { authToken: token }, 401);
		const newToken = added.session_token ?? "";
		const list = await makeAPIRequest<AccountPasskeysModel.GetAll.Response>(
			"/v1/account/passkeys",
			{ authToken: newToken },
			200,
		);
		expect(list.map((entry) => entry.id)).toEqual([passkey.id]);

		// The same authenticator can't be added twice.
		const again = await makeAPIRequest<PasskeyOptions>(
			"/v1/account/passkeys/options",
			{ method: "POST", authToken: newToken, body: { current_password: user.password } },
			200,
		);
		await makeAPIRequest(
			"/v1/account/passkeys",
			{ method: "POST", authToken: newToken, body: { response: passkey.register(again) } },
			409,
		);

		// A second passkey is no first second factor: the token stays.
		const second = await addPasskey(user, newToken, new SoftwarePasskey(), "Phone");
		expect(second.session_token).toBeNull();
		expect(second.recovery_codes).toBeNull();
		await makeAPIRequest("/v1/account", { authToken: newToken }, 200);
	});

	test("a session that ended meanwhile adds no passkey", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);
		const passkey = new SoftwarePasskey();
		const options = await makeAPIRequest<PasskeyOptions>(
			"/v1/account/passkeys/options",
			{ method: "POST", authToken: token, body: { current_password: user.password } },
			200,
		);

		// Signed out while the passkey was checked.
		const verifyRegistration = Passkeys.verifyRegistration.bind(Passkeys);
		const spy = spyOn(Passkeys, "verifyRegistration").mockImplementationOnce((...args) => {
			endSession(token);
			return verifyRegistration(...args);
		});
		try {
			await makeAPIRequest(
				"/v1/account/passkeys",
				{ method: "POST", authToken: token, body: { response: passkey.register(options) } },
				401,
			);
		} finally {
			spy.mockRestore();
		}
		expect(passkeyCount(user)).toBe(0);
		expect(TwoFactor.recoveryCodesLeft(user.id)).toBe(0);
	});

	test("a passkey signs in on its own, once per challenge", async () => {
		const { user, passkey } = await withPasskey();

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

		await signInWithPasskey(response, 400);
	});

	test("an answer to expired options is no failed sign-in", async () => {
		const { passkey } = await withPasskey();
		const clientIP = newClientIP();
		const failures = () =>
			DB.instance()
				.select()
				.from(DB.Tables.auditLog)
				.where(eq(DB.Tables.auditLog.outcome, "failure"))
				.all().length;
		const before = failures();

		// The login page was open for longer than its options work; more of them than failures count.
		const options = await signInOptionsAt(clientIP);
		setSystemTime(Date.now() + Passkeys.CHALLENGE_TTL_MS + 1);
		try {
			for (let i = 0; i < 12; i++) {
				const res = await post(
					"/v1/auth/passkey",
					{ response: passkey.authenticate(options) },
					{ clientIP },
				);
				expect(res.status).toBe(400);
				expect(await res.json()).toMatchObject({ message: "This sign-in has expired. Try again." });
			}
		} finally {
			setSystemTime();
		}
		expect(failures()).toBe(before);

		const fresh = passkey.authenticate(await signInOptionsAt(clientIP));
		expect((await post("/v1/auth/passkey", { response: fresh }, { clientIP })).status).toBe(200);
	});

	test("without user verification, or from another site, a passkey doesn't count", async () => {
		const { passkey } = await withPasskey();

		await signInWithPasskey(
			passkey.authenticate(await signInOptions(), { userVerified: false }),
			401,
		);

		// The same key, tricked into answering for another site or another relying party.
		const { origin } = Passkeys.relyingParty();
		for (const site of [
			{ origin: "https://evil.example" },
			{ rpID: "evil.example" },
			{ origin, rpID: "evil.example" },
		]) {
			await signInWithPasskey(passkey.authenticate(await signInOptions(), site), 401);
		}
	});

	test("after a password, a passkey can be the second factor", async () => {
		const { user, passkey } = await withPasskey();

		const pending = await startSignIn(user);
		expect(pending.methods).toEqual(["passkey", "recovery_code"]);

		const options = await makeAPIRequest<PasskeyOptions>(
			"/v1/auth/login/second-factor/passkey/options",
			{ method: "POST", body: { token: pending.token } },
			200,
		);
		expect(options.allowCredentials?.map((credential) => credential.id)).toEqual([passkey.id]);

		// An answer counts only for what it was asked for.
		await signInWithPasskey(passkey.authenticate(options), 400);
		const fresh = await makeAPIRequest<PasskeyOptions>(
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
		const { user } = await withPasskey();
		const { passkey: otherPasskey } = await withPasskey();

		const pending = await startSignIn(user);
		const options = await makeAPIRequest<PasskeyOptions>(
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
		const { user, passkey, token } = await withPasskey();
		makeConfirmationStale(token);

		await makeAPIRequest(
			"/v1/account/apikeys",
			{ method: "POST", authToken: token, body: { description: "script", expires_at: "7d" } },
			403,
		);
		// Another session's options don't count here.
		const other = await seedSession(user.id);
		const theirs = await confirmOptions(other.token);
		await confirmWithPasskey(token, passkey.authenticate(theirs), 400);

		const options = await confirmOptions(token);
		const confirmed = await confirmWithPasskey(token, passkey.authenticate(options), 200);
		expect(confirmed.confirmed_until).toBeGreaterThan(Date.now());
		await makeAPIRequest(
			"/v1/account/apikeys",
			{ method: "POST", authToken: token, body: { description: "script", expires_at: "7d" } },
			200,
		);
	});

	test("renaming and removing; the last second factor takes the recovery codes with it", async () => {
		const { user, passkey, token } = await withPasskey();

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
		expect(passkeyCount(user)).toBe(0);
		expect(TwoFactor.recoveryCodesLeft(user.id)).toBe(0);
		expect((await login(user)).status).toBe(200);
	});

	test("removing a passkey asks for the second factor before the password", async () => {
		const { user, passkey, token } = await withPasskey();
		makeConfirmationStale(token);

		// Refused before the password is checked: no answer about it, and nothing counted.
		for (let i = 0; i < 7; i++) {
			await makeAPIRequest(
				`/v1/account/passkeys/${passkey.id}/remove`,
				{ method: "POST", authToken: token, body: { current_password: `wrong guess ${i}` } },
				403,
			);
		}
		await confirmWithPasskey(token, passkey.authenticate(await confirmOptions(token)), 200);
		await makeAPIRequest(
			`/v1/account/passkeys/${passkey.id}/remove`,
			{ method: "POST", authToken: token, body: { current_password: user.password } },
			200,
		);
		expect(passkeyCount(user)).toBe(0);
	});

	test("a session that ended meanwhile removes no passkey", async () => {
		const { user, passkey, token } = await withPasskey();

		// Signed out after the request was let in, while the password was checked.
		const isConfirmed = TwoFactor.isConfirmed.bind(TwoFactor);
		const spy = spyOn(TwoFactor, "isConfirmed").mockImplementationOnce((...args) => {
			endSession(token);
			return isConfirmed(...args);
		});
		try {
			await makeAPIRequest(
				`/v1/account/passkeys/${passkey.id}/remove`,
				{ method: "POST", authToken: token, body: { current_password: user.password } },
				401,
			);
		} finally {
			spy.mockRestore();
		}
		expect(passkeyCount(user)).toBe(1);
	});

	test("a required second factor stays, and an admin's reset removes passkeys", async () => {
		const { user, passkey, token } = await withPasskey();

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
		expect(passkeyCount(user)).toBe(0);
		await signInWithPasskey(passkey.authenticate(await signInOptions()), 401);
	});

	test("a passkey answers a reset link's second factor", async () => {
		const { user, passkey, token } = await withPasskey();
		const link = resetLink(user);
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
		const options = await makeAPIRequest<PasskeyOptions>(
			"/v1/auth/reset-password/second-factor/passkey/options",
			{ method: "POST", body: { reset_token: link } },
			200,
		);
		expect(options.allowCredentials?.map((credential) => credential.id)).toEqual([passkey.id]);

		// An answer counts only for what it was asked for: not one for a sign-in, nor for a
		// confirmation.
		for (const others of [await signInOptions(), await confirmOptions(token)]) {
			await makeAPIRequest(
				"/v1/auth/reset-password",
				{
					method: "POST",
					body: {
						...body,
						second_factor: { method: "passkey", response: passkey.authenticate(others) },
					},
				},
				401,
			);
		}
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

	test("a passkey that doesn't verify answers a reset before the password is hashed, 10 times", async () => {
		const { user, passkey } = await withPasskey();
		const link = resetLink(user);
		const new_password = "a brand new long passphrase";
		const reset = (reset_token: string, response: unknown) =>
			post("/v1/auth/reset-password", {
				reset_token,
				new_password,
				second_factor: { method: "passkey", response },
			});
		// An account whose second factor is an authenticator app only.
		const other = await seedUser("user");
		await enableTotp(other, (await seedSession(other.id)).token);
		const otherLink = resetLink(other);

		const hash = spyOn(Bun.password, "hash");
		try {
			for (const token of [link, otherLink]) {
				const answers = Array.from({ length: 15 }, () => reset(token, madeUpAnswer(passkey)));
				expect(await countStatuses(answers)).toEqual({ 401: 10, 429: 5 });
			}
			const refused = await reset(link, madeUpAnswer(passkey));
			expect(refused.status).toBe(429);
			expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(0);
			expect(hash).not.toHaveBeenCalled();
		} finally {
			hash.mockRestore();
		}

		// The limit is the link's: the account's codes and its next link still work.
		expect(TwoFactor.codeRetryAfterSeconds(user.id)).toBe(1);
		const nextLink = resetLink(user);
		const options = await makeAPIRequest<PasskeyOptions>(
			"/v1/auth/reset-password/second-factor/passkey/options",
			{ method: "POST", body: { reset_token: nextLink } },
			200,
		);
		expect((await reset(nextLink, passkey.authenticate(options))).status).toBe(200);
	});

	test("failed passkey sign-ins are limited per client, also when sent at once", async () => {
		const { passkey } = await withPasskey();
		const clientIP = newClientIP();
		const signIn = (response: unknown, from: string) =>
			post("/v1/auth/passkey", { response }, { clientIP: from });

		// Sign-ins that work don't count.
		for (let i = 0; i < 11; i++) {
			const response = passkey.authenticate(await signInOptionsAt(clientIP));
			expect((await signIn(response, clientIP)).status).toBe(200);
		}
		// Passkeys no account has, each with options of its own.
		const strangers: unknown[] = [];
		for (let i = 0; i < 15; i++) {
			strangers.push(new SoftwarePasskey().authenticate(await signInOptions()));
		}
		const counts = await countStatuses(strangers.map((response) => signIn(response, clientIP)));
		expect(counts).toEqual({ 401: 10, 429: 5 });

		const elsewhere = newClientIP();
		const response = passkey.authenticate(await signInOptionsAt(elsewhere));
		expect((await signIn(response, elsewhere)).status).toBe(200);
	});

	test("a disabled account can't sign in with its passkey", async () => {
		const { user, passkey } = await withPasskey();
		DB.instance()
			.update(DB.Tables.users)
			.set({ disabled_at: Date.now() })
			.where(eq(DB.Tables.users.id, user.id))
			.run();

		await signInWithPasskey(passkey.authenticate(await signInOptions()), 403);
	});
});

describe("Passkey challenges", () => {
	test("one account flooding options can't break another account's ceremony", async () => {
		const victim = await withPasskey();
		const flooder = await withPasskey();

		const victimOptions = await confirmOptions(victim.token);
		// Option requests are limited per session, and each session keeps only a few challenges.
		const counts = await countStatuses(
			Array.from({ length: 40 }, () =>
				post("/v1/account/2fa/confirm/passkey/options", null, { token: flooder.token }),
			),
		);
		expect(counts).toEqual({ 200: 30, 429: 10 });

		await confirmWithPasskey(victim.token, victim.passkey.authenticate(victimOptions), 200);
	});

	test("one account filling the whole store pushes out only its own challenges", async () => {
		const victim = await withPasskey();
		const flooder = await seedUser("user");
		const victimOptions = await confirmOptions(victim.token);

		// As many sessions of one account, each with a challenge.
		for (let i = 0; i < Passkeys.MAX_CHALLENGES; i++) {
			await Passkeys.authenticationOptions(
				{ purpose: "confirm", sessionID: `flood-${i}` },
				{ userID: flooder.id },
			);
		}

		await confirmWithPasskey(victim.token, victim.passkey.authenticate(victimOptions), 200);
	}, 60_000);

	test("one network filling the sign-in store pushes out only its own challenges", async () => {
		const { passkey } = await withPasskey();
		const clientIP = "2001:db8:a:1::1";
		const options = await signInOptionsAt(clientIP);

		// Every client (a /64) of another /48, each with a challenge.
		for (let i = 0; i < Passkeys.MAX_CHALLENGES; i++) {
			await Passkeys.authenticationOptions(
				{ purpose: "sign-in" },
				{ client: getClientRateLimitKey(`2001:db8:b:${i.toString(16)}::1`) },
			);
		}

		const response = passkey.authenticate(options);
		expect((await post("/v1/auth/passkey", { response }, { clientIP })).status).toBe(200);
	}, 60_000);

	test("many visitors behind one address don't end each other's sign-ins", async () => {
		const { passkey } = await withPasskey();
		const clientIP = newClientIP();
		const options = await signInOptionsAt(clientIP);

		// More than the route allows per minute, as over the challenge's 5 minutes.
		for (let i = 0; i < 100; i++) {
			await Passkeys.authenticationOptions(
				{ purpose: "sign-in" },
				{ client: getClientRateLimitKey(clientIP) },
			);
		}

		const response = passkey.authenticate(options);
		expect((await post("/v1/auth/passkey", { response }, { clientIP })).status).toBe(200);
	});

	test("a session keeps its newest challenges; one more drops its own oldest", async () => {
		const { passkey, token } = await withPasskey();

		const oldest = await confirmOptions(token);
		const others: PasskeyOptions[] = [];
		for (let i = 0; i < Passkeys.MAX_CHALLENGES_PER_OWNER; i++) {
			others.push(await confirmOptions(token));
		}

		await confirmWithPasskey(token, passkey.authenticate(oldest), 400);
		const newest = others.at(-1);
		if (!newest) throw new Error("No options");
		await confirmWithPasskey(token, passkey.authenticate(newest), 200);
	});

	test("the options of a sign-in's second step and of a reset link are limited", async () => {
		const { user } = await withPasskey();
		const pending = await startSignIn(user);
		const link = resetLink(user);

		const secondStep = await countStatuses(
			Array.from({ length: 35 }, () =>
				post("/v1/auth/login/second-factor/passkey/options", { token: pending.token }),
			),
		);
		expect(secondStep).toEqual({ 200: 30, 429: 5 });

		const reset = await countStatuses(
			Array.from({ length: 35 }, () =>
				post("/v1/auth/reset-password/second-factor/passkey/options", { reset_token: link }),
			),
		);
		expect(reset).toEqual({ 200: 30, 429: 5 });
	});
});
