import { eq } from "drizzle-orm";
import type { Transporter } from "nodemailer";
import nodemailer from "nodemailer";
import { DB } from "../../db";
import type { DrizzleDB } from "../../db/utils";
import { ConfigHandler } from "../../utils/config";
import { AppConstants } from "../../utils/constants";
import { Logger } from "../../utils/logger";

export interface CapturedEmail {
	from: string;
	to: string;
	subject: string;
	html: string;
	text: string;
}

export class EmailService {
	private static enabled = false;
	private static transporter: Transporter | null = null;

	private static _from: string = AppConstants.DEFAULT_SMTP_FROM;

	/** How long `sentInTime` waits: less than the 10 s after which Bun closes an idle connection. */
	static readonly DELIVERY_WAIT_MS = 8_000;

	/**
	 * Initialise the email service from the current config.
	 * Safe to call even when SMTP is unconfigured — logs a warning and disables itself.
	 *
	 * When `transporter` is provided it is used instead of creating a real SMTP
	 * transport, making the service testable without a live SMTP server.
	 */
	static init(transporter?: Transporter) {
		const config = ConfigHandler.getConfig()!;
		const host = config.SMTP_HOST;

		if (transporter) {
			this.transporter = transporter;
			this.enabled = true;
			if (config.SMTP_FROM) {
				this._from = config.SMTP_FROM;
			}
			Logger.log("Email service initialised (test transport)");
			return;
		}

		if (!host) {
			Logger.warn("SMTP not configured — email features disabled");
			return;
		}

		try {
			this.transporter = nodemailer.createTransport({
				host,
				port: config.SMTP_PORT ?? 587,
				secure: config.SMTP_SECURE === true,
				auth: config.SMTP_USERNAME
					? {
							user: config.SMTP_USERNAME,
							pass: config.SMTP_PASSWORD ?? "",
						}
					: undefined,
			});

			if (config.SMTP_FROM) {
				this._from = config.SMTP_FROM;
			}

			this.enabled = true;
			Logger.log(`Email service initialised (SMTP ${host}:${config.SMTP_PORT ?? 587})`);
		} catch (err) {
			Logger.error(`Failed to initialise email service: ${err}`);
		}
	}

	/** Reset the service to its unconfigured state (for testing). */
	static async reset() {
		this.transporter = null;
		this.enabled = false;
		this._from = AppConstants.DEFAULT_SMTP_FROM;
	}

	/** Whether the email service is configured and ready. */
	static isEnabled() {
		return this.enabled;
	}

	/** The configured "from" address. */
	static getFrom(): string {
		return this._from;
	}

	/**
	 * Send a password-reset email to a user.
	 *
	 * Never throws: failures are logged. Resolves to whether the server accepted the mail.
	 */
	static async sendPasswordResetEmail(to: string, rawToken: string) {
		return this.send(to, `${AppConstants.APP_NAME} — Password Reset Request`, "password reset", {
			title: "Password Reset Request",
			paragraphs: [
				`We received a request to reset the password for your ${AppConstants.APP_NAME} account. If you made this request, click the button below to set a new password.`,
			],
			button: { label: "Reset Password", url: this.passwordLinkURL(rawToken) },
			note: "This link expires in 1 hour.",
			footer:
				"If you did not request a password reset, you can safely ignore this email. Your account remains secure.",
		});
	}

	/**
	 * Send a link to set the password that an admin issued: for a new account (`newAccount`) or for
	 * an existing one. Never throws; resolves to whether the server accepted the mail.
	 */
	static async sendPasswordSetupEmail(
		to: string,
		rawToken: string,
		options: { newAccount: boolean; validForMs: number },
	) {
		const intro = options.newAccount
			? `An administrator created a ${AppConstants.APP_NAME} account for you. Choose a password to sign in.`
			: `An administrator sent you a link to set a new password for your ${AppConstants.APP_NAME} account.`;

		return this.send(to, `${AppConstants.APP_NAME} — Set your password`, "password setup", {
			title: "Set your password",
			paragraphs: [intro],
			button: { label: "Set password", url: this.passwordLinkURL(rawToken) },
			note: `This link expires in ${describeDuration(options.validForMs)}.`,
			footer:
				"If you did not expect this email, you can ignore it. Nothing changes until the link is used.",
		});
	}

