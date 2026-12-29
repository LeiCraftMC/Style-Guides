<script setup lang="ts">
/**
 * An admin's actions on one user: edit, confirm the address (for the sign-in providers, while
 * nobody has), password link, temporary password, sign out everywhere, reset two-factor (with
 * `twoFactorEnabled`), disable or enable, delete. `layout="menu"` is a dropdown for table rows,
 * `"buttons"` a row of buttons for the user's page. On the admin's own account the API refuses them
 * all (it changes in the account settings), so only a link to those settings is offered. What can
 * end in control of an account (confirming the address, password link, temporary password,
 * two-factor reset, and an edit that makes an admin or changes the email address) needs the acting
 * admin's second factor confirmed (docs/10 › Account states and user management). Emits `changed`
 * after a change and `deleted` after a deletion.
 */
import type { DropdownMenuItem, FormSubmitEvent } from "@nuxt/ui";
import * as z from "zod";
import type { AdminUser, PasswordLink } from "~/utils/featureTypes";

const props = withDefaults(
	defineProps<{
		user: AdminUser;
		isSelf?: boolean;
		layout?: "menu" | "buttons";
		/** Whether the user has a second factor; offers to reset it (the list doesn't know). */
		twoFactorEnabled?: boolean;
	}>(),
	{
		isSelf: false,
		layout: "menu",
		twoFactorEnabled: false,
	},
);

const emit = defineEmits<{
	changed: [];
	deleted: [];
}>();

const toast = useToast();
// `ensure` asks before the action, `withConfirmation` when the API wants it: an edit may not need
// it, and a confirmation can run out meanwhile (or this browser's clock run behind the server's).
const { ensure: ensureSecondFactor, withConfirmation } = useSecondFactorConfirmation();
const { data: authMethods } = await useAuthMethods();
const localLogin = computed(() => authMethods.value?.local_login !== false);

type Role = AdminUser["role"];

const roleOptions: { label: string; value: Role }[] = [
	{ label: "Admin", value: "admin" },
	{ label: "User", value: "user" },
];

function fail(title: string, message: string) {
	toast.add({ title, description: message, icon: "i-lucide-alert-circle", color: "error" });
}

// Edit
const editOpen = ref(false);
const editForm = reactive({ display_name: "", email: "", role: "user" as Role });
let editedFrom = { ...editForm };
// An admin's open invitations grant a role they can no longer grant: demoting them revokes those.
const demoting = computed(() => props.user.role === "admin" && editForm.role !== "admin");

function openEdit() {
	const { display_name, email, role } = props.user;
	editedFrom = { display_name, email, role };
	Object.assign(editForm, editedFrom);
	editOpen.value = true;
}

async function submitEdit() {
	// Only what was edited: another admin may have demoted the user meanwhile, or the user confirmed
	// a new address, and the values from before would undo that.
	const body = changedFields(editForm, editedFrom);
	if (Object.keys(body).length === 0) {
		editOpen.value = false;
		return;
	}
	const res = await withConfirmation(() =>
		useAPI((api) => api.putAdminUsersByUserId({ path: { userId: props.user.id }, body })),
	);
	if (!res.success) return fail("Update failed", res.message);

	toast.add({ title: "User updated", color: "success" });
	editOpen.value = false;
	emit("changed");
}

// Confirm the address
const confirmEmailOpen = ref(false);
// The one the dialog showed: the API refuses if the account has another by then.
const emailToConfirm = ref("");
const canConfirmEmail = computed(
	() =>
		// Only a provider asks whether somebody confirmed it.
		(authMethods.value?.providers.length ?? 0) > 0 &&
		props.user.email_verified_at === null &&
		!props.user.email_set_by_admin,
);

async function openConfirmEmail() {
	if (!(await ensureSecondFactor())) return;
	emailToConfirm.value = props.user.email;
	confirmEmailOpen.value = true;
}

async function submitConfirmEmail() {
	const res = await withConfirmation(() =>
		useAPI((api) =>
			api.postAdminUsersByUserIdEmailConfirm({
				path: { userId: props.user.id },
				body: { email: emailToConfirm.value },
			}),
		),
	);
	if (!res.success) return fail("Could not confirm the address", res.message);

	toast.add({ title: "Email address confirmed", color: "success" });
	confirmEmailOpen.value = false;
	emit("changed");
}

// Password link
const linkOpen = ref(false);
const passwordLink = ref<PasswordLink | null>(null);

