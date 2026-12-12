import { and, eq, or, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { validator as zValidator } from "hono-openapi";
import { DB } from "../../../../../../db";
import { Altcha } from "../../../../../utils/altcha";
import { APIResponse } from "../../../../../utils/api-res";
import { AuditLog } from "../../../../../utils/auditLog";
import { AuthHandler, AuthUtils, SessionHandler } from "../../../../../utils/authHandler";
import { getClientIP, getClientRateLimitKey } from "../../../../../utils/clientIP";
import { EmailService } from "../../../../../utils/email";
import { RateLimiter } from "../../../../../utils/rateLimiter";
import { Registration } from "../../../../../utils/registration";
import { UserDataPolicies } from "../../../../../utils/shared-models/accountData";
import { APIResponseSpec, APIRouteSpec } from "../../../../../utils/specHelpers";
import { DOCS_TAGS } from "../../../docs";
import { SignupModel } from "./model";

const MINUTE_MS = 60 * 1000;

// Sign-ups and resends per client (IPv6 by /64); skipped without a known address.
const requestsByClient = new RateLimiter({ windowMs: 60 * MINUTE_MS, max: 10 });
// At most one mail per address per window, whatever is asked for it: no mail bombing.
const mailsByAddress = new RateLimiter({ windowMs: 15 * MINUTE_MS, max: 1 });
// Unknown or expired confirmation tokens per client.
const confirmFailuresByClient = new RateLimiter({ windowMs: 15 * MINUTE_MS, max: 10 });
// Bot-check challenges per client: each costs the server a key derivation.
const challengesByClient = new RateLimiter({ windowMs: MINUTE_MS, max: 30 });

const CHECK_INBOX_MESSAGE = "Check your inbox to confirm your email address";
const INVALID_LINK_MESSAGE = "This confirmation link is invalid or has expired";

function clientKeyOf(c: Context) {
	const ip = getClientIP(c);
	return ip === null ? null : getClientRateLimitKey(ip);
}

function tooMany(c: Context, limiter: RateLimiter, clientKey: string) {
	const retrySeconds = limiter.retryAfterSeconds(clientKey);
	c.header("Retry-After", retrySeconds.toString());
	return APIResponse.tooManyRequests(c, `Too many requests. Try again in ${retrySeconds}s`);
}

function usernameTaken(username: string) {
	return DB.instance()
		.select({ id: DB.Tables.users.id })
		.from(DB.Tables.users)
		.where(eq(DB.Tables.users.username, username))
		.get();
}

export const router = new Hono().basePath("/signup");

router.post(
	"/",

	APIRouteSpec.unauthenticated({
		summary: "Sign up",
		description:
			"Ask for an account, when registration is open or needs approval. The answer is the same whether or not the address has an account: a new address gets a confirmation link, a known one a hint to sign in. Usernames are checked openly.",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.successNoData(CHECK_INBOX_MESSAGE),
			APIResponseSpec.forbidden("Registration is closed / You are already signed in"),
			APIResponseSpec.conflict("Conflict: Username already in use"),
			APIResponseSpec.tooManyRequests("Too many requests. Try again later."),
		),
	}),

	zValidator("json", SignupModel.Signup.Body),

	async (c) => {
		if (AuthHandler.AuthContext.get(c).type !== "unauthenticated") {
			return APIResponse.forbidden(c, "You are already signed in");
		}

		const mode = Registration.mode();
		if (mode === "closed") {
			return APIResponse.forbidden(c, "Registration is closed");
		}

		const body = c.req.valid("json");
		const email = body.email.toLowerCase();

		const clientKey = clientKeyOf(c);
		if (clientKey !== null && !requestsByClient.tryHit(clientKey)) {
			return tooMany(c, requestsByClient, clientKey);
		}

		// Before any other check, so a script learns nothing without doing the work.
		if (Altcha.isEnabled() && !(await Altcha.verify(body.altcha))) {
			return APIResponse.badRequest(c, "The bot check failed. Try again.");
		}

		if (!Registration.isAllowedEmail(email)) {
			return APIResponse.badRequest(c, "This email address can't be used to sign up here");
		}
		if (UserDataPolicies.isCommonPassword(body.password)) {
			return APIResponse.badRequest(c, UserDataPolicies.COMMON_PASSWORD_MESSAGE);
		}
		if (usernameTaken(body.username)) {
			return APIResponse.conflict(c, "Username already in use");
		}

		// Hashed even when the address has an account, so both cases take as long.
		const passwordHash = await Bun.password.hash(body.password);
		const token = Registration.createToken();

		const outcome = DB.transaction((tx) => {
			const account = tx
				.select({ username: DB.Tables.users.username })
				.from(DB.Tables.users)
				.where(eq(sql`lower(${DB.Tables.users.email})`, email))
				.get();
			if (account) return { existing: account.username } as const;

			if (
				tx
					.select({ id: DB.Tables.users.id })
					.from(DB.Tables.users)
					.where(eq(DB.Tables.users.username, body.username))
					.get()
			) {
				return { usernameTaken: true } as const;
			}

			// One sign-up per address: a new one replaces the last.
			tx
				.delete(DB.Tables.signups)
				.where(eq(sql`lower(${DB.Tables.signups.email})`, email))
				.run();
			tx
				.insert(DB.Tables.signups)
				.values({
					username: body.username,
					display_name: body.display_name,
					email,
					password_hash: passwordHash,
					token_hash: Registration.hashToken(token),
					status: "unconfirmed",
					expires_at: Date.now() + Registration.CONFIRMATION_TTL_MS,
				})
				.run();
			return { created: true } as const;
		});

		if (outcome.usernameTaken) {
			return APIResponse.conflict(c, "Username already in use");
		}

		// Sent without waiting, so how long the answer takes says nothing about the address.
		if (mailsByAddress.tryHit(email)) {
			if (outcome.existing) {
				void EmailService.sendAccountExistsEmail(email, outcome.existing);
			} else {
				void EmailService.sendSignupConfirmationEmail(email, token, {
					needsApproval: mode === "approval",
					validForMs: Registration.CONFIRMATION_TTL_MS,
				});
			}
		}

		return APIResponse.successNoData(c, CHECK_INBOX_MESSAGE);
	},
);

