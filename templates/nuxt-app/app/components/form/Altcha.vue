<script setup lang="ts">
/**
 * FormAltcha — the ALTCHA bot check on the sign-up form (docs/10 › Registration). The widget is a
 * web component that loads in the browser only. It takes its challenge from the API
 * (`GET /auth/signup/altcha`) and starts working when the surrounding form gets focus, so the work
 * runs while the form is filled in. `solve()` returns the answer for the request body and waits
 * for the work if needed. An answer works once: call `renew()` after a request that used it
 * failed. `nuxt.config.ts` declares `altcha-widget` a custom element.
 *
 * The form around it needs `novalidate` (its schema validates it): the widget's checkbox is a
 * required field, so the browser would swallow a submit while the work still runs.
 */
import { until } from "@vueuse/core";
import type { AltchaWidgetElement } from "altcha";

const widget = useTemplateRef<AltchaWidgetElement>("widget");
// From the widget's `statechange` events; the answer comes with "verified".
const state = ref("unverified");
const answer = ref<string | null>(null);

async function loadChallenge() {
	const res = await useAPI((api) => api.getAuthSignupAltcha({}), true);
	if (!res.success || !widget.value) return;
	await widget.value.configure({ challenge: res.data });
	widget.value.reset();
}

function onStateChange(event: Event) {
	const { detail } = event as CustomEvent<{ state: string; payload?: string }>;
	answer.value = detail.state === "verified" ? (detail.payload ?? null) : null;
	state.value = detail.state;
	if (detail.state === "expired") void loadChallenge();
}

/** The answer for the request body, or `null` if the check couldn't be done. */
async function solve(): Promise<string | null> {
	// The focus started the work already: `verify()` would stop it, show an error and start over.
	if (state.value === "verifying") await until(state).not.toBe("verifying");
	if (answer.value) return answer.value;
	try {
		return (await widget.value?.verify())?.payload ?? null;
	} catch {
		return null;
	}
}

/** A new challenge, after a request used the current answer. */
async function renew() {
	answer.value = null;
	await loadChallenge();
}

onMounted(() => {
	// Defines <altcha-widget>: the element below upgrades and fires `load`.
	void import("altcha");
});

defineExpose({ solve, renew });
</script>

<template>
	<altcha-widget
		ref="widget"
		auto="onfocus"
		class="block [--altcha-border-color:var(--ui-border-accented)] [--altcha-color-base:transparent] [--altcha-color-primary:var(--ui-primary)] [--altcha-max-width:100%]"
		@load="loadChallenge"
		@statechange="onStateChange"
	/>
</template>
