import { createHash, createSign, generateKeyPairSync, type KeyObject, randomBytes } from "crypto";

// A minimal software authenticator (ES256, "none" attestation) — enough to drive the passkey
// routes end to end without a browser. It produces exactly what `@simplewebauthn/browser` would
// send: base64url JSON for `navigator.credentials.create()` / `.get()`.

type CBORValue = number | string | Uint8Array | CBORMap | CBORObject;
interface CBORMap extends Map<CBORValue, CBORValue> {}
interface CBORObject {
	[key: string]: CBORValue;
}

function cborHead(major: number, length: number) {
	if (length < 24) return Buffer.from([(major << 5) | length]);
	if (length < 0x100) return Buffer.from([(major << 5) | 24, length]);
	const head = Buffer.alloc(3);
	head[0] = (major << 5) | 25;
	head.writeUInt16BE(length, 1);
	return head;
}

function cbor(value: CBORValue): Buffer {
	if (typeof value === "number") {
		return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
	}
	if (typeof value === "string") {
		const bytes = Buffer.from(value, "utf8");
		return Buffer.concat([cborHead(3, bytes.length), bytes]);
	}
	if (value instanceof Uint8Array) {
		return Buffer.concat([cborHead(2, value.length), Buffer.from(value)]);
	}
	const entries = value instanceof Map ? [...value.entries()] : Object.entries(value);
	return Buffer.concat([
		cborHead(5, entries.length),
		...entries.flatMap(([k, v]) => [cbor(k), cbor(v)]),
	]);
}

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest();

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

export class SoftwareAuthenticator {
	readonly credentialID = randomBytes(16);
	private readonly privateKey: KeyObject;
	private readonly publicKey: KeyObject;
	signCount = 0;

	constructor(
		readonly rpID: string,
		readonly origin: string,
	) {
		const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
		this.privateKey = pair.privateKey;
		this.publicKey = pair.publicKey;
	}

	get id() {
		return b64url(this.credentialID);
	}

	private cosePublicKey() {
		const jwk = this.publicKey.export({ format: "jwk" });
		return cbor(
			new Map<CBORValue, CBORValue>([
				[1, 2], // kty: EC2
				[3, -7], // alg: ES256
				[-1, 1], // crv: P-256
				[-2, Buffer.from(jwk.x as string, "base64url")],
				[-3, Buffer.from(jwk.y as string, "base64url")],
			]),
		);
	}

	private clientData(type: "webauthn.create" | "webauthn.get", challenge: string) {
		return Buffer.from(JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false }));
	}

	/** Result of `navigator.credentials.create()` for the given options. */
	createCredential(options: { challenge: string }) {
		const clientDataJSON = this.clientData("webauthn.create", options.challenge);

		const idLength = Buffer.alloc(2);
		idLength.writeUInt16BE(this.credentialID.length);
		const counter = Buffer.alloc(4);
		counter.writeUInt32BE(this.signCount);

		const authData = Buffer.concat([
			sha256(this.rpID),
			Buffer.from([FLAG_UP | FLAG_UV | FLAG_AT]),
			counter,
			Buffer.alloc(16), // AAGUID
			idLength,
			this.credentialID,
			this.cosePublicKey(),
		]);

		const attestationObject = cbor({ fmt: "none", attStmt: {}, authData });

		return {
			id: this.id,
			rawId: this.id,
			type: "public-key" as const,
			response: {
				clientDataJSON: b64url(clientDataJSON),
				attestationObject: b64url(attestationObject),
				transports: ["internal"],
			},
			clientExtensionResults: {},
		};
	}

	/** Result of `navigator.credentials.get()` for the given options. */
	getAssertion(options: { challenge: string }) {
		this.signCount += 1;
		const clientDataJSON = this.clientData("webauthn.get", options.challenge);

		const counter = Buffer.alloc(4);
		counter.writeUInt32BE(this.signCount);
		const authData = Buffer.concat([sha256(this.rpID), Buffer.from([FLAG_UP | FLAG_UV]), counter]);

		const signature = createSign("SHA256")
			.update(Buffer.concat([authData, sha256(clientDataJSON)]))
			.sign(this.privateKey);

		return {
			id: this.id,
			rawId: this.id,
			type: "public-key" as const,
			response: {
				clientDataJSON: b64url(clientDataJSON),
				authenticatorData: b64url(authData),
				signature: b64url(signature),
			},
			clientExtensionResults: {},
		};
	}
}
