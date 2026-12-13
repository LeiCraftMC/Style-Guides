import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { validator as zValidator } from "hono-openapi";
import { DB } from "../../../../../../db";
import { ConfigHandler } from "../../../../../../utils/config";
import { APIResponse } from "../../../../../utils/api-res";
import { AuditLog } from "../../../../../utils/auditLog";
import { AuthHandler } from "../../../../../utils/authHandler";
import { EmailService } from "../../../../../utils/email";
import { OIDC } from "../../../../../utils/oidc";
import { OIDCModels } from "../../../../../utils/shared-models/oidc";
import { APIResponseSpec, APIRouteSpec } from "../../../../../utils/specHelpers";
import { TwoFactor } from "../../../../../utils/twoFactor";
import { DOCS_TAGS } from "../../../docs";
import { currentUser, refuseUnconfirmed } from "../currentPassword";
import { AccountOIDCModel } from "./model";

function toLink(row: DB.Models.OidcLink): AccountOIDCModel.Link {
	const provider = OIDC.byIssuer(row.issuer);
	return {
		id: row.id,
		provider: provider?.id ?? null,
		name: provider?.name ?? row.issuer,
		email: row.email,
		created_at: row.created_at,
		last_used_at: row.last_used_at,
	};
}

// The account's links to sign-in providers (docs/10 › Sign-in with a provider). Session-only, like
// the rest of /account (see the account router's guard).
export const router = new Hono().basePath("/oidc");

router.get(
	"/",

	APIRouteSpec.authenticated({
		summary: "List linked providers",
		description:
			"The providers the account signs in with, oldest link first, and whether a sign-in with one also asks for the account's second factor.",
		tags: [DOCS_TAGS.ACCOUNT_OIDC],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.success("Linked providers retrieved", AccountOIDCModel.GetAll.Response),
		),
	}),

	async (c) => {
		const session = AuthHandler.AuthContext.getAsSession(c);
		const user = currentUser(session.user_id);
		return APIResponse.success(c, "Linked providers retrieved", {
			links: OIDC.links(user.id).map(toLink),
			second_factor: {
				enabled: user.second_factor_after_oidc,
				required: ConfigHandler.getConfig()?.AUTH_OIDC_REQUIRE_LOCAL_2FA ?? false,
			},
		} satisfies AccountOIDCModel.GetAll.Response);
	},
);

router.post(
	"/:provider/start",

	APIRouteSpec.authenticated({
		summary: "Link a provider: start",
		description:
			"Where to send the browser to sign in at the provider, to link that identity to this account. Finish with POST /account/oidc/{provider}/callback in this session. Needs the current password, and an existing second factor confirmed in the last 10 minutes.",
		tags: [DOCS_TAGS.ACCOUNT_OIDC],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Link started", OIDCModels.Start),
			APIResponseSpec.forbidden("Confirm it's you with your second factor first"),
			APIResponseSpec.notFound("No such provider"),
			APIResponseSpec.conflict("Conflict: The account is already linked to this provider"),
			APIResponseSpec.badGateway("The provider can't be reached"),
		),
	}),

	zValidator("param", OIDCModels.Params),
	zValidator("json", AccountOIDCModel.Start.Body),

	async (c) => {
		const session = AuthHandler.AuthContext.getAsSession(c);
		// @ts-ignore - hono-openapi does not type "param" yet
		const params = c.req.valid("param") as OIDCModels.Params;
		const { current_password } = c.req.valid("json");
		const provider = OIDC.find(params.provider);
		if (!provider) return APIResponse.notFound(c, "No such provider");

		const user = currentUser(session.user_id);
		const refused = await refuseUnconfirmed(c, session, user, current_password, "oidc_link.create");
		if (refused) return refused;
		if (!TwoFactor.isConfirmed(session)) {
			return APIResponse.forbidden(c, TwoFactor.CONFIRMATION_REQUIRED_MESSAGE);
		}
		if (OIDC.links(user.id).some((link) => link.issuer === provider.issuer)) {
			return APIResponse.conflict(c, `Your account is already linked to ${provider.name}`);
		}

		try {
			const started = await OIDC.start(provider, "link", session.id);
			return APIResponse.success(c, "Link started", started satisfies OIDCModels.Start);
		} catch (error) {
			const { message } = OIDC.describeFailure(provider, OIDC.failureOf(provider, error), "link");
			return APIResponse.badGateway(c, message);
		}
	},
);

