import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "crypto";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { API } from "../src/api";
import { AuthUtils, SessionHandler } from "../src/api/utils/authHandler";
import { type CapturedEmail, EmailService } from "../src/api/utils/email";
import { SecurityHeaders } from "../src/api/utils/securityHeaders";
import { UserDataPolicies } from "../src/api/utils/shared-models/accountData";
import { hashResetToken } from "../src/api/versions/v1/routes/auth/reset-password";
import { DB } from "../src/db";
import { makeAPIRequest } from "./helpers/api";
import { createMemoryTransport } from "./helpers/memory-transport";
import { countStatuses, post } from "./helpers/second-factor";
import { type SeededSession, seedSession, seedUser } from "./helpers/seed";

const DAY_MS = 24 * 60 * 60 * 1000;

function insertResetLink(userID: number, purpose: "reset" | "setup") {
	const token = randomUUID();
	DB.instance()
		.insert(DB.Tables.passwordResets)
		.values({
			token: hashResetToken(token),
			user_id: userID,
			purpose,
			expires_at: Date.now() + DAY_MS,
		})
		.run();
	return token;
}

function resetLinksOf(userID: number) {
	return DB.instance()
		.select()
		.from(DB.Tables.passwordResets)
		.where(eq(DB.Tables.passwordResets.user_id, userID))
		.all();
}

function storedUser(userID: number) {
	return DB.instance().select().from(DB.Tables.users).where(eq(DB.Tables.users.id, userID)).get();
}

function sessionRow(session: SeededSession) {
	const id = AuthUtils.getTokenParts(session.token)?.id as string;
	return {
		id,
		get: () =>
			DB.instance().select().from(DB.Tables.sessions).where(eq(DB.Tables.sessions.id, id)).get(),
		set: (values: Partial<DB.Models.Session>) =>
			DB.instance().update(DB.Tables.sessions).set(values).where(eq(DB.Tables.sessions.id, id)).run(),
	};
}

async function adminToken() {
	const admin = await seedUser("admin");
	return (await seedSession(admin.id)).token;
}

describe("Password reset links", () => {
	test("a request without email configured creates no link and keeps the existing ones", async () => {
		expect(EmailService.isEnabled()).toBe(false);
		const user = await seedUser("user");
		insertResetLink(user.id, "setup");

		await makeAPIRequest(
			"/v1/auth/reset-password/request",
			{ method: "POST", body: { email: user.email } },
			200,
		);

		expect(resetLinksOf(user.id).map((link) => link.purpose)).toEqual(["setup"]);
	});

	describe("with email configured", () => {
		const capturedEmails: CapturedEmail[] = [];

		beforeAll(() => {
			EmailService.init(createMemoryTransport(capturedEmails));
		});

		afterAll(() => {
			EmailService.reset();
		});

		test("a request replaces earlier reset links, keeps setup links and ignores the email's case", async () => {
			const user = await seedUser("user");
			insertResetLink(user.id, "setup");
			const earlierResetToken = insertResetLink(user.id, "reset");

			await makeAPIRequest(
				"/v1/auth/reset-password/request",
				{ method: "POST", body: { email: user.email.toUpperCase() } },
				200,
			);

			const links = resetLinksOf(user.id);
			expect(links.map((link) => link.purpose).sort()).toEqual(["reset", "setup"]);
			expect(links.some((link) => link.token === hashResetToken(earlierResetToken))).toBe(false);
		});
	});

	test("a setup link sets the password and removes all of the user's links", async () => {
		const user = await seedUser("user");
		const setupToken = insertResetLink(user.id, "setup");
		insertResetLink(user.id, "reset");

		await makeAPIRequest(
			"/v1/auth/reset-password",
			{ method: "POST", body: { reset_token: setupToken, new_password: "a fresh setup passphrase" } },
			200,
		);

		expect(resetLinksOf(user.id)).toHaveLength(0);
		await makeAPIRequest(
			"/v1/auth/login",
			{ method: "POST", body: { username: user.username, password: "a fresh setup passphrase" } },
			200,
		);
	});

	test("a link used many times at once works once, with few password hashes", async () => {
		const user = await seedUser("user");
		const resetToken = insertResetLink(user.id, "reset");

		const hash = spyOn(Bun.password, "hash");
		try {
			const counts = await countStatuses(
				Array.from({ length: 12 }, (_, i) =>
					post("/v1/auth/reset-password", {
						reset_token: resetToken,
						new_password: `a fresh passphrase, number ${i}`,
					}),
				),
			);
			// Five are hashed; the first of them uses the link up.
			expect(counts).toEqual({ 200: 1, 400: 4, 429: 7 });
			expect(hash).toHaveBeenCalledTimes(5);
		} finally {
			hash.mockRestore();
		}
		expect(resetLinksOf(user.id)).toHaveLength(0);
	});

	test("invalid tokens are limited per client, not per token", async () => {
		const attemptFrom = (clientIP: string) =>
			API.getApp().request(
				"/v1/auth/reset-password",
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ reset_token: randomUUID(), new_password: "irrelevant passphrase" }),
				},
				{ clientIP },
			);

		for (let i = 0; i < 10; i++) {
			expect((await attemptFrom("203.0.113.7")).status).toBe(400);
		}
		const limited = await attemptFrom("203.0.113.7");
		expect(limited.status).toBe(429);
		expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);

		expect((await attemptFrom("203.0.113.8")).status).toBe(400);
	});
});

