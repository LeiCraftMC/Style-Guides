<script setup lang="ts">
import type { AuthFormField, FormSubmitEvent } from "@nuxt/ui";
import * as z from "zod";
import { useOnboardingStore } from "~/composables/stores/useOnboardingStore";
import { useUserInfoStore } from "~/composables/stores/useUserStore";
import type { PasskeyOutcome } from "~/composables/usePasskeys";
import type { LoginSession, PendingSignIn, SecondFactorMethod } from "~/utils/types";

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
		// "webauthn": the browser also offers the user's passkeys here (see `onMounted`).
		autocomplete: "username webauthn",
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
// "Remember me" from the password step, for the session the second step gives.
const remember = ref(false);

// Passkeys (docs/10 › Passkeys): a button, and the browser's autofill in the username field.
const passkeys = usePasskeys();
const passkeysSupported = ref(false);

async function onPasskeyOutcome(outcome: PasskeyOutcome<LoginSession>) {
	if (outcome.status === "done") {
		pending.value = null;
		await finishSignIn(outcome.data);
	} else if (outcome.status === "failed") {
		toast.add({
			title: "Sign-in Failed",
			description: outcome.message,
			icon: "i-lucide-alert-circle",
			color: "error",
		});
	}
}

async function signInWithPasskey() {
	await onPasskeyOutcome(await passkeys.signIn());
}

onBeforeUnmount(() => passkeys.cancel());

onMounted(async () => {
	passkeysSupported.value = passkeys.isSupported();
	// Waits until the user picks a passkey in the username field; a button press cancels it.
	if (await passkeys.isAutofillSupported()) {
		await onPasskeyOutcome(await passkeys.signIn(true));
	}
});

const passkeyProviders = computed(() =>
	passkeysSupported.value
		? [
				{
					label: "Sign in with a passkey",
					icon: "i-lucide-key-round",
					color: "neutral" as const,
					variant: "subtle" as const,
					onClick: signInWithPasskey,
				},
			]
		: [],
);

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

	remember.value = payload.data.remember === true;
	if (result.code === 202) {
		// The password was right; the account has a second factor (docs/10 › Two-factor authentication).
		pending.value = result.data.second_factor;
		method.value = codeMethods.value.includes("totp") ? "totp" : "recovery_code";
		return;
	}
	await finishSignIn(result.data);
}

// The second step: a passkey, a code from the authenticator app, or a recovery code.
const pending = ref<PendingSignIn | null>(null);
const method = ref<SecondFactorMethod>("totp");
// The second factors that are typed in.
const codeMethods = computed(() =>
	(pending.value?.methods ?? []).filter((entry) => entry !== "passkey"),
);

const secondFactorProviders = computed(() =>
	pending.value?.methods.includes("passkey") && passkeysSupported.value
		? [
				{
					label: "Use a passkey",
					icon: "i-lucide-key-round",
					color: "neutral" as const,
					variant: "subtle" as const,
					onClick: async () => {
						const signIn = pending.value;
						if (signIn) await onPasskeyOutcome(await passkeys.secondFactor(signIn.token));
					},
				},
			]
		: [],
);

const codeFields = computed<AuthFormField[]>(() =>
	method.value === "totp"
		? [{ name: "code", type: "otp", otp: { length: 6 }, label: "Code from your authenticator app" }]
		: [{ name: "code", type: "text", label: "Recovery code", placeholder: "xxxx-xxxx-xxxx-xxxx" }],
);

const codeSchema = computed(() =>
	method.value === "totp"
		? z.object({ code: z.array(z.string()).length(6, "Enter all six digits") })
		: z.object({ code: z.string("Enter a recovery code").trim().min(1, "Enter a recovery code") }),
);

function switchMethod() {
	method.value = method.value === "totp" ? "recovery_code" : "totp";
}

