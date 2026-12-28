/// <reference types="bun-types/test.d.ts" />
import { describe, expect, test } from "bun:test";
import { loginPathFor, safeRedirectPath, withoutFragment } from "../app/utils/safeRedirectPath";

describe("safeRedirectPath", () => {
	test("keeps paths on this site, with query and hash", () => {
		expect(safeRedirectPath("/dashboard", "/fallback")).toBe("/dashboard");
		expect(safeRedirectPath("/dashboard/settings?tab=security#password", "/fallback")).toBe(
			"/dashboard/settings?tab=security#password",
		);
	});

	test("keeps what parsing leaves on this site", () => {
		expect(safeRedirectPath("/dashboard/../settings", "/fallback")).toBe("/settings");
		expect(safeRedirectPath("/..", "/fallback")).toBe("/");
		expect(safeRedirectPath("/a//b", "/fallback")).toBe("/a//b");
	});

	test("refuses anything a browser would send to another site", () => {
		for (const requested of [
			"//evil.example",
			"/\\evil.example",
			"/\t/evil.example",
			"/\n/evil.example",
			"https://evil.example/dashboard",
			"javascript:alert(1)",
			"dashboard",
		]) {
			expect(safeRedirectPath(requested, "/fallback")).toBe("/fallback");
		}
	});

	test("refuses paths that parsing turns into another site", () => {
		for (const requested of [
			"/..//evil.example",
			"/%2e%2e//evil.example",
			"/%2E%2E//evil.example",
			"/a/..//evil.example",
			"/a/%2e%2e//evil.example",
			"/.//evil.example",
			"/%2e//evil.example",
			"/..\\/evil.example",
			"/../\\evil.example",
			"/..//evil.example?x=1#y",
		]) {
			expect({ requested, result: safeRedirectPath(requested, "/fallback") }).toEqual({
				requested,
				result: "/fallback",
			});
		}
	});

	test("falls back when there is no single string", () => {
		expect(safeRedirectPath(undefined, "/fallback")).toBe("/fallback");
		expect(safeRedirectPath(["/a", "/b"], "/fallback")).toBe("/fallback");
	});
});

describe("loginPathFor", () => {
	const back = (loginPath: string) =>
		new URL(loginPath, "http://app.invalid").searchParams.get("url") ?? undefined;

	test("comes back to the path and its query", () => {
		expect(loginPathFor("/dashboard")).toBe("/auth/login?url=%2Fdashboard");
		const path = "/dashboard/apikeys?page=2&q=a%26b";
		expect(safeRedirectPath(back(loginPathFor(path)), "/fallback")).toBe(path);
	});

	test("leaves the fragment out: it can hold an emailed link's token", () => {
		expect(loginPathFor("/dashboard?page=2#token=abc")).toBe(
			"/auth/login?url=%2Fdashboard%3Fpage%3D2",
		);
		expect(withoutFragment("/dashboard?page=2#token=a#b")).toBe("/dashboard?page=2");
		expect(withoutFragment("/dashboard")).toBe("/dashboard");
	});
});