describe("Setting a password removes open reset links", () => {
	test("when users change their own password", async () => {
		const user = await seedUser("user");
		const session = await seedSession(user.id);
		insertResetLink(user.id, "reset");

		await makeAPIRequest(
			"/v1/account/password",
			{
				method: "PUT",
				authToken: session.token,
				body: { current_password: user.password, new_password: "another long passphrase" },
			},
			200,
		);

		expect(resetLinksOf(user.id)).toHaveLength(0);
	});

	test("when an admin sets it", async () => {
		const token = await adminToken();
		const user = await seedUser("user");
		insertResetLink(user.id, "reset");

		await makeAPIRequest(
			`/v1/admin/users/${user.id}/password`,
			{ method: "PUT", authToken: token, body: { password: "admin chosen passphrase" } },
			200,
		);

		expect(resetLinksOf(user.id)).toHaveLength(0);
	});
});

describe("Common passwords", () => {
	// Every handler that sets a password refuses them, with a message the frontend can show.
	const expectRefused = async (
		path: string,
		method: "POST" | "PUT",
		body: object,
		token?: string,
	) => {
		const res = await API.getApp().request(path, {
			method,
			headers: {
				"Content-Type": "application/json",
				...(token ? { Authorization: `Bearer ${token}` } : {}),
			},
			body: JSON.stringify(body),
		});
		expect(res.status).toBe(400);
		const response = (await res.json()) as { message?: string };
		expect(response.message).toBe(UserDataPolicies.COMMON_PASSWORD_MESSAGE);
	};

	test("are refused when users change their password", async () => {
		const user = await seedUser("user");
		const session = await seedSession(user.id);
		await expectRefused(
			"/v1/account/password",
			"PUT",
			{ current_password: user.password, new_password: "QAZWSXEDCRFVTGB" },
			session.token,
		);
	});

	test("are refused with a reset link", async () => {
		const user = await seedUser("user");
		const token = insertResetLink(user.id, "reset");
		await expectRefused("/v1/auth/reset-password", "POST", {
			reset_token: token,
			new_password: "1qaz2wsx3edc4rfv",
		});
		// The link stays usable.
		expect(resetLinksOf(user.id)).toHaveLength(1);
	});

	test("are refused when an admin creates a user or sets a password", async () => {
		const token = await adminToken();
		const user = await seedUser("user");
		await expectRefused(
			"/v1/admin/users",
			"POST",
			{
				username: `common_${randomUUID().slice(0, 8)}`,
				display_name: "Common",
				email: `${randomUUID()}@example.com`,
				role: "user",
				password: "123456789qwerty",
			},
			token,
		);
		await expectRefused(
			`/v1/admin/users/${user.id}/password`,
			"PUT",
			{ password: "1QAZ2WSX3EDC4RFV" },
			token,
		);
	});
});

describe("Account updates are an allow-list", () => {
	test("fields outside it are dropped, not written", async () => {
		const user = await seedUser("user");
		const session = await seedSession(user.id);

		await makeAPIRequest(
			"/v1/account",
			{
				method: "PUT",
				authToken: session.token,
				body: { display_name: "Renamed", role: "admin", current_password: user.password },
			},
			200,
		);
		expect(storedUser(user.id)?.role).toBe("user");
		expect(storedUser(user.id)?.display_name).toBe("Renamed");

		// Nothing allowed left: rejected.
		await makeAPIRequest(
			"/v1/account",
			{
				method: "PUT",
				authToken: session.token,
				body: { role: "admin", current_password: user.password },
			},
			400,
		);
		expect(storedUser(user.id)?.role).toBe("user");
	});
});