	/**
	 * Send an admin's invitation to create an account. Never throws; resolves to whether the server
	 * accepted the mail.
	 */
	static async sendInvitationEmail(
		to: string,
		rawToken: string,
		options: { inviterName: string | null; validForMs: number },
	) {
		const inviter = options.inviterName ?? "An administrator";
		return this.send(to, `${AppConstants.APP_NAME} — You're invited`, "invitation", {
			title: `You're invited to ${AppConstants.APP_NAME}`,
			paragraphs: [
				`${inviter} invited you to create a ${AppConstants.APP_NAME} account with this email address.`,
			],
			button: { label: "Accept invitation", url: this.invitationLinkURL(rawToken) },
			note: `This invitation expires in ${describeDuration(options.validForMs)}.`,
			footer: "If you did not expect this invitation, you can ignore this email.",
		});
	}

	/** The link to the frontend page that accepts invitations. */
	static invitationLinkURL(rawToken: string) {
		return this.appLink("/invitation", rawToken);
	}

	/**
	 * The link to finish a sign-up: it leads to choosing a username and a password. Anyone can ask
	 * for it with this address, so it doesn't say who did. Never throws; resolves to whether the
	 * server accepted the mail.
	 */
	static async sendSignupConfirmationEmail(
		to: string,
		rawToken: string,
		options: { needsApproval: boolean; validForMs: number },
	) {
		return this.send(to, `${AppConstants.APP_NAME} — Finish your sign-up`, "sign-up", {
			title: "Finish your sign-up",
			paragraphs: [
				`Someone asked to create a ${AppConstants.APP_NAME} account with this email address. If that was you, choose a username and a password to finish.`,
				...(options.needsApproval
					? ["After that, an administrator reviews your request; we email you once they decide."]
					: []),
			],
			button: { label: "Finish sign-up", url: this.appLink("/confirm/signup", rawToken) },
			note: `This link expires in ${describeDuration(options.validForMs)}.`,
			footer: "If it wasn't you, ignore this email: no account is created without the link.",
		});
	}

	/**
	 * Sent instead of a confirmation when someone signs up with an address that already has an
	 * account, so the sign-up form doesn't reveal which addresses do.
	 */
	static async sendAccountExistsEmail(to: string, username: string) {
		const appUrl = ConfigHandler.getConfig()?.APP_URL ?? "";
		return this.send(to, `${AppConstants.APP_NAME} — You already have an account`, "account-exists", {
			title: "You already have an account",
			paragraphs: [
				`Someone tried to sign up for ${AppConstants.APP_NAME} with this address, which already belongs to the account "${username}".`,
				"If that was you, sign in instead, or reset your password if you forgot it.",
			],
			button: { label: "Reset password", url: `${appUrl}/auth/forgot-password` },
			footer: "If it wasn't you, you can ignore this email; nothing was changed.",
		});
	}

	/**
	 * The account reached its limit of wrong second-factor codes (docs/10 › Two-factor
	 * authentication). Whoever typed them got that far with the password or a provider (a sign-in), a
	 * reset link or one of the account's sessions (a confirmation). Never throws; resolves to whether the
	 * server accepted the mail.
	 */
	static async sendSecondFactorFailureEmail(to: string) {
		const appUrl = ConfigHandler.getConfig()?.APP_URL ?? "";
		return this.send(
			to,
			`${AppConstants.APP_NAME} — Someone is guessing your second factor`,
			"second-factor failure",
			{
				title: "Someone is guessing your second factor",
				paragraphs: [
					`Wrong codes for the second factor of your ${AppConstants.APP_NAME} account were entered several times within a few minutes: to sign in, to reset your password or to confirm a sensitive action. Your second factor kept them out, and codes are blocked for a while. A passkey still works.`,
					"If that wasn't you, someone knows your password, can read your email, can sign in to a provider you linked or uses one of your sessions: change your password, at the provider too if you use one, sign out your other sessions and tell an administrator.",
				],
				button: {
					label: "Review your security settings",
					url: `${appUrl}/dashboard/settings/security`,
				},
				footer:
					"If it was you, try again in a few minutes, or use a passkey. If you lost your second factor, use a recovery code or ask an administrator.",
			},
		);
	}

