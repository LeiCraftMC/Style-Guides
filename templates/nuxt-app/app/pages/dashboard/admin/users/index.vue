<script setup lang="ts">
import type { FormError, FormSubmitEvent, TableColumn } from "@nuxt/ui";
import { refDebounced } from "@vueuse/core";
import type { z } from "zod";
import { zPostAdminUsersBody } from "~/api-client/zod.gen";
import { useUserInfoStore } from "~/composables/stores/useUserStore";
import type { AdminUser, AdminUserListQuery, PasswordLink } from "~/utils/featureTypes";

// Admin-only: `auth.global.ts` redirects non-admins away from /dashboard/admin/*.
definePageMeta({
	layout: "dashboard",
});

useSeoMeta({
	title: "Users | ProjectName",
	description: "Manage users",
});

const toast = useToast();
const currentUser = await useUserInfoStore().use();
// Creating an admin needs the acting admin's second factor confirmed (docs/10 › Account states and
// user management): asked for when the API wants it, over the open form.
const { withConfirmation } = useSecondFactorConfirmation();

type UserRole = AdminUser["role"];

const columns: TableColumn<AdminUser>[] = [
	{ accessorKey: "username", header: "User" },
	{ accessorKey: "email", header: "Email" },
	{ accessorKey: "role", header: "Role" },
	{ id: "status", header: "Status" },
	{ accessorKey: "last_login_at", header: "Last sign-in" },
	{ id: "actions", header: "" },
];

const roleOptions: { label: string; value: UserRole }[] = [
	{ label: "Admin", value: "admin" },
	{ label: "User", value: "user" },
];

// Filters and paging, applied on the server.
const PAGE_SIZE = 25;
const search = ref("");
const debouncedSearch = refDebounced(search, 300);
const role = ref<"all" | UserRole>("all");
const status = ref<"all" | "active" | "disabled">("all");
const page = ref(1);

watch([debouncedSearch, role, status], () => {
	page.value = 1;
});

const query = computed<AdminUserListQuery>(() => ({
	limit: PAGE_SIZE,
	offset: (page.value - 1) * PAGE_SIZE,
	search: debouncedSearch.value.trim() || undefined,
	role: role.value === "all" ? undefined : role.value,
	status: status.value === "all" ? undefined : status.value,
}));

const { data, loading, refresh } = await useAPILazyAsyncData("admin-users-list", async () => {
	const res = await useAPI((api) => api.getAdminUsersList({ query: query.value }));
	if (!res.success) {
		toast.add({ title: "Failed to load users", description: res.message, color: "error" });
		return { items: [] as AdminUser[], total: 0 };
	}
	return res.data;
});

watch(query, () => refresh(), { deep: true });
usePageInRange(data, page, PAGE_SIZE);

// Create
const createOpen = ref(false);
type CreateSchema = z.output<typeof zPostAdminUsersBody>;
const passwordMode = ref<"link" | "temporary">("link");
// Without password sign-in (AUTH_LOCAL_LOGIN) users get no password: a provider links them by email.
const { data: authMethods } = await useAuthMethods();
const localLogin = computed(() => authMethods.value?.local_login !== false);
const passwordModes = [
	{ label: "Send a link to choose a password", value: "link", description: "Recommended" },
	{
		label: "Set a temporary password",
		value: "temporary",
		description: "Changed at the first sign-in",
	},
];
// Whether the temporary password field is shown, and so counts.
const temporaryPassword = computed(() => localLogin.value && passwordMode.value === "temporary");
// A password typed in before switching to "send a link" stays in the form but is neither checked
// nor sent: a hidden field must not block Create with an error nobody sees.
const createSchema = computed(() => {
	const body = zPostAdminUsersBody.extend({
		username: usernameRule,
		display_name: displayNameRule,
		password: passwordRule.optional(),
	});
	return temporaryPassword.value ? body : body.omit({ password: true });
});

function emptyCreateForm(): CreateSchema {
	return { username: "", display_name: "", email: "", role: "user", password: undefined };
}
const createForm = reactive<CreateSchema>(emptyCreateForm());

function validateCreate(state: Partial<CreateSchema>): FormError[] {
	return temporaryPassword.value && !state.password
		? [{ name: "password", message: "Enter a temporary password" }]
		: [];
}

const linkOpen = ref(false);
const createdLink = ref<PasswordLink | null>(null);
const createdUsername = ref("");

async function handleCreate(event: FormSubmitEvent<CreateSchema>) {
	const body = {
		...event.data,
		password: temporaryPassword.value ? event.data.password : undefined,
	};
	const res = await withConfirmation(() => useAPI((api) => api.postAdminUsers({ body })));
	if (!res.success) {
		toast.add({ title: "Create failed", description: res.message, color: "error" });
		return;
	}

	createOpen.value = false;
	Object.assign(createForm, emptyCreateForm());
	passwordMode.value = "link";

	const link = res.data.password_link;
	if (link && !link.email_sent) {
		createdLink.value = link;
		createdUsername.value = res.data.username;
		linkOpen.value = true;
	} else {
		toast.add({
			title: "User created",
			description: link
				? `A link to choose a password went to ${res.data.email}.`
				: localLogin.value
					? undefined
					: "They sign in with a provider that links their email address.",
			color: "success",
		});
	}
	await refresh();
}
</script>

