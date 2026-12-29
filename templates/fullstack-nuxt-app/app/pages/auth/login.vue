<script setup lang="ts">
import type { AuthFormField, FormSubmitEvent } from "@nuxt/ui";
import { useEventListener } from "@vueuse/core";
import * as z from "zod";
import { useUserInfoStore } from "~/composables/stores/useUserStore";
import type { PasskeyOutcome } from "~/composables/usePasskeys";
import type { PendingSignIn } from "~/utils/featureTypes";
import type { LoginSession } from "~/utils/types";

definePageMeta({
	layout: "auth",
});

useSeoMeta({
	title: "Login | ProjectName",
	description: "Login to your account",
});

const route = useRoute();
const toast = useToast();
const { finish } = useSignIn();
const oidc = useOIDC();

// Only follow paths on this site (`/…`, never `//evil.example` or `/\evil.example`).
const redirectUrl = safeRedirectPath(route.query.url, "/dashboard");

// What the backend offers; `null` until loaded (the links below then keep their defaults).
const { data: authMethods } = await useAuthMethods();
const signupOpen = computed(() => (authMethods.value?.registration ?? "closed") !== "closed");
// Password sign-in may be off (AUTH_LOCAL_LOGIN): then passkeys and providers only.
const localLogin = computed(() => authMethods.value?.local_login !== false);
// Without email a reset link can't be delivered: an administrator sets a new password instead.
const resetByEmail = computed(() => authMethods.value?.email !== false);

const rememberField: AuthFormField = {
	name: "remember",
	label: "Remember me",
	type: "checkbox",
	description: "Keeps you logged in for up to 30 days if you use the app at least once a week.",
};

const passwordFields: AuthFormField[] = [
	{
		name: "username",
		type: "text",
		label: "Username",
		placeholder: "Enter your username",
		// "webauthn": the browser also offers the user's passkeys here (`offerAutofill`).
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
	rememberField,
];
const fields = computed(() => (localLogin.value ? passwordFields : [rememberField]));

const schema = z.object({
	username: z.string("Username is required").trim().min(1, "Username is required"),
	password: z.string("Password is required").min(1, "Password is required"),
	remember: z.boolean().optional(),
});

type Schema = z.output<typeof schema>;

const loading = ref(false);
const authForm = useTemplateRef("authForm");
// "Remember me" as the form has it now; the passkey and provider buttons sign in without submitting.
const rememberChecked = () => authForm.value?.state.remember === true;
// "Remember me" from the password step, for the session the second step gives.
const remember = ref(false);

// Passkeys (docs/10 › Passkeys): a button, and the browser's autofill in the username field.
const passkeys = usePasskeys();
const passkeysSupported = ref(false);

async function onPasskeyOutcome(outcome: PasskeyOutcome<LoginSession>) {
	if (outcome.status === "done") {
		await finish(outcome.data, { remember: rememberChecked(), redirect: redirectUrl });
	} else if (outcome.status === "failed") {
		await fail(outcome.message);
	}
}

async function fail(message: string, title = "Sign-in Failed") {
	// Another tab signed in meanwhile, and the API refuses a second sign-in: go on as that user.
	const userStore = useUserInfoStore();
	if (userStore.isValid(await userStore.use())) {
		await navigateTo(redirectUrl, { replace: true });
		return;
	}
	toast.add({ title, description: message, icon: "i-lucide-alert-circle", color: "error" });
}

/** Offer the passkeys in the username field until one signs in, or another prompt replaces it. */
async function offerAutofill() {
	if (!(await passkeys.isAutofillSupported())) return;
	const outcome = await passkeys.signInByAutofill();
	await onPasskeyOutcome(outcome);
	if (outcome.status === "failed") await offerAutofill();
}

async function signInWithPasskey() {
	const outcome = await passkeys.signIn();
	await onPasskeyOutcome(outcome);
	// The button's prompt replaced the autofill.
	if (outcome.status !== "done") void offerAutofill();
}

onBeforeUnmount(() => passkeys.cancel());

onMounted(() => {
	passkeysSupported.value = passkeys.isSupported();
	void offerAutofill();
});

// Providers (docs/10 › Sign-in with a provider): the browser goes there and comes back to
// /oidc/callback/<provider>, which finishes the sign-in.
const startingProvider = ref<string | null>(null);
// Going back from there can show this page as it was left, with the button still waiting.
useEventListener("pageshow", () => {
	startingProvider.value = null;
});

async function signInWithProvider(provider: string) {
	startingProvider.value = provider;
	const failure = await oidc.signIn(provider, {
		redirect: redirectUrl,
		remember: rememberChecked(),
	});
	if (failure !== null) {
		startingProvider.value = null;
		await fail(failure);
	}
}

const signInButtons = computed(() => [
	...(passkeysSupported.value
		? [
				{
					label: "Sign in with a passkey",
					icon: "i-lucide-key-round",
					color: "neutral" as const,
					variant: "subtle" as const,
					onClick: signInWithPasskey,
				},
			]
		: []),
	...(authMethods.value?.providers ?? []).map((provider) => ({
		label: `Sign in with ${provider.name}`,
		icon: "i-lucide-log-in",
		color: "neutral" as const,
		variant: "subtle" as const,
		loading: startingProvider.value === provider.id,
		onClick: () => signInWithProvider(provider.id),
	})),
]);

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
		await (invalidCredentials
			? fail("Please check your credentials and try again.", "Invalid Username or Password")
			: fail(result.message || "An error occurred during login. Please try again later."));
		return;
	}

	remember.value = payload.data.remember === true;
	if (result.code === 202) {
		// The password was right; the account has a second factor (docs/10 › Two-factor authentication).
		pending.value = result.data.second_factor;
		return;
	}
	await finish(result.data, { remember: remember.value, redirect: redirectUrl });
}

// The second step: a passkey, a code from the authenticator app, or a recovery code.
const pending = ref<PendingSignIn | null>(null);

async function onSecondFactor(session: LoginSession, usedRecoveryCode: boolean) {
	await finish(session, { remember: remember.value, redirect: redirectUrl, usedRecoveryCode });
}

function backToPassword() {
	pending.value = null;
	void offerAutofill();
}
</script>

<template>
	<UAuthForm
		v-if="!pending"
		ref="authForm"
		:schema="schema"
		title="Login"
		:description="
			localLogin
				? 'Enter your credentials to access your account.'
				: 'Sign in with a passkey or your organisation\'s account.'
		"
		icon="i-lucide-user"
		:fields="fields"
		:providers="signInButtons"
		:separator="localLogin ? 'or' : {}"
		:submit="{ label: 'Login', loading }"
		@submit="onSubmit"
	>
		<!-- Without password sign-in only the buttons above sign in. -->
		<template v-if="!localLogin" #submit>
			<span />
		</template>
		<template v-if="localLogin" #footer>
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

	<AuthSecondFactorStep
		v-else
		:pending="pending"
		restart-label="Back to the password"
		@done="onSecondFactor"
		@restart="backToPassword"
	/>
</template>
