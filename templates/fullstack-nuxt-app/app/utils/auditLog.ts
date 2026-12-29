/**
 * Display helpers for the audit log. The backend stores actions as codes (`auth.login`), so the
 * labels live here; an action without a label shows its code.
 */
import type { AuditLogEntry } from "./featureTypes";
import { formatDate } from "./format";

const ACTION_LABELS: Record<string, string> = {
	"auth.login": "Sign-in",
	"auth.logout": "Sign-out",
	"session.revoke": "Session signed out",
	"password.change": "Password change",
	"password.reset_request": "Password reset request",
	"password.reset": "Password reset",
	"api_key.create": "API key created",
	"api_key.delete": "API key deleted",
	"account.update": "Profile update",
	"account.email_change_request": "Email change requested",
	"account.email_change": "Email changed",
	"account.email_change_cancel": "Email change cancelled",
	"account.email_verify": "Email verified",
	"account.signup": "Signed up",
	"account.delete": "Account deleted",
	"two_factor.totp_enable": "Authenticator app set up",
	"two_factor.totp_disable": "Authenticator app removed",
	"two_factor.recovery_codes": "New recovery codes",
	"two_factor.confirm": "Second factor confirmation",
	"passkey.create": "Passkey added",
	"passkey.delete": "Passkey removed",
	"two_factor.oidc_enable": "Second factor after providers on",
	"two_factor.oidc_disable": "Second factor after providers off",
	"oidc_link.create": "Provider linked",
	"oidc_link.delete": "Provider unlinked",
	"user.create": "User created",
	"user.update": "User updated",
	"user.disable": "User disabled",
	"user.enable": "User enabled",
	"user.sign_out": "Signed out everywhere",
	"user.password_link": "Password link sent",
	"user.password_link_revoke": "Password link revoked",
	"user.password_set": "Temporary password set",
	"user.two_factor_reset": "Two-factor reset",
	"user.email_confirm": "Email address confirmed by an admin",
	"user.oidc_unlink": "Provider unlinked by an admin",
	"user.delete": "User deleted",
	"invitation.create": "Invitation sent",
	"invitation.resend": "Invitation sent again",
	"invitation.revoke": "Invitation revoked",
	"invitation.accept": "Invitation accepted",
	"signup.approve": "Sign-up approved",
	"signup.reject": "Sign-up rejected",
	// Written once when a client reaches its limit of listed failures (`details.limit` within
	// `details.window_minutes`): the rest are only in the server's log.
	"audit.failures_suppressed": "More failed attempts, not listed",
};

/** Reasons (`details.reason`) that read better as words than as their code. */
const REASON_LABELS: Record<string, string> = {
	// Invitations the server revoked because the admin who sent them stopped being one.
	inviter_demoted: "the inviting admin is no longer an admin",
	inviter_disabled: "the inviting admin was disabled",
	inviter_deleted: "the inviting admin was deleted",
	// An invitation accepted after that, when the role was taken some other way.
	inviter_not_admin: "the inviting admin can no longer invite",
	// Refused unchecked: too many failures (passwords, codes, links) for the account or the client.
	rate_limited: "too many attempts",
	// A provider's sign-in isn't linked by email to an account whose address nobody confirmed.
	account_email_unverified: "the account's email address isn't verified",
	// The provider was unlinked before the second step of its sign-in.
	provider_link_gone: "the provider was unlinked meanwhile",
};

/** Filter choices: the part of an action before the dot matches all of its actions. */
export const AUDIT_ACTION_GROUPS = [
	{ label: "All actions", value: "all" },
	{ label: "Sign-in and sign-out", value: "auth" },
	{ label: "Sessions", value: "session" },
	{ label: "Passwords", value: "password" },
	{ label: "API keys", value: "api_key" },
	{ label: "Own account", value: "account" },
	{ label: "Two-factor", value: "two_factor" },
	{ label: "Passkeys", value: "passkey" },
	{ label: "Sign-in providers", value: "oidc_link" },
	{ label: "User management", value: "user" },
	{ label: "Invitations", value: "invitation" },
	{ label: "Sign-ups", value: "signup" },
	{ label: "Audit log", value: "audit" },
];

export const AUDIT_OUTCOMES = [
	{ label: "All outcomes", value: "all" },
	{ label: "Success", value: "success" },
	{ label: "Failure", value: "failure" },
	{ label: "Denied", value: "denied" },
];

export function auditActionLabel(action: string): string {
	return ACTION_LABELS[action] ?? action;
}

export function auditOutcomeColor(
	outcome: AuditLogEntry["outcome"],
): "success" | "warning" | "error" {
	switch (outcome) {
		case "success":
			return "success";
		case "failure":
			return "warning";
		default:
			return "error";
	}
}

/** One readable line per detail, e.g. `role: user → admin` or `reason: too many attempts`. */
export function auditDetailLines(details: AuditLogEntry["details"]): string[] {
	if (!details) return [];
	return Object.entries(details).map(([key, value]) => {
		const reason = key === "reason" && typeof value === "string" ? REASON_LABELS[value] : undefined;
		return `${key.replaceAll("_", " ")}: ${reason ?? describe(value)}`;
	});
}

function describe(value: unknown): string {
	if (value === null || value === undefined) return "none";
	if (typeof value === "object" && "from" in value && "to" in value) {
		return `${describe(value.from)} → ${describe(value.to)}`;
	}
	if (typeof value === "string") return value.replaceAll("_", " ");
	// Millisecond timestamps (e.g. an API key's `expires_at`).
	if (typeof value === "number" && value > 1e12) return formatDate(value);
	return JSON.stringify(value);
}
