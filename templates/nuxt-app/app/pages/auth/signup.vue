<script setup lang="ts">
/**
 * Sign-up, while the backend takes them (`registration` from `GET /auth/methods` is "open" or
 * "approval"). It asks for the email address only: whoever opens the emailed link
 * (`/confirm/signup`) chooses the username and password. See docs/10-auth.md › Registration.
 */
import type { AuthFormField, FormSubmitEvent } from "@nuxt/ui";
import * as z from "zod";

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

// The address of the last request, and whether the "check your inbox" step shows. Asking again brings
// the form back with the address filled in, and with a new bot check: an answer works once.
const email = ref<string>();
const sent = ref(false);

const fields = computed<AuthFormField[]>(() => [
	{
		name: "email",
		type: "email",
		label: "Email Address",
		placeholder: "Enter your email address",
		autocomplete: "email",
		defaultValue: email.value,
		required: true,
	},
]);

const schema = z.object({
	email: z.email("Invalid email address").trim(),
});

type Schema = z.output<typeof schema>;

const loading = ref(false);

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
		(api) => api.postAuthSignup({ body: { email: payload.data.email, altcha: altchaAnswer } }),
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

	email.value = payload.data.email;
	sent.value = true;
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

	<div v-else-if="sent" class="space-y-4 text-center">
		<div class="flex justify-center">
			<div class="rounded-full bg-primary/10 p-3">
				<UIcon name="i-lucide-mail-check" class="size-8 text-primary" />
			</div>
		</div>
		<h2 class="text-xl font-semibold">Check Your Email</h2>
		<p class="mx-auto max-w-sm text-sm text-slate-400">
			If you can sign up with <strong class="text-slate-200">{{ email }}</strong>, we sent it a link.
			Open it to choose your username and password<template v-if="registration === 'approval'">; an
			administrator then reviews your sign-up</template>.
		</p>
		<p class="text-xs text-slate-400">
			Didn't get it? Check your spam folder and the address, or
			<button type="button" class="text-primary hover:underline" @click="sent = false">ask again</button>.
			An address gets at most one email every 15 minutes.
		</p>
		<div class="pt-4">
			<NuxtLink to="/auth/login" class="text-sm text-primary hover:underline">Back to login</NuxtLink>
		</div>
	</div>

	<UAuthForm
		v-else
		:schema="schema"
		title="Sign Up"
		description="Enter your email address. We send it a link to choose your username and password."
		icon="i-lucide-user-plus"
		:fields="fields"
		:submit="{ label: 'Sign Up', loading }"
		novalidate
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
