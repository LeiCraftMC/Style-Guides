/**
 * useLinkToken — the token of the emailed link that opened this page (`readLinkToken`, docs/10 ›
 * Links with a token). The server never sees the URL fragment, so the token is read in the browser
 * once the page is mounted. Until then `ready` is false: show a neutral loading state there, not
 * "invalid link", so the server's HTML and the first render in the browser are the same. The token
 * is then removed from the address bar, so it isn't kept in the history or shared with the address.
 *
 * Another link to the same page, opened in the same tab, differs only in the fragment, so the
 * browser keeps the page as it is. The page is loaded again then: it starts over with the new token
 * and keeps nothing it found out about the first one.
 */
export function useLinkToken() {
	const route = useRoute();
	const router = useRouter();
	const token = ref<string | null>(null);
	const ready = ref(false);

	// Only the visitor's own change of the address fires it, never the router's `replace` below.
	function onHashChange() {
		if (readLinkToken(window.location.hash, {}).changed) window.location.reload();
	}
	onBeforeUnmount(() => window.removeEventListener("hashchange", onHashChange));

	onMounted(async () => {
		window.addEventListener("hashchange", onHashChange);

		const link = readLinkToken(window.location.hash, route.query);
		token.value = link.token;
		ready.value = true;
		if (link.changed) {
			// Through the router, not `history.replaceState` alone: the router keeps the address it
			// knows and writes it back into this history entry at its next navigation.
			await router.replace({ path: route.path, query: link.query, hash: link.hash });
		}
	});

	return { token: readonly(token), ready: readonly(ready) };
}
