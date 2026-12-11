import { describe, expect, test } from "bun:test";
import { randomUUID } from "crypto";
import { eq } from "drizzle-orm";
import { AuthUtils } from "../server/lib/api/utils/authHandler";
import { RateLimiter } from "../server/lib/api/utils/rateLimiter";
import { hashResetToken } from "../server/lib/api/versions/v1/routes/auth/reset-password";
import { DB } from "../server/lib/db";
import { ConfigHandler } from "../server/lib/utils/config";
import { Housekeeping } from "../server/lib/utils/housekeeping";
import { seedSession, seedUser } from "./helpers/seed";

const DAY_MS = 24 * 60 * 60 * 1000;

function newUserValues() {
	return {
		username: `tx_${randomUUID().slice(0, 8)}`,
		display_name: "Transaction Test",
		email: `${randomUUID()}@example.com`,
		password_hash: "unused",
	};
}

function userByUsername(username: string) {
	return DB.instance()
		.select()
		.from(DB.Tables.users)
		.where(eq(DB.Tables.users.username, username))
		.get();
}

describe("DB.transaction", () => {
	test("returns the callback's result", () => {
		const values = newUserValues();
		const id = DB.transaction((tx) => tx.insert(DB.Tables.users).values(values).returning().get().id);
		expect(userByUsername(values.username)?.id).toBe(id);
	});

	test("rolls back when the callback throws", () => {
		const values = newUserValues();
		expect(() =>
			DB.transaction((tx) => {
				tx.insert(DB.Tables.users).values(values).run();
				throw new Error("boom");
			}),
		).toThrow("boom");
		expect(userByUsername(values.username)).toBeUndefined();
	});

	test("refuses an async callback and rolls back what it already did", () => {
		const values = newUserValues();
		expect(() =>
			// @ts-expect-error -- an async callback is a type error, too
			DB.transaction(async (tx) => {
				tx.insert(DB.Tables.users).values(values).run();
			}),
		).toThrow("must be synchronous");
		expect(userByUsername(values.username)).toBeUndefined();
	});

	test("afterCommit runs once the transaction commits, never for a rollback", () => {
		const calls: string[] = [];

		DB.transaction(() => {
			DB.afterCommit(() => calls.push("committed"));
			expect(calls).toEqual([]);
		});
		expect(() =>
			DB.transaction(() => {
				DB.afterCommit(() => calls.push("rolled back"));
				throw new Error("undo");
			}),
		).toThrow("undo");
		DB.afterCommit(() => calls.push("outside a transaction"));

		expect(calls).toEqual(["committed", "outside a transaction"]);
	});

	test("afterCommit drops the callbacks of a nested transaction that rolled back", () => {
		const calls: string[] = [];

		DB.transaction(() => {
			DB.afterCommit(() => calls.push("outer"));
			expect(() =>
				DB.transaction(() => {
					DB.afterCommit(() => calls.push("inner"));
					throw new Error("inner");
				}),
			).toThrow("inner");
		});

		expect(calls).toEqual(["outer"]);
	});

	test("a failing afterCommit callback leaves the change committed", () => {
		const values = newUserValues();
		DB.transaction((tx) => {
			tx.insert(DB.Tables.users).values(values).run();
			DB.afterCommit(() => {
				throw new Error("mail server down");
			});
		});
		expect(userByUsername(values.username)).toBeDefined();
	});
});