	/**
	 * A signed-in session gave the account's current password wrong too often: whoever holds the
	 * session may be guessing it (docs/10 › Current password). Never throws; resolves to whether the
	 * server accepted the mail.
	 */
	static async sendCurrentPasswordFailureEmail(to: string) {
		const appUrl = ConfigHandler.getConfig()?.APP_URL ?? "";
		return this.send(
			to,
			`${AppConstants.APP_NAME} — Someone is guessing your password`,
			"current-password failure",
			{
				title: "Someone is guessing your password",
				paragraphs: [
					`A signed-in session of your ${AppConstants.APP_NAME} account entered a wrong current password several times within a few minutes, so further tries are blocked for a while.`,
					"If that wasn't you, someone can use one of your sessions: sign out your other sessions, change your password and tell an administrator.",
				],
				button: {
					label: "Review your security settings",
					url: `${appUrl}/dashboard/settings/security`,
				},
				footer: "If it was you, wait a few minutes and try again.",
			},
		);
	}

	/**
	 * `sendSecurityNoticeEmail` to the user, once the transaction that made the change commits: call
	 * it next to the change's `AuditLog.record`, with the same `tx`. Nothing is sent for a change
	 * that rolled back. It reads the address in `tx`: for `account_deleted`, call it before the delete.
	 */
	static notifySecurityChange(
		userID: number,
		change: EmailService.SecurityChange,
		tx: DrizzleDB = DB.instance(),
	) {
		const user = tx
			.select({ email: DB.Tables.users.email })
			.from(DB.Tables.users)
			.where(eq(DB.Tables.users.id, userID))
			.get();
		if (!user) return;
		DB.afterCommit(() => void this.sendSecurityNoticeEmail(user.email, change));
	}

	/**
	 * Tells the account that the way it signs in changed (docs/10 › Security notices): its password,
	 * a second factor, a passkey, a provider, an API key, or (an administrator) its email address.
	 * Whoever changed it was signed in; if that wasn't the owner, this is how they find out.
	 * Best-effort: nothing is sent, or logged, while email is off.
	 */
	static async sendSecurityNoticeEmail(to: string, change: EmailService.SecurityChange) {
		if (!this.isEnabled()) return false;
		const appUrl = ConfigHandler.getConfig()?.APP_URL ?? "";
		const notice = describeSecurityChange(change);
		const deleted = change.kind === "account_deleted";
		return this.send(to, `${AppConstants.APP_NAME} — ${notice.title}`, "security notice", {
			title: notice.title,
			paragraphs: [
				`${notice.what} (${AppConstants.APP_NAME}, ${new Date().toUTCString()}).`,
				notice.advice ??
					"If this wasn't you, someone else can use your account: sign out your other sessions, delete any API key you don't recognize, change your password and tell an administrator.",
			],
			...(deleted
				? {}
				: {
						button: {
							label: "Review your security settings",
							url: `${appUrl}/dashboard/settings/security`,
						},
					}),
			footer: deleted
				? "This is the last email about this account."
				: "You get this email whenever the way you sign in changes.",
		});
	}

	/** The link that confirms a new address for an account. */
	static async sendEmailChangeConfirmationEmail(to: string, rawToken: string, validForMs: number) {
		return this.send(
			to,
			`${AppConstants.APP_NAME} — Confirm your new email address`,
			"email change",
			{
				title: "Confirm your new email address",
				paragraphs: [
					`Confirm this address to use it for your ${AppConstants.APP_NAME} account. Until you do, the account keeps its old address.`,
				],
				button: { label: "Confirm email address", url: this.appLink("/confirm/email", rawToken) },
				note: `This link expires in ${describeDuration(validForMs)}.`,
				footer: "If you did not ask for this, you can ignore this email.",
			},
		);
	}

