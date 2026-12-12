/**
 * Says when a new version of the app is ready (docs/06 › Progressive web app). The new service
 * worker waits until the user reloads (`registerType: "prompt"`), so nothing they type is lost.
 */
export default defineNuxtPlugin((nuxtApp) => {
	// After every plugin: the PWA module's own plugin, which provides `usePWA()`, runs last.
	nuxtApp.hook("app:mounted", () => {
		// Undefined where the module doesn't run its plugin (in development, see `devOptions`).
		const pwa = usePWA();
		if (!pwa) return;
		const toast = useToast();

		watch(
			() => pwa.needRefresh,
			(needRefresh) => {
				if (!needRefresh) return;
				toast.add({
					id: "pwa-update",
					title: "A new version is available",
					description: "Reload to use it.",
					icon: "i-lucide-refresh-cw",
					color: "info",
					// Stays until the user decides.
					duration: 0,
					actions: [{ label: "Reload", onClick: () => pwa.updateServiceWorker(true) }],
					"onUpdate:open": (open) => {
						// Dismissed: ask again with the next version.
						if (!open) void pwa.cancelPrompt();
					},
				});
			},
			{ immediate: true },
		);
	});
});
