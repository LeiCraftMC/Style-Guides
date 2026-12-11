import type { MiddlewareHandler } from "hono";

/**
 * Security headers on the API's responses (docs/14 › Security headers). HSTS is the reverse
 * proxy's job. The Nuxt apps set their pages' headers in `nuxt.config.ts` (`routeRules`).
 */
export namespace SecurityHeaders {
	/** Sent with every API response, unless the route set the header itself. */
	export const BASE: Readonly<Record<string, string>> = {
		"X-Content-Type-Options": "nosniff",
		"X-Frame-Options": "DENY",
		"Referrer-Policy": "strict-origin-when-cross-origin",
		"Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
		"Cross-Origin-Opener-Policy": "same-origin-allow-popups",
	};

	/**
	 * For every API response that isn't HTML: data only, nothing to load, run or frame. The API
	 * reference page gets none, because it loads Scalar from a CDN. A route that serves files sets
	 * its own (docs/04 › Serving files).
	 */
	export const API_CSP = "default-src 'none'; frame-ancestors 'none'";

	/** Adds `BASE` and `API_CSP` to each response, keeping any header the route set itself. */
	export function middleware(): MiddlewareHandler {
		return async (c, next) => {
			await next();

			for (const [name, value] of Object.entries(BASE)) {
				if (!c.res.headers.has(name)) c.header(name, value);
			}

			const isHTML = c.res.headers.get("Content-Type")?.startsWith("text/html") ?? false;
			if (!isHTML && !c.res.headers.has("Content-Security-Policy")) {
				c.header("Content-Security-Policy", API_CSP);
			}
		};
	}
}