	/** Tells the old address about a requested change, so its owner can step in. */
	static async sendEmailChangeNoticeEmail(to: string, newEmail: string) {
		return this.send(
			to,
			`${AppConstants.APP_NAME} — Your email address is being changed`,
			"email change notice",
			{
				title: "Your email address is being changed",
				paragraphs: [
					`Someone asked to change the email address of your ${AppConstants.APP_NAME} account to ${newEmail}. The change happens once that address is confirmed.`,
					"If this wasn't you, change your password now, which also cancels the change, and tell an administrator.",
				],
			},
		);
	}

	/** The link that verifies an account's current address. */
	static async sendEmailVerificationEmail(to: string, rawToken: string, validForMs: number) {
		return this.send(
			to,
			`${AppConstants.APP_NAME} — Verify your email address`,
			"email verification",
			{
				title: "Verify your email address",
				paragraphs: [`Confirm that this address belongs to your ${AppConstants.APP_NAME} account.`],
				button: { label: "Verify email address", url: this.appLink("/confirm/email", rawToken) },
				note: `This link expires in ${describeDuration(validForMs)}.`,
				footer: "If you did not ask for this, you can ignore this email.",
			},
		);
	}

	/** An admin's decision on a sign-up that needed approval. */
	static async sendSignupDecisionEmail(to: string, approved: boolean) {
		const appUrl = ConfigHandler.getConfig()?.APP_URL ?? "";
		return approved
			? this.send(to, `${AppConstants.APP_NAME} — Your account is ready`, "sign-up decision", {
					title: "Your account is ready",
					paragraphs: [`An administrator approved your ${AppConstants.APP_NAME} account.`],
					button: { label: "Sign in", url: `${appUrl}/auth/login` },
				})
			: this.send(to, `${AppConstants.APP_NAME} — Your sign-up`, "sign-up decision", {
					title: "Your sign-up",
					paragraphs: [`Your request for a ${AppConstants.APP_NAME} account was not approved.`],
				});
	}

	/**
	 * A frontend page with the token in the fragment (`#token=…`): browsers never send the fragment,
	 * so the token stays out of the access logs of the proxy and of the server that renders the page
	 * (docs/10 › Links with a token). The pages still read `?token=…` from links sent before.
	 */
	private static appLink(path: string, rawToken: string) {
		const appUrl = ConfigHandler.getConfig()?.APP_URL ?? "";
		return `${appUrl}${path}#token=${encodeURIComponent(rawToken)}`;
	}

	/** `value` with the characters that mean something in HTML escaped. */
	static escapeHtml(value: string) {
		return value
			.replaceAll("&", "&amp;")
			.replaceAll("<", "&lt;")
			.replaceAll(">", "&gt;")
			.replaceAll('"', "&quot;")
			.replaceAll("'", "&#39;");
	}

	/**
	 * The HTML of a transactional email. Pass plain text: every value is escaped here, so a display
	 * name or an address someone typed can't add markup or links.
	 */
	static renderEmail(content: EmailService.Content) {
		const esc = (value: string) => this.escapeHtml(value);
		return [
			"<!DOCTYPE html>",
			'<html><head><meta charset="utf-8"></head><body>',
			"<div style=\"max-width:560px;margin:0 auto;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif\">",
			`  <h2 style="color:#1a1a2e">${esc(content.title)}</h2>`,
			...content.paragraphs.map((paragraph) => `  <p>${esc(paragraph)}</p>`),
			...(content.button
				? [
						`  <a href="${esc(content.button.url)}" style="display:inline-block;padding:12px 28px;margin:20px 0;background:#2563eb;color:#fff;text-decoration:none;border-radius:6px;font-weight:600">${esc(content.button.label)}</a>`,
					]
				: []),
			...(content.note ? [`  <p style="color:#666;font-size:14px">${esc(content.note)}</p>`] : []),
			...(content.footer
				? [
						'  <hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0">',
						`  <p style="color:#999;font-size:13px">${esc(content.footer)}</p>`,
					]
				: []),
			"</div>",
			"</body></html>",
		].join("\n");
	}

