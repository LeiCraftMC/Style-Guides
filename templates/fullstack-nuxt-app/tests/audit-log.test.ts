import { describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "crypto";
import { and, desc, eq, gt, or } from "drizzle-orm";
import { Hono } from "hono";
import { API } from "../server/lib/api";
import { AuditLog } from "../server/lib/api/utils/auditLog";
import { AuthUtils } from "../server/lib/api/utils/authHandler";
import type { AdminAuditLogModel } from "../server/lib/api/versions/v1/routes/admin/audit-log/model";
import { DB } from "../server/lib/db";
import { Housekeeping } from "../server/lib/utils/housekeeping";
import { Logger } from "../server/lib/utils/logger";
import { makeAPIRequest } from "./helpers/api";
import { seedSession, seedUser } from "./helpers/seed";

const DAY_MS = 24 * 60 * 60 * 1000;
const log = DB.Tables.auditLog;

// Failure entries are limited per client, and requests without an address share one bucket with
// the rest of the test run. So each test sends from an address of its own: a random /64 (clients
// are counted by /64) of the IPv6 documentation prefix, which no other test file uses.
function nextClientIP() {
	const hex = randomUUID().replaceAll("-", "");
	return `2001:db8:${hex.slice(0, 4)}:${hex.slice(4, 8)}::1`;
}

function login(clientIP: string, username: string, password: string) {
	return API.getApp().request(
		"/v1/auth/login",
		{
			method: "POST",
			headers: { "Content-Type": "application/json", "User-Agent": "audit-test" },
			body: JSON.stringify({ username, password }),
		},
		{ clientIP },
	);
}

function latestID() {
	return (
		DB.instance().select({ id: log.id }).from(log).orderBy(desc(log.id)).limit(1).get()?.id ?? 0
	);
}

function entriesAfter(id: number) {
	return DB.instance().select().from(log).where(gt(log.id, id)).orderBy(log.id).all();
}

/** Entries by or about the user, newest first. */
function entriesFor(userID: number) {
	return DB.instance()
		.select()
		.from(log)
		.where(
			or(
				eq(log.actor_user_id, userID),
				and(eq(log.target_type, "user"), eq(log.target_id, String(userID))),
			),
		)
		.orderBy(desc(log.id))
		.all();
}

async function adminToken() {
	const admin = await seedUser("admin");
	return (await seedSession(admin.id)).token;
}

describe("Audit log entries", () => {
	test("a login records the user, the session it created and the client", async () => {
		const user = await seedUser("user");
		const clientIP = nextClientIP();

		const res = await login(clientIP, user.username, user.password);
		expect(res.status).toBe(200);
		const { data } = (await res.json()) as { data: { token: string } };

		const [entry] = entriesFor(user.id);
		expect(entry).toMatchObject({
			action: "auth.login",
			outcome: "success",
			actor_type: "user",
			actor_user_id: user.id,
			actor_label: user.username,
			auth_context_id: AuthUtils.getTokenParts(data.token)?.id,
			ip: clientIP,
			user_agent: "audit-test",
		});
	});

	test("a failed login names the account, never the typed name", async () => {
		const user = await seedUser("user");
		expect((await login(nextClientIP(), user.username, "not the right password")).status).toBe(401);
		expect(entriesFor(user.id)[0]).toMatchObject({
			action: "auth.login",
			outcome: "failure",
			actor_type: "anonymous",
			target_type: "user",
			target_id: String(user.id),
			details: { reason: "invalid_credentials" },
		});

		const typedName = `nobody_${randomUUID()}`;
		const before = latestID();
		expect((await login(nextClientIP(), typedName, "not the right password")).status).toBe(401);
		const added = entriesAfter(before);
		expect(added).toHaveLength(1);
		expect(added[0]).toMatchObject({ action: "auth.login", outcome: "failure", target_type: null });
		expect(JSON.stringify(added[0])).not.toContain(typedName);
	});

	test("a rate-limited login is recorded as denied", async () => {
		const clientIP = nextClientIP();
		const username = `limited_${randomUUID().slice(0, 8)}`;
		for (let attempt = 0; attempt < 5; attempt++) {
			expect((await login(clientIP, username, "not the right password")).status).toBe(401);
		}
		expect((await login(clientIP, username, "not the right password")).status).toBe(429);

		const [entry] = DB.instance()
			.select()
			.from(log)
			.where(eq(log.ip, clientIP))
			.orderBy(desc(log.id))
			.all();
		expect(entry).toMatchObject({
			action: "auth.login",
			outcome: "denied",
			details: { reason: "rate_limited" },
		});
	});

	test("account actions are recorded: API keys, logout, password change", async () => {
		const user = await seedUser("user");
		const session = await seedSession(user.id);
		const other = await seedSession(user.id);

		const key = await makeAPIRequest<{ id: string }>(
			"/v1/account/apikeys",
			{ method: "POST", authToken: session.token, body: { description: "ci", expires_at: "30d" } },
			200,
		);
		await makeAPIRequest(
			`/v1/account/apikeys/${key.id}`,
			{ method: "DELETE", authToken: session.token },
			200,
		);
		await makeAPIRequest("/v1/auth/logout", { method: "POST", authToken: other.token }, 200);
		await makeAPIRequest(
			"/v1/account/password",
			{
				method: "PUT",
				authToken: session.token,
				body: { current_password: user.password, new_password: "a brand new passphrase" },
			},
			200,
		);

		const actions = entriesFor(user.id).map((entry) => entry.action);
		expect(actions.slice(0, 4)).toEqual([
			"password.change",
			"auth.logout",
			"api_key.delete",
			"api_key.create",
		]);
		const keyEntry = entriesFor(user.id).find((entry) => entry.action === "api_key.create");
		expect(keyEntry).toMatchObject({ target_type: "api_key", target_id: key.id, target_label: "ci" });
	});

	test("an admin's role change records the old and new role", async () => {
		const token = await adminToken();
		const user = await seedUser("user");

		await makeAPIRequest(
			`/v1/admin/users/${user.id}`,
			{ method: "PUT", authToken: token, body: { role: "admin" } },
			200,
		);

		expect(entriesFor(user.id)[0]).toMatchObject({
			action: "user.update",
			actor_type: "user",
			target_label: user.username,
			details: { role: { from: "user", to: "admin" } },
		});
	});

	test("entries outlive the account they are about", async () => {
		const user = await seedUser("user");
		const session = await seedSession(user.id);

		await makeAPIRequest("/v1/account", { method: "DELETE", authToken: session.token }, 200);

		expect(entriesFor(user.id)[0]).toMatchObject({
			action: "account.delete",
			actor_user_id: user.id,
			actor_label: user.username,
			target_label: user.username,
		});
	});
});

describe("Audit log writes", () => {
	test("an entry rolls back with its change", () => {
		const before = latestID();
		expect(() =>
			DB.transaction((tx) => {
				AuditLog.record(null, { action: "user.create" }, tx);
				throw new Error("undo");
			}),
		).toThrow("undo");
		expect(entriesAfter(before)).toHaveLength(0);
	});

	test("a failed entry undoes the change", () => {
		const username = `atomic_${randomUUID().slice(0, 8)}`;
		expect(() =>
			DB.transaction((tx) => {
				tx
					.insert(DB.Tables.users)
					.values({
						username,
						display_name: "Atomic",
						email: `${randomUUID()}@example.com`,
						password_hash: "unused",
					})
					.run();
				// NOT NULL violation: the entry can't be written.
				AuditLog.record(null, { action: null as unknown as AuditLog.Action }, tx);
			}),
		).toThrow();

		const user = DB.instance()
			.select()
			.from(DB.Tables.users)
			.where(eq(DB.Tables.users.username, username))
			.get();
		expect(user).toBeUndefined();
	});

	test("the log line follows the commit and leaves out IP address and user agent", async () => {
		const lines: string[] = [];
		const spy = spyOn(Logger, "info").mockImplementation((...args: unknown[]) => {
			lines.push(String(args[0]));
		});

		try {
			const clientIP = nextClientIP();
			const app = new Hono();
			app.post("/", (c) => {
				DB.transaction((tx) => {
					AuditLog.record(c, { action: "password.reset_request" }, tx);
					// Not written before the transaction has committed.
					expect(lines).toHaveLength(0);
				});
				return c.text("ok");
			});

			const before = latestID();
			await app.request("/", { method: "POST", headers: { "User-Agent": "line-test" } }, { clientIP });

			const [entry] = entriesAfter(before);
			expect(entry).toMatchObject({ ip: clientIP, user_agent: "line-test" });
			expect(lines).toHaveLength(1);
			expect(lines[0]).toStartWith("[audit] ");
			expect(lines[0]).toContain('"action":"password.reset_request"');
			expect(lines[0]).not.toContain(clientIP);
			expect(lines[0]).not.toContain("line-test");
		} finally {
			spy.mockRestore();
		}
	});

	test("failed attempts past the limit are dropped, per client", async () => {
		const app = new Hono();
		app.post("/", (c) => {
			AuditLog.recordFailure(c, { action: "auth.login" });
			return c.text("ok");
		});

		const flooding = nextClientIP();
		for (let attempt = 0; attempt < AuditLog.FAILURES_PER_CLIENT + 5; attempt++) {
			await app.request("/", { method: "POST" }, { clientIP: flooding });
		}
		const other = nextClientIP();
		await app.request("/", { method: "POST" }, { clientIP: other });

		const countFrom = (ip: string) =>
			DB.instance().select({ id: log.id }).from(log).where(eq(log.ip, ip)).all().length;
		expect(countFrom(flooding)).toBe(AuditLog.FAILURES_PER_CLIENT);
		expect(countFrom(other)).toBe(1);
	});
});

describe("Audit log retention", () => {
	test("Housekeeping deletes old entries and clears old addresses", () => {
		const now = Date.now();
		const insert = (age: number) =>
			DB.instance()
				.insert(log)
				.values({
					created_at: now - age,
					actor_type: "anonymous",
					action: "auth.login",
					outcome: "failure",
					ip: "203.0.113.50",
					user_agent: "retention-test",
				})
				.returning({ id: log.id })
				.get().id;

		const expired = insert(366 * DAY_MS);
		const old = insert(31 * DAY_MS);
		const recent = insert(DAY_MS);

		const removed = Housekeeping.run(now);
		expect(removed.auditEntries).toBeGreaterThanOrEqual(1);
		expect(removed.auditAddresses).toBeGreaterThanOrEqual(1);

		const row = (id: number) => DB.instance().select().from(log).where(eq(log.id, id)).get();
		expect(row(expired)).toBeUndefined();
		expect(row(old)).toMatchObject({ ip: null, user_agent: null, action: "auth.login" });
		expect(row(recent)).toMatchObject({ ip: "203.0.113.50", user_agent: "retention-test" });
	});
});

describe("GET /v1/admin/audit-log", () => {
	function recordFor(userID: number, action: AuditLog.Action) {
		DB.transaction((tx) =>
			AuditLog.record(null, { action, target: { type: "user", id: userID } }, tx),
		);
		return latestID();
	}

	test("pages newest first", async () => {
		const token = await adminToken();
		const user = await seedUser("user");
		const first = recordFor(user.id, "user.update");
		const second = recordFor(user.id, "user.update");
		const third = recordFor(user.id, "user.update");

		const page1 = await makeAPIRequest<AdminAuditLogModel.List.Response>(
			`/v1/admin/audit-log?user_id=${user.id}&limit=2`,
			{ authToken: token },
			200,
		);
		expect(page1.items.map((entry) => entry.id)).toEqual([third, second]);
		expect(page1.next_cursor).toBe(second);

		const page2 = await makeAPIRequest<AdminAuditLogModel.List.Response>(
			`/v1/admin/audit-log?user_id=${user.id}&limit=2&before=${page1.next_cursor}`,
			{ authToken: token },
			200,
		);
		expect(page2.items.map((entry) => entry.id)).toEqual([first]);
		expect(page2.next_cursor).toBeNull();
	});

	test("filters by action, or by the part before the dot", async () => {
		const token = await adminToken();
		const user = await seedUser("user");
		recordFor(user.id, "auth.login");
		recordFor(user.id, "auth.logout");
		recordFor(user.id, "api_key.create");

		const list = (action: string) =>
			makeAPIRequest<AdminAuditLogModel.List.Response>(
				`/v1/admin/audit-log?user_id=${user.id}&action=${action}`,
				{ authToken: token },
				200,
			);

		expect((await list("auth")).items.map((entry) => entry.action)).toEqual([
			"auth.logout",
			"auth.login",
		]);
		expect((await list("auth.login")).items).toHaveLength(1);
		expect((await list("au")).items).toHaveLength(0);
	});

	test("is for admins only", async () => {
		const user = await seedUser("user");
		const session = await seedSession(user.id);
		await makeAPIRequest("/v1/admin/audit-log", { authToken: session.token }, 403);
	});
});
