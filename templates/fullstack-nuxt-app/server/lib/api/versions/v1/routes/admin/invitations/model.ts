import { createSelectSchema } from "drizzle-zod";
import z from "zod";
import { DB } from "../../../../../../db";
import { Invitations } from "../../../../../utils/invitations";
import { UserAccountSettings } from "../../../../../utils/shared-models/accountData";

export namespace AdminInvitationsModel {
	export const Invitation = createSelectSchema(DB.Tables.invitations)
		.pick({
			id: true,
			email: true,
			role: true,
			invited_by: true,
			created_at: true,
			expires_at: true,
			accepted_at: true,
			accepted_user_id: true,
		})
		.extend({
			email: z.string().nullable().describe("Cleared 30 days after the invitation was accepted"),
			status: z.enum(["pending", "accepted", "expired"]),
		});
	export type Invitation = z.infer<typeof Invitation>;

	export const Delivery = z.object({
		email_sent: z.boolean().describe("Whether the invitation went out by email"),
		link: z
			.string()
			.nullable()
			.describe(
				"The invitation link, only when it could not be emailed: pass it on. It is shown this once.",
			),
		expires_at: z.number().int(),
	});
	export type Delivery = z.infer<typeof Delivery>;
}

export namespace AdminInvitationsModel.List {
	export const Query = z.object({
		limit: z.coerce.number().int().min(1).max(100).default(25),
		offset: z.coerce.number().int().min(0).default(0),
		status: z.enum(["pending", "accepted", "expired"]).optional(),
	});
	export type Query = z.infer<typeof Query>;

	export const Response = z.object({
		items: z.array(AdminInvitationsModel.Invitation),
		total: z.number().int(),
	});
	export type Response = z.infer<typeof Response>;
}

export namespace AdminInvitationsModel.Create {
	export const Body = z.object({
		// 254 characters: the longest address mail servers take (RFC 5321).
		email: z.email().max(254),
		role: UserAccountSettings.Role.default("user"),
		valid_for_days: z
			.number()
			.int()
			.min(1)
			.max(Invitations.MAX_VALID_FOR_DAYS)
			.default(Invitations.DEFAULT_VALID_FOR_DAYS),
	});
	export type Body = z.infer<typeof Body>;

	export const Response = AdminInvitationsModel.Invitation.extend({
		delivery: AdminInvitationsModel.Delivery,
	});
	export type Response = z.infer<typeof Response>;
}

export namespace AdminInvitationsModel.InvitationId {
	export const Params = z.object({
		invitationId: z.coerce.number().int().positive(),
	});
	export type Params = z.infer<typeof Params>;
}
