/**
 * The login page with `fullPath` in `?url=`, to come back to afterwards. Without the fragment: the
 * server never gets one, and it can hold an emailed link's token (docs/10 › Links with a token),
 * which the query would send there.
 */
export function loginPathFor(fullPath: string): string {
	return `/auth/login?url=${encodeURIComponent(withoutFragment(fullPath))}`;
}

/** `fullPath` up to its `#`. */
export function withoutFragment(fullPath: string): string {
	return fullPath.replace(/#.*$/s, "");
}

/**
 * `requested` if it is a path on this site, otherwise `fallback` — for return targets such as
 * `/auth/login?url=…`. The path is parsed the way a browser parses it, so `//host`, `/\host` and
 * paths with tabs or line breaks (which browsers drop) are refused: they lead to another site. So
 * are paths that parsing turns into one, such as `/..//host` or `/%2e%2e//host`.
 */
export function safeRedirectPath(requested: unknown, fallback: string): string {
	if (typeof requested !== "string" || !requested.startsWith("/")) return fallback;

	const base = "http://same-origin.invalid";
	try {
		const url = new URL(requested, base);
		if (url.origin !== base) return fallback;
		// `/..//host` parses to `//host`: once followed, that is another site again.
		const path = `${url.pathname}${url.search}${url.hash}`;
		return path.startsWith("//") || path.startsWith("/\\") ? fallback : path;
	} catch {
		return fallback;
	}
}
