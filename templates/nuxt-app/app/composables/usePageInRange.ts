/**
 * usePageInRange — keeps `page` of a paged list on a page that exists. When the list gets shorter
 * (the only entry of the last page was deleted, say), the API answers that page with no items: go
 * to the last page then, instead of showing an empty list while others are left.
 */
export function usePageInRange(
	list: Ref<{ items: unknown[]; total: number } | null | undefined>,
	page: Ref<number>,
	pageSize: number,
) {
	watch(list, (loaded) => {
		if (loaded && loaded.items.length === 0 && loaded.total > 0) {
			page.value = Math.ceil(loaded.total / pageSize);
		}
	});
}
