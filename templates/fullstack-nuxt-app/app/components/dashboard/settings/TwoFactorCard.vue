<script setup lang="ts">
/**
 * The two-factor section of the security settings (docs/10 › Two-factor authentication,
 * › Passkeys): passkeys, the authenticator app, and the recovery codes. Each change needs the
 * current password, and an existing second factor confirmed first (`useCurrentPassword`). Emits
 * `changed` after the account's second factors changed, once new recovery codes are put away.
 */
import { renderSVG } from "uqr";
import type { AccountPasskey, TwoFactorStatus } from "~/utils/featureTypes";

const emit = defineEmits<{ changed: [] }>();

const toast = useToast();
const { ask: askPassword } = useCurrentPassword();
const { withConfirmation } = useSecondFactorConfirmation();
const { replaceSessionToken, signInAgainAction } = useSignIn();
const passkeys = usePasskeys();

const { data: status, refresh: refreshStatus } = await useAPILazyAsyncData<TwoFactorStatus | null>(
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

const { data: passkeyList, refresh: refreshPasskeys } = await useAPILazyAsyncData<AccountPasskey[]>(
	"account-passkeys",
	async () => {
		const res = await useAPI((api) => api.getAccountPasskeys({}));
		return res.success ? res.data : [];
	},
);

// The browser's support is only known after mounting.
const passkeysSupported = ref(false);
onMounted(() => {
	passkeysSupported.value = passkeys.isSupported();
});

async function refresh() {
	await Promise.all([refreshStatus(), refreshPasskeys()]);
}

function fail(title: string, message: string) {
	toast.add({
		title,
		description: message,
		icon: "i-lucide-alert-circle",
		color: "error",
		actions: signInAgainAction(message),
	});
}

/**
 * After a passkey or the authenticator app was added. The account's first second factor also
 * signs out the other sessions, gives this one a new token (the old one stops working, so it is
 * kept before anything else asks the API), and creates recovery codes. The page hears of the change
 * only once the codes are put away: it may move on then (a required setup goes to the dashboard),
 * which would close their dialog.
 */
async function secondFactorAdded(
	title: string,
	added: { session_token?: string | null; recovery_codes?: string[] | null },
) {
	if (added.session_token) await replaceSessionToken(added.session_token);
	toast.add({
		title,
		// API keys don't use the second factor, so they keep working.
		description: added.session_token
			? "Your other sessions were signed out; this one stays signed in. Your API keys keep working: review them under API Keys."
			: undefined,
		icon: "i-lucide-check",
		color: "success",
	});
	// Before anything is loaded: a slow answer must not cost the user the codes.
	const codesPutAway = added.recovery_codes && showRecoveryCodes(added.recovery_codes);
	await refresh();
	await codesPutAway;
	emit("changed");
}

// --- Passkeys ---

function addPasskey() {
	return askPassword("Add a passkey", async (password) => {
		// A name to tell it apart later; it can be changed.
		const name = describeUserAgent(navigator.userAgent);
		const outcome = await withConfirmation(() => passkeys.add(password, name));
		if (outcome.status === "cancelled") return false;
		if (outcome.status === "failed") {
			fail("Could not add the passkey", outcome.message);
			return false;
		}
		// Not awaited: the password prompt closes now, and the recovery codes follow.
		void secondFactorAdded("Passkey added", outcome.data);
		return true;
	});
}

function removePasskey(passkey: AccountPasskey) {
	return askPassword(`Remove "${passkey.name}"`, async (password) => {
		const res = await withConfirmation(() =>
			useAPI((api) =>
				api.postAccountPasskeysByPasskeyIdRemove({
					path: { passkeyId: passkey.id },
					body: { current_password: password },
				}),
			),
		);
		if (!res.success) {
			fail("Could not remove the passkey", res.message);
			return false;
		}
		toast.add({ title: "Passkey removed", icon: "i-lucide-check", color: "success" });
		await refresh();
		emit("changed");
		return true;
	});
}

const renameTarget = ref<AccountPasskey | null>(null);
const renameOpen = computed({
	get: () => renameTarget.value !== null,
	set: (open) => {
		if (!open) renameTarget.value = null;
	},
});
const newName = ref("");

function openRename(passkey: AccountPasskey) {
	newName.value = passkey.name;
	renameTarget.value = passkey;
}

async function submitRename() {
	const target = renameTarget.value;
	if (!target || !newName.value.trim()) return;
	const res = await useAPI((api) =>
		api.patchAccountPasskeysByPasskeyId({
			path: { passkeyId: target.id },
			body: { name: newName.value },
		}),
	);
	if (!res.success) return fail("Could not rename the passkey", res.message);
	renameTarget.value = null;
	await refreshPasskeys();
}

// --- Authenticator app ---

function setUpTotp() {
	return askPassword("Set up an authenticator app", async (password) => {
		const res = await withConfirmation(() =>
			useAPI((api) => api.postAccount2FaTotp({ body: { current_password: password } })),
		);
		if (!res.success) {
			fail("Setup failed", res.message);
			return false;
		}
		setupCode.value = "";
		setupError.value = null;
		setup.value = res.data;
		return true;
	});
}

function removeTotp() {
	return askPassword("Remove the authenticator app", async (password) => {
		const res = await withConfirmation(() =>
			useAPI((api) => api.postAccount2FaTotpDisable({ body: { current_password: password } })),
		);
		if (!res.success) {
			fail("Could not remove the app", res.message);
			return false;
		}
		toast.add({ title: "Authenticator app removed", icon: "i-lucide-check", color: "success" });
		await refresh();
		emit("changed");
		return true;
	});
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
		// 409: the setup expired (after 15 minutes) or is gone. Its QR code is no use anymore: the
		// setup starts again from "Set up".
		if ((res.code as number) === 409) {
			setup.value = null;
			fail("Setup failed", res.message);
			return;
		}
		setupError.value = res.message;
		return;
	}

	setup.value = null;
	await secondFactorAdded("Authenticator app set up", res.data);
}