router.post(
	"/:provider/callback",

	APIRouteSpec.authenticated({
		summary: "Link a provider: finish",
		description:
			"Link the identity the provider signed in, with the query it sent the browser back with. With the provider's `syncProfile`, the username, display name and email become the provider's.",
		tags: [DOCS_TAGS.ACCOUNT_OIDC],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Provider linked", AccountOIDCModel.Link),
			APIResponseSpec.badRequest(
				"The link expired, was cancelled or failed / Syntax or validation error in request",
			),
			APIResponseSpec.notFound("No such provider"),
			APIResponseSpec.conflict(
				"Conflict: The account is already linked to this provider / The identity is linked to another account",
			),
			APIResponseSpec.badGateway("The provider can't be reached"),
		),
	}),

	zValidator("param", OIDCModels.Params),
	zValidator("json", OIDCModels.CallbackBody),

	async (c) => {
		const session = AuthHandler.AuthContext.getAsSession(c);
		// @ts-ignore - hono-openapi does not type "param" yet
		const params = c.req.valid("param") as OIDCModels.Params;
		const { query, binding } = c.req.valid("json");
		const provider = OIDC.find(params.provider);
		if (!provider) return APIResponse.notFound(c, "No such provider");

		const result = await OIDC.finish(provider, "link", query, binding, session.id);
		if (result.refused) {
			AuditLog.recordFailure(c, {
				action: "oidc_link.create",
				target: { type: "user", id: session.user_id },
				details: { provider: provider.id, reason: `oidc_${result.refused}` },
			});
			const { status, message } = OIDC.describeFailure(provider, result.refused, "link");
			return status === 502 ? APIResponse.badGateway(c, message) : APIResponse.badRequest(c, message);
		}
		const { identity } = result;

		const outcome = DB.transaction((tx) => {
			const existing = OIDC.findLink(identity, tx);
			if (existing) {
				return existing.user_id === session.user_id ? "already-linked" : "linked-elsewhere";
			}
			if (OIDC.links(session.user_id, tx).some((link) => link.issuer === identity.issuer)) {
				return "already-linked";
			}

			const link = OIDC.createLink(session.user_id, identity, tx);
			OIDC.syncProfile(c, provider, currentUser(session.user_id), identity, tx);
			AuditLog.record(
				c,
				{
					action: "oidc_link.create",
					target: { type: "oidc_link", id: link.id, label: provider.name },
					details: { provider: provider.id },
				},
				tx,
			);
			EmailService.notifySecurityChange(
				session.user_id,
				{ kind: "provider_linked", provider: provider.name },
				tx,
			);
			return link;
		});

		if (outcome === "already-linked") {
			return APIResponse.conflict(c, `Your account is already linked to ${provider.name}`);
		}
		if (outcome === "linked-elsewhere") {
			return APIResponse.conflict(c, `This ${provider.name} account is linked to another account`);
		}
		return APIResponse.success(c, "Provider linked", toLink(outcome));
	},
);

