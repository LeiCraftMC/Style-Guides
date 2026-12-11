import { describe, expect, test } from "bun:test";
import { auditActionLabel, auditDetailLines } from "../app/utils/auditLog";

describe("Audit log display", () => {
	test("labels known actions and shows unknown ones as they are", () => {
		expect(auditActionLabel("auth.login")).toBe("Sign-in");
		expect(auditActionLabel("billing.refund")).toBe("billing.refund");
	});

	test("describes each detail on one line", () => {
		expect(
			auditDetailLines({
				role: { from: "user", to: "admin" },
				reason: "rate_limited",
				display_name: "changed",
				expires_at: null,
			}),
		).toEqual([
			"role: user → admin",
			"reason: rate limited",
			"display name: changed",
			"expires at: none",
		]);
		expect(auditDetailLines(null)).toEqual([]);
	});
});
