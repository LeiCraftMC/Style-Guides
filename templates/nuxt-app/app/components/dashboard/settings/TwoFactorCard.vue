<script setup lang="ts">
/**
 * The two-factor section of the security settings (docs/10 › Two-factor authentication): set up or
 * remove the authenticator app, and renew the recovery codes. Each change needs the current
 * password, and an existing second factor confirmed first (`useSecondFactorConfirmation`). Emits
 * `changed` after the account's second factors changed.
 */
import { renderSVG } from "uqr";
import type { TwoFactorStatus } from "~/utils/types";

const emit = defineEmits<{ changed: [] }>();

const toast = useToast();
const { ensure } = useSecondFactorConfirmation();

const { data: status, refresh } = await useAPILazyAsyncData<TwoFactorStatus | null>(
	"account-two-factor",
	async () => {
		const res = await useAPI((api) => api.getAccount2Fa({}));
		if (!res.success) {
			toast.add({
				title: "Failed to load two-factor settings",
				description: res.message,
				color: "error",
			});
			return null;
		}
		return res.data;
	},
);

function fail(title: string, message: string) {
	toast.add({ title, description: message, icon: "i-lucide-alert-circle", color: "error" });
}

// The current password, asked before each change.
type PasswordAction = "setup" | "disable" | "recovery-codes";
const PASSWORD_TITLES: Record<PasswordAction, string> = {
	setup: "Set up an authenticator app",
	disable: "Remove the authenticator app",
	"recovery-codes": "New recovery codes",
};
const passwordAction = ref<PasswordAction | null>(null);
const passwordOpen = computed({
	get: () => passwordAction.value !== null,
	set: (open) => {
		if (!open) passwordAction.value = null;
	},
});
const currentPassword = ref("");
const passwordLoading = ref(false);

async function askPassword(action: PasswordAction) {
	if (!(await ensure())) return;
	currentPassword.value = "";
	passwordAction.value = action;
}

async function submitPassword() {
	const action = passwordAction.value;
	if (!action || !currentPassword.value || passwordLoading.value) return;
	const body = { current_password: currentPassword.value };
	passwordLoading.value = true;

	if (action === "setup") {
		const res = await useAPI((api) => api.postAccount2FaTotp({ body }));
		passwordLoading.value = false;
		if (!res.success) return fail("Setup failed", res.message);
		passwordAction.value = null;
		setupCode.value = "";
		setupError.value = null;
		setup.value = res.data;
		return;
	}

	if (action === "disable") {
		const res = await useAPI((api) => api.postAccount2FaTotpDisable({ body }));
		passwordLoading.value = false;
		if (!res.success) return fail("Could not remove the app", res.message);
		passwordAction.value = null;
		toast.add({ title: "Authenticator app removed", icon: "i-lucide-check", color: "success" });
		await refresh();
		emit("changed");
		return;
	}

	const res = await useAPI((api) => api.postAccount2FaRecoveryCodes({ body }));
	passwordLoading.value = false;
	if (!res.success) return fail("Could not create new codes", res.message);
	passwordAction.value = null;
	recoveryCodes.value = res.data.recovery_codes;
	await refresh();
}

// Setting up the app: scan the QR code, then confirm with the app's code.
const setup = ref<{ secret: string; uri: string } | null>(null);
const setupOpen = computed({
	get: () => setup.value !== null,
	set: (open) => {
		if (!open) setup.value = null;
	},
});
const qrCode = computed(() => (setup.value ? renderSVG(setup.value.uri) : ""));
const groupedSecret = computed(() => setup.value?.secret.match(/.{1,4}/g)?.join(" ") ?? "");
const setupCode = ref("");
const setupError = ref<string | null>(null);
const setupLoading = ref(false);

async function confirmSetup() {
	if (!setupCode.value.trim() || setupLoading.value) return;
	setupLoading.value = true;
	setupError.value = null;
	const res = await useAPI((api) =>
		api.postAccount2FaTotpConfirm({ body: { code: setupCode.value } }),
	);
	setupLoading.value = false;
	if (!res.success) {
		setupError.value = res.message;
		return;
	}

	setup.value = null;
	toast.add({ title: "Authenticator app set up", icon: "i-lucide-check", color: "success" });
	if (res.data.recovery_codes) recoveryCodes.value = res.data.recovery_codes;
	await refresh();
	emit("changed");
}

// Recovery codes, shown once after they are created.
const recoveryCodes = ref<string[] | null>(null);
const recoveryCodesOpen = computed({
	get: () => recoveryCodes.value !== null,
	set: (open) => {
		if (!open) recoveryCodes.value = null;
	},
});

async function copyRecoveryCodes() {
	await navigator.clipboard.writeText(recoveryCodes.value?.join("\n") ?? "");
	toast.add({ title: "Recovery codes copied", color: "success" });
}

function downloadRecoveryCodes() {
	const blob = new Blob([`${recoveryCodes.value?.join("\n") ?? ""}\n`], { type: "text/plain" });
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = "recovery-codes.txt";
	link.click();
	URL.revokeObjectURL(url);
}
</script>

