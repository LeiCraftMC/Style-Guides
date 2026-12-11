import { and, isNotNull, lte, or } from "drizzle-orm";
import { SessionHandler } from "../api/utils/authHandler";
import { DB } from "../db";
import { ConfigHandler } from "./config";
import { Logger } from "./logger";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Deletes rows that can't be used any more and applies the audit log's retention. Login and the
 * other readers already refuse expired rows, so correctness doesn't depend on it; it keeps the
 * tables from growing forever and personal data from staying longer than configured. The nightly
 * cron job runs it (`utils/cron.ts`).
 */
export class Housekeeping {
	static run(now: number = Date.now()) {
		const config = ConfigHandler.getConfig();
		const auditRetentionDays = config?.AUDIT_LOG_RETENTION_DAYS ?? 365;
		const auditIPRetentionDays = config?.AUDIT_LOG_IP_RETENTION_DAYS ?? 30;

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

			const auditEntries =
				auditRetentionDays > 0
					? tx
							.delete(DB.Tables.auditLog)
							.where(lte(DB.Tables.auditLog.created_at, now - auditRetentionDays * DAY_MS))
							.returning({ id: DB.Tables.auditLog.id })
							.all().length
					: 0;

			const auditAddresses =
				auditIPRetentionDays > 0
					? tx
							.update(DB.Tables.auditLog)
							.set({ ip: null, user_agent: null })
							.where(
								and(
									lte(DB.Tables.auditLog.created_at, now - auditIPRetentionDays * DAY_MS),
									or(isNotNull(DB.Tables.auditLog.ip), isNotNull(DB.Tables.auditLog.user_agent)),
								),
							)
							.returning({ id: DB.Tables.auditLog.id })
							.all().length
					: 0;

			return { sessions, passwordResets, auditEntries, auditAddresses };
		});

		if (Object.values(removed).some((count) => count > 0)) {
			Logger.info(
				`Housekeeping removed ${removed.sessions} expired sessions, ${removed.passwordResets} expired password-reset links and ${removed.auditEntries} audit log entries, and cleared the addresses of ${removed.auditAddresses} more.`,
			);
		}

		return removed;
	}
}
