<script setup lang="ts">
/**
 * The second sign-in step (docs/10 › Two-factor authentication), after a password or a provider
 * answered 202: a passkey, a code from the authenticator app, or a recovery code. Emits `done`
 * with the session, and `restart` when the sign-in has to start over.
 */
import type { AuthFormField, FormSubmitEvent } from "@nuxt/ui";
import * as z from "zod";
import type { PendingSignIn, SecondFactorMethod } from "~/utils/featureTypes";
import type { LoginSession } from "~/utils/types";

const props = defineProps<{ pending: PendingSignIn; restartLabel: string }>();
const emit = defineEmits<{
	done: [session: LoginSession, usedRecoveryCode: boolean];
	restart: [];
}>();

const toast = useToast();
const passkeys = usePasskeys();
// The browser's support is only known after mounting.
const passkeysSupported = ref(false);
onMounted(() => {
	passkeysSupported.value = passkeys.isSupported();
});
onBeforeUnmount(() => passkeys.cancel());

// The second factors that are typed in.
const codeMethods = computed(() => props.pending.methods.filter((entry) => entry !== "passkey"));
const method = ref<SecondFactorMethod>(
	codeMethods.value.includes("totp") ? "totp" : "recovery_code",
);
const loading = ref(false);

function fail(message: string) {
	toast.add({
		title: "Sign-in Failed",
		description: message,
		icon: "i-lucide-alert-circle",
		color: "error",
	});
}

// The account has a passkey, and this browser can use it.
const passkeyOffered = computed(
	() => props.pending.methods.includes("passkey") && passkeysSupported.value,
);
// A passkey is the usual way; typed in are only recovery codes.
const passkeyFirst = computed(
	() => props.pending.methods.includes("passkey") && !codeMethods.value.includes("totp"),
);

const texts = computed(() => {
	if (!codeMethods.value.length) {
		return {
			title: "Use Your Passkey",
			description: passkeyOffered.value
				? "Your account has a second factor. Confirm with your passkey to sign in."
				: "Your account's passkey can't be used in this browser. Sign in with one that supports passkeys, or ask an administrator.",
		};
	}
	if (passkeyFirst.value && passkeyOffered.value) {
		return {
			title: "Two-Factor Authentication",
			description: "Use your passkey. If you can't, enter one of your recovery codes.",
		};
	}
	return method.value === "totp"
		? {
				title: "Two-Factor Authentication",
				description: "Enter the 6-digit code from your authenticator app.",
			}
		: {
				title: "Use a Recovery Code",
				description: "Enter one of your recovery codes. Each works once.",
			};
});

const providers = computed(() =>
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

async function usePasskey() {
	const outcome = await passkeys.secondFactor(props.pending.token);
	if (outcome.status === "done") {
		emit("done", outcome.data, false);
	} else if (outcome.status === "failed") {
		fail(outcome.message);
		// 400: the sign-in expired or used up its attempts; it starts over.
		if (outcome.code === 400) emit("restart");
	}
}

const fields = computed<AuthFormField[]>(() =>
	method.value === "totp"
		? [
				{
					name: "code",
					type: "otp",
					otp: { length: 6 },
					label: "Code from your authenticator app",
					autofocus: true,
				},
			]
		: [
				{
					name: "code",
					type: "text",
					label: "Recovery code",
					placeholder: "xxxx-xxxx-xxxx-xxxx",
					autofocus: !passkeyFirst.value,
				},
			],
);

const schema = computed(() =>
	method.value === "totp"
		? z.object({ code: z.array(z.string()).length(6, "Enter all six digits") })
		: z.object({ code: z.string("Enter a recovery code").trim().min(1, "Enter a recovery code") }),
);

function switchMethod() {
	method.value = method.value === "totp" ? "recovery_code" : "totp";
}

async function onSubmit(payload: FormSubmitEvent<{ code: string | string[] }>) {
	const code = Array.isArray(payload.data.code) ? payload.data.code.join("") : payload.data.code;
	loading.value = true;

	const result = await useAPI(
		(api) =>
			api.postAuthLoginSecondFactor({
				body: { token: props.pending.token, method: method.value, code },
			}),
		true,
	);

	loading.value = false;

	if (!result.success) {
		// 429: too many wrong codes for this account or this client ("… Try again in <n>s"). A
		// passkey can't be guessed, so it still works.
		const codesBlocked = (result.code as number) === 429 && passkeyOffered.value;
		fail(codesBlocked ? `${result.message}. Your passkey still works.` : result.message);
		// 400: the sign-in expired or used up its attempts; it starts over.
		if ((result.code as number) === 400) emit("restart");
		return;
	}
	emit("done", result.data, method.value === "recovery_code");
}
</script>

<template>
	<UAuthForm
		:key="method"
		:schema="schema"
		:title="texts.title"
		:description="texts.description"
		icon="i-lucide-shield-check"
		:fields="codeMethods.length ? fields : []"
		:providers="providers"
		:submit="{ label: 'Verify', loading }"
		@submit="onSubmit"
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
				<button type="button" class="text-primary hover:underline" @click="emit('restart')">
					{{ restartLabel }}
				</button>
			</div>
		</template>
	</UAuthForm>
</template>