async function sendPasswordLink() {
	// The link comes back here when it can't be emailed, and whoever has it sets the password.
	if (!(await ensureSecondFactor())) return;
	const res = await withConfirmation(() =>
		useAPI((api) => api.postAdminUsersByUserIdPasswordLink({ path: { userId: props.user.id } })),
	);
	if (!res.success) return fail("Could not create a password link", res.message);

	if (res.data.email_sent) {
		toast.add({
			title: "Password link sent",
			description: `Emailed to ${props.user.email}.`,
			color: "success",
		});
		return;
	}
	passwordLink.value = res.data;
	linkOpen.value = true;
}

// Temporary password
const temporaryOpen = ref(false);
const temporarySchema = z.object({ password: passwordRule });
type TemporarySchema = z.output<typeof temporarySchema>;
const temporaryForm = reactive<Partial<TemporarySchema>>({ password: undefined });

async function openTemporary() {
	// Asked before the password is typed, not after.
	if (!(await ensureSecondFactor())) return;
	temporaryForm.password = undefined;
	temporaryOpen.value = true;
}

async function submitTemporary(event: FormSubmitEvent<TemporarySchema>) {
	const res = await withConfirmation(() =>
		useAPI((api) =>
			api.putAdminUsersByUserIdPassword({ path: { userId: props.user.id }, body: event.data }),
		),
	);
	if (!res.success) return fail("Could not set the password", res.message);

	toast.add({
		title: "Temporary password set",
		description: "It has to be changed at the next sign-in and expires in 72 hours.",
		color: "success",
	});
	temporaryOpen.value = false;
	emit("changed");
}

// Sign out everywhere
const signOutOpen = ref(false);
const includeApiKeys = ref(false);

function openSignOut() {
	includeApiKeys.value = false;
	signOutOpen.value = true;
}

async function submitSignOut() {
	const res = await useAPI((api) =>
		api.postAdminUsersByUserIdSignOut({
			path: { userId: props.user.id },
			body: { include_api_keys: includeApiKeys.value },
		}),
	);
	if (!res.success) return fail("Signing out failed", res.message);

	toast.add({
		title: "Signed out everywhere",
		description: `${res.data.sessions} sessions ended, ${res.data.api_keys} API keys deleted.`,
		color: "success",
	});
	signOutOpen.value = false;
	emit("changed");
}

// Disable / enable
const disableOpen = ref(false);
const disableReason = ref("");

function openDisable() {
	disableReason.value = "";
	disableOpen.value = true;
}

async function submitDisable() {
	const reason = disableReason.value.trim();
	const res = await useAPI((api) =>
		api.postAdminUsersByUserIdDisable({
			path: { userId: props.user.id },
			body: reason ? { reason } : {},
		}),
	);
	if (!res.success) return fail("Could not disable the account", res.message);

	toast.add({ title: "Account disabled", color: "success" });
	disableOpen.value = false;
	emit("changed");
}

async function enable() {
	const res = await useAPI((api) =>
		api.postAdminUsersByUserIdEnable({ path: { userId: props.user.id } }),
	);
	if (!res.success) return fail("Could not enable the account", res.message);

	toast.add({ title: "Account enabled", color: "success" });
	emit("changed");
}

// Reset two-factor
const resetTwoFactorOpen = ref(false);
// Why the API refused the reset (409): the user has no second factor left, or the reset would leave
// them no way to sign in.
const resetTwoFactorRefusal = ref<string | null>(null);

async function openResetTwoFactor() {
	if (!(await ensureSecondFactor())) return;
	resetTwoFactorRefusal.value = null;
	resetTwoFactorOpen.value = true;
}

async function submitResetTwoFactor() {
	const res = await withConfirmation(() =>
		useAPI((api) => api.postAdminUsersByUserId2FaReset({ path: { userId: props.user.id } })),
	);
	if (!res.success) {
		// Shown in the dialog, next to what the reset would do.
		if ((res.code as number) === 409) {
			resetTwoFactorRefusal.value = res.message;
			return;
		}
		return fail("Could not reset two-factor", res.message);
	}

	toast.add({
		title: "Two-factor reset",
		description: "The user can sign in without a second factor now and set up a new one.",
		color: "success",
	});
	resetTwoFactorOpen.value = false;
	emit("changed");
}

// Delete
const deleteOpen = ref(false);

async function onDelete() {
	const res = await useAPI((api) =>
		api.deleteAdminUsersByUserId({ path: { userId: props.user.id } }),
	);
	if (!res.success) {
		fail("Delete failed", res.message);
		// Throwing keeps the delete modal open (see DashboardDeleteModal).
		throw new Error(res.message);
	}
	toast.add({ title: "User deleted", color: "success" });
	emit("deleted");
}

