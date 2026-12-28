import { describe, expect, test } from "bun:test";
import { AUDIT_ACTION_GROUPS, auditActionLabel, auditDetailLines } from "../app/utils/auditLog";

describe("Audit log display", () => {
	test("labels known actions and shows unknown ones as they are", () => {
		expect(auditActionLabel("auth.login")).toBe("Sign-in");
		expect(auditActionLabel("audit.failures_suppressed")).toBe("More failed attempts, not listed");
		expect(auditActionLabel("billing.refund")).toBe("billing.refund");
	});

	test("filters by an action's prefix, the audit log's own entries too", () => {
		expect(AUDIT_ACTION_GROUPS.map((group) => group.value)).toContain("audit");
	});

	test("spells out the reasons the server revokes an invitation for", () => {
		expect(auditDetailLines({ reason: "inviter_demoted" })).toEqual([
			"reason: the inviting admin is no longer an admin",
		]);
		expect(auditDetailLines({ reason: "inviter_disabled" })).toEqual([
			"reason: the inviting admin was disabled",
		]);
		expect(auditDetailLines({ reason: "inviter_deleted" })).toEqual([
			"reason: the inviting admin was deleted",
		]);
		// Only as a reason: the same word elsewhere stays as it is.
		expect(auditDetailLines({ note: "inviter_deleted" })).toEqual(["note: inviter deleted"]);
	});

	test("spells out why an attempt was refused", () => {
		expect(auditDetailLines({ reason: "inviter_not_admin" })).toEqual([
			"reason: the inviting admin can no longer invite",
		]);
		expect(auditDetailLines({ reason: "rate_limited" })).toEqual(["reason: too many attempts"]);
		expect(auditDetailLines({ reason: "account_email_unverified" })).toEqual([
			"reason: the account's email address isn't verified",
		]);
		expect(auditDetailLines({ reason: "provider_link_gone" })).toEqual([
			"reason: the provider was unlinked meanwhile",
		]);
	});

	test("shows the limit past which failed attempts aren't listed", () => {
		expect(auditDetailLines({ limit: 20, window_minutes: 15 })).toEqual([
			"limit: 20",
			"window minutes: 15",
		]);
	});

	test("describes each detail on one line", () => {
		expect(
			auditDetailLines({
				role: { from: "user", to: "admin" },
				reason: "wrong_current_password",
				display_name: "changed",
				expires_at: null,
			}),
		).toEqual([
			"role: user → admin",
			"reason: wrong current password",
			"display name: changed",
			"expires at: none",
		]);
		expect(auditDetailLines(null)).toEqual([]);
	});
});
