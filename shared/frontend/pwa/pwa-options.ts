/**
 * The PWA settings for `@vite-pwa/nuxt` (docs/06 › Progressive web app): an installable app that
 * stays online-only. In nuxt.config.ts: `modules: [..., "@vite-pwa/nuxt"]` and `pwa: pwaOptions`.
 * Not named `pwa.config.ts`: the module would load that file instead, without its Nuxt defaults.
 */
import type { ModuleOptions } from "@vite-pwa/nuxt";

// The app's background (`.main-bg-color`, docs/15): the splash screen and the window's title bar.
const BACKGROUND = "#020617";

export const pwaOptions: ModuleOptions = {
	// A new version waits until the user reloads (`plugins/pwa-update.client.ts`). Reloading every
	// open tab by itself would lose what someone was typing.
	registerType: "prompt",

	manifest: {
		// Keeps the installed app the same app when `start_url` changes.
		id: "/",
		name: "ProjectName",
		short_name: "ProjectName",
		description: "ProjectName",
		lang: "en",
		// The page the installed app opens; it sends a signed-out user to the login.
		start_url: "/dashboard",
		scope: "/",
		display: "standalone",
		background_color: BACKGROUND,
		theme_color: BACKGROUND,
		icons: [
			{ src: "/static/pwa/icon-192.png", sizes: "192x192", type: "image/png" },
			{ src: "/static/pwa/icon-512.png", sizes: "512x512", type: "image/png" },
			// The mark inside the middle 80%: the system crops this one to its own shape.
			{
				src: "/static/pwa/icon-512-maskable.png",
				sizes: "512x512",
				type: "image/png",
				purpose: "maskable",
			},
		],
	},

	workbox: {
		// Online-only: every page comes from the server. The module's default serves `/` for every
		// page while offline, which isn't an app shell in a server-rendered app, and stops the service
		// worker from installing where `/` isn't precached.
		navigateFallback: null,
		// The build's scripts, styles and fonts. Never pages (they hold signed-in data) or the API.
		globPatterns: ["**/*.{js,css,woff2}"],
	},

	client: {
		// Keep the browser's install prompt for `<PwaInstall />`; "Not now" is remembered here.
		installPrompt: "pwa-install-dismissed",
		// Look for a new version every hour, for tabs that stay open for days.
		periodicSyncForUpdates: 60 * 60,
	},
};