router.get(
	"/altcha",

	APIRouteSpec.unauthenticated({
		summary: "Bot-check challenge",
		description:
			"A challenge for the ALTCHA widget on the sign-up form, while `altcha` in GET /auth/methods is true. Valid for 10 minutes; each answer works once.",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.success("Challenge created", SignupModel.Altcha.Response),
			APIResponseSpec.notFound("No bot check is needed"),
			APIResponseSpec.tooManyRequests("Too many requests. Try again later."),
		),
	}),

	async (c) => {
		if (Registration.mode() === "closed" || !Altcha.isEnabled()) {
			return APIResponse.notFound(c, "No bot check is needed");
		}

		const clientKey = clientKeyOf(c);
		if (clientKey !== null && !challengesByClient.tryHit(clientKey)) {
			return tooMany(c, challengesByClient, clientKey);
		}

		c.header("Cache-Control", "no-store");
		return APIResponse.success(
			c,
			"Challenge created",
			(await Altcha.createChallenge()) satisfies SignupModel.Altcha.Response,
		);
	},
);

router.post(
	"/confirm",

	APIRouteSpec.unauthenticated({
		summary: "Confirm a sign-up",
		description:
			"Confirm the address of a sign-up with the token from its link. With registration open this creates the account and signs in; with approval, an administrator decides next.",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Sign-up confirmed", SignupModel.Confirm.Response),
			APIResponseSpec.forbidden("Registration is closed"),
			APIResponseSpec.conflict(
				"Conflict: Username already in use / An account with this email already exists",
			),
			APIResponseSpec.tooManyRequests("Too many requests. Try again later."),
		),
	}),

	zValidator("json", SignupModel.Confirm.Body),

	async (c) => {
		const { token } = c.req.valid("json");
		const clientKey = clientKeyOf(c);
		if (clientKey !== null && confirmFailuresByClient.isLimited(clientKey)) {
			return tooMany(c, confirmFailuresByClient, clientKey);
		}

		const mode = Registration.mode();

		const outcome = DB.transaction((tx) => {
			const now = Date.now();
			const signup = tx
				.select()
				.from(DB.Tables.signups)
				.where(
					and(
						eq(DB.Tables.signups.token_hash, Registration.hashToken(token)),
						eq(DB.Tables.signups.status, "unconfirmed"),
					),
				)
				.get();
			if (!signup || signup.expires_at <= now) return { refused: "invalid" } as const;
			if (mode === "closed") return { refused: "closed" } as const;

			if (mode === "approval") {
				tx
					.update(DB.Tables.signups)
					.set({
						status: "awaiting_approval",
						token_hash: null,
						confirmed_at: now,
						expires_at: now + Registration.APPROVAL_TTL_MS,
					})
					.where(eq(DB.Tables.signups.id, signup.id))
					.run();
				return { awaitingApproval: true } as const;
			}

			const taken = tx
				.select({ username: DB.Tables.users.username })
				.from(DB.Tables.users)
				.where(
					or(
						eq(DB.Tables.users.username, signup.username),
						eq(sql`lower(${DB.Tables.users.email})`, signup.email),
					),
				)
				.get();
			if (taken) {
				return {
					refused: taken.username === signup.username ? "username" : "email",
				} as const;
			}

			const user = tx
				.insert(DB.Tables.users)
				.values({
					username: signup.username,
					display_name: signup.display_name,
					email: signup.email,
					password_hash: signup.password_hash,
					email_verified_at: now,
					last_login_at: now,
				})
				.returning()
				.get();
			tx.delete(DB.Tables.signups).where(eq(DB.Tables.signups.id, signup.id)).run();

			const session = SessionHandler.createSession(user.id, tx, {
				userAgent: c.req.header("User-Agent"),
				ip: getClientIP(c),
			});

			AuditLog.record(
				c,
				{
					action: "account.signup",
					actor: {
						type: "user",
						userID: user.id,
						label: user.username,
						authContextID: AuthUtils.getTokenParts(session.token)?.id,
					},
					target: { type: "user", id: user.id, label: user.username },
				},
				tx,
			);
			return { session } as const;
		});

		switch (outcome.refused) {
			case "invalid":
				if (clientKey !== null) confirmFailuresByClient.hit(clientKey);
				return APIResponse.badRequest(c, INVALID_LINK_MESSAGE);
			case "closed":
				return APIResponse.forbidden(c, "Registration is closed");
			case "username":
				return APIResponse.conflict(c, "Username already in use; sign up again with another one");
			case "email":
				return APIResponse.conflict(c, "An account with this email already exists");
		}

		return APIResponse.success(c, "Sign-up confirmed", {
			awaiting_approval: outcome.awaitingApproval === true,
			session: outcome.session ?? null,
		} satisfies SignupModel.Confirm.Response);
	},
);

