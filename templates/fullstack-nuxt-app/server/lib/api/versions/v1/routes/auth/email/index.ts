import { and, eq, ne, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { validator as zValidator } from "hono-openapi";
import z from "zod";
import { DB } from "../../../../../../db";
import { APIResponse } from "../../../../../utils/api-res";
import { AuditLog } from "../../../../../utils/auditLog";
import { getClientIP, getClientRateLimitKey } from "../../../../../utils/clientIP";
import { RateLimiter } from "../../../../../utils/rateLimiter";
import { Registration } from "../../../../../utils/registration";
import { APIResponseSpec, APIRouteSpec } from "../../../../../utils/specHelpers";
import { DOCS_TAGS } from "../../../docs";

// Unknown or expired tokens per client (IPv6 by /64); skipped without a known address.
const failuresByClient = new RateLimiter({ windowMs: 15 * 60 * 1000, max: 10 });

const INVALID_LINK_MESSAGE = "This confirmation link is invalid or has expired";

function clientKeyOf(c: Context) {
	const ip = getClientIP(c);
	return ip === null ? null : getClientRateLimitKey(ip);
}

const ConfirmBody = z.object({
	token: z.string().min(1).max(256).describe("The token from the confirmation link"),
});

// Public, like the other auth routes: the link may be opened anywhere, signed in or not.
export const router = new Hono().basePath("/email");

router.post(
	"/confirm",

	APIRouteSpec.unauthenticated({
		summary: "Confirm an email address",
		description:
			"Confirm an account's address with the token from the link: a new address the user asked for (it becomes the account's address) or the current one (it becomes verified). A new address drops the account's open password links.",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.successNoData("Email address confirmed"),
			APIResponseSpec.conflict("Conflict: Another account uses this email address now"),
			APIResponseSpec.tooManyRequests("Too many invalid links. Try again later."),
		),
	}),

	zValidator("json", ConfirmBody),

	async (c) => {
		const { token } = c.req.valid("json");
		const clientKey = clientKeyOf(c);
		if (clientKey !== null && failuresByClient.isLimited(clientKey)) {
			const retrySeconds = failuresByClient.retryAfterSeconds(clientKey);
			c.header("Retry-After", retrySeconds.toString());
			return APIResponse.tooManyRequests(c, `Too many invalid links. Try again in ${retrySeconds}s`);
		}

		const outcome = DB.transaction((tx) => {
			const now = Date.now();
			const link = tx
				.select()
				.from(DB.Tables.emailVerifications)
				.where(eq(DB.Tables.emailVerifications.token_hash, Registration.hashToken(token)))
				.get();
			if (!link || link.expires_at <= now) return "invalid";

			const user = tx.select().from(DB.Tables.users).where(eq(DB.Tables.users.id, link.user_id)).get();
			if (!user) return "invalid";

			if (link.purpose === "change") {
				const taken = tx
					.select({ id: DB.Tables.users.id })
					.from(DB.Tables.users)
					.where(
						and(eq(sql`lower(${DB.Tables.users.email})`, link.email), ne(DB.Tables.users.id, user.id)),
					)
					.get();
				if (taken) return "taken";

				tx
					.update(DB.Tables.users)
					.set({ email: link.email, email_verified_at: now })
					.where(eq(DB.Tables.users.id, user.id))
					.run();
				// Reset links went to the old address.
				tx.delete(DB.Tables.passwordResets).where(eq(DB.Tables.passwordResets.user_id, user.id)).run();
				tx
					.delete(DB.Tables.emailVerifications)
					.where(eq(DB.Tables.emailVerifications.user_id, user.id))
					.run();

				AuditLog.record(
					c,
					{
						action: "account.email_change",
						target: { type: "user", id: user.id, label: user.username },
						details: { email: { from: user.email, to: link.email } },
					},
					tx,
				);
				return "confirmed";
			}

			// "verify": only while the account still has the address the link was sent to.
			if (user.email.toLowerCase() !== link.email) return "invalid";
			tx
				.update(DB.Tables.users)
				.set({ email_verified_at: now })
				.where(eq(DB.Tables.users.id, user.id))
				.run();
			tx
				.delete(DB.Tables.emailVerifications)
				.where(eq(DB.Tables.emailVerifications.token_hash, link.token_hash))
				.run();
			AuditLog.record(
				c,
				{ action: "account.email_verify", target: { type: "user", id: user.id, label: user.username } },
				tx,
			);
			return "confirmed";
		});

		switch (outcome) {
			case "invalid":
				if (clientKey !== null) failuresByClient.hit(clientKey);
				return APIResponse.badRequest(c, INVALID_LINK_MESSAGE);
			case "taken":
				return APIResponse.conflict(c, "Another account uses this email address now");
			default:
				return APIResponse.successNoData(c, "Email address confirmed");
		}
	},
);
