import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { API } from "../server/lib/api";
import { APIKeyHandler, AuthHandler } from "../server/lib/api/utils/authHandler";
import { type CapturedEmail, EmailService } from "../server/lib/api/utils/email";
import {
	CURRENT_PASSWORD_MAX_FAILURES,
	CURRENT_PASSWORD_WINDOW_MS,
	RECENT_SIGN_IN_MS,
} from "../server/lib/api/versions/v1/routes/account/currentPassword";
import type { AccountModel } from "../server/lib/api/versions/v1/routes/account/model";
import { DB } from "../server/lib/db";
import { requestWithSlowBody, whileHashing, whileVerifying } from "./helpers/accounts";
import { makeAPIRequest } from "./helpers/api";
import { createMemoryTransport } from "./helpers/memory-transport";
import {
	countStatuses,
	enableTotp,
	endSession,
	makeConfirmationStale,
	newClientIP,
	post,
	sessionID,
	totpCode,
} from "./helpers/second-factor";
import { seedSession, seedUser } from "./helpers/seed";

const emails: CapturedEmail[] = [];
const users = DB.Tables.users;
const NEW_PASSWORD = "a brand new long passphrase";
const GUESSING_SUBJECT = "Someone is guessing your password";

beforeAll(() => {
	EmailService.init(createMemoryTransport(emails));
});

afterAll(async () => {
	await EmailService.reset();
});

function storedUser(userID: number) {
	return DB.instance().select().from(users).where(eq(users.id, userID)).get();
}

/** A JSON request with the session `token`; the raw response. Each client has an address of its own. */
async function send(
	method: "POST" | "PUT",
	path: string,
	token: string,
	body: Record<string, unknown>,
	clientIP = newClientIP(),
) {
	return await API.getApp().request(
		path,
		{
			method,
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
			body: JSON.stringify(body),
		},
		{ clientIP },
	);
}

/** Give `password` where nothing needs it: a password sent anyway has to be right. */
function confirmWith(token: string, password: string, clientIP?: string) {
	return send(
		"PUT",
		"/v1/account",
		token,
		{ display_name: "Still Me", current_password: password },
		clientIP,
	);
}

/** The mails to `address` about `subject`. They go out without waiting, so give them a moment. */
async function mailsTo(address: string, subject: string) {
	const matching = () =>
		emails.filter((email) => email.to === address && email.subject.includes(subject));
	const deadline = Date.now() + 2000;
	while (matching().length === 0 && Date.now() < deadline) await Bun.sleep(10);
	// Time for a second one to show up, if it was (wrongly) sent.
	await Bun.sleep(50);
	return matching();
}

/** The user's `action` entries, oldest first, as `outcome` or `outcome:reason`. */
function auditOutcomes(userID: number, action: string) {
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
		.orderBy(DB.Tables.auditLog.id)
		.all()
		.map((entry) => {
			const reason = (entry.details as { reason?: string } | null)?.reason;
			return reason ? `${entry.outcome}:${reason}` : entry.outcome;
		});
}