<template>
	<UDashboardPanel>
		<template #header>
			<DashboardPageHeader title="Users" icon="i-lucide-users" description="Manage users" />
		</template>

		<template #body>
			<DashboardPageBody>
				<div class="space-y-4">
					<div class="flex flex-wrap items-center gap-2">
						<UInput v-model="search" icon="i-lucide-search" placeholder="Search users..." class="w-64" />
						<USelect
							v-model="role"
							:items="[{ label: 'All roles', value: 'all' }, ...roleOptions]"
							class="w-36"
						/>
						<USelect
							v-model="status"
							:items="[
								{ label: 'All statuses', value: 'all' },
								{ label: 'Active', value: 'active' },
								{ label: 'Disabled', value: 'disabled' },
							]"
							class="w-36"
						/>
						<UButton
							icon="i-lucide-refresh-cw"
							variant="ghost"
							color="neutral"
							aria-label="Reload"
							:loading="loading"
							@click="refresh()"
						/>
						<UButton
							label="New User"
							icon="i-lucide-user-plus"
							color="primary"
							class="ms-auto"
							@click="createOpen = true"
						/>
					</div>

					<!-- Rows keyed by user: by position, a row's open dialog would go on with whoever a reload puts there. -->
					<UTable
						:data="data?.items ?? []"
						:columns="columns"
						:get-row-id="(user) => String(user.id)"
						:loading="loading"
						class="w-full"
					>
						<template #username-cell="{ row }">
							<NuxtLink :to="`/dashboard/admin/users/${row.original.id}`" class="flex items-center gap-2">
								<Gravatar :email="row.original.email" :alt="row.original.display_name" size="sm" />
								<div>
									<div class="font-medium">{{ row.original.username }}</div>
									<div class="text-xs text-slate-400">{{ row.original.display_name }}</div>
								</div>
							</NuxtLink>
						</template>

						<template #email-cell="{ row }">
							<span class="text-slate-400">{{ row.original.email }}</span>
							<UIcon
								v-if="row.original.email_verified_at"
								name="i-lucide-badge-check"
								class="ms-1 align-middle text-emerald-400"
								aria-label="Verified"
							/>
						</template>

						<template #role-cell="{ row }">
							<UBadge :color="getRoleColor(row.original.role)" variant="soft">{{ row.original.role }}</UBadge>
						</template>

						<template #status-cell="{ row }">
							<UBadge v-if="row.original.disabled_at" color="error" variant="soft">disabled</UBadge>
							<UBadge v-else-if="row.original.temporary_password_expires_at" color="warning" variant="soft">
								temporary password
							</UBadge>
							<UBadge v-else color="success" variant="soft">active</UBadge>
						</template>

						<template #last_login_at-cell="{ row }">
							<span class="text-sm text-slate-400">{{ formatRelativeTime(row.original.last_login_at) }}</span>
						</template>

						<template #actions-cell="{ row }">
							<DashboardAdminUserActions
								:user="row.original"
								:is-self="row.original.id === currentUser?.id"
								@changed="refresh()"
								@deleted="refresh()"
							/>
						</template>

						<template #empty>
							<div class="py-8 text-center text-slate-400">No users match.</div>
						</template>
					</UTable>

					<div v-if="(data?.total ?? 0) > PAGE_SIZE" class="flex justify-center">
						<UPagination v-model:page="page" :total="data?.total ?? 0" :items-per-page="PAGE_SIZE" />
					</div>
				</div>
			</DashboardPageBody>
		</template>
	</UDashboardPanel>

	<!-- Create user -->
	<DashboardModal v-model:open="createOpen" title="Create User" icon="i-lucide-user-plus">
		<UForm :schema="createSchema" :state="createForm" :validate="validateCreate" class="space-y-4" @submit="handleCreate">
			<UFormField label="Username" name="username" required>
				<UInput v-model="createForm.username" placeholder="johndoe" class="w-full" />
			</UFormField>
			<UFormField label="Display Name" name="display_name" required>
				<UInput v-model="createForm.display_name" placeholder="John Doe" class="w-full" />
			</UFormField>
			<UFormField label="Email" name="email" required>
				<UInput v-model="createForm.email" type="email" placeholder="john@example.com" class="w-full" />
			</UFormField>
			<UFormField label="Role" name="role" required>
				<USelect v-model="createForm.role" :items="roleOptions" class="w-full" />
			</UFormField>
			<UFormField v-if="localLogin" label="Password">
				<URadioGroup v-model="passwordMode" :items="passwordModes" />
			</UFormField>
			<p v-else class="text-sm text-slate-400">
				Password sign-in is off: the user signs in with a provider that links their email address.
			</p>
			<UFormField
				v-if="temporaryPassword"
				label="Temporary password"
				name="password"
				description="15–128 characters. Common passwords are refused. Stops working after 72 hours."
				required
			>
				<UInput v-model="createForm.password" type="password" class="w-full" />
			</UFormField>

			<div class="flex justify-end gap-2 pt-4">
				<UButton label="Cancel" color="neutral" variant="ghost" @click="createOpen = false" />
				<UButton type="submit" label="Create" color="primary" loading-auto />
			</div>
		</UForm>
	</DashboardModal>

	<DashboardAdminLinkModal
		v-model:open="linkOpen"
		:link="createdLink"
		title="Password link"
		:description="`With this link ${createdUsername} chooses a password; anyone who has it can.`"
	/>
</template>
