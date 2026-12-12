/**
 * updateAPIClient — point the generated SDK at the API and set (or clear) the bearer token.
 *
 * `ignoreResponseError: true` means the client never throws on non-2xx; the
 * `{ success, code, message, data }` envelope is always returned and callers branch on
 * `result.success`. `baseURL` is `<origin>/api/v1` (or `/api` for unversioned APIs): in the browser
 * the page's own origin, whatever name the app was reached by (no CORS), on the server `appUrl`.
 * See docs/05-api-contract.md and docs/07-state-and-data.md.
 */
import { client } from "@/api-client/client.gen";
import { useRuntimeAppConfigs } from "./useRuntimeAppConfigs";

/** The SDK client config for `token` (`null`: no token). `useAPI` also builds per-request clients from it. */
export function getAPIClientConfig(token: string | null) {
	const origin = import.meta.client
		? window.location.origin
		: useRuntimeAppConfigs().appUrl.replace(/\/$/, "");

	return {
		baseURL: `${origin}/api/v1`,
		// `null` deletes the header; omitting it would keep the previous token
		headers: { Authorization: token ? `Bearer ${token}` : null },
		ignoreResponseError: true,
	};
}

export function updateAPIClient(token: string | null) {
	client.setConfig(getAPIClientConfig(token));
}
