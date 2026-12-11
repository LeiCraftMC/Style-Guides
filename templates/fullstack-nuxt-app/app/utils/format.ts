/**
 * Shared formatting helpers for timestamps and durations.
 */

export function formatDate(ts: number | null | undefined): string {
	if (!ts) return "-";
	return new Date(ts).toLocaleString("en-US", {
		month: "short",
		day: "numeric",
		year: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	});
}

export function formatDateISO(ts: number | null | undefined): string {
	if (!ts) return "";
	const d = new Date(ts);
	d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
	return d.toISOString().slice(0, 16);
}

export function parseDateISO(value: string): number {
	if (!value) return 0;
	return new Date(value).getTime();
}

export function formatDuration(seconds: number): string {
	if (seconds < 60) return `${seconds}s`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
	if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
	return `${Math.floor(seconds / 86400)}d`;
}

const RELATIVE_UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
	["year", 365 * 24 * 60 * 60 * 1000],
	["month", 30 * 24 * 60 * 60 * 1000],
	["day", 24 * 60 * 60 * 1000],
	["hour", 60 * 60 * 1000],
	["minute", 60 * 1000],
];

/** `3 hours ago`, `in 2 days`, or `just now` within a minute. */
export function formatRelativeTime(
	ts: number | null | undefined,
	now: number = Date.now(),
): string {
	if (!ts) return "-";
	const diff = ts - now;
	const format = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
	for (const [unit, ms] of RELATIVE_UNITS) {
		if (Math.abs(diff) >= ms) return format.format(Math.round(diff / ms), unit);
	}
	return "just now";
}
