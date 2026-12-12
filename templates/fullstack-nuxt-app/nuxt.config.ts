// https://nuxt.com/docs/api/configuration/nuxt-config
/**
 * Security headers for every response Nitro sends (docs/14 › Security headers). HSTS comes from the
 * reverse proxy, and a page Content-Security-Policy is opt-in. `SAMEORIGIN`, not `DENY`: Nuxt
 * DevTools shows its panel in a same-origin frame.
 */
const SECURITY_HEADERS = {
	"X-Content-Type-Options": "nosniff",
	"X-Frame-Options": "SAMEORIGIN",
	"Referrer-Policy": "strict-origin-when-cross-origin",
	"Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
	"Cross-Origin-Opener-Policy": "same-origin-allow-popups",
};

export default defineNuxtConfig({
	compatibilityDate: "2026-09-01",
	devtools: { enabled: true },
	modules: ["@nuxt/ui"],

	colorMode: {
		preference: "dark",
		fallback: "dark",
		classSuffix: "",
	},

	ssr: true,

	css: ["~/assets/css/main.css"],

	vue: {
		compilerOptions: {
			// The ALTCHA bot check is a web component (components/form/Altcha.vue).
			isCustomElement: (tag) => tag === "altcha-widget",
		},
	},

	icon: {
		// Load icons only from this app's own endpoint (/api/_nuxt_icon), never from api.iconify.design.
		fallbackToApi: false,
	},

	nitro: {
		// Write .gz/.br next to each compressible public file (≥ 1 KB) at build time; Nitro serves
		// those instead of the original.
		compressPublicAssets: true,

		rollupConfig: {
			external: ["bun:sqlite"],

			output: {
				banner: (function () {
					const mappings = {
						APPPREFIX_APP_URL: "APP_URL",
					};

					const bannerCode = `
						(function () {
							const mappings = ${JSON.stringify(mappings)};
							const env = globalThis.process?.env ?? {};
							for (const [envName, runtimeName] of Object.entries(mappings)) {
								if (!env['NUXT_PUBLIC_' + runtimeName] && env[envName]) {
									env['NUXT_PUBLIC_' + runtimeName] = env[envName];
								}
							}
						})();
					`;

					return bannerCode.replace(/^\s+|\s+$/g, "").replace(/\n\s*/g, " ");
				})(),
			},
		},

		esbuild: {
			options: {
				target: "esnext",
			},
		},
	},

	runtimeConfig: {
		public: {
			//@ts-ignore
			appUrl: process.env.APPPREFIX_APP_URL || "http://localhost:12520",
		},
	},

	routeRules: {
		"/dashboard/**": { ssr: false },
		"/auth/**": { ssr: false },
		"/**": { ssr: true, headers: SECURITY_HEADERS },
	},

	telemetry: false,
});
