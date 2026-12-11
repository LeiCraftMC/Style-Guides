/// <reference types="bun-types/test.d.ts" />
import { describe, expect, test } from "bun:test";
import { safeRedirectPath } from "../app/utils/safeRedirectPath";

describe("safeRedirectPath", () => {
	test("keeps paths on this site, with query and hash", () => {
		expect(safeRedirectPath("/dashboard", "/fallback")).toBe("/dashboard");
		expect(safeRedirectPath("/dashboard/settings?tab=security#password", "/fallback")).toBe(
			"/dashboard/settings?tab=security#password",
		);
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

	test("falls back when there is no single string", () => {
		expect(safeRedirectPath(undefined, "/fallback")).toBe("/fallback");
		expect(safeRedirectPath(["/a", "/b"], "/fallback")).toBe("/fallback");
	});
});
