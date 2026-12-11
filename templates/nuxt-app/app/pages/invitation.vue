<script setup lang="ts">
/**
 * Accept an admin's invitation: `/invitation?token=…` from the invitation email. The token goes to
 * the API in POST bodies only. A signed-in visitor is told to sign out first instead of being sent
 * away.
 */
import type { FormError, FormSubmitEvent } from "@nuxt/ui";
import * as z from "zod";
import { zPostAuthInvitationsAcceptBody } from "~/api-client/zod.gen";
import { useOnboardingStore } from "~/composables/stores/useOnboardingStore";
import { useUserInfoStore } from "~/composables/stores/useUserStore";
import type { InvitationInfo } from "~/utils/types";

definePageMeta({
	layout: "auth",
});

useSeoMeta({
	title: "Invitation | ProjectName",
	description: "Accept your invitation",
});

const route = useRoute();
const toast = useToast();
const token = typeof route.query.token === "string" ? route.query.token : "";

const userStore = useUserInfoStore();
const sessionToken = useAppCookies().sessionToken.get();
// On a public page the route guard has already loaded the user of a session.
const user = sessionToken.value ? await userStore.use() : null;
const signedInAs = computed(() => (user && userStore.isValid(user) ? user.value.username : null));

const info = ref<InvitationInfo | null>(null);
const problem = ref<string | null>(null);
const checking = ref(true);

onMounted(async () => {
	if (!token) {
		problem.value = "This link has no invitation in it.";
		checking.value = false;
		return;
	}
	const res = await useAPI((api) => api.postAuthInvitationsInspect({ body: { token } }), true);
	checking.value = false;
	if (!res.success) {
		problem.value = res.message;
		return;
	}
	info.value = res.data;
});

// The API's password rule from the generated client; it also refuses common passwords.
const schema = z.object({
	username: usernameRule,
	display_name: displayNameRule,
	password: zPostAuthInvitationsAcceptBody.shape.password,
	confirm_password: z.string("Confirm your password").min(1, "Confirm your password"),
});
type Schema = z.output<typeof schema>;

const form = reactive<Partial<Schema>>({
	username: undefined,
	display_name: undefined,
	password: undefined,
	confirm_password: undefined,
});

function validate(state: Partial<Schema>): FormError[] {
	return state.password && state.confirm_password && state.password !== state.confirm_password
		? [{ name: "confirm_password", message: "Passwords do not match" }]
		: [];
}

const loading = ref(false);

async function onSubmit(event: FormSubmitEvent<Schema>) {
	loading.value = true;
	const res = await useAPI(
		(api) =>
			api.postAuthInvitationsAccept({
				body: {
					token,
					username: event.data.username,
					display_name: event.data.display_name,
					password: event.data.password,
				},
			}),
		true,
	);
	loading.value = false;

	if (!res.success) {
		toast.add({ title: "Could not accept", description: res.message, color: "error" });
		return;
	}

	updateAPIClient(res.data.token);
	await useAppCookies().sessionToken.set(res.data.token);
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
			<UIcon name="i-lucide-mail-open" class="size-10 text-primary-400" />
			<h1 class="mt-2 text-2xl font-semibold text-white">You're invited</h1>
		</div>

		<div v-if="checking" class="text-center text-slate-400">Checking your invitation…</div>

		<template v-else-if="problem">
			<UAlert
				color="error"
				variant="soft"
				icon="i-lucide-alert-circle"
				title="This invitation can't be used"
				:description="problem"
			/>
			<p class="text-center text-sm text-slate-400">
				Ask the person who invited you to send it again.
			</p>
		</template>

		<template v-else-if="info">
			<p class="text-center text-slate-300">
				{{ info.invited_by ?? "An administrator" }} invited <strong>{{ info.email }}</strong> to create an
				account<template v-if="info.role === 'admin'"> as an administrator</template>.
			</p>

			<div v-if="signedInAs" class="space-y-4">
				<UAlert
					color="warning"
					variant="soft"
					icon="i-lucide-user"
					:title="`You are signed in as ${signedInAs}`"
					description="Sign out to accept this invitation with a new account."
				/>
				<UButton label="Sign out" color="neutral" variant="soft" block @click="signOut" />
			</div>

			<UForm v-else :schema="schema" :state="form" :validate="validate" class="space-y-4" @submit="onSubmit">
				<UFormField label="Username" name="username" required>
					<UInput v-model="form.username" autocomplete="username" class="w-full" />
				</UFormField>
				<UFormField label="Display name" name="display_name" required>
					<UInput v-model="form.display_name" autocomplete="name" class="w-full" />
				</UFormField>
				<UFormField
					label="Password"
					name="password"
					description="15–128 characters. Common passwords are refused."
					required
				>
					<UInput v-model="form.password" type="password" autocomplete="new-password" class="w-full" />
				</UFormField>
				<UFormField label="Confirm password" name="confirm_password" required>
					<UInput v-model="form.confirm_password" type="password" autocomplete="new-password" class="w-full" />
				</UFormField>

				<UButton type="submit" label="Create account" color="primary" block :loading="loading" />
			</UForm>
		</template>
	</div>
</template>
