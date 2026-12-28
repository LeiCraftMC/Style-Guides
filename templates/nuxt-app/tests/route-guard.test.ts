/// <reference types="bun-types/test.d.ts" />
import { describe, expect, test } from "bun:test";
import {
	type RouteGuardRedirect,
	type RouteGuardSettings,
	type RouteGuardUser,
	routeAccess,
	routeGuardRedirect,
} from "../app/utils/routeGuard";

// The template's settings (auth.global.ts), with two public routes inside the protected prefix.
const settings: RouteGuardSettings = {
	homeRoute: "/dashboard",
	protectedPrefixes: ["/dashboard"],
	adminPrefixes: ["/dashboard/admin"],
	publicRoutes: ["/dashboard/status", "/dashboard/shared/[id]"],
	onboardingRoute: "/welcome",
	passwordChangeRoute: "/dashboard/settings/security",
	secondFactorSetupRoute: "/dashboard/settings/security",
	requireOnboarding: true,
};

const SECURITY = "/dashboard/settings/security";

const member: RouteGuardUser = {
	role: "user",
	password_change_required: false,
	second_factor_setup_required: false,
	onboarding_completed: true,
};
const admin: RouteGuardUser = { ...member, role: "admin" };
const newMember: RouteGuardUser = { ...member, onboarding_completed: false };
// Signed in with a temporary password an admin set, before the first onboarding.
const temporaryPassword: RouteGuardUser = { ...newMember, password_change_required: true };
// AUTH_REQUIRE_2FA: a new account without a second factor yet.
const secondFactorMissing: RouteGuardUser = { ...newMember, second_factor_setup_required: true };

/** The route for `fullPath`, as the router passes it to the guard. */
function at(fullPath: string) {
	const { pathname, hash } = new URL(fullPath, "http://app.invalid");
	return { path: pathname, fullPath, hash };
}

function redirect(fullPath: string, user: RouteGuardUser | null, guard = settings) {
	return routeGuardRedirect(at(fullPath), user, guard);
}

/** The full path the router goes to for `target`. */
function targetPath(target: RouteGuardRedirect) {
	return typeof target === "string"
		? target
		: `${target.path}?${new URLSearchParams(target.query).toString()}`;
}

/** The pages a navigation to `start` passes through, following the guard's redirects. */
function follow(start: string, user: RouteGuardUser | null, guard = settings) {
	const visited = [start];
	let target = redirect(start, user, guard);
	while (target !== null && visited.length <= 5) {
		visited.push(targetPath(target));
		target = redirect(targetPath(target), user, guard);
	}
	return visited;
}

describe("routeGuardRedirect: restricted sessions", () => {
	test("a temporary password stays on its page, before the onboarding", () => {
		expect(redirect(SECURITY, temporaryPassword)).toBeNull();
		expect(redirect("/welcome", temporaryPassword)).toBe(SECURITY);
		expect(redirect("/dashboard", temporaryPassword)).toBe(SECURITY);
		expect(redirect("/dashboard/apikeys?page=2", temporaryPassword)).toBe(SECURITY);
		expect(redirect("/dashboard/admin/users", { ...temporaryPassword, role: "admin" })).toBe(
			SECURITY,
		);
	});

	test("a missing second factor stays on its page, before the onboarding", () => {
		expect(redirect(SECURITY, secondFactorMissing)).toBeNull();
		expect(redirect("/welcome", secondFactorMissing)).toBe(SECURITY);
		expect(redirect("/dashboard", secondFactorMissing)).toBe(SECURITY);
	});

	test("the onboarding no longer sends them back and forth", () => {
		expect(follow("/dashboard", temporaryPassword)).toEqual(["/dashboard", SECURITY]);
		expect(follow("/welcome?url=%2Fdashboard", temporaryPassword)).toEqual([
			"/welcome?url=%2Fdashboard",
			SECURITY,
		]);
		expect(follow("/dashboard", secondFactorMissing)).toEqual(["/dashboard", SECURITY]);
		expect(follow("/auth/login", secondFactorMissing)).toEqual([
			"/auth/login",
			"/dashboard",
			SECURITY,
		]);
	});

	test("the temporary password comes before the second factor", () => {
		const both = { ...temporaryPassword, second_factor_setup_required: true };
		const separate = {
			...settings,
			passwordChangeRoute: "/dashboard/password",
			secondFactorSetupRoute: "/dashboard/two-factor",
		};
		expect(redirect("/dashboard/two-factor", both, separate)).toBe("/dashboard/password");
		expect(redirect("/dashboard/password", both, separate)).toBeNull();
		expect(redirect("/dashboard/password", secondFactorMissing, separate)).toBe(
			"/dashboard/two-factor",
		);
		expect(redirect("/dashboard/two-factor", secondFactorMissing, separate)).toBeNull();
	});

	test("public pages stay reachable", () => {
		expect(redirect("/", temporaryPassword)).toBeNull();
		expect(redirect("/dashboard/status", secondFactorMissing)).toBeNull();
	});
});

