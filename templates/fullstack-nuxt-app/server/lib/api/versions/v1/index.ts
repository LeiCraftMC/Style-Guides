import { Hono } from "hono";
import type { GenerateSpecOptions } from "hono-openapi";
import { AppConstants } from "../../../utils/constants";
import { APIVersionRouter } from "../../utils/apiVersionRouter";
import { DOCS_TAGS } from "./docs";
import { authMiddlewareV1 } from "./middleware/auth";
import { router as accountRouter } from "./routes/account";
import { router as adminRouter } from "./routes/admin";
import { router as authRouter } from "./routes/auth";

const openAPIConfig: Partial<GenerateSpecOptions> = {
	documentation: {
		info: {
			title: `${AppConstants.APP_NAME} API`,
			version: "1.0.0",
			description: `API for ${AppConstants.APP_NAME} Frontend and third-party clients`,
		},
		components: {
			securitySchemes: {
				bearerAuth: {
					type: "http",
					scheme: "bearer",
					description: "Enter your bearer token in the format **Bearer &lt;token&gt;**",
				},
			},
			responses: {
				401: {
					description: "Authentication information is missing or invalid",
				},
			},
		},

		// Disable global security because Scalar could not handle multiple security schemes properly
		security: [
			{
				bearerAuth: [],
			},
		],

		servers: [
			{
				url: `http://localhost:${AppConstants.APP_API_DEFAULT_PORT}/api/v1`,
				description: "Local development server",
			},
			{
				url: `${AppConstants.APP_API_DEFAULT_PROD_URL}/api/v1`,
				description: "Production server",
			},
		],

		"x-tagGroups": [
			{
				name: "Account & Authentication",
				tags: [
					DOCS_TAGS.ACCOUNT,
					DOCS_TAGS.ACCOUNT_API_KEYS,
					DOCS_TAGS.ACCOUNT_PREFERENCES,
					DOCS_TAGS.ACCOUNT_SESSIONS,
					DOCS_TAGS.ACCOUNT_TWO_FACTOR,
					DOCS_TAGS.ACCOUNT_PASSKEYS,
					DOCS_TAGS.ACCOUNT_OIDC,
					DOCS_TAGS.AUTHENTICATION,
				],
			},
			{
				name: DOCS_TAGS.ADMIN_API.BASE,
				tags: [
					DOCS_TAGS.ADMIN_API.USERS,
					DOCS_TAGS.ADMIN_API.INVITATIONS,
					DOCS_TAGS.ADMIN_API.SIGNUPS,
					DOCS_TAGS.ADMIN_API.AUDIT_LOG,
				],
			},
		],

		tags: [
			{
				name: DOCS_TAGS.ACCOUNT,
				description: "Endpoints for user account management",
			},
			{
				name: DOCS_TAGS.ACCOUNT_API_KEYS,
				// @ts-ignore
				"x-displayName": "API Keys",
				summary: "API Keys",
				parent: DOCS_TAGS.ACCOUNT,
				description: "Endpoints for managing account API keys",
			},
			{
				name: DOCS_TAGS.ACCOUNT_PREFERENCES,
				// @ts-ignore
				"x-displayName": "Preferences",
				summary: "Preferences",
				parent: DOCS_TAGS.ACCOUNT,
				description: "Endpoints for managing account preferences (e.g. remote email content policy)",
			},
			{
				name: DOCS_TAGS.ACCOUNT_SESSIONS,
				// @ts-ignore
				"x-displayName": "Sessions",
				summary: "Sessions",
				parent: DOCS_TAGS.ACCOUNT,
				description: "The account's signed-in sessions: list them, sign one or all others out",
			},
			{
				name: DOCS_TAGS.ACCOUNT_TWO_FACTOR,
				// @ts-ignore
				"x-displayName": "Two-Factor Authentication",
				summary: "Two-Factor Authentication",
				parent: DOCS_TAGS.ACCOUNT,
				description: "Second factors: an authenticator app (TOTP), passkeys and recovery codes",
			},
			{
				name: DOCS_TAGS.ACCOUNT_PASSKEYS,
				// @ts-ignore
				"x-displayName": "Passkeys",
				summary: "Passkeys",
				parent: DOCS_TAGS.ACCOUNT,
				description: "The account's passkeys: add, rename, remove",
			},
			{
				name: DOCS_TAGS.ACCOUNT_OIDC,
				// @ts-ignore
				"x-displayName": "Sign-in Providers",
				summary: "Sign-in Providers",
				parent: DOCS_TAGS.ACCOUNT,
				description: "The OpenID Connect providers the account signs in with: link, unlink",
			},

			{
				name: DOCS_TAGS.AUTHENTICATION,
				description: "Endpoints for authentication and authorization",
			},

			{
				name: DOCS_TAGS.ADMIN_API.USERS,
				// @ts-ignore
				"x-displayName": "Users",
				summary: "Users",
				parent: DOCS_TAGS.ADMIN_API.BASE,
				description: "Endpoints for user management",
			},
			{
				name: DOCS_TAGS.ADMIN_API.INVITATIONS,
				// @ts-ignore
				"x-displayName": "Invitations",
				summary: "Invitations",
				parent: DOCS_TAGS.ADMIN_API.BASE,
				description: "Invite people to create an account; the accepting side is under Authentication",
			},
			{
				name: DOCS_TAGS.ADMIN_API.SIGNUPS,
				// @ts-ignore
				"x-displayName": "Sign-ups",
				summary: "Sign-ups",
				parent: DOCS_TAGS.ADMIN_API.BASE,
				description: "Self-service sign-ups that wait for confirmation or approval",
			},
			{
				name: DOCS_TAGS.ADMIN_API.AUDIT_LOG,
				// @ts-ignore
				"x-displayName": "Audit Log",
				summary: "Audit Log",
				parent: DOCS_TAGS.ADMIN_API.BASE,
				description: "The security trail: logins, password and API key changes, admin actions",
			},
		],
	},
};

const router = new Hono();

router.use(authMiddlewareV1);

router.route("/", authRouter);
router.route("/", accountRouter);
router.route("/", adminRouter);

export class APIv1Router extends APIVersionRouter {
	constructor() {
		super({
			version: 1,
			openAPIConfig,
			routes: router,
		});
	}
}
