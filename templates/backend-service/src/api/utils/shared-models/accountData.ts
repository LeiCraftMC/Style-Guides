import z from "zod";
import { COMMON_PASSWORDS } from "./commonPasswords";

export namespace UserDataPolicies {
	export const Username = z
		.string()
		.min(5, "Must be at least 5 characters")
		.max(40, "Must be at most 40 characters")
		.regex(
			/^(?!.*[.-]{2})(?!.*--)(?!.*\.\.)[a-z0-9](?:[a-z0-9._-]{3,38}[a-z0-9_])?$/,
			"Username can only contain lowercase letters, numbers, dots, underscores, and hyphens; no consecutive dots or hyphens; must start with a letter/number; can end with a letter, number, or underscore",
		);

	export type Username = z.infer<typeof Username>;

	/**
	 * A password being set: 12–128 characters of any kind, no character-class rules (OWASP ASVS 5.0
	 * 6.2, NIST SP 800-63B-4; docs/10 › Password policy). Logins don't check it, so existing
	 * passwords keep working. Every handler that sets a password also checks `isCommonPassword`.
	 */
	export const Password = z
		.string()
		.min(12, "Must be at least 12 characters")
		.max(128, "Must be at most 128 characters")
		.describe("New password for the account: 12–128 characters, not a common password");

	export type Password = z.infer<typeof Password>;

	export const COMMON_PASSWORD_MESSAGE =
		"This is one of the most common passwords. Choose a less predictable one.";

	/**
	 * Whether `password` is one of the 3000 most common passwords (any case). Checked in the handler,
	 * not the schema: zValidator's 400 carries no message the frontend can show (docs/05), and this
	 * is the one password rule the frontend can't check itself. Answer with
	 * `APIResponse.badRequest(c, COMMON_PASSWORD_MESSAGE)`.
	 */
	export function isCommonPassword(password: string) {
		return COMMON_PASSWORDS.has(password.toLowerCase());
	}
}

export namespace UserAccountSettings {
	export const Roles = ["admin", "user"] as const;
	export const Role = z.enum(Roles);
	export type Role = z.infer<typeof Role>;
}
