/**
 * The templates carry copies of each other's code: the full-stack template holds the backend
 * service's API, tests and scripts and the Nuxt app's frontend with its generated API client, the
 * CLI tool holds the backend service's compile script, and shared/ holds the core files projects
 * copy. This test fails when a copy no longer matches its original, so a change made in one place
 * reaches the others. Carriage returns are ignored (Git on Windows checks files out with CRLF).
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

const BACKEND = "templates/backend-service";
const FRONTEND = "templates/nuxt-app";
const FULLSTACK = "templates/fullstack-nuxt-app";
const CLI = "templates/cli-tool";

/** An edit that turns an original into its copy. A string is replaced wherever it occurs. */
interface Edit {
	from: string | RegExp;
	to: string;
}

/**
 * Copies that differ on purpose, keyed by the copy's path: the edits that turn the original into
 * the copy. Everything else in these files must still match.
 */
const INTENDED_DIFFERENCES: Record<string, { why: string; edits: Edit[] }> = {
	[`${FULLSTACK}/server/lib/api/versions/v1/index.ts`]: {
		why: "Nitro serves the API under /api.",
		edits: [{ from: "}/v1`", to: "}/api/v1`" }],
	},
	[`${FULLSTACK}/server/lib/utils/config.ts`]: {
		why: "Nitro owns the host and the port.",
		edits: [
			{
				from: '\t\tAPI_HOST: CS.string().default("::"),\n\t\tAPI_PORT: CS.number().default(12500),\n',
				to: "",
			},
		],
	},
	[`${FULLSTACK}/server/lib/utils/constants.ts`]: {
		why: "The API runs on the app's port and domain.",
		edits: [
			{ from: "APP_API_DEFAULT_PORT = 12500;", to: "APP_API_DEFAULT_PORT = 12520;" },
			{ from: "`https://api.${", to: "`https://${" },
		],
	},
	[`${FULLSTACK}/server/lib/utils/crypto/cryptoKeys.ts`]: {
		why: "Nuxt's TypeScript settings turn on noImplicitOverride.",
		edits: [
			{ from: "public static readonly byteLength", to: "public static override readonly byteLength" },
		],
	},
	[`${FULLSTACK}/server/lib/utils/crypto/signature.ts`]: {
		why: "Nuxt's TypeScript settings turn on noImplicitOverride.",
		edits: [{ from: "public static byteLength", to: "public static override byteLength" }],
	},
	[`${FULLSTACK}/app/api-client/client.gen.ts`]: {
		why: "Generated from the same API, at the app's own address.",
		edits: [{ from: "http://localhost:12500/v1", to: "http://localhost:12520/api/v1" }],
	},
	[`${FULLSTACK}/app/api-client/types.gen.ts`]: {
		why: "Generated from the same API, at the app's own address.",
		edits: [
			{ from: "http://localhost:12500/v1", to: "http://localhost:12520/api/v1" },
			{
				from: "https://api.<projectname>.is-on.net/v1",
				to: "https://<projectname>.is-on.net/api/v1",
			},
		],
	},
	[`${FULLSTACK}/scripts/compile/compiler.ts`]: {
		why: "The API's code is in server/lib.",
		edits: [
			{ from: "src/utils/constants", to: "server/lib/utils/constants" },
			{ from: "leios-api, nowip-api", to: "leios-hub" },
		],
	},
	[`${FULLSTACK}/scripts/entrypoint.ts`]: {
		why: "The binary starts the built Nitro server.",
		edits: [
			{
				from: "imports the real startup\n * in `src/index.ts`. See",
				to: "starts the built Nitro server\n * (`.output/server/index.mjs` — run `bun run build` first). See",
			},
			{ from: '"../src/index"', to: '"../.output/server/index.mjs"' },
		],
	},
	[`${FULLSTACK}/tests/helpers/preload.ts`]: {
		why: "The full-stack tests call the API in process; Nitro owns the port.",
		edits: [
			{ from: /^/, to: '/// <reference types="bun-types" />\n\n' },
			{ from: '\t\tAPPPREFIX_API_HOST: "::",\n\t\tAPPPREFIX_API_PORT: 12500,\n', to: "" },
			{ from: '"http://localhost:12510"', to: '"http://localhost:12520"' },
			{ from: '\tawait API.start(12500, "::");', to: '\t// await API.start(12521, "::");' },
		],
	},
	[`${FULLSTACK}/tests/security-rules.test.ts`]: {
		why: "Only the standalone service starts a server of its own.",
		edits: [{ from: /\ndescribe\("The API server"[\s\S]*$/, to: "" }],
	},
	[`${CLI}/scripts/compile/compiler.ts`]: {
		why: "A CLI has no migrations to embed and no API.",
		edits: [
			{ from: "leios-api, nowip-api", to: "leios-cli" },
			{ from: /\n\t\tthis\.command\.addArg\("--asset[\s\S]*zod-to-json-schema"\);\n/, to: "" },
		],
	},
};

/** Copies that are a different implementation, keyed by the copy's path. */
const REPLACED: Record<string, string> = {
	[`${FULLSTACK}/app/composables/updateAPIClient.ts`]:
		"The full-stack app calls the API on its own origin. shared/frontend keeps both versions.",
	[`${FULLSTACK}/scripts/api-client-generate.ts`]:
		"The full-stack app holds the API, so it needs no running backend.",
};

/** Originals that have no copy. */
const NOT_COPIED: Record<string, string> = {
	[`${BACKEND}/src/index.ts`]:
		"The standalone server's entry point; Nitro starts the full-stack API.",
};

/** Files and folders (ending in "/") in shared/ that no template uses. */
const SHARED_ONLY: Record<string, string> = {
	"shared/backend/src/utils/runtime.ts": "Optional: Bun and Cloudflare dual-target apps.",
	"shared/frontend/app/components/chart/": "Optional dashboard charts.",
	"shared/frontend/pwa/": "Optional PWA recipe.",
};

/** A file and its copy, both relative to the repository root. */
interface Pair {
	original: string;
	copy: string;
	/** Rewrites the original before comparing, for differences every file of a folder shares. */
	rewrite?: (text: string) => string;
}

/** The files under a folder of the repository, relative to that folder, with forward slashes. */
function filesIn(dir: string): string[] {
	if (!existsSync(join(ROOT, dir))) return [];
	return Array.from(new Bun.Glob("**/*").scanSync({ cwd: join(ROOT, dir), dot: true }))
		.map((path) => path.replaceAll("\\", "/"))
		.sort();
}

function exists(path: string) {
	return existsSync(join(ROOT, path));
}

function read(path: string) {
	return readFileSync(join(ROOT, path), "utf8").replaceAll("\r", "");
}

function isSharedOnly(path: string) {
	return Object.keys(SHARED_ONLY).some((entry) =>
		entry.endsWith("/") ? path.startsWith(entry) : path === entry,
	);
}

function firstDifference(expected: string, actual: string) {
	const expectedLines = expected.split("\n");
	const actualLines = actual.split("\n");
	let line = 0;
	while (line < expectedLines.length && expectedLines[line] === actualLines[line]) line++;
	const show = (text: string | undefined) =>
		text === undefined ? "(end of file)" : JSON.stringify(text.slice(0, 120));
	return `line ${line + 1}: expected ${show(expectedLines[line])}, found ${show(actualLines[line])}`;
}

/** Returns what is wrong with a copy, or null when it matches its original. */
function compare({ original, copy, rewrite }: Pair): string | null {
	if (!exists(copy)) return `${copy} is missing (the copy of ${original})`;
	if (REPLACED[copy] !== undefined) return null;

	let expected = rewrite ? rewrite(read(original)) : read(original);
	for (const edit of INTENDED_DIFFERENCES[copy]?.edits ?? []) {
		if (typeof edit.from === "string" ? !expected.includes(edit.from) : !edit.from.test(expected)) {
			return `${copy}: the intended difference ${String(edit.from)} no longer applies to ${original}`;
		}
		expected =
			typeof edit.from === "string"
				? expected.replaceAll(edit.from, () => edit.to)
				: expected.replace(edit.from, () => edit.to);
	}

	const actual = read(copy);
	return actual === expected
		? null
		: `${copy} differs from ${original} at ${firstDifference(expected, actual)}`;
}

function problemsOf(pairs: Pair[]) {
	return pairs.map(compare).filter((problem) => problem !== null);
}

/** Pairs every file under `originalDir` with the file at the same path under `copyDir`. */
function sameLayout(
	originalDir: string,
	copyDir: string,
	rewrite?: (text: string) => string,
): Pair[] {
	return filesIn(originalDir)
		.filter((path) => NOT_COPIED[`${originalDir}/${path}`] === undefined)
		.map((path) => ({
			original: `${originalDir}/${path}`,
			copy: `${copyDir}/${path}`,
			rewrite,
		}));
}

/** Files under `dir` whose original isn't at the same path under any of `originalDirs`. */
function withoutOriginal(dir: string, originalDirs: string[]) {
	return filesIn(dir)
		.filter((path) => !originalDirs.some((original) => exists(`${original}/${path}`)))
		.map((path) => `${dir}/${path} has no original in ${originalDirs.join(" or ")}`);
}

/** Pairs each file in a shared/ folder with its original in a template. */
function sharedCopies(sharedDir: string, originalOf: (path: string) => string): Pair[] {
	return filesIn(sharedDir)
		.filter((path) => !isSharedOnly(`${sharedDir}/${path}`))
		.map((path) => ({ original: originalOf(path), copy: `${sharedDir}/${path}` }));
}

function sharedWithoutOriginal(pairs: Pair[]) {
	return pairs
		.filter((pair) => !exists(pair.original))
		.map((pair) => `${pair.copy} has no original (${pair.original})`);
}

const testImports = (text: string) => text.replaceAll("../src/", "../server/lib/");

describe("The full-stack template", () => {
	test("carries the backend service's API", () => {
		const pairs = sameLayout(`${BACKEND}/src`, `${FULLSTACK}/server/lib`);
		expect([
			...problemsOf(pairs),
			...withoutOriginal(`${FULLSTACK}/server/lib`, [`${BACKEND}/src`]),
		]).toEqual([]);
	});

	test("carries the backend service's tests, with its own import paths", () => {
		const pairs = sameLayout(`${BACKEND}/tests`, `${FULLSTACK}/tests`, testImports);
		expect(problemsOf(pairs)).toEqual([]);
	});

	test("carries the Nuxt app's frontend", () => {
		const pairs = sameLayout(`${FRONTEND}/app`, `${FULLSTACK}/app`);
		expect([
			...problemsOf(pairs),
			...withoutOriginal(`${FULLSTACK}/app`, [`${FRONTEND}/app`]),
		]).toEqual([]);
	});

	test("carries the Nuxt app's tests", () => {
		const pairs = sameLayout(`${FRONTEND}/tests`, `${FULLSTACK}/tests`);
		expect(problemsOf(pairs)).toEqual([]);
	});

	test("has no tests of its own", () => {
		expect(withoutOriginal(`${FULLSTACK}/tests`, [`${BACKEND}/tests`, `${FRONTEND}/tests`])).toEqual(
			[],
		);
	});

	test("carries the scripts of both", () => {
		const originals = [`${BACKEND}/scripts`, `${FRONTEND}/scripts`];
		const pairs = originals.flatMap((dir) => sameLayout(dir, `${FULLSTACK}/scripts`));
		expect([...problemsOf(pairs), ...withoutOriginal(`${FULLSTACK}/scripts`, originals)]).toEqual([]);
	});
});

test("The CLI tool carries the backend service's compile script", () => {
	const pairs = sameLayout(`${BACKEND}/scripts/compile`, `${CLI}/scripts/compile`);
	expect([
		...problemsOf(pairs),
		...withoutOriginal(`${CLI}/scripts/compile`, [`${BACKEND}/scripts/compile`]),
	]).toEqual([]);
});

describe("shared/", () => {
	test("backend/ matches the backend service", () => {
		const pairs = sharedCopies("shared/backend", (path) => `${BACKEND}/${path}`);
		expect([...sharedWithoutOriginal(pairs), ...problemsOf(pairs)]).toEqual([]);
	});

	test("frontend/ matches the Nuxt app, and its .fullstack files the full-stack template", () => {
		const pairs = sharedCopies("shared/frontend", (path) =>
			path.includes(".fullstack.")
				? `${FULLSTACK}/${path.replace(".fullstack.", ".")}`
				: `${FRONTEND}/${path}`,
		);
		expect([...sharedWithoutOriginal(pairs), ...problemsOf(pairs)]).toEqual([]);
	});

	test("cli/ matches the CLI tool", () => {
		const pairs = sharedCopies("shared/cli", (path) => `${CLI}/${path}`);
		expect([...sharedWithoutOriginal(pairs), ...problemsOf(pairs)]).toEqual([]);
	});

	test("tsconfig/ matches the templates", () => {
		const pairs: Pair[] = [
			...[BACKEND, CLI].flatMap((template) =>
				["tsconfig.base.json", "tsconfig.typecheck.json"].map((file) => ({
					original: `${template}/tsconfig/${file}`,
					copy: `shared/tsconfig/${file}`,
				})),
			),
			{
				original: `${FRONTEND}/tsconfig/tsconfig.typecheck.json`,
				copy: "shared/tsconfig/tsconfig.typecheck.nuxt.json",
			},
		];
		expect([
			...problemsOf(pairs),
			...filesIn("shared/tsconfig")
				.filter((file) => !pairs.some((pair) => pair.copy === `shared/tsconfig/${file}`))
				.map((file) => `shared/tsconfig/${file} has no original`),
		]).toEqual([]);
	});
});

test("every allowed difference names a file that exists", () => {
	const entries = [
		...Object.keys(INTENDED_DIFFERENCES),
		...Object.keys(REPLACED),
		...Object.keys(NOT_COPIED),
		...Object.keys(SHARED_ONLY),
	];
	expect(entries.filter((path) => !exists(path))).toEqual([]);
});
