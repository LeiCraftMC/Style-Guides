<script setup lang="ts">
/**
 * Sign-up, while the backend takes them (`registration` from `GET /auth/methods` is "open" or
 * "approval"). The account exists only once the address is confirmed with the emailed link
 * (`/confirm/signup`), and with "approval" once an admin approves it. See docs/10-auth.md.
 */
import type { AuthFormField, FormError, FormSubmitEvent } from "@nuxt/ui";
import * as z from "zod";
import { zPostAuthSignupBody } from "~/api-client/zod.gen";

definePageMeta({
	layout: "auth",
});

useSeoMeta({
	title: "Sign Up | ProjectName",
	description: "Create a new account",
});

const toast = useToast();

const { data: authMethods } = await useAuthMethods();
// Unknown while loading: the form shows, and the API answers if registration is closed.
const registration = computed(() => authMethods.value?.registration ?? null);
// The bot check, when the backend asks for it (`AUTH_REGISTRATION_ALTCHA`).
const altcha = useTemplateRef<{
	solve: () => Promise<string | null>;
	renew: () => Promise<void>;
}>("altcha");

const fields: AuthFormField[] = [
	{
		name: "username",
		type: "text",
		label: "Username",
		placeholder: "Enter your username",
		required: true,
	},
	{
		name: "display_name",
		type: "text",
		label: "Display Name",
		placeholder: "How other users see you",
		required: true,
	},
	{
		name: "email",
		type: "email",
		label: "Email Address",
		placeholder: "Enter your email address",
		required: true,
	},
	{
		name: "password",
		label: "Password",
		type: "password",
		placeholder: "Enter your password",
		description: "15–128 characters. Common passwords are refused.",
		required: true,
	},
	{
		name: "confirm_password",
		label: "Confirm Password",
		type: "password",
		placeholder: "Re-enter your password",
		required: true,
	},
];

const schema = z.object({
	username: usernameRule,
	display_name: displayNameRule,
	email: z.email("Invalid email address").trim(),
	// The API's password rule, from the generated client; the API also refuses common passwords,
	// which only it can check.
	password: zPostAuthSignupBody.shape.password,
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
// The address the confirmation link went to; shows the "check your inbox" step.
const sentTo = ref<string | null>(null);

async function onSubmit(payload: FormSubmitEvent<Schema>) {
	if (loading.value) return;
	loading.value = true;

	const altchaAnswer = authMethods.value?.altcha ? await altcha.value?.solve() : undefined;
	if (altchaAnswer === null) {
		loading.value = false;
		toast.add({
			title: "Bot Check Failed",
			description: "The bot check didn't finish. Try again.",
			icon: "i-lucide-alert-circle",
			color: "error",
		});
		await altcha.value?.renew();
		return;
	}

	const result = await useAPI(
		(api) =>
			api.postAuthSignup({
				body: {
					username: payload.data.username,
					display_name: payload.data.display_name,
					email: payload.data.email,
					password: payload.data.password,
					altcha: altchaAnswer,
				},
			}),
		true,
	);

	loading.value = false;

	if (!result.success) {
		// An answer works once: the next try gets a new challenge.
		await altcha.value?.renew();
		toast.add({
			title: "Sign-up Failed",
			description: result.message || "An error occurred. Please try again later.",
			icon: "i-lucide-alert-circle",
			color: "error",
		});
		return;
	}

	sentTo.value = payload.data.email;
}

const resending = ref(false);

async function resend() {
	if (!sentTo.value || resending.value) return;
	resending.value = true;

	const result = await useAPI(
		(api) => api.postAuthSignupResend({ body: { email: sentTo.value ?? "" } }),
		true,
	);

	resending.value = false;

	toast.add(
		result.success
			? {
					title: "Link requested",
					description: result.message,
					icon: "i-lucide-mail",
					color: "success",
				}
			: {
					title: "Request Failed",
					description: result.message,
					icon: "i-lucide-alert-circle",
					color: "error",
				},
	);
}
</script>

<template>
	<div v-if="registration === 'closed'" class="space-y-4 text-center">
		<div class="flex justify-center">
			<div class="rounded-full bg-primary/10 p-3">
				<UIcon name="i-lucide-user-x" class="size-8 text-primary" />
			</div>
		</div>
		<h2 class="text-xl font-semibold">Sign-up Is Closed</h2>
		<p class="mx-auto max-w-sm text-sm text-slate-400">
			This site doesn't take sign-ups. Ask an administrator for an account or an invitation.
		</p>
		<div class="pt-4">
			<NuxtLink to="/auth/login" class="text-sm text-primary hover:underline">Back to login</NuxtLink>
		</div>
	</div>

	<div v-else-if="sentTo" class="space-y-4 text-center">
		<div class="flex justify-center">
			<div class="rounded-full bg-primary/10 p-3">
				<UIcon name="i-lucide-mail-check" class="size-8 text-primary" />
			</div>
		</div>
		<h2 class="text-xl font-semibold">Check Your Email</h2>
		<p class="mx-auto max-w-sm text-sm text-slate-400">
			We sent an email to <strong class="text-slate-200">{{ sentTo }}</strong>. Open the link in it to
			confirm your address<template v-if="registration === 'approval'">; an administrator then reviews
			your sign-up</template>.
		</p>
		<p class="text-xs text-slate-400">
			Didn't receive an email? Check your spam folder, or
			<button type="button" class="text-primary hover:underline" :disabled="resending" @click="resend">
				send it again</button
			>.
		</p>
		<p class="text-xs text-slate-400">
			Wrong address?
			<button type="button" class="text-primary hover:underline" @click="sentTo = null">Start over</button>
		</p>
		<div class="pt-4">
			<NuxtLink to="/auth/login" class="text-sm text-primary hover:underline">Back to login</NuxtLink>
		</div>
	</div>

	<UAuthForm
		v-else
		:schema="schema"
		:validate="validate"
		title="Sign Up"
		description="Create a new account by filling in the information below."
		icon="i-lucide-user-plus"
		:fields="fields"
		:submit="{ label: 'Sign Up', loading }"
		@submit="onSubmit"
	>
		<template v-if="authMethods?.altcha" #validation>
			<FormAltcha ref="altcha" />
		</template>

		<template #footer>
			<div class="text-center text-sm">
				Already have an account?
				<NuxtLink to="/auth/login" class="text-primary hover:underline">Login here</NuxtLink>
			</div>
			<UAlert
				v-if="registration === 'approval'"
				color="neutral"
				variant="subtle"
				description="An administrator reviews new accounts before you can sign in."
				icon="i-lucide-user-check"
				class="mt-4"
			/>
		</template>
	</UAuthForm>
</template>