// --- Recovery codes, shown once after they are created ---

function renewRecoveryCodes() {
	return askPassword("New recovery codes", async (password) => {
		const res = await withConfirmation(() =>
			useAPI((api) => api.postAccount2FaRecoveryCodes({ body: { current_password: password } })),
		);
		if (!res.success) {
			fail("Could not create new codes", res.message);
			return false;
		}
		recoveryCodes.value = res.data.recovery_codes;
		await refreshStatus();
		return true;
	});
}

const recoveryCodes = ref<string[] | null>(null);
// Resolves the promise of `showRecoveryCodes` once the dialog is closed.
let recoveryCodesClosed: (() => void) | null = null;
const recoveryCodesOpen = computed({
	get: () => recoveryCodes.value !== null,
	set: (open) => {
		if (open) return;
		recoveryCodes.value = null;
		recoveryCodesClosed?.();
		recoveryCodesClosed = null;
	},
});

/** Show new recovery codes; resolves once the user closed the dialog. */
function showRecoveryCodes(codes: string[]) {
	recoveryCodes.value = codes;
	return new Promise<void>((resolve) => {
		recoveryCodesClosed = resolve;
	});
}

async function copyRecoveryCodes() {
	try {
		// Browsers offer the clipboard only to secure pages: it is missing on plain HTTP.
		await navigator.clipboard.writeText(recoveryCodes.value?.join("\n") ?? "");
		toast.add({ title: "Recovery codes copied", color: "success" });
	} catch {
		toast.add({
			title: "Could not copy the codes",
			description:
				"This page can't use the clipboard (it needs HTTPS). Download the codes or write them down.",
			icon: "i-lucide-alert-circle",
			color: "error",
		});
	}
}

function downloadRecoveryCodes() {
	const blob = new Blob([`${recoveryCodes.value?.join("\n") ?? ""}\n`], { type: "text/plain" });
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = "recovery-codes.txt";
	link.click();
	// The download starts after `click()` returns; revoking the URL right away can cancel it.
	setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
</script>

<template>
	<DashboardSectionCard
		title="Two-Factor Authentication"
		description="Passkeys and a second step when you sign in, so your password alone isn't enough."
		icon="i-lucide-shield-check"
	>
		<div v-if="!status" class="text-sm text-slate-400">Loading…</div>
		<div v-else class="divide-y divide-slate-800">
			<div class="space-y-3 py-4 first:pt-0 last:pb-0">
				<div class="flex items-start justify-between gap-4 max-sm:flex-col">
					<div>
						<h4 class="font-medium text-white">Passkeys</h4>
						<p class="mt-1 text-sm text-slate-400">
							Sign in with your fingerprint, face or device PIN instead of a password. A passkey also
							works as the second step after your password.
						</p>
					</div>
					<UButton
						v-if="passkeysSupported"
						label="Add a passkey"
						icon="i-lucide-key-round"
						color="primary"
						@click="addPasskey"
					/>
				</div>
				<ul v-if="passkeyList?.length" class="divide-y divide-slate-800 rounded-lg border border-slate-800">
					<li
						v-for="passkey in passkeyList"
						:key="passkey.id"
						class="flex items-center justify-between gap-4 px-3 py-2"
					>
						<div class="min-w-0">
							<div class="flex items-center gap-2 font-medium text-white">
								{{ passkey.name }}
								<UBadge v-if="passkey.backed_up" color="neutral" variant="soft" size="sm">Synced</UBadge>
							</div>
							<div class="text-sm text-slate-400">
								Added {{ formatDate(passkey.created_at) }} ·
								{{ passkey.last_used_at ? `last used ${formatRelativeTime(passkey.last_used_at)}` : "never used" }}
							</div>
						</div>
						<div class="flex gap-1">
							<UButton
								icon="i-lucide-pencil"
								color="neutral"
								variant="ghost"
								size="sm"
								aria-label="Rename"
								@click="openRename(passkey)"
							/>
							<UButton
								icon="i-lucide-trash-2"
								color="error"
								variant="ghost"
								size="sm"
								aria-label="Remove"
								@click="removePasskey(passkey)"
							/>
						</div>
					</li>
				</ul>
				<p v-else-if="!passkeysSupported" class="text-sm text-slate-500">
					This browser can't use passkeys.
				</p>
			</div>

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
				<UButton v-if="status.totp.enabled" label="Remove" color="neutral" variant="soft" @click="removeTotp" />
				<UButton
					v-else-if="status.totp.available"
					label="Set up"
					icon="i-lucide-smartphone"
					color="primary"
					@click="setUpTotp"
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
				<UButton label="New codes" color="neutral" variant="soft" @click="renewRecoveryCodes" />
			</div>
		</div>
	</DashboardSectionCard>

	<DashboardModal v-model:open="renameOpen" title="Rename passkey" icon="i-lucide-pencil">
		<form class="space-y-4" @submit.prevent="submitRename">
			<UFormField label="Name" required>
				<UInput v-model="newName" :maxlength="64" autofocus class="w-full" />
			</UFormField>
			<div class="flex justify-end gap-2 pt-2">
				<UButton label="Cancel" color="neutral" variant="ghost" @click="renameOpen = false" />
				<UButton type="submit" label="Save" color="primary" />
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

	<!-- Shown only once: a click outside or Escape must not close it before they are saved. -->
	<DashboardModal
		v-model:open="recoveryCodesOpen"
		title="Your recovery codes"
		icon="i-lucide-life-buoy"
		:dismissible="false"
		:close="false"
	>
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
