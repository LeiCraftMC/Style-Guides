<script setup lang="ts">
/**
 * Finish a sign-up: `/confirm/signup#token=…` from the email (docs/10 › Registration, › Links with a
 * token). Whoever opens the link chooses the username and password here, so nobody else can choose
 * them for this address. Opening it only asks what the link is for, so a mail scanner doesn't use
 * it up. With registration "open" the form creates the account and signs in; with "approval" an
 * administrator decides next.
 */
import type { NewAccount, SignupInfo } from "~/utils/featureTypes";

definePageMeta({
	layout: "auth",
});

useSeoMeta({
	title: "Finish Sign-up | ProjectName",
	description: "Choose a username and a password for your new account",
});

const toast = useToast();
const { finish } = useSignIn();
// Read once the page is mounted: the server never sees the fragment.
const link = useLinkToken();

const info = ref<SignupInfo | null>(null);
/** Why there is no form: `signUpAgain` offers another link, and `retry` to check this one again. */
const problem = ref<{
	title: string;
	message: string;
	signUpAgain?: boolean;
	retry?: boolean;
} | null>(null);
// Also while the link is read, so the page never shows a problem before it knows.
const checking = ref(true);

async function check() {
	const token = link.token.value;
	if (!token) {
		// Reloaded, say: the token leaves the address once it is read.
		problem.value = {
			title: "This page needs the link from your email",
			message: "Open the link again, or sign up again if it doesn't work anymore.",
			signUpAgain: true,
		};
		checking.value = false;
		return;
	}

	checking.value = true;
	const res = await useAPI((api) => api.postAuthSignupInspect({ body: { token } }), true);
	checking.value = false;
	if (res.success) {
		info.value = res.data;
		return;
	}

	const code = res.code as number;
	problem.value = isLinkRefusal(code)
		? {
				title: "This link can't be used",
				message: res.message,
				// 400: unknown, used or expired. After the other refusals another link doesn't help.
				signUpAgain: code === 400,
			}
		: { title: "Your link couldn't be checked", message: res.message, retry: true };
}

watch(link.ready, () => check(), { once: true });

const awaitingApproval = ref(false);
const loading = ref(false);

async function onSubmit(account: NewAccount) {
	const token = link.token.value;
	if (!token || loading.value) return;
	loading.value = true;
	try {
		const res = await useAPI(
			(api) => api.postAuthSignupConfirm({ body: { token, ...account } }),
			true,
		);
		if (!res.success) {
			// The link still works after most refusals (a taken username, say): the form stays.
			toast.add({ title: "Could not finish your sign-up", description: res.message, color: "error" });
			return;
		}
		if (!res.data.session) {
			awaitingApproval.value = true;
			return;
		}
		// The new account signs in like any other: a second factor it needs comes first.
		await finish(res.data.session, { remember: false, redirect: "/dashboard", newAccount: true });
	} finally {
		loading.value = false;
	}
}
</script>

<template>
	<div class="w-full max-w-md space-y-6">
		<div class="text-center">
			<UIcon name="i-lucide-mail-check" class="size-10 text-primary-400" />
			<h1 class="mt-2 text-2xl font-semibold text-white">Finish your sign-up</h1>
		</div>

		<div v-if="checking" class="text-center text-slate-400">Checking your link…</div>

		<template v-else-if="awaitingApproval">
			<p class="text-center text-slate-300">
				Your email address is confirmed. An administrator reviews your sign-up next; you'll get an
				email once it's decided.
			</p>
			<UButton label="Back to login" to="/auth/login" color="neutral" variant="soft" block />
		</template>

		<template v-else-if="info">
			<p class="text-center text-slate-300">
				Choose a username and a password for <strong>{{ info.email }}</strong>.
				<template v-if="info.needs_approval">An administrator then reviews your sign-up.</template>
			</p>
			<AuthNewAccountForm
				:submit-label="info.needs_approval ? 'Send for approval' : 'Create account'"
				:loading="loading"
				@submit="onSubmit"
			/>
		</template>

		<template v-else-if="problem">
			<UAlert
				color="error"
				variant="soft"
				icon="i-lucide-alert-circle"
				:title="problem.title"
				:description="problem.message"
			/>
			<UButton v-if="problem.retry" label="Try again" color="neutral" variant="soft" block @click="check" />
			<div class="flex justify-center gap-4 text-sm">
				<NuxtLink v-if="problem.signUpAgain" to="/auth/signup" class="text-primary hover:underline">Sign up again</NuxtLink>
				<NuxtLink to="/auth/login" class="text-primary hover:underline">Back to login</NuxtLink>
			</div>
		</template>
	</div>
</template>