interface Action {
	label: string;
	icon: string;
	color?: DropdownMenuItem["color"];
	disabled?: boolean;
	/**
	 * Sends its request on click, so its button shows that it is loading. Not for one that opens a
	 * dialog: a locked button can't take the focus back when the dialog closes.
	 */
	sends?: boolean;
	to?: string;
	onSelect?: () => void | Promise<void>;
}

const groups = computed<Action[][]>(() => {
	const disabled = props.user.disabled_at !== null;
	const general: Action[] = [];
	if (props.layout === "menu") {
		general.push({
			label: "View details",
			icon: "i-lucide-eye",
			to: `/dashboard/admin/users/${props.user.id}`,
		});
	}
	// The own account changes in the account settings, which ask for the password and confirm a
	// new address; the API refuses the actions below there.
	if (props.isSelf) {
		general.push({ label: "Account settings", icon: "i-lucide-settings", to: "/dashboard/settings" });
		return [general];
	}
	general.push({ label: "Edit", icon: "i-lucide-pencil", onSelect: openEdit });
	if (canConfirmEmail.value) {
		general.push({
			label: "Confirm email address",
			icon: "i-lucide-mail-check",
			onSelect: openConfirmEmail,
		});
	}

	return [
		general,
		[
			// Without password sign-in (AUTH_LOCAL_LOGIN) there are no passwords to set.
			...(localLogin.value
				? [
						{
							label: "Send password link",
							icon: "i-lucide-link",
							disabled,
							sends: true,
							onSelect: sendPasswordLink,
						},
						{ label: "Set temporary password", icon: "i-lucide-key-round", onSelect: openTemporary },
					]
				: []),
			{ label: "Sign out everywhere", icon: "i-lucide-log-out", onSelect: openSignOut },
			...(props.twoFactorEnabled
				? [
						{
							label: "Reset two-factor",
							icon: "i-lucide-shield-off",
							onSelect: openResetTwoFactor,
						},
					]
				: []),
		],
		[
			disabled
				? { label: "Enable", icon: "i-lucide-user-check", sends: true, onSelect: enable }
				: { label: "Disable", icon: "i-lucide-user-x", color: "warning", onSelect: openDisable },
			{
				label: "Delete",
				icon: "i-lucide-trash-2",
				color: "error",
				onSelect: () => {
					deleteOpen.value = true;
				},
			},
		],
	];
});

const menuItems = computed<DropdownMenuItem[][]>(() => groups.value);
</script>

