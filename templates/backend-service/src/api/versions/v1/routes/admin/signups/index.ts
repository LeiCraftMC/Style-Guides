import { count, desc, eq, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { validator as zValidator } from "hono-openapi";
import { DB } from "../../../../../../db";
import { APIResponse } from "../../../../../utils/api-res";
import { AuditLog } from "../../../../../utils/auditLog";
import { EmailService } from "../../../../../utils/email";
import { APIResponseSpec, APIRouteSpec } from "../../../../../utils/specHelpers";
import { DOCS_TAGS } from "../../../docs";
import { AdminSignupsModel } from "./model";

const toSignup = (row: DB.Models.Signup): AdminSignupsModel.Signup => ({
	id: row.id,
	username: row.username,
	display_name: row.display_name,
	email: row.email,
	status: row.status,
	created_at: row.created_at,
	confirmed_at: row.confirmed_at,
	expires_at: row.expires_at,
});

export const router = new Hono<{ Variables: { signup: DB.Models.Signup } }>().basePath("/signups");

router.get(
	"/",

	APIRouteSpec.authenticated({
		summary: "List sign-ups",
		description:
			'Sign-ups that aren\'t accounts yet: waiting for their address to be confirmed, or confirmed and waiting for approval (registration mode "approval").',
		tags: [DOCS_TAGS.ADMIN_API.SIGNUPS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Sign-ups retrieved successfully", AdminSignupsModel.List.Response),
		),
	}),

	zValidator("query", AdminSignupsModel.List.Query),

	async (c) => {
		const query = c.req.valid("query") as AdminSignupsModel.List.Query;
		const signups = DB.Tables.signups;
		const where = query.status ? eq(signups.status, query.status) : undefined;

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

		const signup = DB.instance()
			.select()
			.from(DB.Tables.signups)
			.where(eq(DB.Tables.signups.id, signupId))
			.get();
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
			"Create the account of a confirmed sign-up (its address counts as verified) and tell the person by email.",
		tags: [DOCS_TAGS.ADMIN_API.SIGNUPS],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.successNoData("Sign-up approved"),
			APIResponseSpec.notFound("Sign-up not found"),
			APIResponseSpec.conflict(
				"Conflict: Not confirmed yet / Username already in use / An account with this email already exists",
			),
		),
	}),

	async (c) => {
		const { id } = c.get("signup");

		const outcome = DB.transaction((tx) => {
			const signup = tx.select().from(DB.Tables.signups).where(eq(DB.Tables.signups.id, id)).get();
			if (!signup || signup.status !== "awaiting_approval" || signup.expires_at <= Date.now()) {
				return { refused: "not-confirmed" } as const;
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
				return { refused: taken.username === signup.username ? "username" : "email" } as const;
			}

			const user = tx
				.insert(DB.Tables.users)
				.values({
					username: signup.username,
					display_name: signup.display_name,
					email: signup.email,
					password_hash: signup.password_hash,
					email_verified_at: signup.confirmed_at ?? Date.now(),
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

		switch (outcome.refused) {
			case "not-confirmed":
				return APIResponse.conflict(c, "Only a confirmed sign-up can be approved");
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
		description:
			"Delete a sign-up. A confirmed one waiting for approval is told by email; an unconfirmed one isn't (its address was never proven).",
		tags: [DOCS_TAGS.ADMIN_API.SIGNUPS],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.successNoData("Sign-up rejected"),
			APIResponseSpec.notFound("Sign-up not found"),
		),
	}),

	async (c) => {
		const { id } = c.get("signup");

		const rejected = DB.transaction((tx) => {
			const signup = tx.select().from(DB.Tables.signups).where(eq(DB.Tables.signups.id, id)).get();
			if (!signup) return null;

			tx.delete(DB.Tables.signups).where(eq(DB.Tables.signups.id, id)).run();
			AuditLog.record(
				c,
				{
					action: "signup.reject",
					target: { type: "signup", id, label: signup.username },
					details: { status: signup.status },
				},
				tx,
			);
			return signup;
		});

		if (rejected?.status === "awaiting_approval") {
			void EmailService.sendSignupDecisionEmail(rejected.email, false);
		}

		return APIResponse.successNoData(c, "Sign-up rejected");
	},
);