<template>
	<DashboardSectionCard
		title="Two-Factor Authentication"
		description="A second step when you sign in, so your password alone isn't enough."
		icon="i-lucide-shield-check"
	>
		<div v-if="!status" class="text-sm text-slate-400">Loading…</div>
		<div v-else class="divide-y divide-slate-800">
			<div class="flex items-start justify-between gap-4 py-4 first:pt-0 last:pb-0 max-sm:flex-col">
				<div>
					<h4 class="flex items-center gap-2 font-medium text-white">
						Authenticator app
						<UBadge :color="status.totp.enabled ? 'success' : 'neutral'" variant="soft" size="sm">
							{{ status.totp.enabled ? "On" : "Off" }}
						</UBadge>
					</h4>
					<p class="mt-1 text-sm text-slate-400">
						<template v-if="status.totp.available">
							Six-digit codes from an app such as 2FAS, Aegis or Google Authenticator.
						</template>
						<template v-else>This server doesn't offer authenticator apps.</template>
					</p>
				</div>
				<UButton
					v-if="status.totp.enabled"
					label="Remove"
					color="neutral"
					variant="soft"
					@click="askPassword('disable')"
				/>
				<UButton
					v-else-if="status.totp.available"
					label="Set up"
					icon="i-lucide-smartphone"
					color="primary"
					@click="askPassword('setup')"
				/>
			</div>

			<div
				v-if="status.enabled"
				class="flex items-start justify-between gap-4 py-4 first:pt-0 last:pb-0 max-sm:flex-col"
			>
				<div>
					<h4 class="font-medium text-white">Recovery codes</h4>
					<p class="mt-1 text-sm text-slate-400">
						{{ status.recovery_codes_left }} left. Each signs you in once when you can't use your
						second factor.
					</p>
				</div>
				<UButton
					label="New codes"
					color="neutral"
					variant="soft"
					@click="askPassword('recovery-codes')"
				/>
			</div>
		</div>
	</DashboardSectionCard>

	<DashboardModal
		v-model:open="passwordOpen"
		:title="passwordAction ? PASSWORD_TITLES[passwordAction] : ''"
		icon="i-lucide-lock"
	>
		<form class="space-y-4" @submit.prevent="submitPassword">
			<UFormField label="Current password" required>
				<UInput
					v-model="currentPassword"
					type="password"
					autocomplete="current-password"
					autofocus
					class="w-full"
				/>
			</UFormField>
			<div class="flex justify-end gap-2 pt-2">
				<UButton label="Cancel" color="neutral" variant="ghost" @click="passwordOpen = false" />
				<UButton type="submit" label="Continue" color="primary" :loading="passwordLoading" />
			</div>
		</form>
	</DashboardModal>

	<DashboardModal v-model:open="setupOpen" title="Set up an authenticator app" icon="i-lucide-smartphone">
		<div v-if="setup" class="space-y-4">
			<p class="text-sm text-slate-300">
				Scan the code with your authenticator app, or type in the key below. Then enter the code the
				app shows.
			</p>
			<!-- uqr draws the QR code as SVG from the otpauth URI; dark on white, as scanners expect. -->
			<div class="mx-auto size-48 rounded-lg bg-white p-3 [&>svg]:size-full" v-html="qrCode" />
			<p class="text-center font-mono text-sm break-all text-slate-300">{{ groupedSecret }}</p>
			<form class="space-y-4" @submit.prevent="confirmSetup">
				<UFormField label="Code from the app" :error="setupError ?? false" required>
					<UInput
						v-model="setupCode"
						autocomplete="one-time-code"
						inputmode="numeric"
						placeholder="123456"
						class="w-full"
					/>
				</UFormField>
				<div class="flex justify-end gap-2 pt-2">
					<UButton label="Cancel" color="neutral" variant="ghost" @click="setupOpen = false" />
					<UButton type="submit" label="Turn on" color="primary" :loading="setupLoading" />
				</div>
			</form>
		</div>
	</DashboardModal>

	<DashboardModal v-model:open="recoveryCodesOpen" title="Your recovery codes" icon="i-lucide-life-buoy">
		<div class="space-y-4">
			<UAlert
				color="warning"
				variant="soft"
				icon="i-lucide-triangle-alert"
				description="Save them somewhere safe now: they are shown only once. Each code signs you in once when you can't use your second factor."
			/>
			<ul class="grid grid-cols-2 gap-2 font-mono text-sm text-slate-200">
				<li v-for="code in recoveryCodes ?? []" :key="code">{{ code }}</li>
			</ul>
			<div class="flex flex-wrap justify-end gap-2 pt-2">
				<UButton label="Copy" icon="i-lucide-copy" color="neutral" variant="soft" @click="copyRecoveryCodes" />
				<UButton
					label="Download"
					icon="i-lucide-download"
					color="neutral"
					variant="soft"
					@click="downloadRecoveryCodes"
				/>
				<UButton label="I saved them" color="primary" @click="recoveryCodesOpen = false" />
			</div>
		</div>
	</DashboardModal>
</template>
