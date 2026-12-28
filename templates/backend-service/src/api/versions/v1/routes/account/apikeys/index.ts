import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { validator } from "hono-openapi";
import z from "zod";
import { DB } from "../../../../../../db";
import { Logger } from "../../../../../../utils/logger";
import { APIResponse } from "../../../../../utils/api-res";
import { AuditLog } from "../../../../../utils/auditLog";
import { APIKeyHandler, AuthHandler, AuthUtils } from "../../../../../utils/authHandler";
import { EmailService } from "../../../../../utils/email";
import { APIResponseSpec, APIRouteSpec } from "../../../../../utils/specHelpers";
import { TwoFactor } from "../../../../../utils/twoFactor";
import { DOCS_TAGS } from "../../../docs";
import { sessionEnded } from "../../../middleware/auth";
import { AccountAPIKeysModel } from "./model";

export const router = new Hono<{ Variables: { apiKey: DB.Models.ApiKey } }>().basePath("/apikeys");

router.get(
	"/",

	APIRouteSpec.authenticated({
		summary: "Get all API keys",
		description: "Retrieve all API keys for the authenticated user's account.",
		tags: [DOCS_TAGS.ACCOUNT_API_KEYS],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.success(
				"API keys retrieved successfully",
				AccountAPIKeysModel.GetById.Response.array(),
			),
		),
	}),

	async (c) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);

		const apiKeys = DB.instance()
			.select()
			.from(DB.Tables.apiKeys)
			.where(eq(DB.Tables.apiKeys.user_id, authContext.user_id))
			.all();

		const apiKeysWithoutSensitive = apiKeys.map((key) => ({
			id: key.id,
			description: key.description,
			created_at: key.created_at,
			expires_at: key.expires_at,
		}));

		return APIResponse.success(c, "API keys retrieved successfully", apiKeysWithoutSensitive);
	},
);

router.post(
	"/",

	APIRouteSpec.authenticated({
		summary: "Create a new API key",
		description:
			"Create a new API key for the authenticated user's account. With a second factor, it has to be confirmed in the last 10 minutes: an API key signs in without one.",
		tags: [DOCS_TAGS.ACCOUNT_API_KEYS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("API key created successfully", AccountAPIKeysModel.Create.Response),
			APIResponseSpec.unauthorized("Your Auth Context is not a session / The session ended"),
			APIResponseSpec.forbidden("Confirm it's you with your second factor first"),
		),
	}),

	validator("json", AccountAPIKeysModel.Create.Body),

	async (c) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);
		if (!TwoFactor.isConfirmed(authContext)) {
			return APIResponse.forbidden(c, TwoFactor.CONFIRMATION_REQUIRED_MESSAGE);
		}

		const apiKeyData = c.req.valid("json");

		let expirationInDays: number | undefined;

		switch (apiKeyData.expires_at) {
			case "7d":
				expirationInDays = 7;
				break;
			case "30d":
				expirationInDays = 30;
				break;
			case "90d":
				expirationInDays = 90;
				break;
			case "180d":
				expirationInDays = 180;
				break;
			case "365d":
				expirationInDays = 365;
				break;
			default:
				expirationInDays = undefined;
				break;
		}

		try {
			const created = DB.transaction((tx) => {
				// The body may have arrived slowly: a key, which outlives the session, needs the session
				// to still stand now, not only when the request started.
				if (!AuthHandler.isStillActive(authContext, tx)) return null;

				const key = APIKeyHandler.createApiKey(
					authContext.user_id,
					apiKeyData.description,
					expirationInDays,
					tx,
				);

				const tokenID = AuthUtils.getTokenParts(key.token)?.id;
				if (!tokenID) {
					throw new Error("Failed to parse token ID from generated API key");
				}

				AuditLog.record(
					c,
					{
						action: "api_key.create",
						target: { type: "api_key", id: tokenID, label: key.description },
						details: { expires_at: key.expires_at },
					},
					tx,
				);
				EmailService.notifySecurityChange(
					authContext.user_id,
					{ kind: "api_key_created", description: key.description },
					tx,
				);

				return { key, tokenID };
			});

			if (!created) {
				return sessionEnded(c);
			}

			const keyWithoutSensitive = {
				id: created.tokenID,
				token: created.key.token,
			};

			return APIResponse.success(
				c,
				"API key created successfully",
				keyWithoutSensitive satisfies AccountAPIKeysModel.Create.Response,
			);
		} catch (error: any) {
			Logger.error("Failed to create API key", error.stack || error.message || error);
			return APIResponse.serverError(c, "Failed to create API key");
		}
	},
);

router.use(
	"/:apiKeyID/*",

	validator(
		"param",
		z.object({
			apiKeyID: z.string().min(1).max(255),
		}),
	),

	async (c, next) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);

		// @ts-ignore - hono-openapi does not type "param" yet
		const apiKeyID = (c.req.valid("param") as { apiKeyID: string }).apiKeyID;

		const apiKey = await DB.instance()
			.select()
			.from(DB.Tables.apiKeys)
			.where(
				and(eq(DB.Tables.apiKeys.id, apiKeyID), eq(DB.Tables.apiKeys.user_id, authContext.user_id)),
			)
			.get();

		if (!apiKey) {
			return APIResponse.notFound(c, "API key not found");
		}

		c.set("apiKey", apiKey);

		await next();
	},
);

router.get(
	"/:apiKeyID",

	APIRouteSpec.authenticated({
		summary: "Get API key details",
		description:
			"Retrieve details of a specific API key by its ID for the authenticated user's account.",
		tags: [DOCS_TAGS.ACCOUNT_API_KEYS],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.success("API key retrieved successfully", AccountAPIKeysModel.GetById.Response),
			APIResponseSpec.notFound("API key not found"),
		),
	}),

	async (c) => {
		const apiKey = c.get("apiKey");

		const apiKeyWithoutSensitive = {
			id: apiKey.id,
			description: apiKey.description,
			created_at: apiKey.created_at,
			expires_at: apiKey.expires_at,
		};

		return APIResponse.success(
			c,
			"API key retrieved successfully",
			apiKeyWithoutSensitive satisfies AccountAPIKeysModel.GetById.Response,
		);
	},
);

router.delete(
	"/:apiKeyID",

	APIRouteSpec.authenticated({
		summary: "Delete an API key",
		description: "Delete an API key by its ID for the authenticated user's account.",
		tags: [DOCS_TAGS.ACCOUNT_API_KEYS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.successNoData("API key deleted successfully"),
			APIResponseSpec.notFound("API key not found"),
		),
	}),

	async (c) => {
		const apiKey = c.get("apiKey");

		DB.transaction((tx) => {
			APIKeyHandler.deleteApiKey(apiKey.id, tx);
			AuditLog.record(
				c,
				{
					action: "api_key.delete",
					target: { type: "api_key", id: apiKey.id, label: apiKey.description },
				},
				tx,
			);
		});

		return APIResponse.successNoData(c, "API key deleted successfully");
	},
);
