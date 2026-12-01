<script setup lang="ts">
import type { FormError, FormSubmitEvent } from "@nuxt/ui";
import * as z from "zod";
import { useUserInfoStore } from "~/composables/stores/useUserStore";
import type { Passkey } from "~/utils/types";

const toast = useToast();

const passwordSchema = z.object({
	current_password: z.string("Current Password is required").min(1, "Current Password is required"),
	new_password: z
		.string("Password is required")
		.min(8, "Must be at least 8 characters")
		.max(128, "Must be at most 128 characters"),
	confirm_password: z.string("Confirm Password is required").min(1, "Confirm Password is required"),
});

type PasswordSchema = z.output<typeof passwordSchema>;

const password = reactive<Partial<PasswordSchema>>({
	current_password: undefined,
	new_password: undefined,
	confirm_password: undefined,
});

function validate(state: Partial<PasswordSchema>): FormError[] {
	const errors: FormError[] = [];
	if (
		state.current_password &&
		state.new_password &&
		state.current_password === state.new_password
	) {
		errors.push({
			name: "new_password",
			message: "New password must be different from current password",
		});
	}
	if (
		state.new_password &&
		state.confirm_password &&
		state.new_password !== state.confirm_password
	) {
		errors.push({ name: "confirm_password", message: "Passwords do not match" });
	}
	return errors;
}

const passwordLoading = ref(false);

/** Drop the local session after the server invalidated it. */
async function endSession(redirectTo: string) {
	await useUserInfoStore().clear();
	useAppCookies().sessionToken.set(null);
	await navigateTo(redirectTo);
}

async function onPasswordSubmit(event: FormSubmitEvent<PasswordSchema>) {
	passwordLoading.value = true;

	const result = await useAPI((api) =>
		api.putAccountPassword({
			body: {
				current_password: event.data.current_password,
				new_password: event.data.new_password,
			},
		}),
	);

	passwordLoading.value = false;

	if (result.success) {
		toast.add({
			title: "Password updated",
			description: "Your password has been successfully updated. Please log in again.",
			icon: "i-lucide-check",
			color: "success",
		});
		await endSession("/auth/login");
	} else {
		toast.add({
			title: "Error",
			description: result.message || "An error occurred while updating your password.",
			icon: "i-lucide-alert-circle",
			color: "error",
		});
	}
}

const deleteConfirmOpen = ref(false);

async function onDeleteAccount() {
	const result = await useAPI((api) => api.deleteAccount({}));

	if (!result.success) {
		toast.add({
			title: "Error",
			description: result.message || "An error occurred while deleting your account.",
			icon: "i-lucide-alert-circle",
			color: "error",
		});
		// Throwing keeps the delete modal open (see DashboardDeleteModal).
		throw new Error(result.message);
	}

	toast.add({
		title: "Account deleted",
		description: "Your account has been permanently deleted.",
		icon: "i-lucide-check",
		color: "success",
	});
	await endSession("/");
}

// ── Passkeys ────────────────────────────────────────────────────────────────────────────────

const { data: passkeys, refresh: refreshPasskeys } = await useAPILazyAsyncData<Passkey[]>(
	"account-passkeys",
	async () => {
		const res = await useAPI((api) => api.getAccountPasskeys({}));
		return res.success ? res.data : [];
	},
);

// WebAuthn exists only in the browser; checked after hydration.
const passkeysSupported = ref(false);
onMounted(() => {
	passkeysSupported.value = typeof window.PublicKeyCredential === "function";
});

const addPasskeySchema = z.object({
	name: z
		.string("Name is required")
		.trim()
		.min(1, "Name is required")
		.max(100, "At most 100 characters"),
	current_password: z.string("Current Password is required").min(1, "Current Password is required"),
});
type AddPasskeySchema = z.output<typeof addPasskeySchema>;

const addPasskeyOpen = ref(false);
const addPasskeyLoading = ref(false);
const addPasskeyForm = reactive<Partial<AddPasskeySchema>>({
	name: undefined,
	current_password: undefined,
});

function openAddPasskey() {
	addPasskeyForm.name = undefined;
	addPasskeyForm.current_password = undefined;
	addPasskeyOpen.value = true;
}

async function onAddPasskey(event: FormSubmitEvent<AddPasskeySchema>) {
	addPasskeyLoading.value = true;
	try {
		const options = await useAPI((api) =>
			api.postAccountPasskeysOptions({ body: { current_password: event.data.current_password } }),
		);
		if (!options.success) {
			throw new Error(options.message);
		}

		// Loaded on demand: only users who add a passkey download it.
		const { startRegistration } = await import("@simplewebauthn/browser");
		let response: Awaited<ReturnType<typeof startRegistration>>;
		try {
			response = await startRegistration({
				optionsJSON: options.data as Parameters<typeof startRegistration>[0]["optionsJSON"],
			});
		} catch (error) {
			// The user closed the browser dialog.
			if ((error as Error).name === "NotAllowedError") return;
			throw error;
		}

		const result = await useAPI((api) =>
			api.postAccountPasskeys({ body: { name: event.data.name, response } }),
		);
		if (!result.success) {
			throw new Error(result.message);
		}

		toast.add({
			title: "Passkey added",
			description: `You can now sign in with "${result.data.name}".`,
			icon: "i-lucide-check",
			color: "success",
		});
		addPasskeyOpen.value = false;
		await refreshPasskeys();
	} catch (error) {
		toast.add({
			title: "Error",
			description: (error as Error).message || "The passkey could not be added.",
			icon: "i-lucide-alert-circle",
			color: "error",
		});
	} finally {
		addPasskeyLoading.value = false;
	}
}

