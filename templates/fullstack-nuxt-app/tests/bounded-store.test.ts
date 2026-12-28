import { describe, expect, test } from "bun:test";
import { BoundedStore } from "../server/lib/api/utils/boundedStore";
import { getClientNetwork, getClientRateLimitKey } from "../server/lib/api/utils/clientIP";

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

	test("a full store in which everyone holds one entry drops the oldest", () => {
		const store = new BoundedStore<number>({ ttlMs: 60_000, maxSize: 3, maxPerOwner: 10 });
		for (let i = 0; i < 4; i++) store.set(`k${i}`, i, `client:${i}`);

		expect(store.get("k0")).toBeNull();
		expect(store.get("k1")).toBe(1);
		expect(store.get("k3")).toBe(3);
		expect(store.size).toBe(3);
	});

	test("a full store takes the oldest entry of whoever holds the most", () => {
		const store = new BoundedStore<string>({ ttlMs: 60_000, maxSize: 4 });
		store.set("victim", "v", "client:victim");
		for (let i = 0; i < 3; i++) store.set(`flood${i}`, "f", "client:flood");

		// The flood pushes out its own entries, not the victim's or a newcomer's.
		for (let i = 3; i < 10; i++) store.set(`flood${i}`, "f", "client:flood");
		store.set("newcomer", "n", "client:newcomer");

		expect(store.get("victim")).toBe("v");
		expect(store.get("newcomer")).toBe("n");
		expect(store.get("flood9")).toBe("f");
		expect(store.get("flood7")).toBeNull();
		expect(store.size).toBe(4);
	});

	test("entries of one group count together when the store is full", () => {
		const store = new BoundedStore<string>({ ttlMs: 60_000, maxSize: 3 });
		// Three clients of one network, each with one entry.
		for (let i = 0; i < 3; i++) store.set(`n${i}`, "x", `client:${i}`, { group: "network:a" });

		store.set("other", "y", "client:other");
		expect(store.get("n0")).toBeNull();
		expect(store.get("n2")).toBe("x");
		expect(store.get("other")).toBe("y");
	});

	test("a client's network, which groups sign-ins, is its IPv6 /48 or its IPv4 address", () => {
		const networkOf = (ip: string) => getClientNetwork(getClientRateLimitKey(ip));
		expect(networkOf("2001:db8:1:2::5")).toBe("2001:db8:1::/48");
		expect(networkOf("2001:db8:1:ffff::5")).toBe("2001:db8:1::/48");
		expect(networkOf("2001:db8:2:2::5")).toBe("2001:db8:2::/48");
		expect(networkOf("203.0.113.5")).toBe("203.0.113.5");
		expect(networkOf("::5")).toBe("::5");
	});

	test("without `maxPerOwner`, an owner may hold as many as fit", () => {
		const store = new BoundedStore<number>({ ttlMs: 60_000, maxSize: 100 });
		for (let i = 0; i < 50; i++) store.set(`k${i}`, i, "client:1");
		expect(store.get("k0")).toBe(0);
		expect(store.size).toBe(50);
	});

	test("a full store makes room by dropping expired entries", () => {
		const store = new BoundedStore<number>({ ttlMs: 60_000, maxSize: 2, maxPerOwner: 10 });
		store.set("old", 1, null, { expiresAt: Date.now() - 1 });
		store.set("live", 2, null);

		store.set("new", 3, null);
		expect(store.get("old")).toBeNull();
		expect(store.get("live")).toBe(2);
		expect(store.get("new")).toBe(3);
	});

	test("an entry expires, and take works once", () => {
		const store = new BoundedStore<string>({ ttlMs: 60_000, maxSize: 10, maxPerOwner: 10 });
		store.set("gone", "x", "o", { expiresAt: Date.now() - 1 });
		expect(store.get("gone")).toBeNull();

		store.set("once", "y", "o");
		expect(store.take("once")).toBe("y");
		expect(store.take("once")).toBeNull();
	});
});
