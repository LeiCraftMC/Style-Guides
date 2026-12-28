<script setup lang="ts">
/**
 * Accept an admin's invitation: `/invitation#token=…` from the invitation email (docs/10 › Links
 * with a token). The token goes to the API in POST bodies only. A signed-in visitor is told to sign
 * out first (`AuthNewAccountForm`) instead of being sent away.
 */
import type { InvitationInfo, NewAccount } from "~/utils/featureTypes";

definePageMeta({
	layout: "auth",
});

useSeoMeta({
	title: "Invitation | ProjectName",
	description: "Accept your invitation",
});

const toast = useToast();
const { finish } = useSignIn();
// Read once the page is mounted: the server never sees the fragment.
const link = useLinkToken();

const info = ref<InvitationInfo | null>(null);
/** Why there is no form: a hint tells what to do about it, and `retry` offers to check again. */
const problem = ref<{ title: string; message: string; hint?: string; retry?: boolean } | null>(
	null,
);
// Also while the link is read, so the page never shows a problem before it knows.
const checking = ref(true);

const ASK_TO_RESEND = "Ask the person who invited you to send it again.";

async function check() {
	const token = link.token.value;
	if (!token) {
		// Reloaded, say: the token leaves the address once it is read.
		problem.value = {
			title: "This page needs your invitation link",
			message: "Open the link again.",
			hint: `Doesn't it work anymore? ${ASK_TO_RESEND}`,
		};
		checking.value = false;
		return;
	}

	checking.value = true;
	const res = await useAPI((api) => api.postAuthInvitationsInspect({ body: { token } }), true);
	checking.value = false;
	if (res.success) {
		info.value = res.data;
		return;
	}

	const code = res.code as number;
	problem.value = isLinkRefusal(code)
		? {
				title: "This invitation can't be used",
				message: res.message,
				// 400: unknown, used or expired. The other refusals say what to do instead.
				hint: code === 400 ? ASK_TO_RESEND : undefined,
			}
		: { title: "Your invitation couldn't be checked", message: res.message, retry: true };
}

watch(link.ready, () => check(), { once: true });

const loading = ref(false);

async function onSubmit(account: NewAccount) {
	const token = link.token.value;
	if (!token || loading.value) return;
	loading.value = true;
	try {
		const res = await useAPI(
			(api) => api.postAuthInvitationsAccept({ body: { token, ...account } }),
			true,
		);
		if (!res.success) {
			toast.add({ title: "Could not accept", description: res.message, color: "error" });
			return;
		}
		// The new account signs in like any other: a second factor its role needs comes first.
		await finish(res.data, { remember: false, redirect: "/dashboard", newAccount: true });
	} finally {
		loading.value = false;
	}
}
</script>

<template>
	<div class="w-full max-w-md space-y-6">
		<div class="text-center">
			<UIcon name="i-lucide-mail-open" class="size-10 text-primary-400" />
			<h1 class="mt-2 text-2xl font-semibold text-white">You're invited</h1>
		</div>

		<div v-if="checking" class="text-center text-slate-400">Checking your invitation…</div>

		<template v-else-if="info">
			<p class="text-center text-slate-300">
				{{ info.invited_by ?? "An administrator" }} invited <strong>{{ info.email }}</strong> to create an
				account<template v-if="info.role === 'admin'"> as an administrator</template>.
			</p>

			<AuthNewAccountForm submit-label="Create account" :loading="loading" @submit="onSubmit" />
		</template>

		<template v-else-if="problem">
			<UAlert
				color="error"
				variant="soft"
				icon="i-lucide-alert-circle"
				:title="problem.title"
				:description="problem.message"
			/>
			<p v-if="problem.hint" class="text-center text-sm text-slate-400">{{ problem.hint }}</p>
			<UButton v-if="problem.retry" label="Try again" color="neutral" variant="soft" block @click="check" />
		</template>
	</div>
</template>
