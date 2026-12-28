import { and, eq, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { validator as zValidator } from "hono-openapi";
import { DB } from "../../../../../../db";
import type { DrizzleDB } from "../../../../../../db/utils";
import { Logger } from "../../../../../../utils/logger";
import { Altcha } from "../../../../../utils/altcha";
import { APIResponse } from "../../../../../utils/api-res";
import { AuditLog } from "../../../../../utils/auditLog";
import { AuthHandler, AuthUtils, SessionHandler } from "../../../../../utils/authHandler";
import { getClientIP, getClientKey } from "../../../../../utils/clientIP";
import { EmailService } from "../../../../../utils/email";
import { RateLimiter } from "../../../../../utils/rateLimiter";
import { Registration } from "../../../../../utils/registration";
import { UserDataPolicies } from "../../../../../utils/shared-models/accountData";
import { APIResponseSpec, APIRouteSpec } from "../../../../../utils/specHelpers";
import { DOCS_TAGS } from "../../../docs";
import { SignupModel } from "./model";

const MINUTE_MS = 60 * 1000;

// Sign-ups per client (IPv6 by /64); skipped without a known address, like the other two.
const requestsByClient = new RateLimiter({ windowMs: 60 * MINUTE_MS, max: 10 });
// At most one mail per address per window, whoever asks and whatever it says: no mail bombing.
const mailsByAddress = new RateLimiter({ windowMs: 15 * MINUTE_MS, max: 1 });
// Unknown or expired links per client.
const linkFailuresByClient = new RateLimiter({ windowMs: 15 * MINUTE_MS, max: 10 });
// Password hashes per link: one is enough to use it up, so more only come from requests at once.
const hashesByLink = new RateLimiter({ windowMs: 15 * MINUTE_MS, max: 5 });
// Bot-check challenges per client: each costs the server a key derivation.
const challengesByClient = new RateLimiter({ windowMs: MINUTE_MS, max: 30 });

const CLOSED_MESSAGE = "Registration is closed";
const USERNAME_TAKEN_MESSAGE = "Username already in use";

function tooMany(c: Context, limiter: RateLimiter, key: string) {
	const retrySeconds = limiter.retryAfterSeconds(key);
	c.header("Retry-After", retrySeconds.toString());
	return APIResponse.tooManyRequests(c, `Too many requests. Try again in ${retrySeconds}s`);
}

/** The account that has `email` (lower-cased), in any case. */
function accountWith(email: string, tx: DrizzleDB = DB.instance()) {
	return tx
		.select({ username: DB.Tables.users.username })
		.from(DB.Tables.users)
		.where(eq(sql`lower(${DB.Tables.users.email})`, email))
		.get();
}

/** Whether a sign-up for `email` (lower-cased) waits for an admin's decision. */
function isAwaitingApproval(email: string, tx: DrizzleDB = DB.instance()) {
	return (
		tx
			.select({ id: DB.Tables.signups.id })
			.from(DB.Tables.signups)
			.where(and(eq(sql`lower(${DB.Tables.signups.email})`, email), Registration.awaitingApproval()))
			.get() !== undefined
	);
}

/** Whether an account, or a sign-up that waits for an admin's decision, has `username`. */
function isUsernameTaken(username: string, tx: DrizzleDB = DB.instance()) {
	const account = tx
		.select({ id: DB.Tables.users.id })
		.from(DB.Tables.users)
		.where(eq(DB.Tables.users.username, username))
		.get();
	const signup = tx
		.select({ id: DB.Tables.signups.id })
		.from(DB.Tables.signups)
		.where(and(eq(DB.Tables.signups.username, username), Registration.awaitingApproval()))
		.get();
	return account !== undefined || signup !== undefined;
}

/**
 * Mail `email` a link to finish its sign-up, or a hint to sign in when it has an account. Nothing
 * while its sign-up waits for an admin, or when it got a mail just now. Synchronous up to the
 * mail, so requests at once can't send two.
 */
function mailNextStep(email: string) {
	try {
		if (isAwaitingApproval(email) || !mailsByAddress.tryHit(email)) return;

		const account = accountWith(email);
		if (account) {
			void EmailService.sendAccountExistsEmail(email, account.username);
			return;
		}

		// Next to the links mailed before, which keep working: this request may be someone else's.
		const token = Registration.createToken();
		DB.instance()
			.insert(DB.Tables.signupLinks)
			.values({
				token_hash: Registration.hashToken(token),
				email,
				expires_at: Date.now() + Registration.SIGNUP_LINK_TTL_MS,
			})
			.run();
		void EmailService.sendSignupConfirmationEmail(email, token, {
			needsApproval: Registration.mode() === "approval",
			validForMs: Registration.SIGNUP_LINK_TTL_MS,
		});
	} catch (error: any) {
		Logger.error("Failed to mail a sign-up link:", error?.stack || error?.message || error);
	}
}

/**
 * The sign-up link `token` belongs to, or the response that refuses it: registration is closed,
 * the link is unknown or expired (counted per client), or its address has an account or waits for
 * approval by now.
 */
function openLink(c: Context, token: string, tx: DrizzleDB = DB.instance()) {
	if (Registration.mode() === "closed") return APIResponse.forbidden(c, CLOSED_MESSAGE);

	const clientKey = getClientKey(c);
	if (clientKey !== null && linkFailuresByClient.isLimited(clientKey)) {
		return tooMany(c, linkFailuresByClient, clientKey);
	}

	const link = Registration.findSignupLink(token, tx);
	if (!link) {
		if (clientKey !== null) linkFailuresByClient.hit(clientKey);
		return APIResponse.badRequest(c, "This sign-up link is invalid or has expired");
	}
	if (accountWith(link.email, tx)) {
		return APIResponse.conflict(c, "An account with this email already exists");
	}
	if (isAwaitingApproval(link.email, tx)) {
		return APIResponse.conflict(c, "This sign-up is already waiting for an administrator");
	}
	return link;
}

export const router = new Hono().basePath("/signup");

router.post(
	"/",

	APIRouteSpec.unauthenticated({
		summary: "Sign up",
		description:
			"Ask for an account, when registration is open or needs approval. The address gets a link to choose a username and a password (POST /auth/signup/confirm), or, when it has an account, a hint to sign in. The answer is the same in every case. An address gets one mail per 15 minutes; asking again after that sends another link, and the earlier ones keep working.",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.successNoData("Check your inbox to finish your sign-up"),
			APIResponseSpec.forbidden("Registration is closed / You are already signed in"),
			APIResponseSpec.tooManyRequests("Too many requests. Try again later."),
		),
	}),

	zValidator("json", SignupModel.Signup.Body),

	async (c) => {
		if (AuthHandler.AuthContext.get(c).type !== "unauthenticated") {
			return APIResponse.forbidden(c, "You are already signed in");
		}
		if (Registration.mode() === "closed") {
			return APIResponse.forbidden(c, CLOSED_MESSAGE);
		}

		const body = c.req.valid("json");
		const email = body.email.toLowerCase();

		const clientKey = getClientKey(c);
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

		// After the answer: storing a link takes longer than finding an account, so waiting for it
		// would tell which addresses have one.
		setTimeout(() => mailNextStep(email), 0);
		return APIResponse.successNoData(c, "Check your inbox to finish your sign-up");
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

		const clientKey = getClientKey(c);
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
	"/inspect",

	APIRouteSpec.unauthenticated({
		summary: "Inspect a sign-up link",
		description:
			"What a sign-up link is for: the address the account gets, and whether an administrator decides afterwards. It changes nothing. POST, so the token stays out of logs.",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Sign-up found", SignupModel.Inspect.Response),
			APIResponseSpec.forbidden("Registration is closed"),
			APIResponseSpec.conflict(
				"Conflict: An account with this email already exists / This sign-up is already waiting for an administrator",
			),
			APIResponseSpec.tooManyRequests("Too many requests. Try again later."),
		),
	}),

	zValidator("json", SignupModel.Inspect.Body),

	async (c) => {
		const link = openLink(c, c.req.valid("json").token);
		if (link instanceof Response) return link;

		return APIResponse.success(c, "Sign-up found", {
			email: link.email,
			needs_approval: Registration.mode() === "approval",
			expires_at: link.expires_at,
		} satisfies SignupModel.Inspect.Response);
	},
);

