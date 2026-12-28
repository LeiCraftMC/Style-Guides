/**
 * The fields of `form` that differ from `before`, the values the form was filled in with. A form
 * that sends only these leaves alone what changed elsewhere since it was opened.
 */
export function changedFields<T extends object>(form: T, before: Partial<T>): Partial<T> {
	const changed: Partial<T> = {};
	for (const key of Object.keys(form) as (keyof T)[]) {
		if (form[key] !== before[key]) changed[key] = form[key];
	}
	return changed;
}
