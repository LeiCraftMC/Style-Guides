import type { RegistrationResponseJSON } from "@simplewebauthn/server";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { validator } from "hono-openapi";
import z from "zod";
import { DB } from "../../../../../../db";
import { Logger } from "../../../../../../utils/logger";
import { APIResponse } from "../../../../../utils/api-res";
import { AuthHandler } from "../../../../../utils/authHandler";
import { PasskeyHandler } from "../../../../../utils/passkeyHandler";
import { APIResponseSpec, APIRouteSpec } from "../../../../../utils/specHelpers";
import { DOCS_TAGS } from "../../../docs";
import { AccountPasskeysModel, toPasskeyResponse } from "./model";

export const router = new Hono().basePath("/passkeys");

router.get(
	"/",

	APIRouteSpec.authenticated({
		summary: "Get all passkeys",
		description: "List the passkeys registered for the authenticated user's account.",
		tags: [DOCS_TAGS.ACCOUNT_PASSKEYS],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.success("Passkeys retrieved successfully", AccountPasskeysModel.GetAll.Response),
		),
	}),

	async (c) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);

		const passkeys = await PasskeyHandler.getPasskeysForUser(authContext.user_id);

		return APIResponse.success(
			c,
			"Passkeys retrieved successfully",
			passkeys.map(toPasskeyResponse) satisfies AccountPasskeysModel.GetAll.Response,
		);
	},
);

router.post(
	"/options",

	APIRouteSpec.authenticated({
		summary: "Passkey registration options",
		description:
			"Start adding a passkey. Requires the current password, so a stolen session cannot add a lasting sign-in method. Returns the options for `navigator.credentials.create()` (pass them to `startRegistration()` of `@simplewebauthn/browser`); the challenge is valid for 5 minutes and can be used once.",
		tags: [DOCS_TAGS.ACCOUNT_PASSKEYS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success(
				"Passkey registration options created",
				AccountPasskeysModel.RegistrationOptions.Response,
			),
		),
	}),

	validator("json", AccountPasskeysModel.RegistrationOptions.Body),

	async (c) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);
		const { current_password } = c.req.valid("json");

		const user = DB.instance()
			.select()
			.from(DB.Tables.users)
			.where(eq(DB.Tables.users.id, authContext.user_id))
			.get();
		if (!user) {
			throw new Error("User not found but session exists");
		}

		// 400, not 401: useAPI treats every 401 as an expired session and signs the user out.
		if (!(await Bun.password.verify(current_password, user.password_hash))) {
			return APIResponse.badRequest(c, "Current password is incorrect");
		}

		const options = await PasskeyHandler.generateRegistrationOptions(user);

		return APIResponse.success(c, "Passkey registration options created", options);
	},
);

router.post(
	"/",

	APIRouteSpec.authenticated({
		summary: "Add a passkey",
		description:
			"Finish adding a passkey with the result of `navigator.credentials.create()` for a challenge from `POST /account/passkeys/options`.",
		tags: [DOCS_TAGS.ACCOUNT_PASSKEYS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Passkey added successfully", AccountPasskeysModel.Create.Response),
			APIResponseSpec.conflict("This passkey is already registered"),
		),
	}),

	validator("json", AccountPasskeysModel.Create.Body),

	async (c) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);
		const { name, response } = c.req.valid("json");

		const existing = await DB.instance()
			.select({ id: DB.Tables.passkeys.id })
			.from(DB.Tables.passkeys)
			.where(eq(DB.Tables.passkeys.id, response.id))
			.get();
		if (existing) {
			return APIResponse.conflict(c, "This passkey is already registered");
		}

		try {
			const passkey = await PasskeyHandler.verifyRegistration(
				authContext.user_id,
				name,
				response as RegistrationResponseJSON,
			);
			if (!passkey) {
				return APIResponse.badRequest(c, "Passkey could not be verified");
			}

			return APIResponse.success(
				c,
				"Passkey added successfully",
				toPasskeyResponse(passkey) satisfies AccountPasskeysModel.Create.Response,
			);
		} catch (error: any) {
			Logger.error("Failed to add passkey", error.stack || error.message || error);
			return APIResponse.serverError(c, "Failed to add passkey");
		}
	},
);

router.use(
	"/:passkeyID/*",

	validator(
		"param",
		z.object({
			passkeyID: z.string().min(1).max(1024),
		}),
	),

	async (c, next) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);

		// @ts-ignore
		const passkeyID = (c.req.valid("param") as { passkeyID: string }).passkeyID;

		const passkey = await PasskeyHandler.getPasskeyForUser(passkeyID, authContext.user_id);
		if (!passkey) {
			return APIResponse.notFound(c, "Passkey not found");
		}

		// @ts-ignore
		c.set("passkey", passkey);

		await next();
	},
);

router.put(
	"/:passkeyID",

	APIRouteSpec.authenticated({
		summary: "Rename a passkey",
		description: "Change the label of one of the authenticated user's passkeys.",
		tags: [DOCS_TAGS.ACCOUNT_PASSKEYS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.successNoData("Passkey renamed successfully"),
			APIResponseSpec.notFound("Passkey not found"),
		),
	}),

	validator("json", AccountPasskeysModel.Update.Body),

	async (c) => {
		// @ts-ignore
		const passkey = c.get("passkey") as DB.Models.Passkey;
		const { name } = c.req.valid("json");

		await PasskeyHandler.renamePasskey(passkey.id, name);

		return APIResponse.successNoData(c, "Passkey renamed successfully");
	},
);

router.delete(
	"/:passkeyID",

	APIRouteSpec.authenticated({
		summary: "Delete a passkey",
		description:
			"Remove one of the authenticated user's passkeys. Sessions it created stay valid until they expire or the user logs out.",
		tags: [DOCS_TAGS.ACCOUNT_PASSKEYS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.successNoData("Passkey deleted successfully"),
			APIResponseSpec.notFound("Passkey not found"),
		),
	}),

	async (c) => {
		// @ts-ignore
		const passkey = c.get("passkey") as DB.Models.Passkey;

		await PasskeyHandler.deletePasskey(passkey.id);

		return APIResponse.successNoData(c, "Passkey deleted successfully");
	},
);
