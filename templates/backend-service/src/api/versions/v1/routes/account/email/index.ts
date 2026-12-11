import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { DB } from "../../../../../../db";
import { APIResponse } from "../../../../../utils/api-res";
import { AuditLog } from "../../../../../utils/auditLog";
import { AuthHandler } from "../../../../../utils/authHandler";
import { EmailService } from "../../../../../utils/email";
import { RateLimiter } from "../../../../../utils/rateLimiter";
import { Registration } from "../../../../../utils/registration";
import { APIResponseSpec, APIRouteSpec } from "../../../../../utils/specHelpers";
import { DOCS_TAGS } from "../../../docs";

// One verification mail per account per window.
const verificationMailsByUser = new RateLimiter({ windowMs: 15 * 60 * 1000, max: 1 });

// Session-only, like the rest of /account (see the account router's guard).
export const router = new Hono().basePath("/email");

router.post(
	"/verify",

	APIRouteSpec.authenticated({
		summary: "Verify the email address",
		description:
			"Send a link to the account's current address that marks it verified, e.g. for an account an admin created.",
		tags: [DOCS_TAGS.ACCOUNT],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.successNoData("Verification link sent"),
			APIResponseSpec.conflict("Conflict: Already verified / Email is not configured"),
			APIResponseSpec.tooManyRequests("A link was sent a moment ago. Try again later."),
		),
	}),

	async (c) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);

		if (!EmailService.isEnabled()) {
			return APIResponse.conflict(c, "Email is not configured, so addresses can't be verified");
		}

		const user = DB.instance()
			.select()
			.from(DB.Tables.users)
			.where(eq(DB.Tables.users.id, authContext.user_id))
			.get();
		if (!user) {
			throw new Error("User not found but session exists");
		}
		if (user.email_verified_at !== null) {
			return APIResponse.conflict(c, "Your email address is already verified");
		}

		if (!verificationMailsByUser.tryHit(String(user.id))) {
			const retrySeconds = verificationMailsByUser.retryAfterSeconds(String(user.id));
			c.header("Retry-After", retrySeconds.toString());
			return APIResponse.tooManyRequests(c, "A link was sent a moment ago. Try again later.");
		}

		const token = Registration.createToken();
		const email = user.email.toLowerCase();
		DB.transaction((tx) => {
			tx
				.delete(DB.Tables.emailVerifications)
				.where(
					and(
						eq(DB.Tables.emailVerifications.user_id, user.id),
						eq(DB.Tables.emailVerifications.purpose, "verify"),
					),
				)
				.run();
			tx
				.insert(DB.Tables.emailVerifications)
				.values({
					token_hash: Registration.hashToken(token),
					user_id: user.id,
					email,
					purpose: "verify",
					expires_at: Date.now() + Registration.EMAIL_LINK_TTL_MS,
				})
				.run();
		});

		void EmailService.sendEmailVerificationEmail(email, token, Registration.EMAIL_LINK_TTL_MS);
		return APIResponse.successNoData(c, `Verification link sent to ${email}`);
	},
);

router.delete(
	"/pending",

	APIRouteSpec.authenticated({
		summary: "Cancel the change of email address",
		description:
			"Drop the new address that waits for its confirmation link: the link stops working, and the account keeps its address. Answers the same when none is pending.",
		tags: [DOCS_TAGS.ACCOUNT],

		responses: APIResponseSpec.describeBasic(APIResponseSpec.successNoData("Email change cancelled")),
	}),

	async (c) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);

		DB.transaction((tx) => {
			if (!Registration.cancelEmailChange(authContext.user_id, tx)) return;
			AuditLog.record(
				c,
				{ action: "account.email_change_cancel", target: { type: "user", id: authContext.user_id } },
				tx,
			);
		});

		return APIResponse.successNoData(c, "Email change cancelled");
	},
);