describe("Emails ignore case", () => {
	test("they are stored lower-cased and must be unique in any case", async () => {
		const token = await adminToken();
		const email = `${randomUUID()}@Example.COM`;
		const createUser = (email: string, expectedCode: number) =>
			makeAPIRequest(
				"/v1/admin/users",
				{
					method: "POST",
					authToken: token,
					body: {
						username: `case_${randomUUID().slice(0, 8)}`,
						display_name: "Case Test",
						email,
						role: "user",
						password: "a long enough passphrase",
					},
				},
				expectedCode,
			);

		const created = await createUser(email, 201);
		expect(created.email).toBe(email.toLowerCase());
		await createUser(email.toUpperCase(), 409);
	});

	test("an account can't take another user's email in a different case", async () => {
		const other = await seedUser("user");
		const user = await seedUser("user");
		const session = await seedSession(user.id);

		await makeAPIRequest(
			"/v1/account",
			{
				method: "PUT",
				authToken: session.token,
				body: { email: other.email.toUpperCase(), current_password: user.password },
			},
			409,
		);
	});

	test("the database refuses a case-only duplicate", async () => {
		const user = await seedUser("user");

		expect(() =>
			DB.instance()
				.insert(DB.Tables.users)
				.values({
					username: `dup_${randomUUID().slice(0, 8)}`,
					display_name: "Duplicate",
					email: user.email.toUpperCase(),
					password_hash: "unused",
				})
				.run(),
		).toThrow();
	});
});

describe("Admin user search", () => {
	test("treats % and _ as plain characters", async () => {
		const token = await adminToken();
		const withPercent = await seedUser("user", { display_name: "Sure 100% of the time" });
		const plain = await seedUser("user", { display_name: "Plain name" });

		const found = (await makeAPIRequest(
			`/v1/admin/users?search=${encodeURIComponent("%")}&limit=100`,
			{ authToken: token },
			200,
		)) as { id: number }[];

		const ids = found.map((user) => user.id);
		expect(ids).toContain(withPercent.id);
		expect(ids).not.toContain(plain.id);
	});
});

describe("Sessions", () => {
	const getSession = (token: string, expectedCode: number) =>
		makeAPIRequest("/v1/auth/session", { authToken: token }, expectedCode);

	test("end after the idle timeout", async () => {
		const session = await seedSession((await seedUser("user")).id);
		const row = sessionRow(session);
		row.set({ expires_at: Date.now() - 1000 });

		await getSession(session.token, 401);
		expect(row.get()).toBeUndefined();
	});

	test("end at the absolute timeout, however active", async () => {
		const session = await seedSession((await seedUser("user")).id);
		const row = sessionRow(session);
		row.set({ created_at: Date.now() - 31 * DAY_MS, expires_at: Date.now() + DAY_MS });

		await getSession(session.token, 401);
		expect(row.get()).toBeUndefined();
	});

	test("a request renews the idle timeout", async () => {
		const session = await seedSession((await seedUser("user")).id);
		const row = sessionRow(session);
		row.set({ expires_at: Date.now() + 60 * 60 * 1000 });

		const info = await getSession(session.token, 200);
		expect(info.expires_at).toBeGreaterThan(Date.now() + 6.9 * DAY_MS);
		expect(row.get()?.expires_at).toBe(info.expires_at);
	});

	test("renewal stops at the absolute timeout", async () => {
		const session = await seedSession((await seedUser("user")).id);
		const row = sessionRow(session);
		const createdAt = Date.now() - 29.5 * DAY_MS;
		row.set({ created_at: createdAt, expires_at: Date.now() + 60 * 1000 });

		await getSession(session.token, 200);
		expect(row.get()?.expires_at).toBe(createdAt + SessionHandler.SESSION_ABSOLUTE_TIMEOUT_MS);
	});

	test("a fresh session isn't written on every request", async () => {
		const session = await seedSession((await seedUser("user")).id);
		const row = sessionRow(session);
		const expiresAt = row.get()?.expires_at;

		await getSession(session.token, 200);
		expect(row.get()?.expires_at).toBe(expiresAt);
	});
});