router.post(
	"/:linkId/remove",

	APIRouteSpec.authenticated({
		summary: "Unlink a provider",
		description:
			"Needs the current password, and the second factor confirmed in the last 10 minutes. The account must keep a way to sign in: a password, a passkey or another provider.",
		tags: [DOCS_TAGS.ACCOUNT_OIDC],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.successNoData("Provider unlinked"),
			APIResponseSpec.forbidden("Confirm it's you with your second factor first"),
			APIResponseSpec.notFound("Link not found"),
			APIResponseSpec.conflict("Conflict: It is the account's only way to sign in"),
		),
	}),

	zValidator("param", AccountOIDCModel.LinkId.Params),
	zValidator("json", AccountOIDCModel.Remove.Body),

	async (c) => {
		const session = AuthHandler.AuthContext.getAsSession(c);
		// @ts-ignore - hono-openapi does not type "param" yet
		const { linkId } = c.req.valid("param") as AccountOIDCModel.LinkId.Params;
		const { current_password } = c.req.valid("json");

		const user = currentUser(session.user_id);
		const refused = await refuseUnconfirmed(c, session, user, current_password, "oidc_link.delete");
		if (refused) return refused;
		if (!TwoFactor.isConfirmed(session)) {
			return APIResponse.forbidden(c, TwoFactor.CONFIRMATION_REQUIRED_MESSAGE);
		}

		const outcome = DB.transaction((tx) => {
			const link = tx
				.select()
				.from(DB.Tables.oidcLinks)
				.where(and(eq(DB.Tables.oidcLinks.id, linkId), eq(DB.Tables.oidcLinks.user_id, user.id)))
				.get();
			if (!link) return "not-found";
			if (!OIDC.canSignInWithout(currentUser(user.id), { linkID: link.id }, tx)) {
				return "last-method";
			}

			tx.delete(DB.Tables.oidcLinks).where(eq(DB.Tables.oidcLinks.id, link.id)).run();
			const provider = OIDC.byIssuer(link.issuer);
			AuditLog.record(
				c,
				{
					action: "oidc_link.delete",
					target: { type: "oidc_link", id: link.id, label: provider?.name ?? link.issuer },
					details: { provider: provider?.id ?? null },
				},
				tx,
			);
			EmailService.notifySecurityChange(
				user.id,
				{ kind: "provider_unlinked", provider: provider?.name ?? link.issuer },
				tx,
			);
			return "removed";
		});

		switch (outcome) {
			case "not-found":
				return APIResponse.notFound(c, "Link not found");
			case "last-method":
				return APIResponse.conflict(
					c,
					"This is how you sign in. Set a password or add a passkey before unlinking it.",
				);
			default:
				return APIResponse.successNoData(c, "Provider unlinked");
		}
	},
);

router.put(
	"/second-factor",

	APIRouteSpec.authenticated({
		summary: "Second factor after a provider sign-in",
		description:
			"Whether a sign-in with a provider also asks for the account's own second factor. Turning it off needs the current password and the second factor confirmed in the last 10 minutes.",
		tags: [DOCS_TAGS.ACCOUNT_OIDC],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.successNoData("Saved"),
			APIResponseSpec.forbidden("Confirm it's you with your second factor first"),
		),
	}),

	zValidator("json", AccountOIDCModel.SecondFactor.Body),

	async (c) => {
		const session = AuthHandler.AuthContext.getAsSession(c);
		const { enabled, current_password } = c.req.valid("json");

		const user = currentUser(session.user_id);
		if (user.second_factor_after_oidc === enabled) return APIResponse.successNoData(c, "Saved");

		if (!enabled) {
			const refused = await refuseUnconfirmed(
				c,
				session,
				user,
				current_password,
				"two_factor.oidc_disable",
			);
			if (refused) return refused;
			if (!TwoFactor.isConfirmed(session)) {
				return APIResponse.forbidden(c, TwoFactor.CONFIRMATION_REQUIRED_MESSAGE);
			}
		}

		DB.transaction((tx) => {
			tx
				.update(DB.Tables.users)
				.set({ second_factor_after_oidc: enabled })
				.where(eq(DB.Tables.users.id, user.id))
				.run();
			AuditLog.record(
				c,
				{
					action: enabled ? "two_factor.oidc_enable" : "two_factor.oidc_disable",
					target: { type: "user", id: user.id, label: user.username },
				},
				tx,
			);
			// Asking for it again needs no notice; not asking any more weakens the sign-in.
			if (!enabled) {
				EmailService.notifySecurityChange(user.id, { kind: "provider_second_factor_off" }, tx);
			}
		});
		return APIResponse.successNoData(c, "Saved");
	},
);
