/**
 * `requested` if it is a path on this site, otherwise `fallback` — for return targets such as
 * `/auth/login?url=…`. The path is parsed the way a browser parses it, so `//host`, `/\host` and
 * paths with tabs or line breaks (which browsers drop) are refused: they lead to another site.
 */
export function safeRedirectPath(requested: unknown, fallback: string): string {
	if (typeof requested !== "string" || !requested.startsWith("/")) return fallback;

	const base = "http://same-origin.invalid";
	try {
		const url = new URL(requested, base);
		return url.origin === base ? `${url.pathname}${url.search}${url.hash}` : fallback;
	} catch {
		return fallback;
	}
}
