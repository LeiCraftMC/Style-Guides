import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { Secret, TOTP } from "otpauth";
import { API } from "../../server/lib/api";
import { AuthUtils } from "../../server/lib/api/utils/authHandler";
import { TwoFactor } from "../../server/lib/api/utils/twoFactor";
import type { AccountPasskeysModel } from "../../server/lib/api/versions/v1/routes/account/passkeys/model";
import type { TwoFactorModel } from "../../server/lib/api/versions/v1/routes/account/two-factor/model";
import type { AuthModel } from "../../server/lib/api/versions/v1/routes/auth/model";
import { hashResetToken } from "../../server/lib/api/versions/v1/routes/auth/reset-password";
import { DB } from "../../server/lib/db";
import { makeAPIRequest } from "./api";
import type { SoftwarePasskey } from "./passkey";
import type { SeededUser } from "./seed";

// Second factors, sign-ins and reset links for tests: set them up through the API and answer them.

/** What the passkey options routes answer, as far as the tests read it. */
export type PasskeyOptions = {
	challenge: string;
	user: { id: string };
	allowCredentials?: { id: string }[];
};

/** The authenticator app's code, `steps` periods from now (a code works once, so tests move on). */
export function totpCode(secret: string, steps = 0) {
	return new TOTP({
		secret: Secret.fromBase32(secret),
		algorithm: "SHA1",
		digits: 6,
		period: 30,
	}).generate({ timestamp: Date.now() + steps * 30_000 });
}

/** A code the authenticator app doesn't show now, nor just before or after. */
export function wrongTotpCode(secret: string) {
	const near = [-2, -1, 0, 1, 2, 3].map((steps) => totpCode(secret, steps));
	return ["000000", "111111", "222222"].find((code) => !near.includes(code)) ?? "333333";
}

/** The session id in `token`, as `sessions.id` stores it. */
export function sessionID(token: string) {
	const id = AuthUtils.getTokenParts(token)?.id;
	if (!id) throw new Error("Not a token");
	return id;
}

/** Make the session's last second factor older than sensitive actions accept. */
export function makeConfirmationStale(token: string) {
	DB.instance()
		.update(DB.Tables.sessions)
		.set({ second_factor_at: Date.now() - TwoFactor.CONFIRMATION_TTL_MS - 1000 })
		.where(eq(DB.Tables.sessions.id, sessionID(token)))
		.run();
}

/**
 * Set up and confirm an authenticator app with the code of now. As the account's first second
 * factor it gives the session a new token: `token` is the one to use from then on.
 */
export async function enableTotp(user: SeededUser, token: string) {
	const setup = await makeAPIRequest<TwoFactorModel.TotpSetup.Response>(
		"/v1/account/2fa/totp",
		{ method: "POST", authToken: token, body: { current_password: user.password } },
		200,
	);
	const confirmed = await makeAPIRequest<TwoFactorModel.TotpConfirm.Response>(
		"/v1/account/2fa/totp/confirm",
		{ method: "POST", authToken: token, body: { code: totpCode(setup.secret) } },
		200,
	);
	return {
		secret: setup.secret,
		recoveryCodes: confirmed.recovery_codes ?? [],
		token: confirmed.session_token ?? token,
	};
}

/**
 * Add `passkey` to the account of `token`; returns the API's answer. As the account's first second
 * factor it carries the session's new token (`session_token`).
 */
export async function addPasskey(
	user: SeededUser,
	token: string,
	passkey: SoftwarePasskey,
	name = "Laptop",
) {
	const options = await makeAPIRequest<PasskeyOptions>(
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

/**
 * A request to the API with a JSON body; the raw response, for tests that check many at once.
 * `clientIP` is the client's address, as the full-stack bridge hands it over.
 */
export async function post(
	path: string,
	body: Record<string, unknown> | null,
	{ token, clientIP }: { token?: string; clientIP?: string } = {},
): Promise<Response> {
	return API.getApp().request(
		path,
		{
			method: "POST",
			headers: {
				...(body ? { "Content-Type": "application/json" } : {}),
				...(token ? { Authorization: `Bearer ${token}` } : {}),
			},
			body: body ? JSON.stringify(body) : undefined,
		},
		clientIP ? { clientIP } : undefined,
	);
}

/** How many of `responses` answered each status code. */
export async function countStatuses(responses: Promise<Response>[]) {
	const counts: Record<number, number> = {};
	for (const res of await Promise.all(responses)) {
		counts[res.status] = (counts[res.status] ?? 0) + 1;
	}
	return counts;
}

/** A client address of its own (an IPv6 /64 nobody else uses), for per-client limits. */
export function newClientIP() {
	const hex = randomUUID().replaceAll("-", "");
	return `2001:db8:${hex.slice(0, 4)}:${hex.slice(4, 8)}::1`;
}

export async function login(user: SeededUser, { clientIP }: { clientIP?: string } = {}) {
	const res = await post(
		"/v1/auth/login",
		{ username: user.username, password: user.password },
		{ clientIP },
	);
	return { status: res.status, body: (await res.json()) as { data: any } };
}

/** Sign in with the password of an account with a second factor; the pending sign-in. */
export async function startSignIn(user: SeededUser) {
	const { status, body } = await login(user);
	if (status !== 202) throw new Error(`Expected 202 from the login, got ${status}`);
	return (body.data as AuthModel.SecondFactor.Pending).second_factor;
}

/** A reset link for the user, as if it had been emailed ("setup": as if an admin had made it); returns its token. */
export function resetLink(user: Pick<SeededUser, "id">, purpose: "reset" | "setup" = "reset") {
	const token = `reset_${randomUUID().replace(/-/g, "")}`;
	DB.instance()
		.insert(DB.Tables.passwordResets)
		.values({
			token: hashResetToken(token),
			user_id: user.id,
			purpose,
			expires_at: Date.now() + 600_000,
		})
		.run();
	return token;
}

/** End the session of `token`, as a sign-out elsewhere or an admin would. */
export function endSession(token: string) {
	DB.instance()
		.delete(DB.Tables.sessions)
		.where(eq(DB.Tables.sessions.id, sessionID(token)))
		.run();
}
