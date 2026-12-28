import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

// As in oidc-providers.json, the providers the tests sign in with (the preload's
// AUTH_OIDC_PROVIDERS_FILE): basic, jit, strict, sync, skiprole, managed and slash.
const PORT = 12540;
const CLIENT_ID = "test-client";
const CLIENT_SECRET = "test-client-secret";

/** Who signs in at the mock provider. */
export interface MockSignIn {
	sub: string;
	/** In the ID token, and the userinfo. */
	claims?: Record<string, unknown>;
	/** Only in the userinfo. */
	userinfo?: Record<string, unknown>;
}

/** How the mock provider answers one sign-in, where it shouldn't answer as it should. */
export interface MockAnswer {
	/** Send the browser back with this error (`access_denied`, `server_error`, …), not a code. */
	error?: string;
	/** The token endpoint answers with this status, and no tokens. */
	tokenStatus?: number;
	/** The token endpoint answers this many milliseconds late. */
	tokenDelayMs?: number;
	/** The userinfo endpoint answers with this status, and no claims. */
	userinfoStatus?: number;
	/** The endpoint's answer begins, but its body never ends, or the connection breaks off. */
	tokenBody?: "stalls" | "breaks";
	userinfoBody?: "stalls" | "breaks";
	/** The ID token carries this nonce instead of the app's. */
	nonce?: string;
	/** Runs when the app exchanges the code, before the token endpoint answers. */
	onToken?: () => void;
}

/**
 * An OpenID Connect provider for the tests, at http://127.0.0.1:12540/<name> for each name, and at
 * http://127.0.0.1:12540 itself (an issuer without a path): discovery, JWKS, the token endpoint
 * (client_secret_basic, PKCE) and userinfo. Its authorization endpoint is `authorize`, which
 * answers at once for whoever the test says signed in. `handle` answers for providers at other
 * addresses too, once `reportIssuer` has said what they report.
 */
export class MockOIDCProvider {
	private readonly keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
	private readonly jwk = {
		...this.keys.publicKey.export({ format: "jwk" }),
		kid: "test-key",
		alg: "RS256",
		use: "sig",
	};
	private server: ReturnType<typeof Bun.serve> | null = null;
	private readonly codes = new Map<
		string,
		{
			address: string;
			redirectURI: string;
			codeChallenge: string;
			nonce: string;
			signIn: MockSignIn;
			answer: MockAnswer;
		}
	>();
	private readonly accessTokens = new Map<
		string,
		{ address: string; signIn: MockSignIn; answer: MockAnswer }
	>();
	/** By the provider's address: the issuer in its metadata and the one in its ID tokens. */
	private readonly reported = new Map<string, { metadata: string; idToken: string }>();

	start() {
		this.server = Bun.serve({
			hostname: "127.0.0.1",
			port: PORT,
			fetch: (request) => this.handle(request),
		});
	}

	async stop() {
		await this.server?.stop(true);
		this.server = null;
	}

	/**
	 * The provider at `address` reports another issuer than its address: `metadata` in its metadata,
	 * `idToken` in its ID tokens (Entra ID's "organizations" has only a placeholder in the first).
	 */
	reportIssuer(address: string, metadata: string, idToken = metadata) {
		this.reported.set(address, { metadata, idToken });
	}

	/** Without `reportIssuer`, the address itself: no trailing slash, also without a path. */
	private issuerOf(address: string) {
		return this.reported.get(address) ?? { metadata: address, idToken: address };
	}

	/**
	 * What the authorization endpoint sends the browser back to the app with once `signIn` signed
	 * in: the callback's query. `answer` makes the provider fail along the way.
	 */
	authorize(authorizationURL: string, signIn: MockSignIn, answer: MockAnswer = {}) {
		const url = new URL(authorizationURL);
		const address = `${url.origin}${url.pathname.replace(/\/authorize$/, "")}`;
		const iss = this.issuerOf(address).metadata;
		const state = url.searchParams.get("state") ?? "";
		if (answer.error) {
			return `?${new URLSearchParams({ error: answer.error, state, iss })}`;
		}

		const code = randomBytes(16).toString("hex");
		this.codes.set(code, {
			address,
			redirectURI: url.searchParams.get("redirect_uri") ?? "",
			codeChallenge: url.searchParams.get("code_challenge") ?? "",
			nonce: url.searchParams.get("nonce") ?? "",
			signIn,
			answer,
		});
		return `?${new URLSearchParams({ code, state, iss })}`;
	}

