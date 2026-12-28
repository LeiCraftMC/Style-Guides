import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { DB } from "../../db";
import type { DrizzleDB } from "../../db/utils";
import { AuditLog } from "./auditLog";
import { Invitations } from "./invitations";

/**
 * What an admin handed out that would still let someone in after they lose the admin role: open
 * invitations, and links to choose an account's password, which can come back to the admin.
 */
export class AdminGrants {
	/**
	 * Revoke them all. Call it in the transaction that demotes, disables or deletes the admin. Each
	 * one is audited with its reason, by the request's user, or by the server itself without `c` (a
	 * provider's role).
	 */
	static revoke(
		c: Context | null,
		adminID: number,
		reason: AdminGrants.Reason,
		tx: DrizzleDB = DB.instance(),
	) {
		Invitations.revokeSentBy(c, adminID, `inviter_${reason}`, tx);

		const links = tx
			.delete(DB.Tables.passwordResets)
			.where(eq(DB.Tables.passwordResets.issued_by, adminID))
			.returning({ user_id: DB.Tables.passwordResets.user_id })
			.all();
		for (const link of links) {
			AuditLog.record(
				c,
				{
					action: "user.password_link_revoke",
					target: { type: "user", id: link.user_id },
					details: { reason: `issuer_${reason}` },
				},
				tx,
			);
		}
	}
}

export namespace AdminGrants {
	/** How the admin lost the role: `demoted` includes a provider that gives them another one. */
	export type Reason = "demoted" | "disabled" | "deleted";
}
