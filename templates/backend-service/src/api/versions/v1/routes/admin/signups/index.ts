import { and, count, desc, eq, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { validator as zValidator } from "hono-openapi";
import { DB } from "../../../../../../db";
import type { DrizzleDB } from "../../../../../../db/utils";
import { APIResponse } from "../../../../../utils/api-res";
import { AuditLog } from "../../../../../utils/auditLog";
import { AuthUtils } from "../../../../../utils/authHandler";
import { EmailService } from "../../../../../utils/email";
import { Registration } from "../../../../../utils/registration";
import { APIResponseSpec, APIRouteSpec } from "../../../../../utils/specHelpers";
import { DOCS_TAGS } from "../../../docs";
import { ActingAdmin } from "../actingAdmin";
import { AdminSignupsModel } from "./model";

const toSignup = (row: DB.Models.Signup): AdminSignupsModel.Signup => ({
	id: row.id,
	username: row.username,
	display_name: row.display_name,
	email: row.email,
	created_at: row.created_at,
	expires_at: row.expires_at,
});

/** The sign-up `id`, unless it was decided or has expired. */
function findSignup(id: number, tx: DrizzleDB = DB.instance()) {
	return tx
		.select()
		.from(DB.Tables.signups)
		.where(and(eq(DB.Tables.signups.id, id), Registration.awaitingApproval()))
		.get();
}

export const router = new Hono<{ Variables: { signup: DB.Models.Signup } }>().basePath("/signups");

router.get(
	"/",

	APIRouteSpec.authenticated({
		summary: "List sign-ups",
		description:
			'Sign-ups that wait for a decision (registration mode "approval"), newest first. Their address is confirmed: `created_at` says when.',
		tags: [DOCS_TAGS.ADMIN_API.SIGNUPS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Sign-ups retrieved successfully", AdminSignupsModel.List.Response),
		),
	}),

	zValidator("query", AdminSignupsModel.List.Query),

	async (c) => {
		const query = c.req.valid("query") as AdminSignupsModel.List.Query;
		const signups = DB.Tables.signups;
		const where = Registration.awaitingApproval();

		const total =
			DB.instance().select({ count: count() }).from(signups).where(where).get()?.count ?? 0;
		const items = DB.instance()
			.select()
			.from(signups)
			.where(where)
			.orderBy(desc(signups.created_at), desc(signups.id))
			.limit(query.limit)
			.offset(query.offset)
			.all();

		return APIResponse.success(c, "Sign-ups retrieved successfully", {
			items: items.map(toSignup),
			total,
		} satisfies AdminSignupsModel.List.Response);
	},
);

router.use(
	"/:signupId/*",

	zValidator("param", AdminSignupsModel.SignupId.Params),

	async (c, next) => {
		// @ts-ignore - hono-openapi does not type "param" yet
		const { signupId } = c.req.valid("param") as AdminSignupsModel.SignupId.Params;

		const signup = findSignup(signupId);
		if (!signup) {
			return APIResponse.notFound(c, "Sign-up not found");
		}

		c.set("signup", signup);
		await next();
	},
);

router.post(
	"/:signupId/approve",

	APIRouteSpec.authenticated({
		summary: "Approve a sign-up",
		description:
			"Create the account of a sign-up (its address counts as verified) and tell the person by email.",
		tags: [DOCS_TAGS.ADMIN_API.SIGNUPS],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.successNoData("Sign-up approved"),
			APIResponseSpec.forbidden("Password sign-in is turned off"),
			APIResponseSpec.notFound("Sign-up not found"),
			APIResponseSpec.conflict(
				"Conflict: Username already in use / An account with this email already exists",
			),
		),
	}),

	async (c) => {
		// The sign-up came with a password, which couldn't sign in.
		if (!AuthUtils.isLocalLoginEnabled()) {
			return APIResponse.forbidden(
				c,
				"Password sign-in is turned off, so the new account couldn't sign in. Create it under Users instead, for a provider to link.",
			);
		}
		const { id } = c.get("signup");

		const outcome = DB.transaction((tx) => {
			const revoked = ActingAdmin.refuseRevoked(c, tx);
			if (revoked) return revoked;

			const signup = findSignup(id, tx);
			if (!signup) return { refused: "gone" } as const;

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
				return { refused: taken.username === signup.username ? "username" : "email" } as const;
			}

			const user = tx
				.insert(DB.Tables.users)
				.values({
					username: signup.username,
					display_name: signup.display_name,
					email: signup.email,
					password_hash: signup.password_hash,
					email_verified_at: signup.created_at,
				})
				.returning()
				.get();
			tx.delete(DB.Tables.signups).where(eq(DB.Tables.signups.id, id)).run();

			AuditLog.record(
				c,
				{
					action: "signup.approve",
					target: { type: "user", id: user.id, label: user.username },
				},
				tx,
			);
			return { email: signup.email } as const;
		});

		if (outcome instanceof Response) return outcome;
		switch (outcome.refused) {
			case "gone":
				return APIResponse.notFound(c, "Sign-up not found");
			case "username":
				return APIResponse.conflict(c, "Username already in use");
			case "email":
				return APIResponse.conflict(c, "An account with this email already exists");
		}

		void EmailService.sendSignupDecisionEmail(outcome.email, true);
		return APIResponse.successNoData(c, "Sign-up approved");
	},
);

router.post(
	"/:signupId/reject",

	APIRouteSpec.authenticated({
		summary: "Reject a sign-up",
		description: "Delete a sign-up and tell the person by email.",
		tags: [DOCS_TAGS.ADMIN_API.SIGNUPS],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.successNoData("Sign-up rejected"),
			APIResponseSpec.notFound("Sign-up not found"),
		),
	}),

	async (c) => {
		const { id } = c.get("signup");

		const rejected = DB.transaction((tx) => {
			const revoked = ActingAdmin.refuseRevoked(c, tx);
			if (revoked) return revoked;

			const signup = findSignup(id, tx);
			if (!signup) return null;

			tx.delete(DB.Tables.signups).where(eq(DB.Tables.signups.id, id)).run();
			AuditLog.record(
				c,
				{
					action: "signup.reject",
					target: { type: "signup", id, label: signup.username },
				},
				tx,
			);
			return signup;
		});

		if (rejected instanceof Response) return rejected;
		if (!rejected) return APIResponse.notFound(c, "Sign-up not found");

		void EmailService.sendSignupDecisionEmail(rejected.email, false);
		return APIResponse.successNoData(c, "Sign-up rejected");
	},
);
