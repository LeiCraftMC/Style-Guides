import { describe, expect, test } from "bun:test";
import { BoundedStore } from "../server/lib/api/utils/boundedStore";

describe("BoundedStore", () => {
	test("an owner at its limit loses its own oldest entry, not someone else's", () => {
		const store = new BoundedStore<string>({ ttlMs: 60_000, maxSize: 100, maxPerOwner: 2 });
		store.set("victim", "v", "user:1");
		store.set("a1", "a", "user:2");
		store.set("a2", "a", "user:2");
		store.set("a3", "a", "user:2");

		expect(store.get("a1")).toBeNull();
		expect(store.get("a2")).toBe("a");
		expect(store.get("a3")).toBe("a");
		expect(store.get("victim")).toBe("v");
	});

	test("a full store refuses new entries instead of dropping live ones", () => {
		const store = new BoundedStore<number>({ ttlMs: 60_000, maxSize: 3, maxPerOwner: 10 });
		for (let i = 0; i < 3; i++) expect(store.set(`k${i}`, i, `client:${i}`)).toBe(true);

		expect(store.set("k3", 3, "client:3")).toBe(false);
		expect(store.get("k0")).toBe(0);
		expect(store.size).toBe(3);
	});

	test("a full store makes room by dropping expired entries", () => {
		const store = new BoundedStore<number>({ ttlMs: 60_000, maxSize: 2, maxPerOwner: 10 });
		store.set("old", 1, null, Date.now() - 1);
		store.set("live", 2, null);

		expect(store.set("new", 3, null)).toBe(true);
		expect(store.get("old")).toBeNull();
		expect(store.get("live")).toBe(2);
		expect(store.get("new")).toBe(3);
	});

	test("an entry expires, and take works once", () => {
		const store = new BoundedStore<string>({ ttlMs: 60_000, maxSize: 10, maxPerOwner: 10 });
		store.set("gone", "x", "o", Date.now() - 1);
		expect(store.get("gone")).toBeNull();

		store.set("once", "y", "o");
		expect(store.take("once")).toBe("y");
		expect(store.take("once")).toBeNull();
	});

	test("deleteOwner drops every entry of that owner", () => {
		const store = new BoundedStore<string>({ ttlMs: 60_000, maxSize: 10, maxPerOwner: 10 });
		store.set("a", "1", "user:1");
		store.set("b", "2", "user:1");
		store.set("c", "3", "user:2");

		store.deleteOwner("user:1");
		expect(store.get("a")).toBeNull();
		expect(store.get("b")).toBeNull();
		expect(store.get("c")).toBe("3");
		expect(store.size).toBe(1);
	});
});