const renamePasskeySchema = z.object({
	name: z
		.string("Name is required")
		.trim()
		.min(1, "Name is required")
		.max(100, "At most 100 characters"),
});
type RenamePasskeySchema = z.output<typeof renamePasskeySchema>;

const renamePasskeyOpen = ref(false);
const renamePasskeyLoading = ref(false);
const renamePasskeyTarget = ref<Passkey | null>(null);
const renamePasskeyForm = reactive<Partial<RenamePasskeySchema>>({ name: undefined });

function openRenamePasskey(passkey: Passkey) {
	renamePasskeyTarget.value = passkey;
	renamePasskeyForm.name = passkey.name;
	renamePasskeyOpen.value = true;
}

async function onRenamePasskey(event: FormSubmitEvent<RenamePasskeySchema>) {
	const passkeyID = renamePasskeyTarget.value?.id;
	if (!passkeyID) return;

	renamePasskeyLoading.value = true;
	const res = await useAPI((api) =>
		api.putAccountPasskeysByPasskeyId({ path: { passkeyID }, body: { name: event.data.name } }),
	);
	renamePasskeyLoading.value = false;

	if (!res.success) {
		toast.add({
			title: "Failed to rename passkey",
			description: res.message,
			icon: "i-lucide-alert-circle",
			color: "error",
		});
		return;
	}

	toast.add({ title: "Passkey renamed", icon: "i-lucide-check", color: "success" });
	renamePasskeyOpen.value = false;
	await refreshPasskeys();
}

const deletePasskeyOpen = ref(false);
const deletePasskeyTarget = ref<Passkey | null>(null);

function openDeletePasskey(passkey: Passkey) {
	deletePasskeyTarget.value = passkey;
	deletePasskeyOpen.value = true;
}

async function onDeletePasskey() {
	const passkeyID = deletePasskeyTarget.value?.id;
	if (!passkeyID) return;

	const res = await useAPI((api) => api.deleteAccountPasskeysByPasskeyId({ path: { passkeyID } }));
	if (!res.success) {
		toast.add({
			title: "Failed to delete passkey",
			description: res.message,
			icon: "i-lucide-alert-circle",
			color: "error",
		});
		throw new Error(res.message);
	}

	toast.add({ title: "Passkey deleted", icon: "i-lucide-check", color: "success" });
	await refreshPasskeys();
}
</script>

