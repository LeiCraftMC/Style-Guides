/**
 * `run`, but a call while an earlier one is still running does nothing and resolves to `false`. For
 * a prompt that opens only after a request: a double click must not open it twice.
 */
export function oneAtATime<Args extends unknown[]>(
	run: (...args: Args) => Promise<boolean>,
): (...args: Args) => Promise<boolean> {
	let running = false;
	return async (...args) => {
		if (running) return false;
		running = true;
		try {
			return await run(...args);
		} finally {
			running = false;
		}
	};
}
