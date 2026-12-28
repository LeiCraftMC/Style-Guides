<script setup lang="ts">
/**
 * AuthNewAccountForm — username, display name and password of a new account, for the pages that an
 * emailed link opens (`/confirm/signup`, `/invitation`). A signed-in visitor is told to sign out
 * first, as the API refuses them. Emits `submit` with the checked values; the page sends them with
 * the link's token.
 */
import type { FormError, FormSubmitEvent } from "@nuxt/ui";
import * as z from "zod";
import { zPostAuthInvitationsAcceptBody } from "~/api-client/zod.gen";
import { useUserInfoStore } from "~/composables/stores/useUserStore";
import type { NewAccount } from "~/utils/featureTypes";

defineProps<{
	submitLabel: string;
	loading: boolean;
}>();

const emit = defineEmits<{ submit: [account: NewAccount] }>();

const toast = useToast();
const { signOut } = useSignIn();

const userStore = useUserInfoStore();
const sessionToken = useAppCookies().sessionToken.get();
// On a public page the route guard has already loaded the user of a session.
const user = sessionToken.value ? await userStore.use() : null;
const signedInAs = computed(() => (user && userStore.isValid(user) ? user.value.username : null));

async function onSignOut() {
	if (!(await signOut())) {
		toast.add({
			title: "Signed out",
			description: "Your session was cleared on this device, but the server didn't confirm it.",
			icon: "i-lucide-alert-circle",
			color: "warning",
		});
	}
}

const schema = z.object({
	username: usernameRule,
	display_name: displayNameRule,
	// The API's password rule from the generated client; it also refuses common passwords, which
	// only it can check.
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

function onSubmit({ data }: FormSubmitEvent<Schema>) {
	emit("submit", {
		username: data.username,
		display_name: data.display_name,
		password: data.password,
	});
}
</script>

<template>
	<div v-if="signedInAs" class="space-y-4">
		<UAlert
			color="warning"
			variant="soft"
			icon="i-lucide-user"
			:title="`You are signed in as ${signedInAs}`"
			description="Sign out to create the new account."
		/>
		<UButton label="Sign out" color="neutral" variant="soft" block @click="onSignOut" />
	</div>

	<UForm v-else :schema="schema" :state="form" :validate="validate" class="space-y-4" @submit="onSubmit">
		<UFormField label="Username" name="username" required>
			<UInput v-model="form.username" autocomplete="username" class="w-full" />
		</UFormField>
		<UFormField label="Display name" name="display_name" description="How other users see you." required>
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

		<UButton type="submit" :label="submitLabel" color="primary" block :loading="loading" />
	</UForm>
</template>
