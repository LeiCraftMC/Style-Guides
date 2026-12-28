<script setup lang="ts">
/**
 * Confirm an email address: `/confirm/email#token=…` from the email sent for a new address or to
 * verify the current one (docs/10 › Links with a token). The token is enough, so it works signed
 * in or not, on any device. It confirms on a click, not on load, so a mail scanner that opens the
 * link doesn't use it up.
 */
import { useUserInfoStore } from "~/composables/stores/useUserStore";

definePageMeta({
	layout: "auth",
});

useSeoMeta({
	title: "Confirm Email | ProjectName",
	description: "Confirm your email address",
});

// Read once the page is mounted: the server never sees the fragment.
const { token, ready } = useLinkToken();

const toast = useToast();
const userStore = useUserInfoStore();
const signedIn = Boolean(useAppCookies().sessionToken.get().value);

// What the API refused, if it did.
const refusal = ref<string | null>(null);
const problem = computed(() =>
	// Reloaded, say: the token leaves the address once it is read.
	ready.value && !token.value ? "This page needs the link from your email." : refusal.value,
);
const confirmed = ref(false);
const loading = ref(false);

async function confirm() {
	const linkToken = token.value;
	if (!linkToken || loading.value) return;
	loading.value = true;
	const res = await useAPI((api) => api.postAuthEmailConfirm({ body: { token: linkToken } }), true);
	loading.value = false;

	if (!res.success) {
		// Anything but a refusal says nothing about the link: the button stays for another try.
		if (isLinkRefusal(res.code as number)) refusal.value = res.message;
		else toast.add({ title: "Could not confirm", description: res.message, color: "error" });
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

		<!-- Until the link is read in the browser: the server can't know the token. -->
		<div v-if="!ready" class="flex flex-col items-center gap-3 py-2 text-slate-300">
			<UIcon name="i-lucide-loader-circle" class="size-8 animate-spin" />
			<p>Opening your link…</p>
		</div>

		<template v-else-if="problem">
			<UAlert
				color="error"
				variant="soft"
				icon="i-lucide-alert-circle"
				:title="token ? 'This link can\'t be used' : 'Open the link again'"
				:description="problem"
			/>
			<p class="text-center text-sm text-slate-400">
				{{ token ? "You can" : "If it doesn't work anymore, you can" }} ask for a new link in your
				account settings.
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