describe("Wrong current passwords", () => {
	test("five per account, then 429 for any; the session stays and the owner hears of it once", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);
		const clientIP = newClientIP();

		for (let attempt = 0; attempt < CURRENT_PASSWORD_MAX_FAILURES; attempt++) {
			expect((await confirmWith(token, `wrong guess ${attempt}`, clientIP)).status).toBe(400);
		}
		// The right one waits too: the limit is the account's, not the guess's.
		const limited = await confirmWith(token, user.password, clientIP);
		expect(limited.status).toBe(429);
		const retryAfter = Number(limited.headers.get("Retry-After"));
		expect(retryAfter).toBeGreaterThan(0);
		expect(retryAfter).toBeLessThanOrEqual(CURRENT_PASSWORD_WINDOW_MS / 1000);
		expect((await confirmWith(token, user.password, clientIP)).status).toBe(429);

		// Not 401, on which the frontend signs out.
		await makeAPIRequest("/v1/account", { authToken: token }, 200);
		expect(storedUser(user.id)?.display_name).toBe(user.display_name);

		expect(await mailsTo(user.email, GUESSING_SUBJECT)).toHaveLength(1);
		expect(auditOutcomes(user.id, "account.update")).toEqual([
			...Array(CURRENT_PASSWORD_MAX_FAILURES).fill("failure:wrong_current_password"),
			"denied:rate_limited",
			"denied:rate_limited",
		]);
	});

	test("guesses sent at once: no more than five are checked, and one mail goes out", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);
		const clientIP = newClientIP();

		const counts = await countStatuses(
			Array.from({ length: 12 }, (_, attempt) =>
				post("/v1/account/delete", { current_password: `guess ${attempt}` }, { token, clientIP }),
			),
		);
		expect(counts).toEqual({
			400: CURRENT_PASSWORD_MAX_FAILURES,
			429: 12 - CURRENT_PASSWORD_MAX_FAILURES,
		});
		expect(storedUser(user.id)).toBeDefined();
		expect(await mailsTo(user.email, GUESSING_SUBJECT)).toHaveLength(1);
	});

	test("the count is the account's, whichever route asks", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);
		const clientIP = newClientIP();
		const wrong = "not the password";
		const suffix = randomUUID().slice(0, 8);

		const refused = [
			send("PUT", "/v1/account", token, { username: `renamed_${suffix}`, current_password: wrong }),
			send("PUT", "/v1/account", token, {
				email: `moved_${suffix}@example.com`,
				current_password: wrong,
			}),
			send("PUT", "/v1/account/password", token, {
				current_password: wrong,
				new_password: NEW_PASSWORD,
			}),
			send("POST", "/v1/account/delete", token, { current_password: wrong }),
			confirmWith(token, wrong, clientIP),
		];
		for (const res of refused) expect((await res).status).toBe(400);

		// Not even the right password deletes the account now.
		const deletion = await send("POST", "/v1/account/delete", token, {
			current_password: user.password,
		});
		expect(deletion.status).toBe(429);
		expect(storedUser(user.id)).toBeDefined();
	});

	test("a right password doesn't count", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);
		const clientIP = newClientIP();

		for (let attempt = 0; attempt < CURRENT_PASSWORD_MAX_FAILURES - 1; attempt++) {
			expect((await confirmWith(token, `wrong ${attempt}`, clientIP)).status).toBe(400);
		}
		expect((await confirmWith(token, user.password, clientIP)).status).toBe(200);
		expect((await confirmWith(token, user.password, clientIP)).status).toBe(200);
		expect((await confirmWith(token, "wrong once more", clientIP)).status).toBe(400);
		expect((await confirmWith(token, user.password, clientIP)).status).toBe(429);
	});
});

describe("Deleting your own account", () => {
	test("takes the current password, then removes the account, its sessions and API keys", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);
		const other = await seedSession(user.id);
		const key = APIKeyHandler.createApiKey(user.id, "script").token;

		await makeAPIRequest("/v1/account/delete", { method: "POST", authToken: token, body: {} }, 400);
		const wrong = await send("POST", "/v1/account/delete", token, {
			current_password: "not the password",
		});
		expect(wrong.status).toBe(400);
		expect(storedUser(user.id)).toBeDefined();

		await makeAPIRequest(
			"/v1/account/delete",
			{ method: "POST", authToken: token, body: { current_password: user.password } },
			200,
		);
		expect(storedUser(user.id)).toBeUndefined();
		for (const credential of [token, other.token, key]) {
			expect(await AuthHandler.getAuthContext(credential)).toBeNull();
		}
		// The missing password isn't a guess; the wrong one is.
		expect(auditOutcomes(user.id, "account.delete")).toEqual([
			"failure:wrong_current_password",
			"success",
		]);
	});

	test("with a second factor, the password isn't even checked until it is confirmed", async () => {
		const user = await seedUser("user");
		const { secret, token } = await enableTotp(user, (await seedSession(user.id)).token);
		makeConfirmationStale(token);

		// More guesses than the limit: none is checked, so none counts against the account.
		for (let attempt = 0; attempt <= CURRENT_PASSWORD_MAX_FAILURES; attempt++) {
			await makeAPIRequest(
				"/v1/account/delete",
				{ method: "POST", authToken: token, body: { current_password: `guess ${attempt}` } },
				403,
			);
		}

		await makeAPIRequest(
			"/v1/account/2fa/confirm",
			{ method: "POST", authToken: token, body: { method: "totp", code: totpCode(secret, 1) } },
			200,
		);
		await makeAPIRequest(
			"/v1/account/delete",
			{ method: "POST", authToken: token, body: { current_password: user.password } },
			200,
		);
		expect(storedUser(user.id)).toBeUndefined();
	});

	test("an account without a password confirms with a recent sign-in", async () => {
		const user = await seedUser("user", { has_password: false });
		const { token: old } = await seedSession(user.id);
		DB.instance()
			.update(DB.Tables.sessions)
			.set({ created_at: Date.now() - RECENT_SIGN_IN_MS - 1000 })
			.where(eq(DB.Tables.sessions.id, sessionID(old)))
			.run();
		await makeAPIRequest("/v1/account/delete", { method: "POST", authToken: old, body: {} }, 403);
		expect(storedUser(user.id)).toBeDefined();

		const { token: fresh } = await seedSession(user.id);
		await makeAPIRequest("/v1/account/delete", { method: "POST", authToken: fresh, body: {} }, 200);
		expect(storedUser(user.id)).toBeUndefined();
	});

	test("a session that ends before the write deletes nothing", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);

		const result = await requestWithSlowBody(
			"/v1/account/delete",
			{ token, body: { current_password: user.password } },
			() => endSession(token),
		);
		expect(result).toMatchObject({ bodyRead: true, status: 401 });
		expect(storedUser(user.id)).toBeDefined();
	});
});

