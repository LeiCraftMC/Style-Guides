/**
 * Short-lived entries kept in process memory: sign-ins waiting for their second factor, passkey
 * challenges, provider sign-ins in progress (docs/10 › State in memory).
 *
 * - Each entry expires (`ttlMs`, or the expiry given to `set`).
 * - With `maxPerOwner`, each owner (a session, a reset link, a client of an account) keeps at most
 *   that many; one more drops that owner's oldest, never someone else's.
 * - The store keeps at most `maxSize` entries. When it is full, expired entries go first. Then the
 *   group holding the most (a user, a client's network) gives up its oldest entry, so a flood
 *   pushes out its own entries and not everyone else's.
 *
 * One process only: several instances need a shared store instead.
 */
export class BoundedStore<V> {
	private readonly entries = new Map<string, BoundedStore.Entry<V>>();
	/** The keys of each owner and of each group, oldest first. */
	private readonly owners = new Map<string, Set<string>>();
	private readonly groups = new Map<string, Set<string>>();

	constructor(private readonly options: BoundedStore.Options) {}

	get size() {
		return this.entries.size;
	}

	/**
	 * Keep `value` under `key` (replacing what was there). `owner` `null` means no per-owner limit,
	 * e.g. for a client whose address is unknown. The group defaults to the owner; entries without
	 * an owner share one group.
	 */
	set(
		key: string,
		value: V,
		owner: string | null,
		{
			expiresAt = Date.now() + this.options.ttlMs,
			group = owner ?? "",
		}: BoundedStore.SetOptions = {},
	) {
		this.delete(key);

		const { maxPerOwner = Number.POSITIVE_INFINITY } = this.options;
		const owned = owner === null ? undefined : this.owners.get(owner);
		if (owned && owned.size >= maxPerOwner) this.deleteOldest(owned);

		if (this.entries.size >= this.options.maxSize) {
			this.pruneExpired();
			if (this.entries.size >= this.options.maxSize) this.makeRoom(group);
		}

		this.entries.set(key, { value, owner, group, expiresAt });
		if (owner !== null) this.link(this.owners, owner, key);
		this.link(this.groups, group, key);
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
		if (entry.owner !== null) this.unlink(this.owners, entry.owner, key);
		this.unlink(this.groups, entry.group, key);
	}

	private pruneExpired() {
		const now = Date.now();
		for (const [key, entry] of this.entries) {
			if (entry.expiresAt <= now) this.delete(key);
		}
	}

	/**
	 * Drop one entry so that a new one of `group` fits: the oldest of the biggest group, if that
	 * group is bigger than the new entry's would become; otherwise the oldest of the new entry's own
	 * group. When it has none, every group holds a single entry, and the oldest of all goes.
	 */
	private makeRoom(group: string) {
		let from = this.groups.get(group);
		let most = (from?.size ?? 0) + 1;
		for (const keys of this.groups.values()) {
			if (keys.size > most) {
				from = keys;
				most = keys.size;
			}
		}
		this.deleteOldest(from ?? this.entries.keys());
	}

	private deleteOldest(keys: Iterable<string>) {
		const [oldest] = keys;
		if (oldest !== undefined) this.delete(oldest);
	}

	private link(index: Map<string, Set<string>>, name: string, key: string) {
		const keys = index.get(name);
		if (keys) keys.add(key);
		else index.set(name, new Set([key]));
	}

	private unlink(index: Map<string, Set<string>>, name: string, key: string) {
		const keys = index.get(name);
		if (!keys) return;
		keys.delete(key);
		if (keys.size === 0) index.delete(name);
	}
}

export namespace BoundedStore {
	export interface Options {
		/** How long an entry lives, unless `set` is given another expiry. */
		ttlMs: number;
		/** Entries in all. */
		maxSize: number;
		/** Entries per owner; one more drops that owner's oldest. No limit when left out. */
		maxPerOwner?: number;
	}

	export interface SetOptions {
		expiresAt?: number;
		/** Whom the entry counts against when the store is full: the owner, unless given. */
		group?: string;
	}

	export interface Entry<V> {
		value: V;
		owner: string | null;
		group: string;
		expiresAt: number;
	}
}