async function onCodeSubmit(payload: FormSubmitEvent<{ code: string | string[] }>) {
	const signIn = pending.value;
	if (!signIn) return;
	const code = Array.isArray(payload.data.code) ? payload.data.code.join("") : payload.data.code;
	loading.value = true;

	const result = await useAPI(
		(api) =>
			api.postAuthLoginSecondFactor({ body: { token: signIn.token, method: method.value, code } }),
		true,
	);

	loading.value = false;

	if (!result.success) {
		// 400: the sign-in expired or used up its attempts; it starts over with the password.
		if ((result.code as number) === 400) pending.value = null;
		toast.add({
			title: "Sign-in Failed",
			description: result.message,
			icon: "i-lucide-alert-circle",
			color: "error",
		});
		return;
	}

	const usedRecoveryCode = method.value === "recovery_code";
	pending.value = null;
	await finishSignIn(result.data, usedRecoveryCode);
}

async function finishSignIn(session: LoginSession, usedRecoveryCode = false) {
	updateAPIClient(session.token);
	// Wait for the cookie write: with "remember me" it lands on Vue's next flush, and the store
	// refresh below reads the cookie to decide whether to fetch.
	await useAppCookies().sessionToken.set(session.token, {
		// The session's absolute limit; it also ends after 7 days without use. Without "remember me"
		// the cookie lasts until the browser closes.
		maxAge: remember.value ? 60 * 60 * 24 * 30 : undefined,
	});

	// Fresh per-user state for the new session.
	const userStore = useUserInfoStore();
	await userStore.refresh();
	await useOnboardingStore().clear();

	if (session.password_change_required) {
		toast.add({
			title: "Choose your own password",
			description: "You signed in with a temporary password. Replace it to continue.",
			icon: "i-lucide-key-round",
			color: "warning",
		});
		await navigateTo("/dashboard/settings/security");
		return;
	}

	const user = await userStore.use();
	if (user.value?.second_factor_setup_required) {
		toast.add({
			title: "Set up two-factor authentication",
			description: "Your account must use a second factor. Set one up to continue.",
			icon: "i-lucide-shield-check",
			color: "warning",
		});
		await navigateTo("/dashboard/settings/security");
		return;
	}

	toast.add(
		usedRecoveryCode
			? {
					title: "Recovery code used",
					description: "It works only once. Your security settings show how many are left.",
					icon: "i-lucide-life-buoy",
					color: "warning",
				}
			: {
					title: "Login Successful",
					description: "You have been logged in successfully.",
					icon: "i-lucide-check",
					color: "success",
				},
	);

	await navigateTo(redirectUrl);
}
</script>

<template>
	<UAuthForm
		v-if="!pending"
		:schema="schema"
		title="Login"
		description="Enter your credentials to access your account."
		icon="i-lucide-user"
		:fields="fields"
		:providers="passkeyProviders"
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

	<UAuthForm
		v-else
		:key="method"
		:schema="codeSchema"
		:title="method === 'totp' ? 'Two-Factor Authentication' : 'Use a Recovery Code'"
		:description="
			method === 'totp'
				? 'Enter the 6-digit code from your authenticator app.'
				: 'Enter one of your recovery codes. Each works once.'
		"
		icon="i-lucide-shield-check"
		:fields="codeMethods.length ? codeFields : []"
		:providers="secondFactorProviders"
		:submit="{ label: 'Verify', loading }"
		@submit="onCodeSubmit"
	>
		<!-- Only a passkey left: nothing to type in. -->
		<template v-if="!codeMethods.length" #submit>
			<span />
		</template>
		<template #footer>
			<div v-if="codeMethods.length > 1" class="text-center text-sm">
				<button type="button" class="text-primary hover:underline" @click="switchMethod">
					{{ method === "totp" ? "Use a recovery code instead" : "Use your authenticator app" }}
				</button>
			</div>
			<div class="mt-2 text-center text-sm">
				<button type="button" class="text-primary hover:underline" @click="pending = null">
					Back to the password
				</button>
			</div>
		</template>
	</UAuthForm>
</template>