	/** The link to the frontend page that takes password reset and setup tokens. */
	static passwordLinkURL(rawToken: string) {
		return this.appLink("/auth/reset-password", rawToken);
	}

	/**
	 * `sent`, the result of one of the methods above, or `false` when the mail server takes longer
	 * than `DELIVERY_WAIT_MS`: for a route that answers with the link when it couldn't be emailed.
	 * The mail may still arrive after that, with the same link.
	 */
	static async sentInTime(sent: Promise<boolean>): Promise<boolean> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const tooLate = new Promise<false>((resolve) => {
			timer = setTimeout(() => {
				Logger.warn("The mail server takes too long; the link goes back to the administrator.");
				resolve(false);
			}, this.DELIVERY_WAIT_MS);
		});
		try {
			return await Promise.race([sent, tooLate]);
		} finally {
			clearTimeout(timer);
		}
	}

	/** Hand an email to the SMTP server. Never throws; resolves to whether it was accepted. */
	private static async send(
		to: string,
		subject: string,
		kind: string,
		content: EmailService.Content,
	): Promise<boolean> {
		if (!this.transporter) {
			Logger.warn(`Email service not available — cannot send ${kind} email`);
			return false;
		}

		try {
			const info = await this.transporter.sendMail({
				from: this._from,
				to,
				subject,
				html: this.renderEmail(content),
			});
			// The message id, not the address: the log keeps no one's email (the SMTP server's log can
			// tell where a message went). A failure below names it, to look into.
			Logger.log(`${capitalize(kind)} email sent (message-id: ${info.messageId})`);
			return true;
		} catch (err) {
			Logger.error(`Failed to send ${kind} email to ${to}: ${err}`);
			return false;
		}
	}
}

export namespace EmailService {
	/** A change to how an account signs in, for `sendSecurityNoticeEmail`. */
	export type SecurityChange =
		| { kind: "password_changed" | "temporary_password" }
		/** `unlinked`: the providers the reset unlinked, because nobody had confirmed the address. */
		| { kind: "password_set" | "password_reset"; unlinked?: string[] }
		| { kind: "totp_enabled" | "totp_disabled" | "recovery_codes" | "two_factor_reset" }
		| { kind: "passkey_added" | "passkey_removed"; name: string }
		| { kind: "provider_linked" | "provider_unlinked"; provider: string }
		/** An administrator unlinked it (`provider_unlinked`: the user did). */
		| { kind: "provider_removed"; provider: string }
		| { kind: "provider_second_factor_off" }
		| { kind: "api_key_created"; description: string }
		/** An administrator's change of the address: sent to the old one. */
		| { kind: "email_changed"; email: string }
		/** The address changed at the provider, or linking it replaced the address: sent to the old one. */
		| { kind: "provider_email_changed" | "provider_linked_email"; email: string; provider: string }
		/** The account was deleted: call `notifySecurityChange` before the delete. */
		| { kind: "account_deleted" };

	export interface Content {
		title: string;
		paragraphs: string[];
		button?: { label: string; url: string };
		/** A short line under the button, e.g. when the link expires. */
		note?: string;
		/** Small print below a rule. */
		footer?: string;
	}
}

