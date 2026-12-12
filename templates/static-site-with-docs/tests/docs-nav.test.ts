/// <reference types="bun-types/test.d.ts" />
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { docsPagesFlat } from "../app/data/docs";

const contentDir = join(import.meta.dir, "..", "content");

/** `/docs/guides/getting-started` ↔ `docs/guides/getting-started.md`; `/docs` ↔ `docs/index.md`. */
function routeToContentFile(route: string): string {
	return route === "/docs" ? "docs/index.md" : `${route.slice(1)}.md`;
}

async function contentFiles(): Promise<string[]> {
	const files: string[] = [];
	for await (const file of new Bun.Glob("docs/**/*.md").scan({ cwd: contentDir })) {
		files.push(file.replaceAll("\\", "/"));
	}
	return files;
}

// The sidebar and prev/next come from app/data/docs.ts, the pages from content/: a page missing
// from one of them is a 404 in the sidebar, or a page nobody can find.
describe("docs navigation", () => {
	test("every page in app/data/docs.ts has a Markdown file", async () => {
		const files = await contentFiles();
		const missing = docsPagesFlat
			.map((page) => routeToContentFile(page.to))
			.filter((file) => !files.includes(file));
		expect(missing).toEqual([]);
	});

	test("every Markdown file is in app/data/docs.ts", async () => {
		const listed = docsPagesFlat.map((page) => routeToContentFile(page.to));
		const unlisted = (await contentFiles()).filter((file) => !listed.includes(file));
		expect(unlisted).toEqual([]);
	});

	test("page paths are unique", () => {
		const paths = docsPagesFlat.map((page) => page.to);
		expect(new Set(paths).size).toBe(paths.length);
	});
});
