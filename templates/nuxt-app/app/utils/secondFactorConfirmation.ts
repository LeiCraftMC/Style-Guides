/**
 * The API's demand for a recently confirmed second factor ("sudo mode", docs/10 › Two-factor
 * authentication) or a recent sign-in, and an action retried once the second factor is confirmed.
 * `useSecondFactorConfirmation` asks for the second factor; these are the parts without Nuxt, so
 * they can be tested.
 */

// Two of the API's 403s, told apart from each other and the rest by their message. The style
// guide's tests/messages.test.ts compares both with the backend's text.

// The second factor wasn't confirmed in the last 10 minutes.
const CONFIRMATION_REQUIRED_MESSAGE = "Confirm it's you with your second factor first";
// Nothing asks for a password (`asks_current_password`), and the sign-in is over 10 minutes old.
const SIGN_IN_AGAIN_MESSAGE = "Sign in again to confirm it's you";

/** The message of an API answer or a passkey outcome; a bare message as it is. */
function messageOf(answer: unknown): unknown {
	return typeof answer === "string" ? answer : (answer as { message?: unknown } | null)?.message;
}

/** Whether `answer` (an API answer, a passkey outcome, or an API message) asks for it. */
export function asksForSecondFactor(answer: unknown): boolean {
	return messageOf(answer) === CONFIRMATION_REQUIRED_MESSAGE;
}

/** Whether `answer` asks for a new sign-in, which confirms where no password is asked for. */
export function asksForSignIn(answer: unknown): boolean {
	return messageOf(answer) === SIGN_IN_AGAIN_MESSAGE;
}

/**
 * Run `request`. When the API answers that the second factor must be confirmed first, `confirm` it
 * and run `request` once more. Resolves to the last answer, so a cancelled confirmation leaves the
 * API's refusal to show. Pages ask before such an action already, but they judge "recently" by the
 * browser's clock, which may run behind the server's.
 */
export async function retryAfterConfirmation<T>(
	request: () => Promise<T>,
	confirm: () => Promise<boolean>,
): Promise<T> {
	const answer = await request();
	if (!asksForSecondFactor(answer)) return answer;
	if (!(await confirm())) return answer;
	return request();
}
