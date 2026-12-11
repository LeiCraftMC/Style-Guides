<script setup lang="ts">
import type { AuthFormField, FormSubmitEvent } from "@nuxt/ui";
import * as z from "zod";
import { useOnboardingStore } from "~/composables/stores/useOnboardingStore";
import { useUserInfoStore } from "~/composables/stores/useUserStore";

definePageMeta({
	layout: "auth",
});

useSeoMeta({
	title: "Login | ProjectName",
	description: "Login to your account",
});

const route = useRoute();
const toast = useToast();

// Only follow paths on this site (`/…`, never `//evil.example` or `/\evil.example`).
const redirectUrl = safeRedirectPath(route.query.url, "/dashboard");

// What the backend offers; `null` until loaded (the links below then keep their defaults).
const { data: authMethods } = await useAuthMethods();
const signupOpen = computed(() => (authMethods.value?.registration ?? "closed") !== "closed");
// Without email a reset link can't be delivered: an administrator sets a new password instead.
const resetByEmail = computed(() => authMethods.value?.email !== false);

const fields: AuthFormField[] = [
	{
		name: "username",
		type: "text",
		label: "Username",
		placeholder: "Enter your username",
		required: true,
	},
	{
		name: "password",
		label: "Password",
		type: "password",
		placeholder: "Enter your password",
		required: true,
	},
	{
		name: "remember",
		label: "Remember me",
		type: "checkbox",
		description: "Keeps you logged in for up to 30 days if you use the app at least once a week.",
	},
];

const schema = z.object({
	username: z.string("Username is required").trim().min(1, "Username is required"),
	password: z.string("Password is required").min(1, "Password is required"),
	remember: z.boolean().optional(),
});

type Schema = z.output<typeof schema>;

const loading = ref(false);

async function onSubmit(payload: FormSubmitEvent<Schema>) {
	loading.value = true;

	const result = await useAPI(
		(api) =>
			api.postAuthLogin({
				body: { username: payload.data.username, password: payload.data.password },
			}),
		true,
	);

	loading.value = false;

	if (!result.success) {
		const invalidCredentials = (result.code as number) === 401;
		toast.add({
			title: invalidCredentials ? "Invalid Username or Password" : "Login Failed",
			description: invalidCredentials
				? "Please check your credentials and try again."
				: result.message || "An error occurred during login. Please try again later.",
			icon: "i-lucide-alert-circle",
			color: "error",
		});
		return;
	}

	updateAPIClient(result.data.token);
	// Wait for the cookie write: with "remember me" it lands on Vue's next flush, and the store
	// refresh below reads the cookie to decide whether to fetch.
	await useAppCookies().sessionToken.set(result.data.token, {
		// The session's absolute limit; it also ends after 7 days without use. Without "remember me"
		// the cookie lasts until the browser closes.
		maxAge: payload.data.remember ? 60 * 60 * 24 * 30 : undefined,
	});

	// Fresh per-user state for the new session.
	await useUserInfoStore().refresh();
	await useOnboardingStore().clear();

	if (result.data.password_change_required) {
		toast.add({
			title: "Choose your own password",
			description: "You signed in with a temporary password. Replace it to continue.",
			icon: "i-lucide-key-round",
			color: "warning",
		});
		await navigateTo("/dashboard/settings/security");
		return;
	}

	toast.add({
		title: "Login Successful",
		description: "You have been logged in successfully.",
		icon: "i-lucide-check",
		color: "success",
	});

	await navigateTo(redirectUrl);
}
</script>

<template>
	<UAuthForm
		:schema="schema"
		title="Login"
		description="Enter your credentials to access your account."
		icon="i-lucide-user"
		:fields="fields"
		:submit="{ label: 'Login', loading }"
		@submit="onSubmit"
	>
		<template #footer>
			<div v-if="resetByEmail" class="text-center text-sm">
				Forgot your password?
				<NuxtLink to="/auth/forgot-password" class="text-primary hover:underline">
					Reset here
				</NuxtLink>
			</div>
			<div v-else class="text-center text-sm text-slate-400">
				Forgot your password? Ask an administrator to reset it.
			</div>
			<div v-if="signupOpen" class="mt-2 text-center text-sm">
				Don't have an account?
				<NuxtLink to="/auth/signup" class="text-primary hover:underline">Sign up</NuxtLink>
			</div>
		</template>
	</UAuthForm>
</template>
