<script setup lang="ts">
/**
 * Confirm a sign-up: `/confirm/signup?token=…` from the confirmation email. It confirms on a click,
 * not on load, so a mail scanner that opens the link doesn't use it up. With registration "open"
 * this creates the account and signs in; with "approval" an administrator decides next. A
 * signed-in visitor is told to sign out first, as on the invitation page.
 */
import { useOnboardingStore } from "~/composables/stores/useOnboardingStore";
import { useUserInfoStore } from "~/composables/stores/useUserStore";

definePageMeta({
	layout: "auth",
});

useSeoMeta({
	title: "Confirm Sign-up | ProjectName",
	description: "Confirm your email address",
});

const route = useRoute();
const toast = useToast();
const token = typeof route.query.token === "string" ? route.query.token : "";

const userStore = useUserInfoStore();
const sessionToken = useAppCookies().sessionToken.get();
// On a public page the route guard has already loaded the user of a session.
const user = sessionToken.value ? await userStore.use() : null;
const signedInAs = computed(() => (user && userStore.isValid(user) ? user.value.username : null));

const problem = ref<string | null>(token ? null : "This link has no confirmation in it.");
const awaitingApproval = ref(false);
const loading = ref(false);

async function confirm() {
	if (loading.value) return;
	loading.value = true;
	const res = await useAPI((api) => api.postAuthSignupConfirm({ body: { token } }), true);
	loading.value = false;

	if (!res.success) {
		problem.value = res.message;
		return;
	}

	const session = res.data.session;
	if (!session) {
		awaitingApproval.value = true;
		return;
	}

	updateAPIClient(session.token);
	await useAppCookies().sessionToken.set(session.token);
	await userStore.refresh();
	await useOnboardingStore().clear();

	toast.add({ title: "Welcome!", description: "Your account is ready.", color: "success" });
	await navigateTo("/dashboard");
}

async function signOut() {
	await useAPI((api) => api.postAuthLogout({}), true);
	await userStore.clear();
	useAppCookies().sessionToken.set(null);
}
</script>

<template>
	<div class="w-full max-w-md space-y-6">
		<div class="text-center">
			<UIcon name="i-lucide-mail-check" class="size-10 text-primary-400" />
			<h1 class="mt-2 text-2xl font-semibold text-white">Confirm your sign-up</h1>
		</div>

		<template v-if="problem">
			<UAlert
				color="error"
				variant="soft"
				icon="i-lucide-alert-circle"
				title="This link can't be used"
				:description="problem"
			/>
			<div class="flex justify-center gap-4 text-sm">
				<NuxtLink to="/auth/signup" class="text-primary hover:underline">Sign up again</NuxtLink>
				<NuxtLink to="/auth/login" class="text-primary hover:underline">Back to login</NuxtLink>
			</div>
		</template>

		<template v-else-if="awaitingApproval">
			<p class="text-center text-slate-300">
				Your email address is confirmed. An administrator reviews your sign-up next; you'll get an
				email once it's decided.
			</p>
			<UButton label="Back to login" to="/auth/login" color="neutral" variant="soft" block />
		</template>

		<div v-else-if="signedInAs" class="space-y-4">
			<UAlert
				color="warning"
				variant="soft"
				icon="i-lucide-user"
				:title="`You are signed in as ${signedInAs}`"
				description="Sign out to confirm this sign-up for a new account."
			/>
			<UButton label="Sign out" color="neutral" variant="soft" block @click="signOut" />
		</div>

		<template v-else>
			<p class="text-center text-slate-300">Confirm your email address to finish signing up.</p>
			<UButton label="Confirm" color="primary" block :loading="loading" @click="confirm" />
		</template>
	</div>
</template>