describe("routeGuardRedirect: onboarding", () => {
	test("sends new users there first, with the page to continue to", () => {
		expect(redirect("/dashboard/apikeys?page=2", newMember)).toEqual({
			path: "/welcome",
			query: { url: "/dashboard/apikeys?page=2" },
		});
		expect(redirect(SECURITY, newMember)).toEqual({ path: "/welcome", query: { url: SECURITY } });
		expect(redirect("/welcome?url=%2Fdashboard", newMember)).toBeNull();
	});

	test("gates only on an explicit false, and only when required", () => {
		expect(redirect("/dashboard", { ...member, onboarding_completed: undefined })).toBeNull();
		expect(redirect("/dashboard", newMember, { ...settings, requireOnboarding: false })).toBeNull();
		expect(redirect("/welcome", member)).toBeNull();
	});

	test("needs a session", () => {
		expect(redirect("/welcome", null)).toBe("/auth/login?url=%2Fwelcome");
	});
});

describe("routeGuardRedirect: admin pages", () => {
	test("need the admin role", () => {
		expect(redirect("/dashboard/admin", member)).toBe("/dashboard");
		expect(redirect("/dashboard/admin/users/7", member)).toBe("/dashboard");
		expect(redirect("/dashboard/admin/users/7", admin)).toBeNull();
	});

	test("match whole path segments", () => {
		expect(redirect("/dashboard/administrators", member)).toBeNull();
	});

	test("come after the onboarding and the restrictions", () => {
		expect(redirect("/dashboard/admin", { ...admin, onboarding_completed: false })).toEqual({
			path: "/welcome",
			query: { url: "/dashboard/admin" },
		});
		expect(follow("/dashboard/admin", { ...newMember })).toEqual([
			"/dashboard/admin",
			"/welcome?url=%2Fdashboard%2Fadmin",
		]);
	});
});

describe("routeGuardRedirect: public and protected pages", () => {
	test("protected pages need a session and come back after the login", () => {
		expect(redirect("/dashboard", null)).toBe("/auth/login?url=%2Fdashboard");
		// Without the fragment, which can hold an emailed link's token.
		expect(redirect("/dashboard/apikeys?page=2#top", null)).toBe(
			"/auth/login?url=%2Fdashboard%2Fapikeys%3Fpage%3D2",
		);
		expect(redirect("/dashboard/shared/abc/edit", null)).toBe(
			"/auth/login?url=%2Fdashboard%2Fshared%2Fabc%2Fedit",
		);
		expect(redirect("/dashboard", member)).toBeNull();
	});

	test("public routes inside a protected prefix need no session", () => {
		expect(redirect("/dashboard/status", null)).toBeNull();
		expect(redirect("/dashboard/shared/abc", null)).toBeNull();
		expect(redirect("/dashboard/shared/abc", newMember)).toBeNull();
	});

	test("pages outside the protected prefixes are public", () => {
		expect(redirect("/", null)).toBeNull();
		expect(redirect("/pricing", newMember)).toBeNull();
		expect(redirect("/dashboardx", null)).toBeNull();
	});
});

describe("routeGuardRedirect: /auth pages", () => {
	test("are for signed-out users", () => {
		expect(redirect("/auth/login", null)).toBeNull();
		expect(redirect("/auth/login?url=%2Fdashboard", null)).toBeNull();
		expect(redirect("/auth/signup", null)).toBeNull();
	});

	test("send signed-in users home", () => {
		expect(redirect("/auth/login", member)).toBe("/dashboard");
		expect(redirect("/auth/login", temporaryPassword)).toBe("/dashboard");
	});

	test("match whole path segments", () => {
		expect(redirect("/authors", null)).toBeNull();
	});
});

const loginOnly = { ...settings, protectedPrefixes: ["/"], homeRoute: "/", publicRoutes: [] };

// What emails and providers link to.
const LINK_PAGES = [
	"/auth/reset-password#token=abc",
	"/invitation#token=abc",
	"/invitation?token=abc",
	"/confirm/signup#token=abc",
	"/confirm/email#token=abc",
	"/oidc/callback/acme?code=abc&state=def",
];

