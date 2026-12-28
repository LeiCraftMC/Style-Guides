<script setup lang="ts">
/**
 * Sign-ups that wait for an admin (registration "approval"): their address is confirmed, but they
 * aren't accounts yet. Approving creates the account; the person hears of either decision by email.
 * See docs/10-auth.md › Registration.
 */
import type { TableColumn } from "@nuxt/ui";
import type { Signup, SignupListQuery } from "~/utils/featureTypes";

// Admin-only: `auth.global.ts` redirects non-admins away from /dashboard/admin/*.
definePageMeta({
	layout: "dashboard",
});

useSeoMeta({
	title: "Sign-ups | ProjectName",
	description: "Sign-ups that wait for your decision",
});

const toast = useToast();
const { data: authMethods } = await useAuthMethods();

const columns: TableColumn<Signup>[] = [
	{ accessorKey: "username", header: "User" },
	{ accessorKey: "email", header: "Email" },
	{ accessorKey: "created_at", header: "Signed up" },
	{ accessorKey: "expires_at", header: "Expires" },
	{ id: "actions", header: "" },
];

const PAGE_SIZE = 25;
const page = ref(1);

const query = computed<SignupListQuery>(() => ({
	limit: PAGE_SIZE,
	offset: (page.value - 1) * PAGE_SIZE,
}));

const { data, loading, refresh } = await useAPILazyAsyncData("admin-signups", async () => {
	const res = await useAPI((api) => api.getAdminSignups({ query: query.value }));
	if (!res.success) {
		toast.add({ title: "Failed to load sign-ups", description: res.message, color: "error" });
		return { items: [] as Signup[], total: 0 };
	}
	return res.data;
});

watch(query, () => refresh(), { deep: true });
usePageInRange(data, page, PAGE_SIZE);

async function approve(signup: Signup) {
	const res = await useAPI((api) =>
		api.postAdminSignupsBySignupIdApprove({ path: { signupId: signup.id } }),
	);
	if (!res.success) {
		toast.add({ title: "Approving failed", description: res.message, color: "error" });
		// 404: another admin decided it meanwhile, or it expired.
		if ((res.code as number) === 404) await refresh();
		return;
	}
	toast.add({
		title: "Sign-up approved",
		description: `${signup.username} can sign in now and was told by email.`,
		color: "success",
	});
	await refresh();
}

// Reject
const rejectOpen = ref(false);
const rejectTarget = ref<Signup | null>(null);

function openReject(signup: Signup) {
	rejectTarget.value = signup;
	rejectOpen.value = true;
}

const rejectWarning = computed(() => {
	const target = rejectTarget.value;
	return target
		? `The sign-up of "${target.username}" is deleted, and ${target.email} is told by email.`
		: "";
});

async function onReject() {
	const target = rejectTarget.value;
	if (!target) return;
	const res = await useAPI((api) =>
		api.postAdminSignupsBySignupIdReject({ path: { signupId: target.id } }),
	);
	if (!res.success) {
		toast.add({ title: "Rejecting failed", description: res.message, color: "error" });
		// 404: another admin decided it meanwhile, or it expired. Nothing is left to reject.
		if ((res.code as number) === 404) return refresh();
		// Throwing keeps the modal open (see DashboardDeleteModal).
		throw new Error(res.message);
	}
	toast.add({ title: "Sign-up rejected", color: "success" });
	await refresh();
}
</script>

<template>
	<UDashboardPanel>
		<template #header>
			<DashboardPageHeader
				title="Sign-ups"
				icon="i-lucide-user-plus"
				description="Sign-ups that wait for your decision"
			/>
		</template>

		<template #body>
			<DashboardPageBody>
				<div class="space-y-4">
					<UAlert
						v-if="authMethods?.registration === 'closed'"
						color="neutral"
						variant="soft"
						icon="i-lucide-info"
						title="Registration is closed"
						description="No new sign-ups come in. The ones below are from before; they expire on their own."
					/>

					<div class="flex flex-wrap items-center gap-2">
						<UButton
							icon="i-lucide-refresh-cw"
							variant="ghost"
							color="neutral"
							aria-label="Reload"
							:loading="loading"
							@click="refresh()"
						/>
					</div>

					<UTable :data="data?.items ?? []" :columns="columns" :loading="loading" class="w-full">
						<template #username-cell="{ row }">
							<div class="flex flex-col">
								<span class="font-medium text-white">{{ row.original.display_name }}</span>
								<span class="text-sm text-slate-400">@{{ row.original.username }}</span>
							</div>
						</template>

						<template #created_at-cell="{ row }">
							<span class="text-sm text-slate-400">{{ formatDate(row.original.created_at) }}</span>
						</template>

						<template #expires_at-cell="{ row }">
							<span class="text-sm text-slate-400">{{ formatDate(row.original.expires_at) }}</span>
						</template>

						<template #actions-cell="{ row }">
							<div class="flex justify-end gap-1">
								<UButton
									label="Approve"
									icon="i-lucide-check"
									size="xs"
									variant="ghost"
									color="success"
									loading-auto
									@click="approve(row.original)"
								/>
								<UButton
									label="Reject"
									icon="i-lucide-x"
									size="xs"
									variant="ghost"
									color="error"
									@click="openReject(row.original)"
								/>
							</div>
						</template>

						<template #empty>
							<div class="py-8 text-center text-slate-400">No sign-ups.</div>
						</template>
					</UTable>

					<div v-if="(data?.total ?? 0) > PAGE_SIZE" class="flex justify-center">
						<UPagination v-model:page="page" :total="data?.total ?? 0" :items-per-page="PAGE_SIZE" />
					</div>
				</div>
			</DashboardPageBody>
		</template>
	</UDashboardPanel>

	<DashboardDeleteModal
		v-model:open="rejectOpen"
		title="Reject Sign-up"
		:warning-text="rejectWarning"
		:on-delete="onReject"
	/>
</template>
