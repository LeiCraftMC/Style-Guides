<script setup lang="ts">
/**
 * Where a provider sends the browser back (docs/10 › Sign-in with a provider): register
 * <APP_URL>/oidc/callback/<provider> at the provider as the callback URL. Finishes the sign-in or
 * the link this tab started (`useOIDC`) with the query the provider added. Outside `/auth`: a link
 * comes back signed in.
 */
import { useUserInfoStore } from "~/composables/stores/useUserStore";
import type { LoginSession, PendingSignIn } from "~/utils/types";

definePageMeta({
	layout: "auth",
});

useSeoMeta({
	title: "Signing in | ProjectName",
	description: "Finishing the sign-in with your provider",
});

const route = useRoute();
const toast = useToast();
const oidc = useOIDC();
const { finish } = useSignIn();
const userStore = useUserInfoStore();

const provider = String(route.params.provider);
const purpose = ref<"sign-in" | "link">("sign-in");
const error = ref<string | null>(null);
// The account asks for its own second factor after the provider's sign-in.
const pending = ref<PendingSignIn | null>(null);
const options = { remember: false, redirect: "/dashboard" };

onMounted(async () => {
	const query = window.location.search;
	// The code in the query works once: a reload mustn't send it again.
	window.history.replaceState(window.history.state, "", window.location.pathname);

	const flow = oidc.takeFlow(provider);
	if (!flow) {
		error.value = "This sign-in has expired or was started in another tab. Start again.";
		return;
	}
	purpose.value = flow.purpose;
	Object.assign(options, { remember: flow.remember, redirect: flow.redirect });
	const body = { query, binding: flow.binding };

	if (flow.purpose === "link") {
		const res = await useAPI((api) =>
			api.postAccountOidcByProviderCallback({ path: { provider }, body }),
		);
		if (!res.success) {
			error.value = res.message;
			return;
		}
		// A provider that keeps the profile changed it.
		await userStore.refresh();
		toast.add({
			title: "Provider linked",
			description: `You can now sign in with ${res.data.name}.`,
			icon: "i-lucide-check",
			color: "success",
		});
		await navigateTo(flow.redirect);
		return;
	}

	// Signed in meanwhile, e.g. in another tab: nothing left to do.
	if (userStore.isValid(await userStore.use())) {
		await navigateTo(flow.redirect);
		return;
	}

	const res = await useAPI(
		(api) => api.postAuthOidcByProviderCallback({ path: { provider }, body }),
		true,
	);
	if (!res.success) {
		error.value = res.message;
		return;
	}
	if (res.code === 202) {
		pending.value = res.data.second_factor;
		return;
	}
	await finish(res.data, options);
});

async function onSecondFactor(session: LoginSession, usedRecoveryCode: boolean) {
	await finish(session, { ...options, usedRecoveryCode });
}
</script>

<template>
	<AuthSecondFactorStep
		v-if="pending"
		:pending="pending"
		restart-label="Back to the login"
		@done="onSecondFactor"
		@restart="navigateTo('/auth/login')"
	/>

	<div v-else-if="error" class="flex flex-col items-center gap-4 py-6 text-center">
		<UIcon name="i-lucide-alert-circle" class="size-10 text-red-400" />
		<div>
			<h1 class="text-xl font-semibold text-white">
				{{ purpose === "link" ? "Linking didn't work" : "Signing in didn't work" }}
			</h1>
			<p class="mt-2 text-sm text-slate-400">{{ error }}</p>
		</div>
		<UButton
			:label="purpose === 'link' ? 'Back to security settings' : 'Back to the login'"
			:to="purpose === 'link' ? '/dashboard/settings/security' : '/auth/login'"
			color="neutral"
			variant="soft"
		/>
	</div>

	<div v-else class="flex flex-col items-center gap-3 py-6 text-slate-300">
		<UIcon name="i-lucide-loader-circle" class="size-8 animate-spin" />
		<p>{{ purpose === "link" ? "Linking your account…" : "Signing you in…" }}</p>
	</div>
</template>