router.post(
	"/resend",

	APIRouteSpec.unauthenticated({
		summary: "Send a confirmation link again",
		description:
			"Send a new confirmation link for a sign-up that waits for its address. Answers the same whether or not there is one.",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.successNoData(
				"If a sign-up is waiting for this address, a new link is on its way",
			),
			APIResponseSpec.tooManyRequests("Too many requests. Try again later."),
		),
	}),

	zValidator("json", SignupModel.Resend.Body),

	async (c) => {
		const email = c.req.valid("json").email.toLowerCase();
		const clientKey = clientKeyOf(c);
		if (clientKey !== null && !requestsByClient.tryHit(clientKey)) {
			return tooMany(c, requestsByClient, clientKey);
		}

		const mode = Registration.mode();
		if (mode !== "closed" && mailsByAddress.tryHit(email)) {
			const token = Registration.createToken();
			const renewed = DB.transaction((tx) => {
				const signup = tx
					.select({ id: DB.Tables.signups.id })
					.from(DB.Tables.signups)
					.where(
						and(
							eq(sql`lower(${DB.Tables.signups.email})`, email),
							eq(DB.Tables.signups.status, "unconfirmed"),
						),
					)
					.get();
				if (!signup) return false;

				tx
					.update(DB.Tables.signups)
					.set({
						token_hash: Registration.hashToken(token),
						expires_at: Date.now() + Registration.CONFIRMATION_TTL_MS,
					})
					.where(eq(DB.Tables.signups.id, signup.id))
					.run();
				return true;
			});

			if (renewed) {
				void EmailService.sendSignupConfirmationEmail(email, token, {
					needsApproval: mode === "approval",
					validForMs: Registration.CONFIRMATION_TTL_MS,
				});
			}
		}

		return APIResponse.successNoData(
			c,
			"If a sign-up is waiting for this address, a new link is on its way",
		);
	},
);