/** The subject line, the sentence that says what happened and, when it differs, what to do. */
function describeSecurityChange(change: EmailService.SecurityChange): {
	title: string;
	what: string;
	advice?: string;
} {
	const byAdmin = "If you didn't ask an administrator for this, tell one.";
	switch (change.kind) {
		case "password_changed":
			return { title: "Your password was changed", what: "The password of your account was changed" };
		case "password_set":
			return {
				title: "A password was set",
				what: "Your account got a password; it can now sign in with it",
				advice: unlinkedAdvice(change.unlinked),
			};
		case "password_reset":
			return {
				title: "Your password was reset",
				what: "The password of your account was reset with a reset link",
				advice: unlinkedAdvice(change.unlinked),
			};
		case "temporary_password":
			return {
				title: "An administrator set a temporary password",
				what:
					"An administrator set a temporary password for your account; it has to be changed at the next sign-in",
				advice: byAdmin,
			};
		case "totp_enabled":
			return {
				title: "An authenticator app was set up",
				what: "An authenticator app was set up as a second factor",
			};
		case "totp_disabled":
			return {
				title: "The authenticator app was removed",
				what: "The authenticator app was removed from your second factors",
			};
		case "recovery_codes":
			return {
				title: "New recovery codes",
				what: "New recovery codes were made; the old ones no longer work",
			};
		case "two_factor_reset":
			return {
				title: "Your second factors were removed",
				what:
					"An administrator removed your second factors: authenticator app, passkeys and recovery codes",
				advice: byAdmin,
			};
		case "passkey_added":
			return {
				title: "A passkey was added",
				what: `A passkey ("${change.name}") was added to your account`,
			};
		case "passkey_removed":
			return {
				title: "A passkey was removed",
				what: `A passkey ("${change.name}") was removed from your account`,
			};
		case "provider_linked":
			return {
				title: `${change.provider} was linked`,
				what: `${change.provider} was linked to your account: it can sign in with it`,
			};
		case "provider_unlinked":
			return {
				title: `${change.provider} was unlinked`,
				what: `${change.provider} was unlinked from your account`,
			};
		case "provider_removed":
			return {
				title: `An administrator unlinked ${change.provider}`,
				what: `An administrator unlinked ${change.provider} from your account and signed it out everywhere`,
				advice: byAdmin,
			};
		case "provider_second_factor_off":
			return {
				title: "Your second factor is no longer asked after a provider",
				what: "Signing in with a provider no longer asks for your own second factor",
			};
		case "api_key_created":
			return {
				title: "An API key was created",
				what: `An API key ("${change.description}") was created for your account`,
			};
		case "email_changed":
			return {
				title: "Your email address was changed",
				what: `An administrator changed the email address of your account to ${change.email}; its emails, password reset links among them, go there now`,
				advice: byAdmin,
			};
		case "provider_email_changed":
			return {
				title: "Your email address was changed",
				what: `Your address at ${change.provider} changed, and with it the address of your account, to ${change.email}; its emails, password reset links among them, go there now`,
				advice: `If you didn't change your address at ${change.provider}, tell an administrator.`,
			};
		case "provider_linked_email":
			return {
				title: "Your email address was changed",
				what: `${change.provider} was linked to your account and gave it the address it has for you, ${change.email}; the account's emails, password reset links among them, go there now`,
				advice: `If you didn't link ${change.provider}, unlink it, change your password and tell an administrator right away.`,
			};
		case "account_deleted":
			return {
				title: "Your account was deleted",
				what: "Your account was deleted, with its sessions, API keys and settings",
				advice: "If you didn't delete it, tell an administrator right away.",
			};
	}
}

/** What a reset on an address nobody had confirmed did to the account's providers. */
function unlinkedAdvice(providers: string[] = []) {
	if (providers.length === 0) return undefined;
	const names = providers.join(" and ");
	return `Nobody had confirmed this address before, so ${names} can't sign in to the account anymore: link ${providers.length === 1 ? "it" : "them"} again in your security settings if you use ${providers.length === 1 ? "it" : "them"}. If you didn't set the password, tell an administrator right away.`;
}

function capitalize(text: string) {
	return text.charAt(0).toUpperCase() + text.slice(1);
}

/** `72 hours`, `7 days`: whole days from two days on. */
function describeDuration(ms: number) {
	const hours = Math.round(ms / (60 * 60 * 1000));
	if (hours < 48) return `${hours} ${hours === 1 ? "hour" : "hours"}`;
	const days = Math.round(hours / 24);
	return `${days} days`;
}