describe("Changing the password", () => {
	test("gives this session a new token, ends the others and keeps the API keys", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);
		const other = await seedSession(user.id);
		const key = APIKeyHandler.createApiKey(user.id, "script").token;
		const before = await AuthHandler.getAuthContext(token);

		const res = await send("PUT", "/v1/account/password", token, {
			current_password: user.password,
			new_password: NEW_PASSWORD,
		});
		expect(res.status).toBe(200);
		const { message, data } = (await res.json()) as {
			message: string;
			data: AccountModel.UpdatePassword.Response;
		};
		expect(message).toContain("API keys keep working");

		// A copy of the old token, taken before the change, is useless now.
		expect(await AuthHandler.getAuthContext(token)).toBeNull();
		expect(await AuthHandler.getAuthContext(other.token)).toBeNull();
		// The same session goes on: its sign-in time, and with it the absolute limit, stays.
		expect(await AuthHandler.getAuthContext(data.session_token)).toMatchObject({
			type: "session",
			user_id: user.id,
			created_at: before?.created_at,
		});
		expect(await AuthHandler.getAuthContext(key)).toMatchObject({ type: "apiKey" });
	});

	test("a password changed meanwhile is refused", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);
		const elsewhere = await Bun.password.hash("changed somewhere else meanwhile");

		await whileHashing(
			() => {
				DB.instance()
					.update(users)
					.set({ password_hash: elsewhere })
					.where(eq(users.id, user.id))
					.run();
			},
			() =>
				makeAPIRequest(
					"/v1/account/password",
					{
						method: "PUT",
						authToken: token,
						body: { current_password: user.password, new_password: NEW_PASSWORD },
					},
					409,
				),
		);
		expect(storedUser(user.id)?.password_hash).toBe(elsewhere);
		// Nothing else changed: the session keeps its token.
		await makeAPIRequest("/v1/account", { authToken: token }, 200);
	});

	test("a session that ended meanwhile changes nothing", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);

		await whileHashing(
			() => endSession(token),
			() =>
				makeAPIRequest(
					"/v1/account/password",
					{
						method: "PUT",
						authToken: token,
						body: { current_password: user.password, new_password: NEW_PASSWORD },
					},
					401,
				),
		);
		expect(await Bun.password.verify(user.password, storedUser(user.id)?.password_hash ?? "")).toBe(
			true,
		);
	});
});

describe("Asking for a new email address", () => {
	const newAddress = () => `moved_${randomUUID().slice(0, 8)}@example.com`;

	test("five times per hour: requests sent at once can't get past it", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);
		const addresses = Array.from({ length: 8 }, newAddress);

		const counts = await countStatuses(
			addresses.map((email) =>
				send("PUT", "/v1/account", token, { email, current_password: user.password }),
			),
		);
		expect(counts).toEqual({ 200: 5, 429: 3 });

		// One confirmation link per accepted request; sent without waiting, so give them a moment.
		const confirmations = () => emails.filter((email) => addresses.includes(email.to));
		const deadline = Date.now() + 2000;
		while (confirmations().length < 5 && Date.now() < deadline) await Bun.sleep(10);
		await Bun.sleep(50);
		expect(confirmations()).toHaveLength(5);
	});

	test("a refused password doesn't count; an address in use answers 409 and counts", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);
		const taken = await seedUser("user");
		const change = (email: string, password = user.password) =>
			send("PUT", "/v1/account", token, { email, current_password: password });

		for (let attempt = 0; attempt < 2; attempt++) {
			expect((await change(newAddress(), "not the password")).status).toBe(400);
		}
		expect((await change(taken.email.toUpperCase())).status).toBe(409);
		for (let attempt = 0; attempt < 4; attempt++) {
			expect((await change(newAddress())).status).toBe(200);
		}

		const limited = await change(newAddress());
		expect(limited.status).toBe(429);
		expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
		expect(((await limited.json()) as { message: string }).message).toStartWith(
			"Too many changes of email address",
		);
		// Other changes don't count, and still work.
		expect((await confirmWith(token, user.password)).status).toBe(200);
	});

	test("a session that ends before the write changes nothing", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);

		const result = await requestWithSlowBody(
			"/v1/account",
			{ method: "PUT", token, body: { email: newAddress(), current_password: user.password } },
			() => endSession(token),
		);
		expect(result).toMatchObject({ bodyRead: true, status: 401 });
		expect(
			DB.instance()
				.select()
				.from(DB.Tables.emailVerifications)
				.where(eq(DB.Tables.emailVerifications.user_id, user.id))
				.all(),
		).toHaveLength(0);
	});
});

