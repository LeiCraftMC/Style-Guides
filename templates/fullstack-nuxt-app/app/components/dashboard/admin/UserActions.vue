<script setup lang="ts">
/**
 * An admin's actions on one user: edit, password link, temporary password, sign out everywhere,
 * reset two-factor (with `twoFactorEnabled`), disable or enable, delete. `layout="menu"` is a dropdown for table rows, `"buttons"` a row of
 * buttons for the user's page. On the admin's own account only editing is offered (the API
 * refuses the rest there). Emits `changed` after a change and `deleted` after a deletion.
 */
import type { DropdownMenuItem, FormSubmitEvent } from "@nuxt/ui";
import type { z } from "zod";
import { zPutAdminUsersByUserIdPasswordBody } from "~/api-client/zod.gen";
import type { AdminUser, PasswordLink } from "~/utils/types";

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

function openEdit() {
	editForm.display_name = props.user.display_name;
	editForm.email = props.user.email;
	editForm.role = props.user.role;
	editOpen.value = true;
}

async function submitEdit() {
	const body = {
		display_name: editForm.display_name,
		email: editForm.email,
		...(props.isSelf ? {} : { role: editForm.role }),
	};
	const res = await useAPI((api) =>
		api.putAdminUsersByUserId({ path: { userId: props.user.id }, body }),
	);
	if (!res.success) return fail("Update failed", res.message);

	toast.add({ title: "User updated", color: "success" });
	editOpen.value = false;
	emit("changed");
}

// Password link
const linkOpen = ref(false);
const passwordLink = ref<PasswordLink | null>(null);

async function sendPasswordLink() {
	const res = await useAPI((api) =>
		api.postAdminUsersByUserIdPasswordLink({ path: { userId: props.user.id } }),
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
// Referenced here (not only in the template) so Biome keeps it a value import.
const temporarySchema = zPutAdminUsersByUserIdPasswordBody;
type TemporarySchema = z.output<typeof temporarySchema>;
const temporaryForm = reactive<Partial<TemporarySchema>>({ password: undefined });

function openTemporary() {
	temporaryForm.password = undefined;
	temporaryOpen.value = true;
}

async function submitTemporary(event: FormSubmitEvent<TemporarySchema>) {
	const res = await useAPI((api) =>
		api.putAdminUsersByUserIdPassword({ path: { userId: props.user.id }, body: event.data }),
	);
	if (!res.success) return fail("Could not set the password", res.message);

	toast.add({ title: "Temporary password set", description: res.message, color: "success" });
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

async function submitResetTwoFactor() {
	const res = await useAPI((api) =>
		api.postAdminUsersByUserId2FaReset({ path: { userId: props.user.id } }),
	);
	if (!res.success) return fail("Could not reset two-factor", res.message);

	toast.add({
		title: "Two-factor reset",
		description: "The user signs in with the password alone and can set up a new second factor.",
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
	to?: string;
	onSelect?: () => void;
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
	general.push({ label: "Edit", icon: "i-lucide-pencil", onSelect: openEdit });
	if (props.isSelf) return [general];

	return [
		general,
		[
			// Without password sign-in (AUTH_LOCAL_LOGIN) there are no passwords to set.
			...(localLogin.value
				? [
						{ label: "Send password link", icon: "i-lucide-link", disabled, onSelect: sendPasswordLink },
						{ label: "Set temporary password", icon: "i-lucide-key-round", onSelect: openTemporary },
					]
				: []),
			{ label: "Sign out everywhere", icon: "i-lucide-log-out", onSelect: openSignOut },
			...(props.twoFactorEnabled
				? [
						{
							label: "Reset two-factor",
							icon: "i-lucide-shield-off",
							onSelect: () => {
								resetTwoFactorOpen.value = true;
							},
						},
					]
				: []),
		],
		[
			disabled
				? { label: "Enable", icon: "i-lucide-user-check", onSelect: enable }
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
			<UFormField v-if="!isSelf" label="Role">
				<USelect v-model="editForm.role" :items="roleOptions" class="w-full" />
			</UFormField>

			<div class="flex justify-end gap-2 pt-4">
				<UButton label="Cancel" color="neutral" variant="ghost" @click="editOpen = false" />
				<UButton label="Save" color="primary" @click="submitEdit" />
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
				<UButton type="submit" label="Set temporary password" color="primary" />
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
				<UButton label="Sign out" color="primary" @click="submitSignOut" />
			</div>
		</div>
	</DashboardModal>

	<!-- Disable -->
	<DashboardModal v-model:open="disableOpen" :title="`Disable ${user.username}`" icon="i-lucide-user-x" icon-color="error">
		<div class="space-y-4">
			<p class="text-sm text-slate-300">
				The account can't sign in, its sessions end, and its API keys stop working until you enable it
				again. Nothing is deleted.
			</p>
			<UFormField label="Reason" description="For other admins; the user doesn't see it.">
				<UTextarea v-model="disableReason" :maxlength="500" class="w-full" />
			</UFormField>

			<div class="flex justify-end gap-2 pt-4">
				<UButton label="Cancel" color="neutral" variant="ghost" @click="disableOpen = false" />
				<UButton label="Disable" color="error" @click="submitDisable" />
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
				Removes the user's authenticator app and recovery codes, for when they lost them, and ends
				their sessions. Make sure it's really them asking: after this, their password alone signs in.
			</p>

			<div class="flex justify-end gap-2 pt-4">
				<UButton label="Cancel" color="neutral" variant="ghost" @click="resetTwoFactorOpen = false" />
				<UButton label="Reset" color="warning" @click="submitResetTwoFactor" />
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
