<script setup lang="ts">
import type { FormSubmitEvent, TableColumn } from "@nuxt/ui";
import type { z } from "zod";
import { zPostAdminInvitationsBody } from "~/api-client/zod.gen";
import type { Invitation, InvitationDelivery, InvitationListQuery } from "~/utils/featureTypes";

// Admin-only: `auth.global.ts` redirects non-admins away from /dashboard/admin/*.
definePageMeta({
	layout: "dashboard",
});

useSeoMeta({
	title: "Invitations | ProjectName",
	description: "Invite people to create an account",
});

const toast = useToast();
// Invited accounts sign in with a password, so invitations are off without password sign-in.
const { data: authMethods } = await useAuthMethods();
const localLogin = computed(() => authMethods.value?.local_login !== false);
// Inviting an admin, also again, needs the acting admin's second factor confirmed (docs/10 › Account
// states and user management): asked for when the API wants it, over the open form.
const { withConfirmation } = useSecondFactorConfirmation();

const columns: TableColumn<Invitation>[] = [
	{ accessorKey: "email", header: "Email" },
	{ accessorKey: "role", header: "Role" },
	{ accessorKey: "status", header: "Status" },
	{ accessorKey: "created_at", header: "Sent" },
	{ id: "until", header: "Expires / accepted" },
	{ id: "actions", header: "" },
];

const statusColors = {
	pending: "primary",
	accepted: "success",
	expired: "neutral",
} as const;

const PAGE_SIZE = 25;
const status = ref<"all" | Invitation["status"]>("all");
const page = ref(1);

watch(status, () => {
	page.value = 1;
});

const query = computed<InvitationListQuery>(() => ({
	limit: PAGE_SIZE,
	offset: (page.value - 1) * PAGE_SIZE,
	status: status.value === "all" ? undefined : status.value,
}));

const { data, loading, refresh } = await useAPILazyAsyncData("admin-invitations", async () => {
	const res = await useAPI((api) => api.getAdminInvitations({ query: query.value }));
	if (!res.success) {
		toast.add({ title: "Failed to load invitations", description: res.message, color: "error" });
		return { items: [] as Invitation[], total: 0 };
	}
	return res.data;
});

watch(query, () => refresh(), { deep: true });
usePageInRange(data, page, PAGE_SIZE);

// The link, when an invitation couldn't be emailed.
const linkOpen = ref(false);
const link = ref<InvitationDelivery | null>(null);
const linkEmail = ref("");

function showDelivery(email: string, delivery: InvitationDelivery) {
	if (delivery.email_sent) {
		toast.add({ title: "Invitation sent", description: `Emailed to ${email}.`, color: "success" });
		return;
	}
	link.value = delivery;
	linkEmail.value = email;
	linkOpen.value = true;
}

// Invite
const createOpen = ref(false);
// Referenced here (not only in the template) so Biome keeps it a value import.
const createSchema = zPostAdminInvitationsBody;
type CreateSchema = z.output<typeof createSchema>;

function emptyCreateForm(): CreateSchema {
	return { email: "", role: "user", valid_for_days: 7 };
}
const createForm = reactive<CreateSchema>(emptyCreateForm());

const roleOptions = [
	{ label: "User", value: "user" },
	{ label: "Admin", value: "admin" },
];
const validityOptions = [1, 3, 7, 14, 30].map((days) => ({
	label: days === 1 ? "1 day" : `${days} days`,
	value: days,
}));

async function handleCreate(event: FormSubmitEvent<CreateSchema>) {
	const res = await withConfirmation(() =>
		useAPI((api) => api.postAdminInvitations({ body: event.data })),
	);
	if (!res.success) {
		toast.add({ title: "Invitation failed", description: res.message, color: "error" });
		return;
	}
	createOpen.value = false;
	Object.assign(createForm, emptyCreateForm());
	showDelivery(res.data.email ?? event.data.email, res.data.delivery);
	await refresh();
}

async function resend(invitation: Invitation) {
	const res = await withConfirmation(() =>
		useAPI((api) =>
			api.postAdminInvitationsByInvitationIdResend({ path: { invitationId: invitation.id } }),
		),
	);
	if (!res.success) {
		toast.add({ title: "Sending failed", description: res.message, color: "error" });
		return;
	}
	showDelivery(invitation.email ?? "", res.data);
	await refresh();
}

// Revoke
const revokeOpen = ref(false);
const revokeTarget = ref<Invitation | null>(null);

function openRevoke(invitation: Invitation) {
	revokeTarget.value = invitation;
	revokeOpen.value = true;
}

async function onRevoke() {
	const target = revokeTarget.value;
	if (!target) return;
	const res = await useAPI((api) =>
		api.deleteAdminInvitationsByInvitationId({ path: { invitationId: target.id } }),
	);
	if (!res.success) {
		toast.add({ title: "Revoking failed", description: res.message, color: "error" });
		// Throwing keeps the modal open (see DashboardDeleteModal).
		throw new Error(res.message);
	}
	toast.add({ title: "Invitation revoked", color: "success" });
	await refresh();
}
</script>

