/**
 * useAppCookies — typed session-cookie accessor.
 *
 * `AppCookie` wraps `useCookie` so callers do `useAppCookies().sessionToken.get().value` /
 * `.set(value, options?)`. The cookie name uses the project's `<PREFIX>` (e.g.
 * `dla_session_token`, `mindcode_session_token`) — keep it in sync with the backend's token
 * prefix. The session cookie defaults to `sameSite=lax; httpOnly=false` so the client can read it
 * to feed `updateAPIClient` (see docs/10-auth.md#frontend-session-handling), and is `secure` on
 * HTTPS pages: on plain HTTP (an address in the LAN) the browser would drop a secure cookie, and the
 * token travels in clear text there anyway.
 */
import type { CookieOptions } from "#app";

type CookieOptionsWithoutReadonly<T> = CookieOptions<T> & {
	readonly?: false;
};

const SESSION_COOKIE_OPTIONS: CookieOptionsWithoutReadonly<string | null> = {
	path: "/",
	sameSite: "lax",
	httpOnly: false, // the client must read the token to attach it to the SDK
};

/** Whether the page was loaded over HTTPS; on the server, behind a proxy, from `X-Forwarded-Proto`. */
function isHttpsPage() {
	return import.meta.client
		? window.location.protocol === "https:"
		: useRequestURL().protocol === "https:";
}

class AppCookie<T extends string | null | undefined> {
	constructor(
		protected readonly name: string,
		protected readonly options?: CookieOptionsWithoutReadonly<T>,
	) {}

	get() {
		return useCookie(this.name);
	}

	/**
	 * Sets the cookie; the returned promise resolves once it is written. A cookie with `maxAge` or
	 * `expires` gets its own `useCookie` ref, which writes `document.cookie` only when Vue flushes
	 * its watchers, so until then `get()` still returns the old value. Await `set()` before code
	 * that reads the cookie back, e.g. a store refresh right after login.
	 */
	async set(value: T, options?: CookieOptionsWithoutReadonly<T>) {
		const merged = {
			secure: isHttpsPage(),
			...this.options,
			...options,
		} as CookieOptionsWithoutReadonly<T>;
		useCookie(this.name, merged).value = value;
		await nextTick();
	}
}

export function useAppCookies() {
	return {
		// Replace <PREFIX> with your project's prefix (e.g. dla_, nowip_, mindcode_).
		sessionToken: new AppCookie<string | null>("<PREFIX>_session_token", SESSION_COOKIE_OPTIONS),
		// "1" while the session cookie outlives the browser ("Remember me"), so a new token for the
		// same session (docs/10 › Session rotation) is kept the same way.
		sessionRemember: new AppCookie<string | null>(
			"<PREFIX>_session_remember",
			SESSION_COOKIE_OPTIONS,
		),
	} as const;
}
