/**
 * useAuthMethods — what the backend offers for signing in and up (`GET /auth/methods`): the
 * registration mode in effect, whether email works, passkeys and external providers. Public, so
 * it never redirects to the login page. `data` is `null` while loading or if it couldn't be loaded.
 */
import type { AuthMethods } from "~/utils/featureTypes";

// One handler for every caller: calls with the same key share their data.
async function fetchAuthMethods(): Promise<AuthMethods | null> {
	const res = await useAPI((api) => api.getAuthMethods({}), true);
	return res.success ? res.data : null;
}

export async function useAuthMethods() {
	return useAPILazyAsyncData("auth-methods", fetchAuthMethods);
}
