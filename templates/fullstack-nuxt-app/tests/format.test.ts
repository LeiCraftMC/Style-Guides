import { describe, expect, test } from "bun:test";
import { formatRelativeTime } from "../app/utils/format";
import { describeUserAgent } from "../app/utils/userAgent";

describe("describeUserAgent", () => {
	test("names the browser and the system", () => {
		expect(
			describeUserAgent(
				"Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0",
			),
		).toBe("Firefox on Windows");
		expect(
			describeUserAgent(
				"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
			),
		).toBe("Edge on Windows");
		expect(
			describeUserAgent(
				"Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
			),
		).toBe("Chrome on Android");
		expect(
			describeUserAgent(
				"Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
			),
		).toBe("Safari on iOS");
		expect(
			describeUserAgent(
				"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
			),
		).toBe("Safari on macOS");
	});

	test("falls back to the first token, or a placeholder", () => {
		expect(describeUserAgent("curl/8.5.0")).toBe("curl/8.5.0");
		expect(describeUserAgent(null)).toBe("Unknown device");
	});
});

describe("formatRelativeTime", () => {
	const now = Date.UTC(2026, 11, 11, 12);
	const hour = 60 * 60 * 1000;

	test("uses the largest whole unit", () => {
		expect(formatRelativeTime(now - 3 * hour, now)).toBe("3 hours ago");
		expect(formatRelativeTime(now - 26 * hour, now)).toBe("yesterday");
		expect(formatRelativeTime(now + 48 * hour, now)).toBe("in 2 days");
		expect(formatRelativeTime(now - 20 * 1000, now)).toBe("just now");
		expect(formatRelativeTime(null, now)).toBe("-");
	});
});
