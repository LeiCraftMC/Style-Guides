import { eq, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { validator as zValidator } from "hono-openapi";
import { DB } from "../../../../../../db";
import { APIResponse } from "../../../../../utils/api-res";
import { AuditLog } from "../../../../../utils/auditLog";
import { AuthHandler, AuthUtils, SessionHandler } from "../../../../../utils/authHandler";
import { getClientIP, getClientRateLimitKey } from "../../../../../utils/clientIP";
import { Invitations } from "../../../../../utils/invitations";
import { RateLimiter } from "../../../../../utils/rateLimiter";
import { UserDataPolicies } from "../../../../../utils/shared-models/accountData";
import { APIResponseSpec, APIRouteSpec } from "../../../../../utils/specHelpers";
import { DOCS_TAGS } from "../../../docs";
import { AuthModel } from "../model";
import { InvitationsModel } from "./model";

// Unknown or expired tokens per client (IPv6 by /64). Tokens are 32 random bytes, so this doesn't
// stop guessing (nothing needs to); it keeps one client from hammering the endpoints.
const failuresByClient = new RateLimiter({ windowMs: 15 * 60 * 1000, max: 10 });

const INVALID_MESSAGE = "This invitation is invalid or has expired";

/** The client's rate-limit key, or null without a known address (then the limit is skipped). */
function clientKeyOf(c: Context) {
	const ip = getClientIP(c);
	return ip === null ? null : getClientRateLimitKey(ip);
}

function tooManyFailures(c: Context, clientKey: string | null) {
	if (clientKey === null || !failuresByClient.isLimited(clientKey)) return null;
	const retrySeconds = failuresByClient.retryAfterSeconds(clientKey);
	c.header("Retry-After", retrySeconds.toString());
	return APIResponse.tooManyRequests(
		c,
		`Too many invalid invitations. Try again in ${retrySeconds}s`,
	);
}

export const router = new Hono().basePath("/invitations");

// Without password sign-in (AUTH_LOCAL_LOGIN=false) there are no passwords to choose
// (docs/10 › Turning password sign-in off).
router.use("*", async (c, next) => {
	if (!AuthUtils.isLocalLoginEnabled()) {
		return APIResponse.forbidden(c, Invitations.LOCAL_LOGIN_OFF_MESSAGE);
	}
	await next();
});

router.post(
	"/inspect",

	APIRouteSpec.unauthenticated({
		summary: "Inspect an invitation",
		description:
			"What an invitation link is for: the address and role the account gets. POST, so the token stays out of logs.",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Invitation found", InvitationsModel.Inspect.Response),
			APIResponseSpec.forbidden("Invitations are turned off, like password sign-in"),
			APIResponseSpec.tooManyRequests("Too many invalid invitations. Try again later."),
		),
	}),

	zValidator("json", InvitationsModel.Inspect.Body),

	async (c) => {
		const { token } = c.req.valid("json");
		const clientKey = clientKeyOf(c);
		const limited = tooManyFailures(c, clientKey);
		if (limited) return limited;

		const invitation = Invitations.findOpen(token);
		if (!invitation?.email) {
			if (clientKey !== null) failuresByClient.hit(clientKey);
			return APIResponse.badRequest(c, INVALID_MESSAGE);
		}

		const invitedBy = invitation.invited_by
			? (DB.instance()
					.select({ display_name: DB.Tables.users.display_name })
					.from(DB.Tables.users)
					.where(eq(DB.Tables.users.id, invitation.invited_by))
					.get()?.display_name ?? null)
			: null;

		return APIResponse.success(c, "Invitation found", {
			email: invitation.email,
			role: invitation.role,
			expires_at: invitation.expires_at,
			invited_by: invitedBy,
		} satisfies InvitationsModel.Inspect.Response);
	},
);

router.post(
	"/accept",

	APIRouteSpec.unauthenticated({
		summary: "Accept an invitation",
		description:
			"Create the invited account with the invitation's address (verified by accepting) and role, and sign in. Refused while signed in.",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Invitation accepted", AuthModel.Login.Response),
			APIResponseSpec.forbidden(
				"You are signed in. Sign out to accept the invitation. / Invitations are turned off, like password sign-in",
			),
			APIResponseSpec.conflict(
				"Conflict: Username already in use / An account with this email already exists",
			),
			APIResponseSpec.tooManyRequests("Too many invalid invitations. Try again later."),
		),
	}),

	zValidator("json", InvitationsModel.Accept.Body),

	async (c) => {
		if (AuthHandler.AuthContext.get(c).type !== "unauthenticated") {
			return APIResponse.forbidden(c, "You are signed in. Sign out to accept the invitation.");
		}

		const body = c.req.valid("json");
		const clientKey = clientKeyOf(c);
		const limited = tooManyFailures(c, clientKey);
		if (limited) return limited;

		// The token first: an unknown one costs no password hash.
		if (!Invitations.findOpen(body.token)) {
			if (clientKey !== null) failuresByClient.hit(clientKey);
			AuditLog.recordFailure(c, {
				action: "invitation.accept",
				details: { reason: "invalid_token" },
			});
			return APIResponse.badRequest(c, INVALID_MESSAGE);
		}

		if (UserDataPolicies.isCommonPassword(body.password)) {
			return APIResponse.badRequest(c, UserDataPolicies.COMMON_PASSWORD_MESSAGE);
		}

		// Hashed before the transaction, which must not await; the invitation is checked again inside.
		const passwordHash = await Bun.password.hash(body.password);

		const outcome = DB.transaction((tx) => {
			const now = Date.now();
			const invitation = Invitations.findOpen(body.token, tx, now);
			if (!invitation?.email) return { refused: "invalid" } as const;

			const usernameTaken = tx
				.select({ id: DB.Tables.users.id })
				.from(DB.Tables.users)
				.where(eq(DB.Tables.users.username, body.username))
				.get();
			if (usernameTaken) return { refused: "username" } as const;

			const emailTaken = tx
				.select({ id: DB.Tables.users.id })
				.from(DB.Tables.users)
				.where(eq(sql`lower(${DB.Tables.users.email})`, invitation.email))
				.get();
			if (emailTaken) return { refused: "email" } as const;

			const user = tx
				.insert(DB.Tables.users)
				.values({
					username: body.username,
					display_name: body.display_name,
					email: invitation.email,
					password_hash: passwordHash,
					role: invitation.role,
					// Accepting proves control of the address the invitation was sent to.
					email_verified_at: now,
					last_login_at: now,
				})
				.returning()
				.get();

			tx
				.update(DB.Tables.invitations)
				.set({ accepted_at: now, accepted_user_id: user.id })
				.where(eq(DB.Tables.invitations.id, invitation.id))
				.run();

			const session = SessionHandler.createSession(user.id, tx, {
				userAgent: c.req.header("User-Agent"),
				ip: getClientIP(c),
			});

			AuditLog.record(
				c,
				{
					action: "invitation.accept",
					actor: {
						type: "user",
						userID: user.id,
						label: user.username,
						authContextID: AuthUtils.getTokenParts(session.token)?.id,
					},
					target: { type: "invitation", id: invitation.id, label: invitation.email },
					details: { role: invitation.role },
				},
				tx,
			);
			return { session } as const;
		});

		switch (outcome.refused) {
			case "invalid":
				return APIResponse.badRequest(c, INVALID_MESSAGE);
			case "username":
				return APIResponse.conflict(c, "Username already in use");
			case "email":
				return APIResponse.conflict(c, "An account with this email already exists");
		}

		return APIResponse.success(
			c,
			"Invitation accepted",
			outcome.session satisfies AuthModel.Login.Response,
		);
	},
);
