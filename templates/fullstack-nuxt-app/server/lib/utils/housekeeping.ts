import { lte, or } from "drizzle-orm";
import { SessionHandler } from "../api/utils/authHandler";
import { DB } from "../db";
import { Logger } from "./logger";

/**
 * Deletes rows that can't be used any more. Correctness doesn't depend on it — expired rows are
 * already refused where they're read — it keeps the tables from growing forever. The nightly cron
 * job runs it (`utils/cron.ts`).
 */
export class Housekeeping {
	static run(now: number = Date.now()) {
		const removed = DB.transaction((tx) => {
			const sessions = tx
				.delete(DB.Tables.sessions)
				.where(
					or(
						lte(DB.Tables.sessions.expires_at, now),
						lte(DB.Tables.sessions.created_at, now - SessionHandler.SESSION_ABSOLUTE_TIMEOUT_MS),
					),
				)
				.returning({ id: DB.Tables.sessions.id })
				.all().length;

			const passwordResets = tx
				.delete(DB.Tables.passwordResets)
				.where(lte(DB.Tables.passwordResets.expires_at, now))
				.returning({ token: DB.Tables.passwordResets.token })
				.all().length;

			return { sessions, passwordResets };
		});

		if (removed.sessions > 0 || removed.passwordResets > 0) {
			Logger.info(
				`Housekeeping removed ${removed.sessions} expired sessions and ${removed.passwordResets} expired password-reset links.`,
			);
		}

		return removed;
	}
}
