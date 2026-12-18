/**
 * Short-lived entries kept in process memory: sign-ins waiting for their second factor, passkey
 * challenges, provider sign-ins in progress (docs/10 › State in memory).
 *
 * - Each entry expires (`ttlMs`, or the expiry given to `set`).
 * - Each owner (a user, a session, a client address) keeps at most `maxPerOwner` entries; one
 *   more drops that owner's oldest, never someone else's.
 * - The store keeps at most `maxSize` entries. When it is full, expired entries go first; if it
 *   is still full, `set` refuses the new entry (returns false) instead of ending the ones in
 *   progress.
 *
 * One process only: several instances need a shared store instead.
 */
export class BoundedStore<V> {
	private readonly entries = new Map<string, BoundedStore.Entry<V>>();
	/** The keys of each owner, oldest first. */
	private readonly owners = new Map<string, string[]>();

	constructor(private readonly options: BoundedStore.Options) {}

	get size() {
		return this.entries.size;
	}

	/**
	 * Keep `value` under `key` (replacing what was there). `owner` `null` means no per-owner
	 * limit, e.g. for a client whose address is unknown. Returns false when the store is full of
	 * live entries; the caller then answers that the server is busy.
	 */
	set(
		key: string,
		value: V,
		owner: string | null,
		expiresAt: number = Date.now() + this.options.ttlMs,
	): boolean {
		this.delete(key);

		if (owner !== null) {
			const keys = this.owners.get(owner);
			while (keys && keys.length >= this.options.maxPerOwner) {
				const oldest = keys[0];
				if (oldest === undefined) break;
				this.delete(oldest);
			}
		}

		if (this.entries.size >= this.options.maxSize) {
			this.pruneExpired();
			if (this.entries.size >= this.options.maxSize) return false;
		}

		this.entries.set(key, { value, owner, expiresAt });
		if (owner !== null) {
			const keys = this.owners.get(owner) ?? [];
			keys.push(key);
			this.owners.set(owner, keys);
		}
		return true;
	}

	/** The value under `key`, unless it is missing or expired (an expired entry is dropped). */
	get(key: string): V | null {
		const entry = this.entries.get(key);
		if (!entry) return null;
		if (entry.expiresAt <= Date.now()) {
			this.delete(key);
			return null;
		}
		return entry.value;
	}

	/** When the entry under `key` expires; `null` when there is none. */
	expiresAt(key: string): number | null {
		return this.get(key) === null ? null : (this.entries.get(key)?.expiresAt ?? null);
	}

	/** `get`, and the entry is gone: for values that work once. */
	take(key: string): V | null {
		const value = this.get(key);
		this.delete(key);
		return value;
	}

	delete(key: string) {
		const entry = this.entries.get(key);
		if (!entry) return;
		this.entries.delete(key);
		if (entry.owner === null) return;
		const keys = this.owners.get(entry.owner);
		if (!keys) return;
		const index = keys.indexOf(key);
		if (index >= 0) keys.splice(index, 1);
		if (keys.length === 0) this.owners.delete(entry.owner);
	}

	/** Drop every entry of `owner`. */
	deleteOwner(owner: string) {
		for (const key of [...(this.owners.get(owner) ?? [])]) this.delete(key);
	}

	clear() {
		this.entries.clear();
		this.owners.clear();
	}

	private pruneExpired() {
		const now = Date.now();
		for (const [key, entry] of this.entries) {
			if (entry.expiresAt <= now) this.delete(key);
		}
	}
}

export namespace BoundedStore {
	export interface Options {
		/** How long an entry lives, unless `set` is given another expiry. */
		ttlMs: number;
		/** Entries in all. */
		maxSize: number;
		/** Entries per owner; one more drops that owner's oldest. */
		maxPerOwner: number;
	}

	export interface Entry<V> {
		value: V;
		owner: string | null;
		expiresAt: number;
	}
}
