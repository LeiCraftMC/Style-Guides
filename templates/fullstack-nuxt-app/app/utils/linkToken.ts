/**
 * The token of an emailed link (docs/10 › Links with a token). New links carry it in the URL
 * fragment (`#token=…`), which the browser never sends to a server, so it stays out of access
 * logs. Links sent before carry it in the query (`?token=…`), and those keep working. When both
 * have one, the fragment wins.
 */
import type { LocationQuery } from "vue-router";

export interface LinkToken {
	/** The token, or `null` when the link has none (or an empty one). */
	token: string | null;
	/** The query without `token`. */
	query: LocationQuery;
	/** The fragment, or `""` when it carried the token. */
	hash: string;
	/** Whether the address had a token to remove. */
	changed: boolean;
}

/**
 * Whether the API's `code` means that the link can't be used: 400 (unknown, used or expired), or 403
 * and 409 (not now, or not for this account). Anything else (too many tries, the API is down) says
 * nothing about the link, so the page offers another try.
 */
export function isLinkRefusal(code: number): boolean {
	return code === 400 || code === 403 || code === 409;
}

/** Read the token from `hash` (`location.hash`, still encoded) and `query` (`route.query`). */
export function readLinkToken(hash: string, query: LocationQuery): LinkToken {
	const fragment = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash);
	const inFragment = fragment.has("token");
	const { token: queryToken, ...rest } = query;
	const inQuery = "token" in query;

	const fromFragment = fragment.get("token") || null;
	// A repeated `?token=` is an array: not a link we sent.
	const fromQuery = typeof queryToken === "string" && queryToken !== "" ? queryToken : null;

	return {
		token: fromFragment ?? fromQuery,
		query: rest,
		// The fragment was the link's: nothing else on these pages uses one.
		hash: inFragment ? "" : hash,
		changed: inFragment || inQuery,
	};
}
