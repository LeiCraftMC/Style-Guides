import { and, isNotNull, isNull, lte, or } from "drizzle-orm";
import { SessionHandler } from "../api/utils/authHandler";
import { Invitations } from "../api/utils/invitations";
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

			// Expired invitations stay listed (to be sent again) for a while; accepted ones lose the
			// address after the same time.
			const keepSince = now - Invitations.RETENTION_MS;
			const invitations = tx
				.delete(DB.Tables.invitations)
				.where(
					and(
						isNull(DB.Tables.invitations.accepted_at),
						lte(DB.Tables.invitations.expires_at, keepSince),
					),
				)
				.returning({ id: DB.Tables.invitations.id })
				.all().length;
			tx
				.update(DB.Tables.invitations)
				.set({ email: null })
				.where(
					and(lte(DB.Tables.invitations.accepted_at, keepSince), isNotNull(DB.Tables.invitations.email)),
				)
				.run();

			const signups = tx
				.delete(DB.Tables.signups)
				.where(lte(DB.Tables.signups.expires_at, now))
				.returning({ id: DB.Tables.signups.id })
				.all().length;
			tx.delete(DB.Tables.signupLinks).where(lte(DB.Tables.signupLinks.expires_at, now)).run();
			tx
				.delete(DB.Tables.emailVerifications)
				.where(lte(DB.Tables.emailVerifications.expires_at, now))
				.run();

			return { sessions, passwordResets, auditEntries, auditAddresses, invitations, signups };
		});

		if (Object.values(removed).some((count) => count > 0)) {
			Logger.info(
				`Housekeeping removed ${removed.sessions} expired sessions, ${removed.passwordResets} expired password-reset links, ${removed.invitations} expired invitations, ${removed.signups} expired sign-ups and ${removed.auditEntries} audit log entries, and cleared the addresses of ${removed.auditAddresses} more.`,
			);
		}

		return removed;
	}
}
