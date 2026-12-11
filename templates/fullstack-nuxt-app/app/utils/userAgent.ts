/**
 * A short, readable name for a browser's user agent, e.g. "Firefox on Windows", for lists of
 * sessions. Good enough to recognise one's own devices; not a full parser.
 */

const BROWSERS: [RegExp, string][] = [
	// Order matters: Edge and Opera also name Chrome, Chrome also names Safari.
	[/Edg(e|A|iOS)?\//, "Edge"],
	[/OPR\/|Opera/, "Opera"],
	[/Firefox\/|FxiOS\//, "Firefox"],
	[/Chrome\/|CriOS\//, "Chrome"],
	[/Safari\//, "Safari"],
];

const SYSTEMS: [RegExp, string][] = [
	// Order matters: Android and iOS user agents also name Linux and macOS.
	[/Android/, "Android"],
	[/iPhone|iPad|iPod/, "iOS"],
	[/Windows/, "Windows"],
	[/Mac OS X|Macintosh/, "macOS"],
	[/CrOS/, "ChromeOS"],
	[/Linux/, "Linux"],
];

export function describeUserAgent(userAgent: string | null | undefined): string {
	if (!userAgent) return "Unknown device";

	const browser = BROWSERS.find(([pattern]) => pattern.test(userAgent))?.[1];
	const system = SYSTEMS.find(([pattern]) => pattern.test(userAgent))?.[1];

	if (browser && system) return `${browser} on ${system}`;
	if (browser || system) return (browser ?? system) as string;
	// Scripts and tools (`curl/8.5.0`): their first token says enough.
	return userAgent.split(" ")[0]?.slice(0, 40) || "Unknown device";
}
