<script setup lang="ts">
/**
 * PwaInstall — offers to install the app (docs/06 › Progressive web app). Chrome, Edge and other
 * Chromium browsers announce that they can install it, and the PWA module keeps that announcement
 * (`client.installPrompt`): "Install" opens the browser's dialog, "Not now" hides the offer for
 * good. Safari on iPhone and iPad has no such dialog, so it explains the steps instead. Shows
 * nothing once the app runs installed. Place it where it fits, e.g. on the dashboard.
 */
const pwa = usePWA();

// Safari on iPhone and iPad (iPadOS calls itself a Mac; touch tells them apart). Browser-only.
const iosSafari = ref(false);
// The iPhone hint, closed for this visit.
const iosClosed = ref(false);

onMounted(() => {
	const ua = navigator.userAgent;
	const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
	iosSafari.value = ios && /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS/.test(ua);
});

// No `pwa` where the module doesn't run (in development); it can't be installed there.
const offerInstall = computed(() => pwa?.isPWAInstalled === false && pwa.showInstallPrompt);
const offerIosHint = computed(
	() => pwa?.isPWAInstalled === false && iosSafari.value && !iosClosed.value,
);
</script>

<template>
	<UAlert
		v-if="offerInstall"
		icon="i-lucide-monitor-down"
		color="neutral"
		variant="subtle"
		title="Install the app"
		description="Open it from your home screen or desktop, in a window of its own."
		:actions="[
			{ label: 'Install', color: 'primary', onClick: () => pwa?.install() },
			{ label: 'Not now', color: 'neutral', variant: 'ghost', onClick: () => pwa?.cancelInstall() },
		]"
	/>
	<UAlert
		v-else-if="offerIosHint"
		icon="i-lucide-smartphone"
		color="neutral"
		variant="subtle"
		title="Install the app"
		description="Tap the Share button, then “Add to Home Screen”."
		close
		@update:open="iosClosed = !$event"
	/>
</template>