<template>
	<UDropdownMenu v-if="layout === 'menu'" :ui="{ viewport: 'main-bg-color' }" :items="menuItems">
		<UButton icon="i-lucide-more-horizontal" variant="ghost" color="neutral" size="xs" aria-label="User actions" />
	</UDropdownMenu>

	<div v-else class="flex flex-wrap gap-2">
		<template v-for="(group, index) in groups" :key="index">
			<UButton
				v-for="action in group"
				:key="action.label"
				:label="action.label"
				:icon="action.icon"
				:color="action.color ?? 'neutral'"
				:disabled="action.disabled"
				:to="action.to"
				variant="soft"
				size="sm"
				:loading-auto="action.sends"
				@click="action.onSelect?.()"
			/>
		</template>
	</div>

	<!-- Edit -->
	<DashboardModal v-model:open="editOpen" :title="`Edit ${user.username}`" icon="i-lucide-pencil">
		<div class="space-y-4">
			<UFormField label="Display name">
				<UInput v-model="editForm.display_name" class="w-full" />
			</UFormField>
			<UFormField label="Email">
				<UInput v-model="editForm.email" type="email" class="w-full" />
			</UFormField>
			<UFormField
				label="Role"
				:description="demoting ? 'The invitations they sent that are still open are revoked.' : undefined"
			>
				<USelect v-model="editForm.role" :items="roleOptions" class="w-full" />
			</UFormField>

			<div class="flex justify-end gap-2 pt-4">
				<UButton label="Cancel" color="neutral" variant="ghost" @click="editOpen = false" />
				<UButton label="Save" color="primary" loading-auto @click="submitEdit" />
			</div>
		</div>
	</DashboardModal>

	<!-- Confirm the address -->
	<DashboardModal
		v-model:open="confirmEmailOpen"
		:title="`Confirm the email address of ${user.username}`"
		icon="i-lucide-mail-check"
		icon-color="amber"
	>
		<div class="space-y-4">
			<p class="text-sm text-slate-300">
				Nobody has confirmed <strong class="break-all text-white">{{ emailToConfirm }}</strong> yet, so a
				sign-in provider that links accounts by email refuses it. Once you confirm it, whoever has
				this address at such a provider can sign in to this account.
			</p>
			<p class="text-sm text-slate-300">
				Make sure that it belongs to the person who uses the account. Everyone who can sign in today
				still can.
			</p>

			<div class="flex justify-end gap-2 pt-4">
				<UButton label="Cancel" color="neutral" variant="ghost" @click="confirmEmailOpen = false" />
				<UButton label="Confirm address" color="primary" loading-auto @click="submitConfirmEmail" />
			</div>
		</div>
	</DashboardModal>

	<!-- Temporary password -->
	<DashboardModal
		v-model:open="temporaryOpen"
		:title="`Temporary password for ${user.username}`"
		icon="i-lucide-key-round"
		icon-color="amber"
	>
		<UForm :schema="temporarySchema" :state="temporaryForm" class="space-y-4" @submit="submitTemporary">
			<p class="text-sm text-slate-300">
				The user has to replace it at their next sign-in, and it stops working after 72 hours. Their
				sessions and API keys end now. A password link lets them choose their own instead.
			</p>
			<UFormField label="Temporary password" name="password" description="15–128 characters. Common passwords are refused.">
				<UInput v-model="temporaryForm.password" type="password" class="w-full" />
			</UFormField>

			<div class="flex justify-end gap-2 pt-4">
				<UButton label="Cancel" color="neutral" variant="ghost" @click="temporaryOpen = false" />
				<UButton type="submit" label="Set temporary password" color="primary" loading-auto />
			</div>
		</UForm>
	</DashboardModal>

	<!-- Sign out everywhere -->
	<DashboardModal v-model:open="signOutOpen" :title="`Sign out ${user.username} everywhere`" icon="i-lucide-log-out">
		<div class="space-y-4">
			<p class="text-sm text-slate-300">All of the user's sessions end. Their password stays the same.</p>
			<UCheckbox v-model="includeApiKeys" label="Also delete their API keys" />

			<div class="flex justify-end gap-2 pt-4">
				<UButton label="Cancel" color="neutral" variant="ghost" @click="signOutOpen = false" />
				<UButton label="Sign out" color="primary" loading-auto @click="submitSignOut" />
			</div>
		</div>
	</DashboardModal>

	<!-- Disable -->
	<DashboardModal v-model:open="disableOpen" :title="`Disable ${user.username}`" icon="i-lucide-user-x" icon-color="error">
		<div class="space-y-4">
			<p class="text-sm text-slate-300">
				The account can't sign in, its sessions end, and its API keys stop working until you enable it
				again.
				<template v-if="user.role === 'admin'">The invitations they sent that are still open are revoked.</template>
				<template v-else>Nothing is deleted.</template>
			</p>
			<UFormField label="Reason" description="For other admins; the user doesn't see it.">
				<UTextarea v-model="disableReason" :maxlength="500" class="w-full" />
			</UFormField>

			<div class="flex justify-end gap-2 pt-4">
				<UButton label="Cancel" color="neutral" variant="ghost" @click="disableOpen = false" />
				<UButton label="Disable" color="error" loading-auto @click="submitDisable" />
			</div>
		</div>
	</DashboardModal>

	<!-- Reset two-factor -->
	<DashboardModal
		v-model:open="resetTwoFactorOpen"
		:title="`Reset two-factor for ${user.username}`"
		icon="i-lucide-shield-off"
		icon-color="amber"
	>
		<div class="space-y-4">
			<p class="text-sm text-slate-300">
				Removes the user's authenticator app, passkeys and recovery codes, for when they lost them,
				and ends their sessions. Make sure it's really them asking.
			</p>
			<p class="text-sm text-slate-300">
				After this they sign in with their password or a linked provider alone, and can set up a new
				second factor in their security settings (right away, if their account must use one).
			</p>
			<UAlert
				v-if="resetTwoFactorRefusal"
				color="error"
				variant="soft"
				icon="i-lucide-alert-circle"
				title="The reset was refused"
				:description="resetTwoFactorRefusal"
			/>

			<div class="flex justify-end gap-2 pt-4">
				<UButton label="Cancel" color="neutral" variant="ghost" @click="resetTwoFactorOpen = false" />
				<UButton
					label="Reset"
					color="warning"
					loading-auto
					:disabled="resetTwoFactorRefusal !== null"
					@click="submitResetTwoFactor"
				/>
			</div>
		</div>
	</DashboardModal>

	<DashboardAdminLinkModal
		v-model:open="linkOpen"
		:link="passwordLink"
		title="Password link"
		:description="`With this link ${user.username} chooses a new password; anyone who has it can.`"
	/>

	<DashboardDeleteModal
		v-model:open="deleteOpen"
		title="Delete User"
		:warning-text="`User &quot;${user.username}&quot; and all their data will be permanently deleted.`"
		:on-delete="onDelete"
	/>
</template>