	/** The answer to a request of the app. */
	async handle(request: Request): Promise<Response> {
		const url = new URL(request.url);
		// /<name>/<endpoint>, or /<endpoint> for the issuer without a path.
		const match = url.pathname.match(
			/^(\/.+?)?(\/\.well-known\/openid-configuration|\/jwks|\/token|\/userinfo)$/,
		);
		if (!match) return new Response("Not found", { status: 404 });
		const address = `${url.origin}${match[1] ?? ""}`;

		switch (match[2]) {
			case "/.well-known/openid-configuration":
				return Response.json({
					issuer: this.issuerOf(address).metadata,
					authorization_endpoint: `${address}/authorize`,
					token_endpoint: `${address}/token`,
					userinfo_endpoint: `${address}/userinfo`,
					jwks_uri: `${address}/jwks`,
					response_types_supported: ["code"],
					subject_types_supported: ["public"],
					id_token_signing_alg_values_supported: ["RS256"],
					code_challenge_methods_supported: ["S256"],
					token_endpoint_auth_methods_supported: ["client_secret_basic"],
					authorization_response_iss_parameter_supported: true,
				});
			case "/jwks":
				return Response.json({ keys: [this.jwk] });
			case "/token":
				return this.token(request, address);
			default:
				return this.userinfo(request, address);
		}
	}

	private async token(request: Request, address: string) {
		// client_secret_basic: both parts form-urlencoded, then base64 (RFC 6749 §2.3.1).
		const basic = request.headers.get("authorization")?.match(/^Basic (.+)$/)?.[1] ?? "";
		const [id, secret] = atob(basic)
			.split(":")
			.map((part) => decodeURIComponent(part.replace(/\+/g, " ")));
		if (id !== CLIENT_ID || secret !== CLIENT_SECRET) {
			return Response.json({ error: "invalid_client" }, { status: 401 });
		}

		const form = new URLSearchParams(await request.text());
		const code = form.get("code") ?? "";
		const entry = this.codes.get(code);
		this.codes.delete(code);
		entry?.answer.onToken?.();
		if (entry?.answer.tokenDelayMs) await Bun.sleep(entry.answer.tokenDelayMs);
		if (entry?.answer.tokenStatus) {
			return new Response("The provider is down", { status: entry.answer.tokenStatus });
		}
		if (entry?.answer.tokenBody) return this.brokenAnswer(entry.answer.tokenBody);
		const challenge = createHash("sha256")
			.update(form.get("code_verifier") ?? "")
			.digest("base64url");
		if (
			!entry ||
			entry.address !== address ||
			form.get("grant_type") !== "authorization_code" ||
			form.get("redirect_uri") !== entry.redirectURI ||
			challenge !== entry.codeChallenge
		) {
			return Response.json({ error: "invalid_grant" }, { status: 400 });
		}

		const accessToken = randomBytes(16).toString("hex");
		this.accessTokens.set(accessToken, { address, signIn: entry.signIn, answer: entry.answer });
		const now = Math.floor(Date.now() / 1000);
		const idToken = this.signJWT({
			...entry.signIn.claims,
			iss: this.issuerOf(address).idToken,
			aud: CLIENT_ID,
			sub: entry.signIn.sub,
			nonce: entry.answer.nonce ?? entry.nonce,
			iat: now,
			exp: now + 300,
		});
		return Response.json({
			access_token: accessToken,
			token_type: "Bearer",
			expires_in: 300,
			id_token: idToken,
		});
	}

	private userinfo(request: Request, address: string) {
		const token = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
		const entry = this.accessTokens.get(token);
		if (!entry || entry.address !== address) return new Response(null, { status: 401 });
		if (entry.answer.userinfoStatus) {
			return new Response("The provider is down", { status: entry.answer.userinfoStatus });
		}
		if (entry.answer.userinfoBody) return this.brokenAnswer(entry.answer.userinfoBody);
		return Response.json({ ...entry.signIn.claims, ...entry.signIn.userinfo, sub: entry.signIn.sub });
	}

	/** The start of a JSON answer that never ends, or whose connection breaks off. */
	private brokenAnswer(how: "stalls" | "breaks") {
		const body = new ReadableStream({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('{"access_token":'));
				if (how === "breaks") setTimeout(() => controller.error(), 10);
			},
		});
		return new Response(body, { headers: { "Content-Type": "application/json" } });
	}

	private signJWT(payload: Record<string, unknown>) {
		const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
		const input = `${encode({ alg: "RS256", kid: this.jwk.kid, typ: "JWT" })}.${encode(payload)}`;
		const signature = sign("RSA-SHA256", Buffer.from(input), this.keys.privateKey);
		return `${input}.${signature.toString("base64url")}`;
	}
}
