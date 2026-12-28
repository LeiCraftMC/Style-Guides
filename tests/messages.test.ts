/**
 * The frontend acts on some of the backend's texts and codes, but the two share no code, and each
 * template's own tests see only one side. This test compares them. It reads the source files: the
 * backend's modules can't be imported here, as they open the database.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	asksForSecondFactor,
	asksForSignIn,
} from "../templates/nuxt-app/app/utils/secondFactorConfirmation";

const TEMPLATES = join(import.meta.dir, "../templates");
const API = "backend-service/src/api";

/** What the group of `pattern` matches in a source file; fails when it isn't there anymore. */
function find(path: string, pattern: RegExp): string {
	const found = pattern.exec(readFileSync(join(TEMPLATES, path), "utf8"))?.[1];
	if (found === undefined) throw new Error(`${path} has no match for ${pattern}`);
	return found;
}

describe("The frontend recognises the backend's", () => {
	test("demand for the second factor", () => {
		const message = find(`${API}/utils/twoFactor.ts`, /CONFIRMATION_REQUIRED_MESSAGE =\s*"([^"]+)";/);
		expect(asksForSecondFactor(message)).toBe(true);
		expect(asksForSignIn(message)).toBe(false);
	});

	test("demand for a new sign-in", () => {
		const message = find(
			`${API}/versions/v1/routes/account/currentPassword.ts`,
			/APIResponse\.forbidden\(c, "([^"]+)"\)/,
		);
		expect(asksForSignIn(message)).toBe(true);
		expect(asksForSecondFactor(message)).toBe(false);
	});

	test("audit actions: each has a label", () => {
		const codes = (list: string) => Array.from(list.matchAll(/"([a-z_]+\.[a-z_]+)"/g), (m) => m[1]);
		const actions = codes(
			find(`${API}/utils/auditLog.ts`, /const ACTIONS = \[([\s\S]*?)\] as const;/),
		);
		const labelled = codes(
			find("nuxt-app/app/utils/auditLog.ts", /const ACTION_LABELS[^=]*= \{([\s\S]*?)\n\};/),
		);
		expect(actions.length).toBeGreaterThan(0);
		expect(labelled.sort()).toEqual(actions.sort());
	});
});
