/**
 * In-memory fixed-window counter per key, e.g. failed logins per client.
 *
 * Check and count in one synchronous step — `isLimited()` then `hit()`, or `tryHit()`, with no
 * `await` in between — so concurrent requests can't all slip under the limit. `hit()` returns the
 * window it counted in: `release()` takes that one attempt back (e.g. after a successful login, so
 * the counter counts failures), `clear()` ends the window. Both act only while that window is
 * still the key's current one.
 *
 * Memory stays bounded: expired windows are purged every `windowMs`, and at `maxKeys` the oldest
 * windows make room. Counters live in one process; with several instances each counts on its own.
 *
 * Key clients with `getClientRateLimitKey(ip)` (IPv6 by /64). When the client IP is unknown, skip
 * the per-client limiter instead of using one shared key, which would block everyone at once.
 */
export class RateLimiter {
	readonly windowMs: number;
	readonly max: number;
	private readonly maxKeys: number;
	// Insertion order is window-start order: a new window re-inserts its key.
	private readonly entries = new Map<string, RateLimiter.Entry>();

	constructor(options: RateLimiter.Options) {
		this.windowMs = options.windowMs;
		this.max = options.max;
		this.maxKeys = options.maxKeys ?? 100_000;

		const purgeInterval = setInterval(() => this.purgeExpired(), this.windowMs);
		// Don't keep the process alive just for this.
		purgeInterval.unref();
	}

	/** Attempts counted for `key` in its current window. */
	count(key: string): number {
		const entry = this.entries.get(key);
		return entry && entry.resetAt > Date.now() ? entry.count : 0;
	}

	/** Whether `key` has used up its `max` attempts in the current window. */
	isLimited(key: string): boolean {
		return this.count(key) >= this.max;
	}

	/** Count an attempt for `key`; returns the window it was counted in, for `release`/`clear`. */
	hit(key: string): RateLimiter.Entry {
		const now = Date.now();
		let entry = this.entries.get(key);
		if (entry && entry.resetAt > now) {
			entry.count += 1;
			return entry;
		}

		if (entry) this.entries.delete(key);
		if (this.entries.size >= this.maxKeys) this.makeRoom(now);

		entry = { key, count: 1, resetAt: now + this.windowMs };
		this.entries.set(key, entry);
		return entry;
	}

	/** `hit(key)` unless `key` is limited; `null` means the attempt is refused. */
	tryHit(key: string): RateLimiter.Entry | null {
		return this.isLimited(key) ? null : this.hit(key);
	}

	/** Take back one attempt counted by `hit`. */
	release(entry: RateLimiter.Entry) {
		if (this.entries.get(entry.key) !== entry) return;
		entry.count -= 1;
		if (entry.count <= 0) this.entries.delete(entry.key);
	}

	/** End the window `entry` belongs to (all of its attempts). */
	clear(entry: RateLimiter.Entry) {
		if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
	}

	/** Seconds until `key`'s current window ends (at least 1), for a `Retry-After` header. */
	retryAfterSeconds(key: string): number {
		const entry = this.entries.get(key);
		const remainingMs = entry ? entry.resetAt - Date.now() : this.windowMs;
		return Math.max(1, Math.ceil(remainingMs / 1000));
	}

	purgeExpired(now: number = Date.now()) {
		for (const [key, entry] of this.entries) {
			if (entry.resetAt <= now) this.entries.delete(key);
		}
	}

	private makeRoom(now: number) {
		this.purgeExpired(now);
		// Still full (many keys within one window): drop the oldest windows. Someone spreading
		// attempts over that many keys loses some of their oldest counters; memory stays bounded.
		for (const key of this.entries.keys()) {
			if (this.entries.size < this.maxKeys) break;
			this.entries.delete(key);
		}
	}
}

export namespace RateLimiter {
	export interface Options {
		/** Length of a window in milliseconds. */
		windowMs: number;
		/** Attempts allowed per key and window. */
		max: number;
		/** Keys kept at most (default 100 000). */
		maxKeys?: number;
	}

	export interface Entry {
		readonly key: string;
		count: number;
		resetAt: number;
	}
}
