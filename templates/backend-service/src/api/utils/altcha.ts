import { CappedMap, createChallenge, randomInt, verifySolution } from "altcha-lib";
import { deriveKey } from "altcha-lib/algorithms/pbkdf2";
import { ConfigHandler } from "../../utils/config";
import { LCrypt } from "../../utils/crypto/lcrypt";

/**
 * The bot check for sign-ups, when `AUTH_REGISTRATION_ALTCHA` is on (docs/10 › Registration).
 * ALTCHA is a proof of work: the browser spends a few seconds on a challenge this server signed
 * (while the form is filled in), and the server checks the answer with two HMACs. Self-hosted: no
 * third party, no cookies.
 */
export class Altcha {
	/**
	 * How hard a challenge is: PBKDF2 iterations per attempt, and how many attempts the answer
	 * takes. Raise them if bots get through; tests lower them.
	 */
	static difficulty = { cost: 5_000, minAttempts: 5_000, maxAttempts: 10_000 };

	/** How long a challenge can be answered and its answer used. */
	static readonly CHALLENGE_TTL_MS = 10 * 60 * 1000;

	// Per process: a restart only spoils the challenges in progress.
	private static readonly signatureSecret = LCrypt.randomBytes(32).toString("hex");
	private static readonly keySignatureSecret = LCrypt.randomBytes(32).toString("hex");

	// Answered challenges, so an answer works once. Expired ones are refused anyway.
	private static readonly answered = new CappedMap<string, boolean>({ maxSize: 10_000 });

	static isEnabled(): boolean {
		return ConfigHandler.getConfig()?.AUTH_REGISTRATION_ALTCHA === true;
	}

	static createChallenge() {
		const { cost, minAttempts, maxAttempts } = this.difficulty;
		return createChallenge({
			algorithm: "PBKDF2/SHA-256",
			cost,
			counter: randomInt(maxAttempts, minAttempts),
			deriveKey,
			hmacSignatureSecret: this.signatureSecret,
			hmacKeySignatureSecret: this.keySignatureSecret,
			expiresAt: Math.floor((Date.now() + this.CHALLENGE_TTL_MS) / 1000),
		});
	}

	/** Whether `payload`, the widget's base64 answer, solves one of our challenges for the first time. */
	static async verify(payload: string | undefined): Promise<boolean> {
		if (!payload) return false;
		try {
			const { challenge, solution } = JSON.parse(atob(payload));
			const result = await verifySolution({
				challenge,
				solution,
				deriveKey,
				hmacSignatureSecret: this.signatureSecret,
				hmacKeySignatureSecret: this.keySignatureSecret,
			});
			return result.verified && this.answered.setIfAbsent(challenge.parameters.nonce, true);
		} catch {
			// Not base64, not JSON, or not shaped like an answer.
			return false;
		}
	}
}
