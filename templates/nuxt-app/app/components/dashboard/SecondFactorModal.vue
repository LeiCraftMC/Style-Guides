<script setup lang="ts">
/**
 * DashboardSecondFactorModal — asks for the second factor again before a sensitive action. Opened
 * by `useSecondFactorConfirmation()` through `useOverlay`; closes with `true` once the API took the
 * code, and with nothing when dismissed.
 */
import type { SecondFactorMethod } from "~/utils/featureTypes";

const props = defineProps<{
	totp: boolean;
	recoveryCode: boolean;
	passkey: boolean;
}>();

const emit = defineEmits<{ close: [confirmed?: boolean] }>();
// Opened and closed by `useOverlay`.
const open = defineModel<boolean>("open", { default: false });

const method = ref<SecondFactorMethod>(props.totp ? "totp" : "recovery_code");
const code = ref("");
const error = ref<string | null>(null);
const loading = ref(false);

function switchMethod() {
	method.value = method.value === "totp" ? "recovery_code" : "totp";
	code.value = "";
	error.value = null;
}

const passkeys = usePasskeys();
const passkeyLoading = ref(false);

async function confirmWithPasskey() {
	passkeyLoading.value = true;
	error.value = null;
	const outcome = await passkeys.confirm();
	passkeyLoading.value = false;
	if (outcome.status === "done") emit("close", true);
	else if (outcome.status === "failed") error.value = outcome.message;
}

async function submit() {
	if (!code.value.trim() || loading.value) return;
	loading.value = true;
	error.value = null;
	const res = await useAPI((api) =>
		api.postAccount2FaConfirm({ body: { method: method.value, code: code.value } }),
	);
	loading.value = false;

	if (!res.success) {
		// 429: too many wrong codes for this account ("… Try again in <n>s"). A passkey can't be
		// guessed, so it still works.
		const codesBlocked = (res.code as number) === 429 && props.passkey;
		error.value = codesBlocked ? `${res.message}. Your passkey still works.` : res.message;
		code.value = "";
		return;
	}
	emit("close", true);
}
</script>

<template>
	<DashboardModal
		v-model:open="open"
		title="Confirm it's you"
		description="This needs your second factor."
		icon="i-lucide-shield-check"
	>
		<form class="space-y-4" @submit.prevent="submit">
			<template v-if="props.passkey">
				<UButton
					label="Use a passkey"
					icon="i-lucide-key-round"
					color="neutral"
					variant="subtle"
					block
					:loading="passkeyLoading"
					@click="confirmWithPasskey"
				/>
				<USeparator v-if="props.totp || props.recoveryCode" label="or" />
			</template>

			<UFormField
				v-if="props.totp || props.recoveryCode"
				:label="method === 'totp' ? 'Code from your authenticator app' : 'Recovery code'"
				:error="error ?? false"
			>
				<UInput
					v-model="code"
					autofocus
					:autocomplete="method === 'totp' ? 'one-time-code' : 'off'"
					:inputmode="method === 'totp' ? 'numeric' : 'text'"
					:placeholder="method === 'totp' ? '123456' : 'xxxx-xxxx-xxxx-xxxx'"
					class="w-full"
				/>
			</UFormField>
			<!-- Only a passkey: there is no field to show its errors under. -->
			<p v-else-if="error" class="text-sm text-error">{{ error }}</p>

			<button
				v-if="props.totp && props.recoveryCode"
				type="button"
				class="text-sm text-primary hover:underline"
				@click="switchMethod"
			>
				{{ method === "totp" ? "Use a recovery code instead" : "Use your authenticator app" }}
			</button>

			<div class="flex justify-end gap-2 pt-2">
				<UButton label="Cancel" color="neutral" variant="ghost" @click="emit('close')" />
				<UButton
					v-if="props.totp || props.recoveryCode"
					type="submit"
					label="Confirm"
					color="primary"
					:loading="loading"
				/>
			</div>
		</form>
	</DashboardModal>
</template>
