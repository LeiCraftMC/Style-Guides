/**
 * auth.global.ts — session-aware route guard.
 *
 * Tune the constants below per project:
 * - `/auth/*` is for signed-out users; a valid session is sent on to `HOME_ROUTE`.
 * - `PROTECTED_PREFIXES` need a valid session, otherwise → `/auth/login?url=…`.
 * - `ADMIN_PREFIXES` additionally need `role === "admin"`, otherwise → `HOME_ROUTE`.
 * - `PUBLIC_ROUTES` are exceptions inside a protected prefix (`[param]` segments supported).
 * - `ONBOARDING_ROUTE` needs a session; with `REQUIRE_ONBOARDING`, signed-in users who haven't
 *   completed it are sent there before any other protected page.
 * - Everything else (landing page, marketing pages) is public.
 *
 * Login-only app without a public landing page: `PROTECTED_PREFIXES = ["/"]`, `HOME_ROUTE = "/"`.
 * See docs/10-auth.md.
 */
import { useOnboardingStore } from "~/composables/stores/useOnboardingStore";
import { useUserInfoStore } from "~/composables/stores/useUserStore";

const HOME_ROUTE = "/dashboard";
const PROTECTED_PREFIXES = ["/dashboard"];
const ADMIN_PREFIXES = ["/dashboard/admin"];
const PUBLIC_ROUTES: string[] = [];
const ONBOARDING_ROUTE = "/welcome";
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

	if (!hasPrefix(to.path, [...PROTECTED_PREFIXES, ONBOARDING_ROUTE])) return;
	if (SimpleRouteMatcher.match(to.path, PUBLIC_ROUTES)) return;

	const loginRoute = `/auth/login?url=${encodeURIComponent(to.fullPath)}`;
	if (!token) return navigateTo(loginRoute);

	// Independent requests, so load them in parallel instead of one after another. Both stores
	// fetch with the auth redirect off, so a dead token only costs a wasted onboarding request.
	const checkOnboarding = REQUIRE_ONBOARDING && to.path !== ONBOARDING_ROUTE;
	const onboardingStore = useOnboardingStore();
	const [user] = await Promise.all([
		store.use(),
		checkOnboarding ? onboardingStore.refreshIfNeeded() : undefined,
	]);
	if (!store.isValid(user)) {
		sessionToken.set(null);
		return navigateTo(loginRoute);
	}

	// First-login gate. `/welcome` itself is excluded so it never redirect-loops; the welcome
	// page marks onboarding complete when the user finishes or skips it.
	if (checkOnboarding && !onboardingStore.completed.value) {
		return navigateTo(ONBOARDING_ROUTE);
	}

	if (hasPrefix(to.path, ADMIN_PREFIXES) && user.value.role !== "admin") {
		return navigateTo(HOME_ROUTE);
	}
});
