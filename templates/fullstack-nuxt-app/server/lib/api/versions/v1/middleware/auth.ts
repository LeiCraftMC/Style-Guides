import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { APIResponse } from "../../../utils/api-res";
import { AuthHandler, AuthUtils } from "../../../utils/authHandler";

// Endpoints that stay reachable with a malformed, invalid or expired token (login, signup,
// password reset), so a stale session cookie can never lock a user out of signing in again.
const PUBLIC_AUTH_PATHS = [
	"/v1/auth/login",
	"/v1/auth/signup",
	"/v1/auth/reset-password",
	"/v1/auth/invitations",
	"/v1/auth/email",
	"/v1/auth/methods",
	"/v1/auth/passkey",
	"/v1/auth/oidc",
];

// What a session signed in with a temporary password may do until the password is changed,
// besides the public auth paths.
const PASSWORD_CHANGE_ROUTES = [
	"GET /v1/account",
	"PUT /v1/account/password",
	"GET /v1/auth/session",
	"POST /v1/auth/logout",
];

// What a session may do while its user must use a second factor (`AUTH_REQUIRE_2FA`) and it hasn't
// proved one: set one up (docs/10 › Two-factor authentication).
const SECOND_FACTOR_SETUP_ROUTES = [
	"GET /v1/account",
	"GET /v1/auth/session",
	"POST /v1/auth/logout",
	"GET /v1/account/2fa",
	"POST /v1/account/2fa/totp",
	"POST /v1/account/2fa/totp/confirm",
	"GET /v1/account/passkeys",
	"POST /v1/account/passkeys/options",
	"POST /v1/account/passkeys",
];

// `c.req.path` is the full request path. Compare from `/v1/` on, so this also works when the
// API is mounted under a prefix (the full-stack template serves it at `/api/v1/...`).
function versionedPath(fullPath: string) {
	return fullPath.slice(Math.max(fullPath.indexOf("/v1/"), 0)).replace(/\/$/, "");
}

function isPublicAuthPath(fullPath: string) {
	const path = versionedPath(fullPath);
	// Whole path segments only: `/v1/auth/login` covers `/v1/auth/login/second-factor`, not a later
	// `/v1/auth/login-history`.
	return PUBLIC_AUTH_PATHS.some(
		(publicPath) => path === publicPath || path.startsWith(`${publicPath}/`),
	);
}

/**
 * The answer to a token that doesn't work (any more). Routes give the same one when the session or
 * API key ended while the request waited (`AuthHandler.isStillActive` in their transaction).
 */
export function sessionEnded(c: Context) {
	return APIResponse.unauthorized(c, "Invalid or expired token");
}

export const authMiddlewareV1 = createMiddleware(async (c, next) => {
	const authHeader = c.req.header("Authorization");

	if (!authHeader) {
		AuthHandler.AuthContext.set(c, {
			type: "unauthenticated",
		} satisfies AuthHandler.UnauthenticatedAuthContext);

		return await next();
	}

	if (!authHeader.startsWith("Bearer ")) {
		if (isPublicAuthPath(c.req.path)) {
			AuthHandler.AuthContext.set(c, {
				type: "unauthenticated",
			} satisfies AuthHandler.UnauthenticatedAuthContext);

			return await next();
		}

		return APIResponse.unauthorized(c, "Invalid Authorization header");
	}

	const token = authHeader.substring("Bearer ".length);

	const authContext = await AuthHandler.getAuthContext(token);

	if (!authContext || !(await AuthHandler.isValidAuthContext(authContext))) {
		if (isPublicAuthPath(c.req.path)) {
			AuthHandler.AuthContext.set(c, {
				type: "unauthenticated",
			} satisfies AuthHandler.UnauthenticatedAuthContext);

			return await next();
		}

		return sessionEnded(c);
	}

	// A restricted session may still do what anyone may (the public auth paths).
	if (authContext.type === "session" && !isPublicAuthPath(c.req.path)) {
		const route = `${c.req.method} ${versionedPath(c.req.path)}`;
		if (authContext.password_change_required) {
			if (!PASSWORD_CHANGE_ROUTES.includes(route)) {
				return APIResponse.forbidden(c, "Change your temporary password first");
			}
		} else if (
			AuthUtils.mustSetUpSecondFactor(authContext) &&
			!SECOND_FACTOR_SETUP_ROUTES.includes(route)
		) {
			return APIResponse.forbidden(c, "Set up a second factor first");
		}
	}

	AuthHandler.AuthContext.set(c, authContext);

	return await next();
});
