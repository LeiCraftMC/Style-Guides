/// <reference types="bun-types/test.d.ts" />
import { describe, expect, test } from "bun:test";
import * as z from "zod";
import {
	zPostAdminUsersBody,
	zPostAuthInvitationsAcceptBody,
	zPostAuthSignupConfirmBody,
} from "../app/api-client/zod.gen";
import { displayNameRule, passwordRule, usernameRule } from "../app/utils/accountRules";

// The API's username rule, as the generated client has it.
const apiUsername = zPostAdminUsersBody.shape.username;

describe("usernameRule", () => {
	test("accepts and refuses the same names as the API", () => {
		for (const name of [
			"alice",
			"12345",
			"a.b-c_d",
			"al__ice",
			"alice_",
			"a".repeat(40),
			"abcd",
			"a".repeat(41),
			"Alice",
			".alice",
			"-alice",
			"_alice",
			"alice.",
			"alice-",
			"al..ice",
			"al--ice",
			"al.-ice",
			"al-.ice",
			"ali ce",
			"alicé",
		]) {
			expect({ name, accepted: usernameRule.safeParse(name).success }).toEqual({
				name,
				accepted: apiUsername.safeParse(name).success,
			});
		}
	});

	test("says what is wrong", () => {
		const message = (name: string) => usernameRule.safeParse(name).error?.issues[0]?.message;
		expect(message("Alice")).toBe("Only lowercase letters, numbers, dots, dashes and underscores");
		expect(message("_alice")).toBe("Must start with a letter or number");
		expect(message("alice.")).toBe("Must end with a letter, number or underscore");
		expect(message("al..ice")).toBe("No two dots or dashes in a row");
	});

	test("ignores surrounding spaces", () => {
		expect(usernameRule.parse("  alice ")).toBe("alice");
	});
});

describe("displayNameRule", () => {
	test("needs 1–64 characters besides surrounding spaces", () => {
		expect(displayNameRule.safeParse("   ").success).toBe(false);
		expect(displayNameRule.parse(" Alice ")).toBe("Alice");
		expect(displayNameRule.safeParse("a".repeat(65)).success).toBe(false);
	});
});

describe("passwordRule", () => {
	test("accepts and refuses the same lengths as the API", () => {
		const apiPassword = zPostAuthInvitationsAcceptBody.shape.password;
		for (const length of [0, 14, 15, 128, 129]) {
			const password = "a".repeat(length);
			expect({ length, accepted: passwordRule.safeParse(password).success }).toEqual({
				length,
				accepted: apiPassword.safeParse(password).success,
			});
		}
	});
});

describe("AuthNewAccountForm", () => {
	test("serves a sign-up and an invitation: the API has the same rules for both", () => {
		expect(z.toJSONSchema(zPostAuthInvitationsAcceptBody)).toEqual(
			z.toJSONSchema(zPostAuthSignupConfirmBody),
		);
	});
});
