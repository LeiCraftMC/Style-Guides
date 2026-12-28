/// <reference types="bun-types/test.d.ts" />
import { describe, expect, test } from "bun:test";
import {
	asksForSecondFactor,
	asksForSignIn,
	retryAfterConfirmation,
} from "../app/utils/secondFactorConfirmation";

// The backend's `TwoFactor.CONFIRMATION_REQUIRED_MESSAGE`, as the API sends it.
const CONFIRM_FIRST = {
	success: false,
	code: 403,
	message: "Confirm it's you with your second factor first",
	data: null,
} as const;
const SIGN_IN_AGAIN = {
	success: false,
	code: 403,
	message: "Sign in again to confirm it's you",
	data: null,
} as const;
const DONE = { success: true, code: 200, message: "Passkey removed", data: null } as const;

type Answer = typeof CONFIRM_FIRST | typeof SIGN_IN_AGAIN | typeof DONE;

/** A request that gives `answers` in turn, and a confirmation that answers `confirmed`. */
function scenario(answers: Answer[], confirmed: boolean) {
	const calls = { requests: 0, confirmations: 0 };
	const request = async () => {
		const answer = answers[Math.min(calls.requests, answers.length - 1)] as Answer;
		calls.requests++;
		return answer;
	};
	const confirm = async () => {
		calls.confirmations++;
		return confirmed;
	};
	return { calls, run: () => retryAfterConfirmation(request, confirm) };
}

describe("asksForSecondFactor", () => {
	test("recognises the API's refusal, a passkey outcome and a bare message", () => {
		expect(asksForSecondFactor(CONFIRM_FIRST)).toBe(true);
		expect(asksForSecondFactor({ status: "failed", message: CONFIRM_FIRST.message, code: 403 })).toBe(
			true,
		);
		expect(asksForSecondFactor(CONFIRM_FIRST.message)).toBe(true);
	});

	test("leaves everything else alone", () => {
		expect(asksForSecondFactor(SIGN_IN_AGAIN)).toBe(false);
		expect(asksForSecondFactor(DONE)).toBe(false);
		expect(asksForSecondFactor({ status: "cancelled" })).toBe(false);
		expect(asksForSecondFactor("Current password is incorrect")).toBe(false);
		expect(asksForSecondFactor(null)).toBe(false);
		expect(asksForSecondFactor(undefined)).toBe(false);
		expect(asksForSecondFactor(403)).toBe(false);
	});
});

describe("asksForSignIn", () => {
	test("recognises the API's refusal, a passkey outcome and a bare message", () => {
		expect(asksForSignIn(SIGN_IN_AGAIN)).toBe(true);
		expect(asksForSignIn({ status: "failed", message: SIGN_IN_AGAIN.message, code: 403 })).toBe(true);
		expect(asksForSignIn(SIGN_IN_AGAIN.message)).toBe(true);
	});

	test("leaves everything else alone", () => {
		expect(asksForSignIn(CONFIRM_FIRST)).toBe(false);
		expect(asksForSignIn(DONE)).toBe(false);
		expect(asksForSignIn({ status: "cancelled" })).toBe(false);
		expect(asksForSignIn("Current password is incorrect")).toBe(false);
		expect(asksForSignIn(null)).toBe(false);
		expect(asksForSignIn(undefined)).toBe(false);
	});
});

describe("retryAfterConfirmation", () => {
	test("runs a request the API takes once, without asking", async () => {
		const { calls, run } = scenario([DONE], true);
		expect(await run()).toBe(DONE);
		expect(calls).toEqual({ requests: 1, confirmations: 0 });
	});

	test("asks, then runs it once more, when the API wants the second factor", async () => {
		const { calls, run } = scenario([CONFIRM_FIRST, DONE], true);
		expect(await run()).toBe(DONE);
		expect(calls).toEqual({ requests: 2, confirmations: 1 });
	});

	test("keeps the refusal when the confirmation is cancelled", async () => {
		const { calls, run } = scenario([CONFIRM_FIRST, DONE], false);
		expect(await run()).toBe(CONFIRM_FIRST);
		expect(calls).toEqual({ requests: 1, confirmations: 1 });
	});

	test("retries only once, even when the API still refuses", async () => {
		const { calls, run } = scenario([CONFIRM_FIRST, CONFIRM_FIRST, DONE], true);
		expect(await run()).toBe(CONFIRM_FIRST);
		expect(calls).toEqual({ requests: 2, confirmations: 1 });
	});

	test("doesn't ask for other refusals", async () => {
		const { calls, run } = scenario([SIGN_IN_AGAIN, DONE], true);
		expect(await run()).toBe(SIGN_IN_AGAIN);
		expect(calls).toEqual({ requests: 1, confirmations: 0 });
	});
});
