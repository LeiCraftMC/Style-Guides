<script setup lang="ts">
/**
 * FormAltcha — the ALTCHA bot check on the sign-up form (docs/10 › Registration). The widget is a
 * web component that loads in the browser only. It takes its challenge from the API
 * (`GET /auth/signup/altcha`) and starts working when the surrounding form gets focus, so the work
 * runs while the form is filled in. `solve()` returns the answer for the request body and waits
 * for the work if needed. An answer works once: call `renew()` after a request that used it
 * failed. `nuxt.config.ts` declares `altcha-widget` a custom element.
 */
import type { AltchaWidgetElement } from "altcha";

const widget = useTemplateRef<AltchaWidgetElement>("widget");
const answer = ref<string | null>(null);

async function loadChallenge() {
	const res = await useAPI((api) => api.getAuthSignupAltcha({}), true);
	if (!res.success || !widget.value) return;
	await widget.value.configure({ challenge: res.data });
	widget.value.reset();
}

function onStateChange(event: Event) {
	const { state, payload } = (event as CustomEvent<{ state: string; payload?: string }>).detail;
	if (state === "verified") {
		answer.value = payload ?? null;
	} else if (state === "expired") {
		answer.value = null;
		void loadChallenge();
	}
}

/** The answer for the request body, or `null` if the check couldn't be done. */
async function solve(): Promise<string | null> {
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
		class="[--altcha-color-primary:var(--ui-primary)]"
		@load="loadChallenge"
		@statechange="onStateChange"
	/>
</template>
