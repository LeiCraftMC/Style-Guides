import { createMiddleware } from "hono/factory";
import { APIResponse } from "../../../utils/api-res";
import { AuthHandler } from "../../../utils/authHandler";

// Endpoints that stay reachable with a malformed, invalid or expired token (login, signup,
// password reset), so a stale session cookie can never lock a user out of signing in again.
const PUBLIC_AUTH_PATHS = [
	"/v1/auth/login",
	"/v1/auth/signup",
	"/v1/auth/reset-password",
	"/v1/auth/invitations",
	"/v1/auth/email",
	"/v1/auth/methods",
];

// What a session signed in with a temporary password may do until the password is changed.
const PASSWORD_CHANGE_ROUTES = [
	"GET /v1/account",
	"PUT /v1/account/password",
	"GET /v1/auth/session",
	"POST /v1/auth/logout",
];

// `c.req.path` is the full request path. Compare from `/v1/` on, so this also works when the
// API is mounted under a prefix (the full-stack template serves it at `/api/v1/...`).
function versionedPath(fullPath: string) {
	return fullPath.slice(Math.max(fullPath.indexOf("/v1/"), 0)).replace(/\/$/, "");
}

function isPublicAuthPath(fullPath: string) {
	const path = versionedPath(fullPath);
	return PUBLIC_AUTH_PATHS.some((publicPath) => path.startsWith(publicPath));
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

		return APIResponse.unauthorized(c, "Invalid or expired token");
	}

	if (
		authContext.type === "session" &&
		authContext.password_change_required &&
		!PASSWORD_CHANGE_ROUTES.includes(`${c.req.method} ${versionedPath(c.req.path)}`)
	) {
		return APIResponse.forbidden(c, "Change your temporary password first");
	}

	AuthHandler.AuthContext.set(c, authContext);

	return await next();
});