<template>
	<div class="space-y-6">
		<div>
			<h2 class="text-xl font-semibold text-white">Security Settings</h2>
			<p class="mt-1 text-sm text-slate-400">Manage your password and account security</p>
		</div>

		<DashboardSectionCard
			title="Change Password"
			description="Update your password to keep your account secure"
			icon="i-lucide-key-round"
		>
			<UForm
				:schema="passwordSchema"
				:state="password"
				:validate="validate"
				class="divide-y divide-slate-800"
				@submit="onPasswordSubmit"
			>
				<UFormField
					name="current_password"
					label="Current Password"
					description="Enter your current password to verify."
					required
					class="flex items-start justify-between gap-4 py-4 first:pt-0 last:pb-0 max-sm:flex-col"
					:ui="{ root: 'w-full sm:w-auto', container: 'w-full sm:w-auto' }"
				>
					<UInput
						v-model="password.current_password"
						type="password"
						placeholder="Current password"
						class="w-full sm:w-96"
					/>
				</UFormField>

				<UFormField
					name="new_password"
					label="New Password"
					description="At least 8 characters."
					required
					class="flex items-start justify-between gap-4 py-4 first:pt-0 last:pb-0 max-sm:flex-col"
					:ui="{ root: 'w-full sm:w-auto', container: 'w-full sm:w-auto' }"
				>
					<UInput
						v-model="password.new_password"
						type="password"
						placeholder="New password"
						class="w-full sm:w-96"
					/>
				</UFormField>

				<UFormField
					name="confirm_password"
					label="Confirm Password"
					description="Re-enter your new password."
					required
					class="flex items-start justify-between gap-4 py-4 first:pt-0 last:pb-0 max-sm:flex-col"
					:ui="{ root: 'w-full sm:w-auto', container: 'w-full sm:w-auto' }"
				>
					<UInput
						v-model="password.confirm_password"
						type="password"
						placeholder="Confirm password"
						class="w-full sm:w-96"
					/>
				</UFormField>

				<div class="pt-4">
					<UButton
						label="Update Password"
						type="submit"
						color="primary"
						:loading="passwordLoading"
						icon="i-lucide-lock"
					/>
				</div>
			</UForm>
		</DashboardSectionCard>

		<DashboardSectionCard
			title="Passkeys"
			description="Sign in with your fingerprint, face or device PIN instead of your password"
			icon="i-lucide-fingerprint"
		>
			<div class="space-y-4">
				<p v-if="!passkeys?.length" class="text-sm text-slate-400">
					No passkeys yet.
				</p>
				<ul v-else class="divide-y divide-slate-800">
					<li
						v-for="passkey in passkeys"
						:key="passkey.id"
						class="flex items-center justify-between gap-4 py-3 first:pt-0"
					>
						<div class="min-w-0">
							<p class="truncate font-medium text-white">{{ passkey.name }}</p>
							<p class="text-sm text-slate-400">
								Added {{ formatDate(passkey.created_at) }} · Last used
								{{ passkey.last_used_at ? formatDate(passkey.last_used_at) : "never" }}
								<span v-if="passkey.backed_up"> · Synced</span>
							</p>
						</div>
						<div class="flex shrink-0 gap-1">
							<UButton
								icon="i-lucide-pencil"
								color="neutral"
								variant="ghost"
								:aria-label="`Rename passkey ${passkey.name}`"
								@click="openRenamePasskey(passkey)"
							/>
							<UButton
								icon="i-lucide-trash-2"
								color="error"
								variant="ghost"
								:aria-label="`Delete passkey ${passkey.name}`"
								@click="openDeletePasskey(passkey)"
							/>
						</div>
					</li>
				</ul>

				<UButton
					v-if="passkeysSupported"
					label="Add Passkey"
					icon="i-lucide-plus"
					color="primary"
					@click="openAddPasskey"
				/>
				<p v-else class="text-sm text-slate-400">This browser does not support passkeys.</p>
			</div>
		</DashboardSectionCard>

		<DashboardSectionCard
			title="Danger Zone"
			description="Irreversible and destructive actions"
			icon="i-lucide-alert-triangle"
			tone="danger"
		>
			<div class="flex flex-col gap-4 md:flex-row md:items-center">
				<div class="flex-1">
					<h4 class="font-medium text-white">Delete Account</h4>
					<p class="mt-1 text-sm text-slate-400">
						Permanently delete your account and all associated data. This action cannot be undone.
					</p>
				</div>
				<UButton
					label="Delete Account"
					color="error"
					variant="soft"
					icon="i-lucide-trash-2"
					@click="deleteConfirmOpen = true"
				/>
			</div>
		</DashboardSectionCard>

		<DashboardModal v-model:open="addPasskeyOpen" title="Add Passkey" icon="i-lucide-fingerprint">
			<UForm :schema="addPasskeySchema" :state="addPasskeyForm" class="space-y-4" @submit="onAddPasskey">
				<UFormField label="Name" name="name" description="Helps you recognize it later, e.g. &quot;Laptop&quot;." required>
					<UInput v-model="addPasskeyForm.name" placeholder="My laptop" class="w-full" />
				</UFormField>
				<UFormField label="Current Password" name="current_password" required>
					<UInput v-model="addPasskeyForm.current_password" type="password" placeholder="Current password" class="w-full" />
				</UFormField>

				<div class="flex justify-end gap-2 pt-4">
					<UButton label="Cancel" color="neutral" variant="ghost" @click="addPasskeyOpen = false" />
					<UButton type="submit" label="Continue" color="primary" :loading="addPasskeyLoading" />
				</div>
			</UForm>
		</DashboardModal>

		<DashboardModal v-model:open="renamePasskeyOpen" title="Rename Passkey" icon="i-lucide-pencil">
			<UForm :schema="renamePasskeySchema" :state="renamePasskeyForm" class="space-y-4" @submit="onRenamePasskey">
				<UFormField label="Name" name="name" required>
					<UInput v-model="renamePasskeyForm.name" class="w-full" />
				</UFormField>

				<div class="flex justify-end gap-2 pt-4">
					<UButton label="Cancel" color="neutral" variant="ghost" @click="renamePasskeyOpen = false" />
					<UButton type="submit" label="Save" color="primary" :loading="renamePasskeyLoading" />
				</div>
			</UForm>
		</DashboardModal>

		<DashboardDeleteModal
			v-model:open="deletePasskeyOpen"
			title="Delete Passkey"
			:warning-text="`You will no longer be able to sign in with &quot;${deletePasskeyTarget?.name}&quot;.`"
			:on-delete="onDeletePasskey"
		/>

		<DashboardDeleteModal
			v-model:open="deleteConfirmOpen"
			title="Delete Account"
			warning-text="All your data and account information will be permanently deleted. This action cannot be reversed."
			:on-delete="onDeleteAccount"
		/>
	</div>
</template>
