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

// Only follow internal redirects (`/…`, not `//evil.example`); default to the dashboard.
const requestedUrl = route.query.url?.toString() ?? "";
const redirectUrl =
	requestedUrl.startsWith("/") && !requestedUrl.startsWith("//") ? requestedUrl : "/dashboard";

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
		description: "You will stay logged in for 30 days.",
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

	await startSession(result.data.token, payload.data.remember === true);
}

/** Store the new session token, reset per-user state and leave the login page. */
async function startSession(token: string, remember: boolean) {
	updateAPIClient(token);
	useAppCookies().sessionToken.set(token, {
		maxAge: remember ? 60 * 60 * 24 * 30 : undefined, // 30 days only with "remember me"
	});

	// Fresh per-user state for the new session; independent, so in parallel.
	await Promise.all([useUserInfoStore().refresh(), useOnboardingStore().clear()]);

	toast.add({
		title: "Login Successful",
		description: "You have been logged in successfully.",
		icon: "i-lucide-check",
		color: "success",
	});

	await navigateTo(redirectUrl);
}

// Passkeys: only offered where the browser has WebAuthn (checked after hydration — SSR can't).
const passkeysSupported = ref(false);
const passkeyLoading = ref(false);
onMounted(() => {
	passkeysSupported.value = typeof window.PublicKeyCredential === "function";
});

async function onPasskeyLogin() {
	passkeyLoading.value = true;
	try {
		const options = await useAPI((api) => api.postAuthLoginPasskeyOptions({}), true);
		if (!options.success) {
			throw new Error(options.message);
		}

		// Loaded on demand, so password-only visitors never download it.
		const { startAuthentication } = await import("@simplewebauthn/browser");
		let response: Awaited<ReturnType<typeof startAuthentication>>;
		try {
			response = await startAuthentication({
				optionsJSON: options.data as Parameters<typeof startAuthentication>[0]["optionsJSON"],
			});
		} catch (error) {
			// The user closed the browser dialog — not an error worth a toast.
			if ((error as Error).name === "NotAllowedError") return;
			throw error;
		}

		const result = await useAPI((api) => api.postAuthLoginPasskey({ body: { response } }), true);
		if (!result.success) {
			toast.add({
				title: (result.code as number) === 401 ? "Passkey Not Recognized" : "Login Failed",
				description:
					(result.code as number) === 401
						? "This passkey is not registered for any account."
						: result.message || "An error occurred during login. Please try again later.",
				icon: "i-lucide-alert-circle",
				color: "error",
			});
			return;
		}

		await startSession(result.data.token, false);
	} catch (error) {
		toast.add({
			title: "Login Failed",
			description: (error as Error).message || "Passkey login failed. Please try again.",
			icon: "i-lucide-alert-circle",
			color: "error",
		});
	} finally {
		passkeyLoading.value = false;
	}
}

const providers = computed(() =>
	passkeysSupported.value
		? [
				{
					label: "Sign in with a passkey",
					icon: "i-lucide-fingerprint",
					loading: passkeyLoading.value,
					onClick: onPasskeyLogin,
				},
			]
		: [],
);
</script>

<template>
	<UAuthForm
		:schema="schema"
		title="Login"
		description="Enter your credentials to access your account."
		icon="i-lucide-user"
		:fields="fields"
		:providers="providers"
		:submit="{ label: 'Login', loading }"
		@submit="onSubmit"
	>
		<template #footer>
			<div class="text-center text-sm">
				Forgot your password?
				<NuxtLink to="/auth/forgot-password" class="text-primary hover:underline">
					Reset here
				</NuxtLink>
			</div>
			<div class="mt-2 text-center text-sm">
				Don't have an account?
				<NuxtLink to="/auth/signup" class="text-primary hover:underline">Sign up</NuxtLink>
			</div>
		</template>
	</UAuthForm>
</template>
