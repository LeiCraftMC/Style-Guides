<script setup lang="ts">
import type { AuthFormField, FormError, FormSubmitEvent } from "@nuxt/ui";
import * as z from "zod";
import type { PostAuthResetPasswordData, PostAuthResetPasswordResponses } from "~/api-client";
import { zPostAuthResetPasswordBody } from "~/api-client/zod.gen";

definePageMeta({
	layout: "auth",
});

useSeoMeta({
	title: "Reset Password | ProjectName",
	description: "Reset your password",
});

const toast = useToast();
const passkeys = usePasskeys();

// The emailed link is `{APP_URL}/auth/reset-password#token=…`; the token is read once the page is
// mounted (docs/10 › Links with a token).
const { token: resetToken, ready } = useLinkToken();

type SecondFactorProof = NonNullable<PostAuthResetPasswordData["body"]["second_factor"]>;
type SecondFactorMethod =
	PostAuthResetPasswordResponses[202]["data"]["second_factor"]["methods"][number];

const fields: AuthFormField[] = [
	{
		name: "password",
		label: "New Password",
		type: "password",
		placeholder: "Enter a new password",
		description: "15–128 characters. Common passwords are refused.",
		required: true,
	},
	{
		name: "confirm_password",
		label: "Confirm New Password",
		type: "password",
		placeholder: "Re-enter your new password",
		required: true,
	},
];

const schema = z.object({
	// The API's password rules, from the generated client; it also refuses common passwords.
	password: zPostAuthResetPasswordBody.shape.new_password,
	confirm_password: z.string("Confirm Password is required").min(1, "Confirm Password is required"),
});

type Schema = z.output<typeof schema>;

function validate(state: Partial<Schema>): FormError[] {
	const errors: FormError[] = [];
	if (state.password && state.confirm_password && state.password !== state.confirm_password) {
		errors.push({ name: "confirm_password", message: "Passwords do not match" });
	}
	return errors;
}

const loading = ref(false);

// An account with a second factor answers 202: the reset is sent again with one of its methods
// (docs/10 › Password reset). The new password waits here meanwhile.
const pending = ref<{ password: string; methods: SecondFactorMethod[] } | null>(null);

function fail(message: string) {
	toast.add({
		title: "Password Reset Failed",
		description: message || "The reset link may be invalid or expired.",
		icon: "i-lucide-alert-circle",
		color: "error",
	});
}

async function reset(password: string, secondFactor?: SecondFactorProof) {
	const token = resetToken.value;
	if (!token) return;
	loading.value = true;

	const result = await useAPI(
		(api) =>
			api.postAuthResetPassword({
				body: { reset_token: token, new_password: password, second_factor: secondFactor },
			}),
		true,
	);

	loading.value = false;

	if (!result.success) {
		// 429 after a typed code: too many wrong codes for this account ("… Try again in <n>s"). A
		// passkey can't be guessed, so it still works.
		const codesBlocked =
			(result.code as number) === 429 &&
			secondFactor !== undefined &&
			secondFactor.method !== "passkey" &&
			passkeyOffered.value;
		fail(codesBlocked ? `${result.message}. Your passkey still works.` : result.message);
		return;
	}
	if (result.code === 202) {
		pending.value = { password, methods: result.data.second_factor.methods };
		return;
	}

	toast.add({
		title: "Password Reset Successful",
		description:
			secondFactor?.method === "recovery_code"
				? "Your password has been reset, and the recovery code is used up. You can now log in."
				: "Your password has been reset. You can now log in.",
		icon: "i-lucide-check",
		color: "success",
	});
	await navigateTo("/auth/login");
}

async function onSubmit(payload: FormSubmitEvent<Schema>) {
	await reset(payload.data.password);
}

// --- The second factor ---

// The browser's support is only known after mounting.
const passkeysSupported = ref(false);
onMounted(() => {
	passkeysSupported.value = passkeys.isSupported();
});
onBeforeUnmount(() => passkeys.cancel());