describe("The public auth paths", () => {
	/** The status for `path`, a route or not, with `authorization` as the header. */
	const statusOf = async (path: string, authorization: string) =>
		(await API.getApp().request(path, { headers: { Authorization: authorization } })).status;

	test("ignore a token that doesn't work, and so does everything below them", async () => {
		for (const authorization of ["Bearer expired", "Basic dXNlcjpwYXNz"]) {
			expect(await statusOf("/v1/auth/methods", authorization)).toBe(200);
			expect(await statusOf("/v1/auth/methods/", authorization)).not.toBe(401);
			// No such routes: the request got past the check.
			expect(await statusOf("/v1/auth/login/history", authorization)).toBe(404);
		}
	});

	test("match whole segments: a route whose name only starts like one needs a token", async () => {
		for (const path of ["/v1/auth/login-history", "/v1/auth/methods2", "/v1/auth/oidc.json"]) {
			expect(await statusOf(path, "Bearer expired")).toBe(401);
			expect(await statusOf(path, "Basic dXNlcjpwYXNz")).toBe(401);
		}
		expect(await statusOf("/v1/auth", "Bearer expired")).toBe(401);
	});

	test("so a session with a temporary password can't use such a route either", async () => {
		const user = await seedUser("user");
		const session = await seedSession(user.id);
		sessionRow(session).set({ password_change_required: true });
		const authorization = `Bearer ${session.token}`;

		expect(await statusOf("/v1/auth/methods", authorization)).toBe(200);
		expect(await statusOf("/v1/auth/methods2", authorization)).toBe(403);
	});
});

describe("Security headers", () => {
	test("API responses get the base headers and a CSP that allows nothing", async () => {
		const res = await API.getApp().request("/health");
		expect(res.status).toBe(200);
		for (const [name, value] of Object.entries(SecurityHeaders.BASE)) {
			expect(res.headers.get(name)).toBe(value);
		}
		expect(res.headers.get("Content-Security-Policy")).toBe(SecurityHeaders.API_CSP);
		// HSTS is the reverse proxy's job.
		expect(res.headers.get("Strict-Transport-Security")).toBeNull();
	});

	test("error responses get them too", async () => {
		const res = await API.getApp().request("/v1/account");
		expect(res.status).toBe(401);
		expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(res.headers.get("Content-Security-Policy")).toBe(SecurityHeaders.API_CSP);
	});

	test("the API reference page gets no CSP, so Scalar can load", async () => {
		const res = await API.getApp().request("/docs/v1");
		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toStartWith("text/html");
		expect(res.headers.get("Content-Security-Policy")).toBeNull();
		expect(res.headers.get("X-Frame-Options")).toBe("DENY");
	});

	test("a header the route set itself is kept", async () => {
		const app = new Hono();
		app.use(SecurityHeaders.middleware());
		app.get("/file", (c) =>
			c.body("bytes", 200, { "Content-Type": "text/plain", "Content-Security-Policy": "sandbox" }),
		);

		const res = await app.request("/file");
		expect(res.headers.get("Content-Security-Policy")).toBe("sandbox");
		expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
	});
});

describe("The API server", () => {
	const serverFetch = (path: string) => API.getServerFetch()(new Request(`http://localhost${path}`));
	// Started by tests/helpers/preload.ts.
	const runningServer = "http://[::1]:12500";

	test("answers at / and again at /api", async () => {
		expect((await serverFetch("/health")).status).toBe(200);
		expect((await serverFetch("/api/health")).status).toBe(200);
		expect((await serverFetch("/api/v1/account")).status).toBe(401);
	});

	test("the redirect to the API reference keeps the prefix", async () => {
		expect((await serverFetch("/")).headers.get("Location")).toBe("/docs/v1");
		expect((await serverFetch("/api")).headers.get("Location")).toBe("/api/docs/v1");
	});

	test("only the /api segment counts as the prefix", async () => {
		expect((await serverFetch("/apihealth")).status).toBe(404);
	});

	test("start() serves both", async () => {
		expect((await fetch(`${runningServer}/health`)).status).toBe(200);
		expect((await fetch(`${runningServer}/api/health`)).status).toBe(200);
	});

	test("start() refuses a body over MAX_REQUEST_BODY_SIZE", async () => {
		// Bun answers 413 and closes the connection, so a client still sending sees the reset.
		const outcome = await fetch(`${runningServer}/v1/auth/login`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "x".repeat(API.MAX_REQUEST_BODY_SIZE + 1),
		}).then(
			(res) => res.status,
			() => "connection closed",
		);
		expect([413, "connection closed"]).toContain(outcome);
	});
});
