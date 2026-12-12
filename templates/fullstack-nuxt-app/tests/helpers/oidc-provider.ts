import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

// As in oidc-providers.json, the providers the tests sign in with (the preload's
// AUTH_OIDC_PROVIDERS_FILE): basic, jit, strict, sync and skiprole.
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

/**
 * An OpenID Connect provider for the tests, at http://127.0.0.1:12540/<name> for each name:
 * discovery, JWKS, the token endpoint (client_secret_basic, PKCE) and userinfo. Its authorization
 * endpoint is `authorize`, which answers at once for whoever the test says signed in.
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
		{ issuer: string; redirectURI: string; codeChallenge: string; nonce: string; signIn: MockSignIn }
	>();
	private readonly accessTokens = new Map<string, { issuer: string; signIn: MockSignIn }>();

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
	 * What the authorization endpoint sends the browser back to the app with once `signIn` signed
	 * in: the callback's query. With `error`, a refusal instead.
	 */
	authorize(authorizationURL: string, signIn: MockSignIn, options: { error?: string } = {}) {
		const url = new URL(authorizationURL);
		const issuer = `${url.origin}${url.pathname.replace(/\/authorize$/, "")}`;
		const state = url.searchParams.get("state") ?? "";
		if (options.error) {
			return `?${new URLSearchParams({ error: options.error, state, iss: issuer })}`;
		}

		const code = randomBytes(16).toString("hex");
		this.codes.set(code, {
			issuer,
			redirectURI: url.searchParams.get("redirect_uri") ?? "",
			codeChallenge: url.searchParams.get("code_challenge") ?? "",
			nonce: url.searchParams.get("nonce") ?? "",
			signIn,
		});
		return `?${new URLSearchParams({ code, state, iss: issuer })}`;
	}

	private async handle(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const match = url.pathname.match(/^\/([a-z0-9_-]+)(\/.+)$/);
		if (!match) return new Response("Not found", { status: 404 });
		const issuer = `${url.origin}/${match[1]}`;

		switch (match[2]) {
			case "/.well-known/openid-configuration":
				return Response.json({
					issuer,
					authorization_endpoint: `${issuer}/authorize`,
					token_endpoint: `${issuer}/token`,
					userinfo_endpoint: `${issuer}/userinfo`,
					jwks_uri: `${issuer}/jwks`,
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
				return this.token(request, issuer);
			case "/userinfo":
				return this.userinfo(request, issuer);
			default:
				return new Response("Not found", { status: 404 });
		}
	}

	private async token(request: Request, issuer: string) {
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
		const challenge = createHash("sha256")
			.update(form.get("code_verifier") ?? "")
			.digest("base64url");
		if (
			!entry ||
			entry.issuer !== issuer ||
			form.get("grant_type") !== "authorization_code" ||
			form.get("redirect_uri") !== entry.redirectURI ||
			challenge !== entry.codeChallenge
		) {
			return Response.json({ error: "invalid_grant" }, { status: 400 });
		}

		const accessToken = randomBytes(16).toString("hex");
		this.accessTokens.set(accessToken, { issuer, signIn: entry.signIn });
		const now = Math.floor(Date.now() / 1000);
		const idToken = this.signJWT({
			...entry.signIn.claims,
			iss: issuer,
			aud: CLIENT_ID,
			sub: entry.signIn.sub,
			nonce: entry.nonce,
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

	private userinfo(request: Request, issuer: string) {
		const token = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
		const entry = this.accessTokens.get(token);
		if (!entry || entry.issuer !== issuer) return new Response(null, { status: 401 });
		return Response.json({ ...entry.signIn.claims, ...entry.signIn.userinfo, sub: entry.signIn.sub });
	}

	private signJWT(payload: Record<string, unknown>) {
		const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
		const input = `${encode({ alg: "RS256", kid: this.jwk.kid, typ: "JWT" })}.${encode(payload)}`;
		const signature = sign("RSA-SHA256", Buffer.from(input), this.keys.privateKey);
		return `${input}.${signature.toString("base64url")}`;
	}
}
