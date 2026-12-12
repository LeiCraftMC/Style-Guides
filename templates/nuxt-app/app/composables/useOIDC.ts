/**
 * useOIDC — signing in with, and linking, an OpenID Connect provider (docs/10 › Sign-in with a
 * provider). `signIn` and `link` ask the API where to send the browser and keep the flow in this
 * tab's sessionStorage, with the binding the API checks at the end: only this tab can finish it.
 * The provider sends the browser back to `/oidc/callback/<provider>`, whose page takes the flow
 * (`takeFlow`) and finishes it. Both return a message when the flow couldn't start; otherwise the
 * browser is on its way.
 */

const STORAGE_KEY = "oidc-flow";

export interface OIDCFlow {
	provider: string;
	purpose: "sign-in" | "link";
	binding: string;
	/** Where to go once signed in. */
	redirect: string;
	/** "Remember me" for the session. */
	remember: boolean;
}

export function useOIDC() {
	function go(flow: OIDCFlow, authorizationURL: string) {
		sessionStorage.setItem(STORAGE_KEY, JSON.stringify(flow));
		window.location.assign(authorizationURL);
	}

	async function signIn(
		provider: string,
		options: { redirect: string; remember: boolean },
	): Promise<string | null> {
		const res = await useAPI((api) => api.postAuthOidcByProviderStart({ path: { provider } }), true);
		if (!res.success) return res.message;
		go(
			{ provider, purpose: "sign-in", binding: res.data.binding, ...options },
			res.data.authorization_url,
		);
		return null;
	}

	/** Link `provider` to the signed-in account; the current password where it has one. */
	async function link(
		provider: string,
		currentPassword: string | undefined,
	): Promise<string | null> {
		const res = await useAPI((api) =>
			api.postAccountOidcByProviderStart({
				path: { provider },
				body: { current_password: currentPassword },
			}),
		);
		if (!res.success) return res.message;
		go(
			{
				provider,
				purpose: "link",
				binding: res.data.binding,
				redirect: "/dashboard/settings/security",
				remember: false,
			},
			res.data.authorization_url,
		);
		return null;
	}

	/** The flow this tab started at `provider`, if any; it works once, so it is removed. */
	function takeFlow(provider: string): OIDCFlow | null {
		let flow: OIDCFlow | null = null;
		try {
			flow = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? "null");
		} catch {
			flow = null;
		}
		sessionStorage.removeItem(STORAGE_KEY);
		return flow?.provider === provider ? flow : null;
	}

	return { signIn, link, takeFlow };
}