describe("routeGuardRedirect: pages behind links", () => {
	const guards = { template: settings, "login-only": loginOnly };

	test("are open to signed-out visitors, also in a login-only app", () => {
		for (const [name, guard] of Object.entries(guards)) {
			for (const page of LINK_PAGES) {
				expect({ name, page, redirect: redirect(page, null, guard) }).toEqual({
					name,
					page,
					redirect: null,
				});
			}
		}
	});

	test("keep a signed-in visitor, whatever the account needs first, but for /auth", () => {
		for (const guard of Object.values(guards)) {
			for (const user of [member, newMember, temporaryPassword, secondFactorMissing]) {
				for (const page of LINK_PAGES.slice(1)) expect(redirect(page, user, guard)).toBeNull();
				expect(redirect("/auth/reset-password#token=abc", user, guard)).toBe(guard.homeRoute);
			}
		}
	});

	test("match whole path segments", () => {
		for (const path of ["/invitations", "/confirmations", "/oidc/callbacks", "/oidc"]) {
			expect(routeAccess(path, loginOnly)).toBe("protected");
		}
	});
});

describe("routeGuardRedirect: a link's token carried along by a redirect", () => {
	test("is taken out of the address of the page it ends on", () => {
		expect(redirect("/dashboard#token=abc", member)).toBe("/dashboard");
		expect(redirect("/dashboard/apikeys?page=2#token=abc", member)).toBe("/dashboard/apikeys?page=2");
		expect(redirect(`${SECURITY}#token=abc`, temporaryPassword)).toBe(SECURITY);
		expect(redirect("/welcome?url=%2Fdashboard#token=abc", newMember)).toBe(
			"/welcome?url=%2Fdashboard",
		);
		expect(redirect("/#token=abc", member, loginOnly)).toBe("/");
		// The home page may be public.
		expect(redirect("/#token=abc", member, { ...settings, homeRoute: "/" })).toBe("/");
	});

	test("never reaches the login's ?url=", () => {
		expect(follow("/dashboard#token=abc", null)).toEqual([
			"/dashboard#token=abc",
			"/dashboard",
			"/auth/login?url=%2Fdashboard",
		]);
	});

	test("other fragments and public pages keep theirs", () => {
		expect(redirect("/dashboard#section", member)).toBeNull();
		expect(redirect("/dashboard#tokens", member)).toBeNull();
		expect(redirect("/pricing#token=abc", member)).toBeNull();
	});
});

describe("routeGuardRedirect: a login-only app", () => {
	test("protects every other page but /auth", () => {
		expect(redirect("/", null, loginOnly)).toBe("/auth/login?url=%2F");
		expect(redirect("/anything", null, loginOnly)).toBe("/auth/login?url=%2Fanything");
		expect(redirect("/auth/login", null, loginOnly)).toBeNull();
		expect(redirect("/auth/login", member, loginOnly)).toBe("/");
		expect(redirect("/", member, loginOnly)).toBeNull();
	});
});

describe("routeGuardRedirect: never loops", () => {
	const users: Record<string, RouteGuardUser | null> = {
		"signed out": null,
		member,
		admin,
		newMember,
		temporaryPassword,
		secondFactorMissing,
		"both restrictions": { ...temporaryPassword, second_factor_setup_required: true },
		"restricted admin": { ...secondFactorMissing, role: "admin" },
	};
	const starts = [
		"/",
		"/auth/login",
		"/dashboard",
		"/dashboard/apikeys",
		"/dashboard/admin/users",
		"/dashboard/status",
		SECURITY,
		"/welcome",
		"/welcome?url=%2Fdashboard%2Fadmin",
		"/dashboard/admin#token=abc",
		...LINK_PAGES,
	];
	const guards: Record<string, RouteGuardSettings> = {
		template: settings,
		"login-only": loginOnly,
		"separate restriction pages": {
			...settings,
			passwordChangeRoute: "/dashboard/password",
			secondFactorSetupRoute: "/dashboard/two-factor",
		},
	};

	test("every navigation settles within three redirects", () => {
		for (const [guardName, guard] of Object.entries(guards)) {
			for (const [userName, user] of Object.entries(users)) {
				for (const start of starts) {
					const visited = follow(start, user, guard);
					expect({ guardName, userName, start, settled: visited.length <= 4 }).toEqual({
						guardName,
						userName,
						start,
						settled: true,
					});
				}
			}
		}
	});
});

describe("routeAccess", () => {
	test("tells /auth, protected and public pages apart", () => {
		expect(routeAccess("/auth/login", settings)).toBe("auth");
		expect(routeAccess("/auth/login", { ...settings, protectedPrefixes: ["/"] })).toBe("auth");
		expect(routeAccess("/dashboard", settings)).toBe("protected");
		expect(routeAccess("/welcome", settings)).toBe("protected");
		expect(routeAccess("/dashboard/status", settings)).toBe("public");
		expect(routeAccess("/invitation", loginOnly)).toBe("public");
		expect(routeAccess("/", settings)).toBe("public");
	});
});
