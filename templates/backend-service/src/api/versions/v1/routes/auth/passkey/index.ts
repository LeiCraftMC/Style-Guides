import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { Hono } from "hono";
import { validator as zValidator } from "hono-openapi";
import { DB } from "../../../../../../db";
import type { DrizzleDB } from "../../../../../../db/utils";
import { Logger } from "../../../../../../utils/logger";
import { APIResponse } from "../../../../../utils/api-res";
import { AuthHandler, SessionHandler } from "../../../../../utils/authHandler";
import { PasskeyHandler } from "../../../../../utils/passkeyHandler";
import { APIResponseSpec, APIRouteSpec } from "../../../../../utils/specHelpers";
import { DOCS_TAGS } from "../../../docs";
import { PasskeyLoginModel } from "./model";

// Under `/auth/login/…`, so the middleware's public-auth-path rule covers it: a stale session
// cookie never blocks a passkey login.
export const router = new Hono().basePath("/login/passkey");

router.post(
	"/options",

	APIRouteSpec.unauthenticated({
		summary: "Passkey Login Options",
		description:
			"Start a passkey login. Returns the options for `navigator.credentials.get()` (pass them to `startAuthentication()` of `@simplewebauthn/browser`). The challenge is valid for 5 minutes and can be used once.",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.success("Passkey login options created", PasskeyLoginModel.Options.Response),
			APIResponseSpec.forbidden("You are already authenticated"),
		),
	}),

	async (c) => {
		if (AuthHandler.AuthContext.get(c).type !== "unauthenticated") {
			return APIResponse.forbidden(c, "You are already authenticated");
		}

		const options = await PasskeyHandler.generateAuthenticationOptions();

		return APIResponse.success(c, "Passkey login options created", options);
	},
);

router.post(
	"/",

	APIRouteSpec.unauthenticated({
		summary: "Passkey Login",
		description:
			"Finish a passkey login with the result of `navigator.credentials.get()` and create a session, exactly like the password login.",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Login successful", PasskeyLoginModel.Login.Response),
			APIResponseSpec.unauthorized("Unauthorized: Invalid passkey"),
			APIResponseSpec.forbidden("You are already authenticated"),
		),
	}),

	zValidator("json", PasskeyLoginModel.Login.Body),

	async (c) => {
		if (AuthHandler.AuthContext.get(c).type !== "unauthenticated") {
			return APIResponse.forbidden(c, "You are already authenticated");
		}

		const { response } = c.req.valid("json");

		try {
			const passkey = await PasskeyHandler.verifyAuthentication(
				response as AuthenticationResponseJSON,
			);
			if (!passkey) {
				return APIResponse.unauthorized(c, "Invalid passkey");
			}

			const session = await DB.instance().transaction(async (tx: DrizzleDB) => {
				return await SessionHandler.createSession(passkey.user_id, tx);
			});

			return APIResponse.success(
				c,
				"Login successful",
				session satisfies PasskeyLoginModel.Login.Response,
			);
		} catch (error: any) {
			Logger.error("Failed to log in with passkey", error.stack || error.message || error);
			return APIResponse.serverError(c, "Failed to create session");
		}
	},
);