<template>
	<UDashboardPanel>
		<template #header>
			<DashboardPageHeader
				title="Invitations"
				icon="i-lucide-mail-plus"
				description="Invite people to create an account"
			/>
		</template>

		<template #body>
			<DashboardPageBody>
				<div class="space-y-4">
					<UAlert
						v-if="!localLogin"
						color="info"
						variant="soft"
						icon="i-lucide-info"
						title="Invitations are off"
						description="Password sign-in is turned off (AUTH_LOCAL_LOGIN), and invited accounts sign in with a password. People sign in with a provider instead."
					/>
					<div class="flex flex-wrap items-center gap-2">
						<USelect
							v-model="status"
							:items="[
								{ label: 'All', value: 'all' },
								{ label: 'Pending', value: 'pending' },
								{ label: 'Accepted', value: 'accepted' },
								{ label: 'Expired', value: 'expired' },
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
							label="Invite"
							icon="i-lucide-mail-plus"
							color="primary"
							class="ms-auto"
							:disabled="!localLogin"
							@click="createOpen = true"
						/>
					</div>

					<UTable :data="data?.items ?? []" :columns="columns" :loading="loading" class="w-full">
						<template #email-cell="{ row }">
							<span v-if="row.original.email">{{ row.original.email }}</span>
							<span v-else class="text-slate-500">address removed</span>
						</template>

						<template #role-cell="{ row }">
							<UBadge :color="getRoleColor(row.original.role)" variant="soft">{{ row.original.role }}</UBadge>
						</template>

						<template #status-cell="{ row }">
							<UBadge :color="statusColors[row.original.status]" variant="soft">{{ row.original.status }}</UBadge>
						</template>

						<template #created_at-cell="{ row }">
							<span class="text-sm text-slate-400">{{ formatDate(row.original.created_at) }}</span>
						</template>

						<template #until-cell="{ row }">
							<span class="text-sm text-slate-400">
								<template v-if="row.original.accepted_at">Accepted {{ formatDate(row.original.accepted_at) }}</template>
								<template v-else-if="row.original.status === 'expired'">Expired {{ formatDate(row.original.expires_at) }}</template>
								<template v-else>Expires {{ formatDate(row.original.expires_at) }}</template>
							</span>
						</template>

						<template #actions-cell="{ row }">
							<div class="flex justify-end gap-1">
								<template v-if="row.original.status !== 'accepted'">
									<UButton
										label="Send again"
										icon="i-lucide-send"
										size="xs"
										variant="ghost"
										color="neutral"
										loading-auto
										@click="resend(row.original)"
									/>
									<UButton
										label="Revoke"
										icon="i-lucide-x"
										size="xs"
										variant="ghost"
										color="error"
										@click="openRevoke(row.original)"
									/>
								</template>
								<UButton
									v-else-if="row.original.accepted_user_id"
									label="View user"
									icon="i-lucide-user"
									size="xs"
									variant="ghost"
									color="neutral"
									:to="`/dashboard/admin/users/${row.original.accepted_user_id}`"
								/>
							</div>
						</template>

						<template #empty>
							<div class="py-8 text-center text-slate-400">No invitations.</div>
						</template>
					</UTable>

					<div v-if="(data?.total ?? 0) > PAGE_SIZE" class="flex justify-center">
						<UPagination v-model:page="page" :total="data?.total ?? 0" :items-per-page="PAGE_SIZE" />
					</div>
				</div>
			</DashboardPageBody>
		</template>
	</UDashboardPanel>

	<!-- Invite -->
	<DashboardModal v-model:open="createOpen" title="Invite someone" icon="i-lucide-mail-plus">
		<UForm :schema="createSchema" :state="createForm" class="space-y-4" @submit="handleCreate">
			<UFormField label="Email" name="email" required>
				<UInput v-model="createForm.email" type="email" placeholder="jane@example.com" class="w-full" />
			</UFormField>
			<UFormField label="Role" name="role" required>
				<USelect v-model="createForm.role" :items="roleOptions" class="w-full" />
			</UFormField>
			<UFormField label="Valid for" name="valid_for_days" required>
				<USelect v-model="createForm.valid_for_days" :items="validityOptions" class="w-full" />
			</UFormField>

			<div class="flex justify-end gap-2 pt-4">
				<UButton label="Cancel" color="neutral" variant="ghost" @click="createOpen = false" />
				<UButton type="submit" label="Send invitation" color="primary" loading-auto />
			</div>
		</UForm>
	</DashboardModal>

	<DashboardAdminLinkModal
		v-model:open="linkOpen"
		:link="link"
		title="Invitation link"
		:description="`With this link ${linkEmail} creates an account; anyone who has it can.`"
	/>

	<DashboardDeleteModal
		v-model:open="revokeOpen"
		title="Revoke Invitation"
		:warning-text="`The invitation for &quot;${revokeTarget?.email ?? ''}&quot; stops working.`"
		:on-delete="onRevoke"
	/>
</template>
