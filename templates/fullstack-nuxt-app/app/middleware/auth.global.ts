/**
 * auth.global.ts — session-aware route guard.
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
 *   protected page, with that page in `?url=` to continue to.
 * - Everything else (landing page, marketing pages) is public.
 *
 * Login-only app without a public landing page: `PROTECTED_PREFIXES = ["/"]`, `HOME_ROUTE = "/"`.
 * See docs/10-auth.md.
 */
import { useUserInfoStore } from "~/composables/stores/useUserStore";

const HOME_ROUTE = "/dashboard";
const PROTECTED_PREFIXES = ["/dashboard"];
const ADMIN_PREFIXES = ["/dashboard/admin"];
const PUBLIC_ROUTES: string[] = [];
const ONBOARDING_ROUTE = "/welcome";
const PASSWORD_CHANGE_ROUTE = "/dashboard/settings/security";
const SECOND_FACTOR_SETUP_ROUTE = "/dashboard/settings/security";
const REQUIRE_ONBOARDING = true;

function hasPrefix(path: string, prefixes: string[]) {
	return prefixes.some(
		(prefix) => prefix === "/" || path === prefix || path.startsWith(`${prefix}/`),
	);
}

export default defineNuxtRouteMiddleware(async (to) => {
	const sessionToken = useAppCookies().sessionToken;
	const token = sessionToken.get().value;
	const store = useUserInfoStore();

	if (hasPrefix(to.path, ["/auth"])) {
		if (!token) return;
		if (store.isValid(await store.use())) return navigateTo(HOME_ROUTE);

		// Token exists but is invalid or expired: clear it and stay on the auth page.
		sessionToken.set(null);
		return;
	}

	if (
		!hasPrefix(to.path, [...PROTECTED_PREFIXES, ONBOARDING_ROUTE]) ||
		SimpleRouteMatcher.match(to.path, PUBLIC_ROUTES)
	) {
		// Public page. With a session, load the user here, once, so the layout and the page don't
		// both request it at the same time.
		if (token) await store.use();
		return;
	}

	const loginRoute = `/auth/login?url=${encodeURIComponent(to.fullPath)}`;
	if (!token) return navigateTo(loginRoute);

	const user = await store.use();
	if (!store.isValid(user)) {
		sessionToken.set(null);
		return navigateTo(loginRoute);
	}

	if (user.value.password_change_required) {
		if (to.path !== PASSWORD_CHANGE_ROUTE) return navigateTo(PASSWORD_CHANGE_ROUTE);
	} else if (user.value.second_factor_setup_required && to.path !== SECOND_FACTOR_SETUP_ROUTE) {
		return navigateTo(SECOND_FACTOR_SETUP_ROUTE);
	}

	// First-login gate. `/welcome` itself is excluded so it never redirect-loops; the welcome
	// page marks onboarding complete when the user finishes or skips it. Only an explicit `false`
	// gates: a backend that doesn't send the flag (older, or unreadable preference) skips the gate
	// instead of sending every user to `/welcome`.
	if (
		REQUIRE_ONBOARDING &&
		to.path !== ONBOARDING_ROUTE &&
		user.value.onboarding_completed === false
	) {
		return navigateTo({ path: ONBOARDING_ROUTE, query: { url: to.fullPath } });
	}

	if (hasPrefix(to.path, ADMIN_PREFIXES) && user.value.role !== "admin") {
		return navigateTo(HOME_ROUTE);
	}
});