router.post(
	"/confirm",

	APIRouteSpec.unauthenticated({
		summary: "Finish a sign-up",
		description:
			"Choose a username and a password with the token from the link, which also confirms its address. With registration open this creates the account and signs in; with approval, an administrator decides next. Every other link of the address stops working. Refused while signed in. Usernames are checked openly.",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Sign-up confirmed", SignupModel.Confirm.Response),
			APIResponseSpec.forbidden(
				"Registration is closed / You are signed in. Sign out to finish the sign-up.",
			),
			APIResponseSpec.conflict(
				"Conflict: Username already in use / An account with this email already exists / This sign-up is already waiting for an administrator",
			),
			APIResponseSpec.tooManyRequests("Too many requests. Try again later."),
		),
	}),

	zValidator("json", SignupModel.Confirm.Body),

	async (c) => {
		if (AuthHandler.AuthContext.get(c).type !== "unauthenticated") {
			return APIResponse.forbidden(c, "You are signed in. Sign out to finish the sign-up.");
		}
		const body = c.req.valid("json");

		// Everything that can refuse comes before the password hash, which is slow on purpose.
		const found = openLink(c, body.token);
		if (found instanceof Response) return found;
		if (UserDataPolicies.isCommonPassword(body.password)) {
			return APIResponse.badRequest(c, UserDataPolicies.COMMON_PASSWORD_MESSAGE);
		}
		if (isUsernameTaken(body.username)) return APIResponse.conflict(c, USERNAME_TAKEN_MESSAGE);
		if (!hashesByLink.tryHit(found.token_hash)) return tooMany(c, hashesByLink, found.token_hash);

		// Hashed before the transaction, which must not await; the rest is checked again inside.
		const passwordHash = await Bun.password.hash(body.password);

		const outcome = DB.transaction((tx) => {
			const link = openLink(c, body.token, tx);
			if (link instanceof Response) return link;
			if (isUsernameTaken(body.username, tx)) return APIResponse.conflict(c, USERNAME_TAKEN_MESSAGE);

			const now = Date.now();
			const person = {
				username: body.username,
				display_name: body.display_name,
				email: link.email,
				password_hash: passwordHash,
			};
			// This link and any other of the address: its sign-up is done.
			tx.delete(DB.Tables.signupLinks).where(eq(DB.Tables.signupLinks.email, link.email)).run();

			if (Registration.mode() === "approval") {
				// An expired sign-up of the address would block this one in the unique index.
				tx
					.delete(DB.Tables.signups)
					.where(eq(sql`lower(${DB.Tables.signups.email})`, link.email))
					.run();
				tx
					.insert(DB.Tables.signups)
					.values({ ...person, created_at: now, expires_at: now + Registration.APPROVAL_TTL_MS })
					.run();
				return null;
			}

			const user = tx
				.insert(DB.Tables.users)
				.values({ ...person, email_verified_at: now, last_login_at: now })
				.returning()
				.get();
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
			return session;
		});
		if (outcome instanceof Response) return outcome;

		return APIResponse.success(c, "Sign-up confirmed", {
			awaiting_approval: outcome === null,
			session: outcome,
		} satisfies SignupModel.Confirm.Response);
	},
);
