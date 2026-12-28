/// <reference types="bun-types/test.d.ts" />
import { describe, expect, test } from "bun:test";
import { isLinkRefusal, readLinkToken } from "../app/utils/linkToken";

test("isLinkRefusal: only the API's refusals say that a link can't be used", () => {
	expect([400, 403, 409].every(isLinkRefusal)).toBe(true);
	expect([401, 429, 500, 502, undefined as unknown as number].some(isLinkRefusal)).toBe(false);
});

describe("readLinkToken", () => {
	test("reads the token from the fragment and drops the fragment", () => {
		expect(readLinkToken("#token=abc123", {})).toEqual({
			token: "abc123",
			query: {},
			hash: "",
			changed: true,
		});
		// Encoded the way the backend writes it (`encodeURIComponent`).
		expect(readLinkToken("#token=a%2Bb%2Fc", {}).token).toBe("a+b/c");
		// The whole fragment was the link's: nothing of it stays in the address.
		expect(readLinkToken("#token=abc123&utm_source=mail", {})).toMatchObject({
			token: "abc123",
			hash: "",
			changed: true,
		});
	});

	test("still reads `?token=` from links sent before, and keeps the rest of the query", () => {
		expect(readLinkToken("", { token: "abc123", utm_source: "mail" })).toEqual({
			token: "abc123",
			query: { utm_source: "mail" },
			hash: "",
			changed: true,
		});
	});

	test("prefers the fragment and removes both", () => {
		expect(readLinkToken("#token=new", { token: "old" })).toEqual({
			token: "new",
			query: {},
			hash: "",
			changed: true,
		});
	});

	test("finds no token in an empty, repeated or missing one, but still removes it", () => {
		expect(readLinkToken("#token=", {})).toMatchObject({ token: null, changed: true });
		expect(readLinkToken("", { token: "" })).toMatchObject({ token: null, changed: true });
		expect(readLinkToken("", { token: null })).toMatchObject({ token: null, changed: true });
		expect(readLinkToken("", { token: ["a", "b"] })).toMatchObject({
			token: null,
			query: {},
			changed: true,
		});
		// An empty one in the fragment counts as none: the query's is used.
		expect(readLinkToken("#token=", { token: "old" }).token).toBe("old");
	});

	test("leaves an address without a token alone", () => {
		expect(readLinkToken("", {})).toEqual({ token: null, query: {}, hash: "", changed: false });
		expect(readLinkToken("#section", { page: "2" })).toEqual({
			token: null,
			query: { page: "2" },
			hash: "#section",
			changed: false,
		});
	});
});
