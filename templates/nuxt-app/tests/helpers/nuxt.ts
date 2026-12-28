/**
 * Runs the app's own composables without Nuxt, the way the browser runs them: what Nuxt
 * auto-imports becomes a global while the test file runs, and what it replaces when it builds the
 * app is replaced here.
 */
import { afterAll, beforeAll } from "bun:test";
import { readFileSync } from "node:fs";

Bun.plugin({
	name: "nuxt-client-build",
	setup(build) {
		build.onLoad({ filter: /[\\/]app[\\/]composables[\\/]\w+\.ts$/ }, ({ path }) => ({
			loader: "ts",
			contents: readFileSync(path, "utf8")
				.replaceAll("import.meta.client", "true")
				.replaceAll("import.meta.server", "false"),
		}));
	},
});

/** Gives the composables `globals` for the tests of this file, and takes them away again. */
export function provideGlobals(globals: Record<string, unknown>) {
	const scope = globalThis as Record<string, unknown>;
	const before = new Map<string, unknown>();
	beforeAll(() => {
		for (const [name, value] of Object.entries(globals)) {
			if (name in scope) before.set(name, scope[name]);
			scope[name] = value;
		}
	});
	afterAll(() => {
		for (const name of Object.keys(globals)) {
			if (before.has(name)) scope[name] = before.get(name);
			else delete scope[name];
		}
	});
}

/**
 * `app/<path>.ts`. Untyped: the tests' type check doesn't know Nuxt's auto-imports, so it must not
 * follow this import.
 */
export async function importFromApp(path: string): Promise<Record<string, any>> {
	return await import(`../../app/${path}.ts`);
}

/** The composable `name` from the file of the same name. */
export async function importComposable(name: string): Promise<(...args: any[]) => any> {
	return (await importFromApp(`composables/${name}`))[name];
}
