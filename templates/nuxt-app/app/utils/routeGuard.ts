/**
 * routeGuard — the decisions of the route guard (`middleware/auth.global.ts`) as plain functions of
 * the path, the signed-in user and the guard's settings, so they can be tested without Nuxt. The
 * middleware loads the user and follows the redirect. See docs/10-auth.md › Route guard.
 */
import { SimpleRouteMatcher } from "./routeMatcher";
import { loginPathFor, withoutFragment } from "./safeRedirectPath";

/** The guard's settings; `auth.global.ts` holds the project's values. */
export interface RouteGuardSettings {
	/** Where signed-in users go from `/auth/*`, and non-admins from admin pages. */
	homeRoute: string;
	/** Pages that need a session; `["/"]` for an app without public pages. */
	protectedPrefixes: string[];
	/** Pages that also need `role === "admin"`. */
	adminPrefixes: string[];
	/** Exceptions inside a protected prefix (`[param]` segments supported). */
	publicRoutes: string[];
	/** The one-time welcome page; it needs a session. */
	onboardingRoute: string;
	/** Where a session signed in with a temporary password stays until it is replaced. */
	passwordChangeRoute: string;
	/** Where a session that must set up a second factor (`AUTH_REQUIRE_2FA`) stays until it has one. */
	secondFactorSetupRoute: string;
	/** Send signed-in users who haven't completed the onboarding there first. */
	requireOnboarding: boolean;
}

/** What the guard reads from `GET /account`. */
export interface RouteGuardUser {
	role: string;
	password_change_required?: boolean;
	second_factor_setup_required?: boolean;
	onboarding_completed?: boolean;
}

/** Where the guard sends a navigation instead: a path, or the onboarding page with `?url=`. */
export type RouteGuardRedirect = string | { path: string; query: { url: string } };

/**
 * Pages that an emailed link or a sign-in provider opens. They stay public whatever the settings
 * say: a login-only app would otherwise send their visitors to the login, and never finish a
 * provider's sign-in.
 */
const LINK_PREFIXES = ["/oidc/callback", "/invitation", "/confirm"];

/** Whether `path` is one of them. Without the link's token or the provider's answer it does nothing. */
export function isLinkPage(path: string): boolean {
	return hasPrefix(path, LINK_PREFIXES);
}

/** `/auth/*` is for signed-out users, `protected` pages need a session, the rest is public. */
export type RouteAccess = "auth" | "protected" | "public";

function hasPrefix(path: string, prefixes: string[]) {
	return prefixes.some(
		(prefix) => prefix === "/" || path === prefix || path.startsWith(`${prefix}/`),
	);
}

/**
 * Who `path` is for. `/auth/*` and the pages behind links come first, so `protectedPrefixes: ["/"]`
 * leaves them reachable.
 */
export function routeAccess(path: string, settings: RouteGuardSettings): RouteAccess {
	if (hasPrefix(path, ["/auth"])) return "auth";
	if (isLinkPage(path)) return "public";
	if (
		hasPrefix(path, [...settings.protectedPrefixes, settings.onboardingRoute]) &&
		!SimpleRouteMatcher.match(path, settings.publicRoutes)
	) {
		return "protected";
	}
	return "public";
}

/**
 * Where to send a navigation to `to` instead, or `null` to let it through. `user` is the signed-in
 * user, or `null` without a valid session.
 */
export function routeGuardRedirect(
	to: { path: string; fullPath: string; hash: string },
	user: RouteGuardUser | null,
	settings: RouteGuardSettings,
): RouteGuardRedirect | null {
	const access = routeAccess(to.path, settings);
	if (access === "auth") return user ? settings.homeRoute : null;

	// An emailed link's token (docs/10 › Links with a token) on a page that doesn't read it: the
	// server sent a signed-in visitor on from `/auth/reset-password`, and the browser carried the
	// fragment along. Take it out of the address and the history.
	if (to.hash.startsWith("#token=") && (access === "protected" || to.path === settings.homeRoute)) {
		return withoutFragment(to.fullPath);
	}

	if (access === "public") return null;
	if (!user) return loginPathFor(to.fullPath);

	// A session signed in with a temporary password, or one that must set up a second factor first,
	// is kept on the page that lifts it; the API answers little else meanwhile. Nothing else applies
	// there: the onboarding, say, would send it away and the restriction straight back.
	const restrictedTo = user.password_change_required
		? settings.passwordChangeRoute
		: user.second_factor_setup_required
			? settings.secondFactorSetupRoute
			: null;
	if (restrictedTo !== null) return to.path === restrictedTo ? null : restrictedTo;

	// First-login gate, with the page in `?url=` to continue to. The onboarding page itself is left
	// out, and marks the onboarding complete when the user finishes or skips it. Only an explicit
	// `false` gates: a backend that doesn't send the flag (older, or an unreadable preference) skips
	// the gate instead of sending every user there.
	if (
		settings.requireOnboarding &&
		to.path !== settings.onboardingRoute &&
		user.onboarding_completed === false
	) {
		return { path: settings.onboardingRoute, query: { url: to.fullPath } };
	}

	if (hasPrefix(to.path, settings.adminPrefixes) && user.role !== "admin") {
		return settings.homeRoute;
	}
	return null;
}
