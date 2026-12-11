<script setup lang="ts">
/**
 * Confirm an email address: `/confirm/email?token=…` from the email sent for a new address or to
 * verify the current one. The token is enough, so it works signed in or not, on any device. It
 * confirms on a click, not on load, so a mail scanner that opens the link doesn't use it up.
 */
import { useUserInfoStore } from "~/composables/stores/useUserStore";

definePageMeta({
	layout: "auth",
});

useSeoMeta({
	title: "Confirm Email | ProjectName",
	description: "Confirm your email address",
});

const route = useRoute();
const token = typeof route.query.token === "string" ? route.query.token : "";

const userStore = useUserInfoStore();
const signedIn = Boolean(useAppCookies().sessionToken.get().value);

const problem = ref<string | null>(token ? null : "This link has no confirmation in it.");
const confirmed = ref(false);
const loading = ref(false);

async function confirm() {
	if (loading.value) return;
	loading.value = true;
	const res = await useAPI((api) => api.postAuthEmailConfirm({ body: { token } }), true);
	loading.value = false;

	if (!res.success) {
		problem.value = res.message;
		return;
	}

	confirmed.value = true;
	// The account's address, or whether it is verified, changed.
	if (signedIn) await userStore.refresh();
}
</script>

<template>
	<div class="w-full max-w-md space-y-6">
		<div class="text-center">
			<UIcon name="i-lucide-mail-check" class="size-10 text-primary-400" />
			<h1 class="mt-2 text-2xl font-semibold text-white">Confirm your email address</h1>
		</div>

		<template v-if="problem">
			<UAlert
				color="error"
				variant="soft"
				icon="i-lucide-alert-circle"
				title="This link can't be used"
				:description="problem"
			/>
			<p class="text-center text-sm text-slate-400">
				You can ask for a new link in your account settings.
			</p>
		</template>

		<p v-else-if="confirmed" class="text-center text-slate-300">Your email address is confirmed.</p>

		<template v-else>
			<p class="text-center text-slate-300">Confirm this email address for your account.</p>
			<UButton label="Confirm" color="primary" block :loading="loading" @click="confirm" />
		</template>

		<UButton
			v-if="problem || confirmed"
			:label="signedIn ? 'Go to your settings' : 'Sign in'"
			:to="signedIn ? '/dashboard/settings' : '/auth/login'"
			color="neutral"
			variant="soft"
			block
		/>
	</div>
</template>
