<script setup lang="ts">
import { useUserInfoStore } from "~/composables/stores/useUserStore";

// Admin-only: `auth.global.ts` redirects non-admins away from /dashboard/admin/*.
definePageMeta({
	layout: "dashboard",
});

const route = useRoute();
const toast = useToast();
const userId = Number(route.params.id);
const currentUser = await useUserInfoStore().use();

const { data: user, refresh } = await useAPILazyAsyncData(`admin-user-${userId}`, async () => {
	const res = await useAPI((api) => api.getAdminUsersByUserId({ path: { userId } }));
	if (!res.success) {
		toast.add({ title: "Failed to load the user", description: res.message, color: "error" });
		return null;
	}
	return res.data;
});

useSeoMeta({
	title: () => `${user.value?.username ?? "User"} | ProjectName`,
	description: "Manage a user",
});

async function onDeleted() {
	await navigateTo("/dashboard/admin/users");
}
</script>

<template>
	<UDashboardPanel>
		<template #header>
			<DashboardPageHeader
				icon="i-lucide-user"
				:breadcrumb-items="[
					{ label: 'Users', to: '/dashboard/admin/users' },
					{ label: user?.username ?? '…' },
				]"
			/>
		</template>

		<template #body>
			<DashboardPageBody>
				<div v-if="user" class="space-y-6">
					<DashboardSectionCard title="Account" icon="i-lucide-user">
						<div class="space-y-6">
							<div class="flex items-center gap-4">
								<Gravatar :email="user.email" :alt="user.display_name" size="xl" />
								<div>
									<div class="text-lg font-semibold text-white">{{ user.display_name }}</div>
									<div class="text-sm text-slate-400">@{{ user.username }}</div>
								</div>
							</div>

							<UAlert
								v-if="user.disabled_at"
								color="error"
								variant="soft"
								icon="i-lucide-user-x"
								:title="`Disabled ${formatDate(user.disabled_at)}`"
								:description="user.disabled_reason ?? 'No reason given.'"
							/>
							<UAlert
								v-if="user.temporary_password_expires_at"
								color="warning"
								variant="soft"
								icon="i-lucide-key-round"
								title="Temporary password"
								:description="`Has to be changed at the next sign-in; stops working ${formatDate(user.temporary_password_expires_at)}.`"
							/>

							<dl class="grid grid-cols-1 gap-x-6 gap-y-4 text-sm sm:grid-cols-2">
								<div>
									<dt class="text-slate-400">Email</dt>
									<dd class="mt-1 text-white">
										{{ user.email }}
										<UBadge v-if="user.email_verified_at" color="success" variant="soft" class="ms-1">verified</UBadge>
										<UBadge v-else-if="user.email_set_by_admin" color="neutral" variant="soft" class="ms-1">set by an admin</UBadge>
										<UBadge v-else color="neutral" variant="soft" class="ms-1">not verified</UBadge>
									</dd>
								</div>
								<div>
									<dt class="text-slate-400">Role</dt>
									<dd class="mt-1">
										<UBadge :color="getRoleColor(user.role)" variant="soft">{{ user.role }}</UBadge>
									</dd>
								</div>
								<div>
									<dt class="text-slate-400">Created</dt>
									<dd class="mt-1 text-white">{{ formatDate(user.created_at) }}</dd>
								</div>
								<div>
									<dt class="text-slate-400">Last sign-in</dt>
									<dd class="mt-1 text-white">{{ formatDate(user.last_login_at) }}</dd>
								</div>
								<div>
									<dt class="text-slate-400">Active sessions</dt>
									<dd class="mt-1 text-white">{{ user.active_sessions }}</dd>
								</div>
								<div>
									<dt class="text-slate-400">API keys</dt>
									<dd class="mt-1 text-white">{{ user.api_keys }}</dd>
								</div>
								<div>
									<dt class="text-slate-400">Two-factor</dt>
									<dd class="mt-1 text-white">
										<template v-if="user.two_factor.enabled">
											{{
												[
													user.two_factor.totp ? "authenticator app" : null,
													user.two_factor.passkeys ? `${user.two_factor.passkeys} passkeys` : null,
												]
													.filter(Boolean)
													.join(", ")
											}}; {{ user.two_factor.recovery_codes_left }} recovery codes left
										</template>
										<template v-else>Off</template>
									</dd>
								</div>
								<div v-if="user.providers.length" class="sm:col-span-2">
									<dt class="text-slate-400">Sign-in providers</dt>
									<dd class="mt-1 text-white">
										<DashboardAdminUserProviders
											:user="user"
											:is-self="user.id === currentUser?.id"
											@changed="refresh()"
										/>
									</dd>
								</div>
							</dl>

							<DashboardAdminUserActions
								:user="user"
								:is-self="user.id === currentUser?.id"
								:two-factor-enabled="user.two_factor.enabled || user.two_factor.recovery_codes_left > 0"
								layout="buttons"
								@changed="refresh()"
								@deleted="onDeleted"
							/>
						</div>
					</DashboardSectionCard>

					<DashboardSectionCard
						title="Activity"
						description="Audit log entries by or about this user"
						icon="i-lucide-scroll-text"
					>
						<DashboardAuditLogTable :user-id="user.id" />
					</DashboardSectionCard>
				</div>
			</DashboardPageBody>
		</template>
	</UDashboardPanel>
</template>
