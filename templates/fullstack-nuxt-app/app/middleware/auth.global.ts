/**
 * auth.global.ts — session-aware route guard. `routeGuardRedirect` (`app/utils/routeGuard.ts`)
 * decides where a navigation goes; this loads the user it needs and drops a token the API no
 * longer takes (a 401). When the account can't be loaded for another reason (the API is down, say),
 * the session stays, and a protected page answers with a 503 error page.
 *
 * Tune the constants below per project:
 * - `/auth/*` is for signed-out users; a valid session is sent on to `HOME_ROUTE`.
 * - `PROTECTED_PREFIXES` need a valid session, otherwise → `/auth/login?url=…`.
 * - `ADMIN_PREFIXES` additionally need `role === "admin"`, otherwise → `HOME_ROUTE`.
 * - `PUBLIC_ROUTES` are exceptions inside a protected prefix (`[param]` segments supported).
 * - `PASSWORD_CHANGE_ROUTE`: a session signed in with a temporary password (`password_change_required`
 *   from `GET /account`) is kept there until it is replaced; the API answers little else meanwhile.
 * - `SECOND_FACTOR_SETUP_ROUTE`: likewise a session that must set up a second factor first
 *   (`second_factor_setup_required`, from `AUTH_REQUIRE_2FA`).
 * - `ONBOARDING_ROUTE` needs a session; with `REQUIRE_ONBOARDING`, signed-in users who haven't
 *   completed it (`onboarding_completed` from `GET /account`) are sent there before any other
 *   protected page, with that page in `?url=` to continue to. A restricted session (the two routes
 *   above) goes to its route first.
 * - Everything else (landing page, marketing pages) is public, and so, whatever is set here, are the
 *   pages that emailed links and providers open (`/invitation`, `/confirm/*`, `/oidc/callback/*`).
 *
 * Login-only app without a public landing page: `PROTECTED_PREFIXES = ["/"]`, `HOME_ROUTE = "/"`.
 * See docs/10-auth.md.
 */
import { useUserInfoStore } from "~/composables/stores/useUserStore";
import {
	type RouteGuardSettings,
	type RouteGuardUser,
	routeAccess,
	routeGuardRedirect,
} from "~/utils/routeGuard";

const HOME_ROUTE = "/dashboard";
const PROTECTED_PREFIXES = ["/dashboard"];
const ADMIN_PREFIXES = ["/dashboard/admin"];
const PUBLIC_ROUTES: string[] = [];
const ONBOARDING_ROUTE = "/welcome";
const PASSWORD_CHANGE_ROUTE = "/dashboard/settings/security";
const SECOND_FACTOR_SETUP_ROUTE = "/dashboard/settings/security";
const REQUIRE_ONBOARDING = true;

const SETTINGS: RouteGuardSettings = {
	homeRoute: HOME_ROUTE,
	protectedPrefixes: PROTECTED_PREFIXES,
	adminPrefixes: ADMIN_PREFIXES,
	publicRoutes: PUBLIC_ROUTES,
	onboardingRoute: ONBOARDING_ROUTE,
	passwordChangeRoute: PASSWORD_CHANGE_ROUTE,
	secondFactorSetupRoute: SECOND_FACTOR_SETUP_ROUTE,
	requireOnboarding: REQUIRE_ONBOARDING,
};

export default defineNuxtRouteMiddleware(async (to) => {
	const cookies = useAppCookies();
	const store = useUserInfoStore();

	// With a session cookie, load the user here, once, so the layout and the page don't both
	// request it at the same time (on public pages too, for the header).
	let user: RouteGuardUser | null = null;
	const access = routeAccess(to.path, SETTINGS);
	const token = cookies.sessionToken.get().value;
	if (!token) {
		// The session ended (in another tab, say): the header must not go on showing its user.
		await store.clear();
	} else {
		const loaded = await store.use();
		if (store.isValid(loaded)) {
			user = loaded.value;
		} else if (store.loadFailed.value) {
			if (access === "protected") {
				return abortNavigation(
					createError({
						statusCode: 503,
						statusMessage: "Service Unavailable",
						message: "Your account couldn't be loaded. You are still signed in: try again in a moment.",
						fatal: true,
					}),
				);
			}
		} else if (access !== "public" && cookies.sessionToken.get().value === token) {
			// The API doesn't take the token (expired, or ended elsewhere): drop it, unless the session
			// got a new one meanwhile.
			await cookies.sessionToken.set(null);
			await cookies.sessionRemember.set(null);
		}
	}

	const redirect = routeGuardRedirect(to, user, SETTINGS);
	if (redirect !== null) return navigateTo(redirect);
});