// The second factors that are typed in.
const codeMethods = computed(
	() => pending.value?.methods.filter((method) => method !== "passkey") ?? [],
);
const passkeyOffered = computed(
	() => pending.value?.methods.includes("passkey") === true && passkeysSupported.value,
);

const codeFields = computed<AuthFormField[]>(() => [
	{
		name: "code",
		type: "text",
		label:
			codeMethods.value.length > 1
				? "Code from your authenticator app, or a recovery code"
				: codeMethods.value[0] === "totp"
					? "Code from your authenticator app"
					: "Recovery code",
		required: true,
	},
]);

const codeSchema = z.object({
	code: z.string("Enter a code").trim().min(1, "Enter a code"),
});

const secondFactorDescription = computed(() => {
	if (codeMethods.value.length) {
		return "Your account has a second factor. Give it to set the new password.";
	}
	return passkeyOffered.value
		? "Your account has a second factor. Confirm with your passkey to set the new password."
		: "Your account's passkey can't be used in this browser. Open the link in one that supports passkeys, or ask an administrator.";
});

const passkeyButton = computed(() =>
	passkeyOffered.value
		? [
				{
					label: "Use a passkey",
					icon: "i-lucide-key-round",
					color: "neutral" as const,
					variant: "subtle" as const,
					onClick: usePasskey,
				},
			]
		: [],
);

async function onCode(payload: FormSubmitEvent<z.output<typeof codeSchema>>) {
	if (!pending.value) return;
	const code = payload.data.code.replace(/\s/g, "");
	// Six digits come from the authenticator app; anything else is a recovery code.
	const method =
		/^\d{6}$/.test(code) && codeMethods.value.includes("totp") ? "totp" : "recovery_code";
	await reset(pending.value.password, { method, code });
}

async function usePasskey() {
	if (!pending.value || !resetToken.value) return;
	const outcome = await passkeys.passwordReset(resetToken.value);
	if (outcome.status === "done") {
		await reset(pending.value.password, { method: "passkey", response: outcome.data });
	} else if (outcome.status === "failed") {
		fail(outcome.message);
	}
}
</script>

<template>
	<!-- Until the link is read in the browser: the server can't know the token. -->
	<div v-if="!ready" class="flex flex-col items-center gap-3 py-6 text-slate-300">
		<UIcon name="i-lucide-loader-circle" class="size-8 animate-spin" />
		<p>Opening your link…</p>
	</div>

	<UAuthForm
		v-else-if="resetToken && !pending"
		:schema="schema"
		:validate="validate"
		title="Reset Password"
		description="Enter your new password below to reset it."
		icon="i-lucide-key-round"
		:fields="fields"
		:submit="{ label: 'Reset Password', loading }"
		@submit="onSubmit"
	>
		<template #footer>
			<div class="text-center text-sm">
				Remembered your password?
				<NuxtLink to="/auth/login" class="text-primary hover:underline">Login here</NuxtLink>
			</div>
		</template>
	</UAuthForm>

	<UAuthForm
		v-else-if="resetToken && pending"
		:schema="codeSchema"
		title="Confirm It's You"
		:description="secondFactorDescription"
		icon="i-lucide-shield-check"
		:fields="codeMethods.length ? codeFields : []"
		:providers="passkeyButton"
		:submit="{ label: 'Reset Password', loading }"
		@submit="onCode"
	>
		<!-- Only a passkey: nothing to type in. -->
		<template v-if="!codeMethods.length" #submit>
			<span />
		</template>
		<template #footer>
			<div class="text-center text-sm">
				<button type="button" class="text-primary hover:underline" @click="pending = null">
					Choose a different password
				</button>
			</div>
		</template>
	</UAuthForm>

	<div v-else class="space-y-4 text-center">
		<p>
			This page needs your reset link. Open the link again, or request a new password reset if it
			doesn't work anymore.
		</p>
		<NuxtLink to="/auth/forgot-password" class="text-primary hover:underline">
			Request a new password reset
		</NuxtLink>
	</div>
</template>
