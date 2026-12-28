import { createHash, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { isoBase64URL, isoCBOR } from "@simplewebauthn/server/helpers";
import { Passkeys } from "../../server/lib/api/utils/passkeys";

function sha256(data: Uint8Array) {
	return new Uint8Array(createHash("sha256").update(data).digest());
}

function concat(...parts: Uint8Array[]) {
	const result = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		result.set(part, offset);
		offset += part.length;
	}
	return result;
}

// A copy, so the bytes are backed by an ArrayBuffer as the helpers' types want.
const b64 = (data: Uint8Array) => isoBase64URL.fromBuffer(new Uint8Array(data));

/**
 * A passkey in memory, for tests: an ES256 key on a synced authenticator that checks the user
 * (UV), without attestation, the way platform passkeys answer. `register` and `authenticate`
 * return what `@simplewebauthn/browser` would.
 */
export class SoftwarePasskey {
	readonly credentialID = crypto.getRandomValues(new Uint8Array(16));
	private readonly privateKey: KeyObject;
	private readonly publicKeyCOSE: Uint8Array;
	private userHandle: string | null = null;

	constructor() {
		const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
		this.privateKey = privateKey;
		const jwk = publicKey.export({ format: "jwk" });
		this.publicKeyCOSE = isoCBOR.encode(
			new Map<number, number | Uint8Array>([
				[1, 2], // kty: EC2
				[3, -7], // alg: ES256
				[-1, 1], // crv: P-256
				[-2, isoBase64URL.toBuffer(jwk.x ?? "")],
				[-3, isoBase64URL.toBuffer(jwk.y ?? "")],
			]),
		);
	}

	get id() {
		return b64(this.credentialID);
	}

	/** What `startRegistration()` returns for `options`. */
	register(options: { challenge: string; user: { id: string } }) {
		this.userHandle = options.user.id;
		const attestationObject = isoCBOR.encode(
			new Map<string, unknown>([
				["fmt", "none"],
				["attStmt", new Map()],
				["authData", this.authenticatorData({ attested: true, userVerified: true })],
			]) as never,
		);
		return {
			id: this.id,
			rawId: this.id,
			type: "public-key" as const,
			response: {
				clientDataJSON: b64(this.clientData("webauthn.create", options.challenge)),
				attestationObject: b64(attestationObject),
				transports: ["internal"],
			},
			clientExtensionResults: {},
		};
	}

	/**
	 * What `startAuthentication()` returns for `options`; `userVerified: false` skips the PIN, and
	 * another `origin` and `rpID` play a phishing site.
	 */
	authenticate(
		options: { challenge: string },
		{
			userVerified = true,
			origin,
			rpID,
		}: { userVerified?: boolean; origin?: string; rpID?: string } = {},
	) {
		const clientData = this.clientData("webauthn.get", options.challenge, origin);
		const authenticatorData = this.authenticatorData({ attested: false, userVerified, rpID });
		const signature = sign("sha256", concat(authenticatorData, sha256(clientData)), {
			key: this.privateKey,
			dsaEncoding: "der",
		});
		return {
			id: this.id,
			rawId: this.id,
			type: "public-key" as const,
			response: {
				clientDataJSON: b64(clientData),
				authenticatorData: b64(authenticatorData),
				signature: b64(new Uint8Array(signature)),
				...(this.userHandle ? { userHandle: this.userHandle } : {}),
			},
			clientExtensionResults: {},
		};
	}

	private clientData(type: string, challenge: string, origin = Passkeys.relyingParty().origin) {
		return new TextEncoder().encode(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
	}

	private authenticatorData({
		attested,
		userVerified,
		rpID = Passkeys.relyingParty().id,
	}: {
		attested: boolean;
		userVerified: boolean;
		rpID?: string;
	}) {
		// Flags: user present, backup eligible and backed up (a synced passkey), user verified,
		// attested credential data. The counter stays 0, as synced passkeys don't count.
		const flags = 0x01 | 0x08 | 0x10 | (userVerified ? 0x04 : 0) | (attested ? 0x40 : 0);
		const parts: Uint8Array[] = [
			sha256(new TextEncoder().encode(rpID)),
			Uint8Array.of(flags),
			new Uint8Array(4),
		];
		if (attested) {
			const idLength = Uint8Array.of(this.credentialID.length >> 8, this.credentialID.length & 0xff);
			parts.push(new Uint8Array(16), idLength, this.credentialID, this.publicKeyCOSE);
		}
		return concat(...parts);
	}
}