describe("RateLimiter", () => {
	test("allows max attempts per key and window", () => {
		const limiter = new RateLimiter({ windowMs: 60_000, max: 2 });
		expect(limiter.tryHit("a")).not.toBeNull();
		expect(limiter.tryHit("a")).not.toBeNull();
		expect(limiter.tryHit("a")).toBeNull();
		expect(limiter.isLimited("a")).toBe(true);
		expect(limiter.tryHit("b")).not.toBeNull();
	});

	test("release takes one attempt back, clear the whole window", () => {
		const limiter = new RateLimiter({ windowMs: 60_000, max: 5 });
		const first = limiter.hit("k");
		limiter.hit("k");
		limiter.release(first);
		expect(limiter.count("k")).toBe(1);
		limiter.clear(first);
		expect(limiter.count("k")).toBe(0);
	});

	test("starts a new window after windowMs, and an old window's release doesn't touch it", async () => {
		const limiter = new RateLimiter({ windowMs: 20, max: 1 });
		const old = limiter.hit("k");
		expect(limiter.isLimited("k")).toBe(true);

		await Bun.sleep(40);
		expect(limiter.isLimited("k")).toBe(false);
		limiter.hit("k");
		limiter.release(old);
		expect(limiter.count("k")).toBe(1);
	});

	test("drops the oldest windows at maxKeys", () => {
		const limiter = new RateLimiter({ windowMs: 60_000, max: 1, maxKeys: 3 });
		for (const key of ["a", "b", "c", "d"]) limiter.hit(key);
		expect(limiter.count("a")).toBe(0);
		expect(limiter.count("d")).toBe(1);
	});
});

describe("Housekeeping", () => {
	test("deletes expired sessions and reset links, keeps valid ones", async () => {
		const user = await seedUser("user");
		const sessionID = async () =>
			AuthUtils.getTokenParts((await seedSession(user.id)).token)?.id as string;
		const sessionExists = (id: string) =>
			DB.instance().select().from(DB.Tables.sessions).where(eq(DB.Tables.sessions.id, id)).get() !==
			undefined;

		const live = await sessionID();
		const idle = await sessionID();
		const tooOld = await sessionID();
		DB.instance()
			.update(DB.Tables.sessions)
			.set({ expires_at: Date.now() - 1000 })
			.where(eq(DB.Tables.sessions.id, idle))
			.run();
		DB.instance()
			.update(DB.Tables.sessions)
			.set({ created_at: Date.now() - 31 * DAY_MS })
			.where(eq(DB.Tables.sessions.id, tooOld))
			.run();

		const resetLink = (expiresAt: number) => {
			const token = hashResetToken(randomUUID());
			DB.instance()
				.insert(DB.Tables.passwordResets)
				.values({ token, user_id: user.id, expires_at: expiresAt })
				.run();
			return token;
		};
		const validLink = resetLink(Date.now() + DAY_MS);
		const expiredLink = resetLink(Date.now() - 1000);
		const linkExists = (token: string) =>
			DB.instance()
				.select()
				.from(DB.Tables.passwordResets)
				.where(eq(DB.Tables.passwordResets.token, token))
				.get() !== undefined;

		const removed = Housekeeping.run();

		expect(removed.sessions).toBeGreaterThanOrEqual(2);
		expect(removed.passwordResets).toBeGreaterThanOrEqual(1);
		expect(sessionExists(live)).toBe(true);
		expect(sessionExists(idle)).toBe(false);
		expect(sessionExists(tooOld)).toBe(false);
		expect(linkExists(validLink)).toBe(true);
		expect(linkExists(expiredLink)).toBe(false);
	});
});

describe("Config", () => {
	const items = ConfigHandler.schema.schema;

	test("an empty number or string counts as unset", () => {
		const smtpPort = items.SMTP_PORT.parse("");
		expect(smtpPort.success && smtpPort.data).toBeUndefined();
		const dbPath = items.DB_PATH.parse(" ");
		expect(dbPath.success && dbPath.data).toBe("./data/db.sqlite");
		// A required string stays required.
		expect(items.APP_URL.parse("").success).toBe(false);
	});

	test("an empty boolean or enum still fails (docs/17 #20)", () => {
		expect(items.API_DISABLE_DOCS.parse("").success).toBe(false);
		expect(items.LOG_LEVEL.parse("").success).toBe(false);
	});
});

describe("SQLite settings", () => {
	test("WAL journal and a busy timeout", () => {
		const client = DB.instance().$client;
		expect(client.query("PRAGMA journal_mode;").get()).toEqual({ journal_mode: "wal" });
		expect(client.query("PRAGMA busy_timeout;").get()).toEqual({ timeout: 5000 });
	});
});
