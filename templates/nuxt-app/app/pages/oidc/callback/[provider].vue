<script setup lang="ts">
/**
 * Where a provider sends the browser back (docs/10 › Sign-in with a provider): register
 * <APP_URL>/oidc/callback/<provider> at the provider as the callback URL. Finishes the sign-in or
 * the link this tab started (`useOIDC`) with the query the provider added. Outside `/auth`: a link
 * comes back signed in.
 */
import { useUserInfoStore } from "~/composables/stores/useUserStore";
import type { PendingSignIn } from "~/utils/featureTypes";
import type { LoginSession } from "~/utils/types";

definePageMeta({
	layout: "auth",
});

useSeoMeta({
	title: "Signing in | ProjectName",
	description: "Finishing the sign-in with your provider",
});

const route = useRoute();
const router = useRouter();
const toast = useToast();
const oidc = useOIDC();
const { finish, signOut } = useSignIn();
const userStore = useUserInfoStore();

const provider = String(route.params.provider);
const purpose = ref<"sign-in" | "link">("sign-in");
const error = ref<string | null>(null);
// The account asks for its own second factor after the provider's sign-in.
const pending = ref<PendingSignIn | null>(null);
const options = { remember: false, redirect: "/dashboard" };

onMounted(async () => {
	// The provider's answer as it came; the API checks it.
	const query = window.location.search;
	// Its code works once and must not end up in another address: not in this history entry (a
	// reload would send it again) and not in a login link's `?url=`. Through the router, which would
	// otherwise write the old address back at its next navigation; the API calls below don't
	// redirect on a 401 either.
	await router.replace({ path: route.path, query: {}, hash: "" });

	const flow = oidc.takeFlow(provider);
	if (!flow) {
		// Signed in, only a link can have been on its way.
		if (userStore.isValid(await userStore.use())) purpose.value = "link";
		error.value = "This has expired or was started in another tab. Start again.";
		return;
	}
	purpose.value = flow.purpose;
	Object.assign(options, { remember: flow.remember, redirect: flow.redirect });
	const body = { query, binding: flow.binding };

	if (flow.purpose === "link") {
		const res = await useAPI(
			(api) => api.postAccountOidcByProviderCallback({ path: { provider }, body }),
			true,
		);
		if ((res.code as number) === 401) {
			// The session ended while the browser was at the provider: sign in, then link again.
			await signOut({ callApi: false });
			toast.add({
				title: "Your session ended",
				description: "Sign in again, then link the provider once more.",
				icon: "i-lucide-log-in",
				color: "warning",
			});
			await navigateTo({ path: "/auth/login", query: { url: flow.redirect } }, { replace: true });
			return;
		}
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
		// Instead of this page: it has nothing left to do when the visitor goes back to it.
		await navigateTo(flow.redirect, { replace: true });
		return;
	}

	// Signed in meanwhile, e.g. in another tab: nothing left to do.
	if (userStore.isValid(await userStore.use())) {
		await navigateTo(flow.redirect, { replace: true });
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