describe("An account that changes while its password is checked", () => {
	test("a confirmed address isn't replaced by the one before, still marked verified", async () => {
		// Nobody proved this address, so a provider must not link by it.
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);
		const newAddress = `own_${randomUUID().slice(0, 8)}@example.com`;
		const save = (body: Record<string, unknown>) =>
			send("PUT", "/v1/account", token, { ...body, current_password: user.password });

		expect((await save({ email: newAddress })).status).toBe(200);
		const [mail] = await mailsTo(newAddress, "Confirm your new email address");
		const link = decodeURIComponent(/#token=([^"&]+)/.exec(mail?.html ?? "")?.[1] ?? "");

		// The form is saved with the address it still shows, and the link is opened meanwhile.
		const res = await whileVerifying(
			() => makeAPIRequest("/v1/auth/email/confirm", { method: "POST", body: { token: link } }, 200),
			() => save({ display_name: "Someone Else", email: user.email }),
		);
		expect(res.status).toBe(409);
		expect(storedUser(user.id)).toMatchObject({
			email: newAddress,
			email_verified_at: expect.any(Number),
			display_name: user.display_name,
		});
		expect(auditOutcomes(user.id, "account.update")).toEqual([]);

		// Saved again, the old address is a change like any other: it waits for its link.
		expect((await save({ email: user.email })).status).toBe(200);
		expect(storedUser(user.id)?.email).toBe(newAddress);
	});

	test("an admin's correction of the address or username stays", async () => {
		const admin = await seedUser("admin");
		const { token: adminToken } = await seedSession(admin.id);
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);
		const suffix = randomUUID().slice(0, 8);

		for (const corrected of [
			{ email: `corrected_${suffix}@example.com` },
			{ username: `corrected_${suffix}` },
		]) {
			const before = storedUser(user.id);
			const res = await whileVerifying(
				() =>
					makeAPIRequest(
						`/v1/admin/users/${user.id}`,
						{ method: "PUT", authToken: adminToken, body: corrected },
						200,
					),
				() =>
					send("PUT", "/v1/account", token, {
						username: before?.username,
						email: before?.email,
						current_password: user.password,
					}),
			);
			expect(res.status).toBe(409);
			expect(storedUser(user.id)).toMatchObject({ ...corrected, email_set_by_admin: true });
		}
	});

	test("saving what the account already has writes nothing", async () => {
		const user = await seedUser("user", { email_verified_at: 1, email_set_by_admin: true });
		const { token } = await seedSession(user.id);
		const before = storedUser(user.id);

		const res = await send("PUT", "/v1/account", token, {
			username: user.username,
			display_name: user.display_name,
			email: user.email.toUpperCase(),
			current_password: user.password,
		});
		expect(res.status).toBe(200);
		expect(storedUser(user.id)).toEqual(before);
		expect(auditOutcomes(user.id, "account.update")).toEqual([]);
	});
});

describe("An account deleted while the body arrives", () => {
	test("ends the request like an ended session", async () => {
		const requests = [
			{ method: "PUT", path: "/v1/account", body: { display_name: "Gone" } },
			{
				method: "PUT",
				path: "/v1/account/password",
				body: { current_password: "whatever it was", new_password: NEW_PASSWORD },
			},
			{ method: "POST", path: "/v1/account/delete", body: { current_password: "whatever" } },
			{ method: "POST", path: "/v1/account/2fa/totp", body: { current_password: "whatever" } },
		] as const;
		for (const { method, path, body } of requests) {
			const user = await seedUser("user");
			const { token } = await seedSession(user.id);
			const result = await requestWithSlowBody(path, { method, token, body }, () => {
				DB.instance().delete(DB.Tables.users).where(eq(DB.Tables.users.id, user.id)).run();
			});
			expect(result, path).toMatchObject({
				bodyRead: true,
				status: 401,
				message: "Invalid or expired token",
			});
		}
	});
});

describe("Creating an API key", () => {
	test("needs the session to still stand when the key is written", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);

		const result = await requestWithSlowBody(
			"/v1/account/apikeys",
			{ token, body: { description: "written late", expires_at: "7d" } },
			() => endSession(token),
		);
		expect(result).toMatchObject({ bodyRead: true, status: 401 });
		expect(
			DB.instance()
				.select()
				.from(DB.Tables.apiKeys)
				.where(eq(DB.Tables.apiKeys.user_id, user.id))
				.all(),
		).toHaveLength(0);
	});
});
