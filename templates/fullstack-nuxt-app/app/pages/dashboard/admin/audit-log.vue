<script setup lang="ts">
// Admin-only: `auth.global.ts` redirects non-admins away from /dashboard/admin/*.
definePageMeta({
	layout: "dashboard",
});

useSeoMeta({
	title: "Audit Log | ProjectName",
	description: "Sign-ins, password and API key changes, and admin actions",
});
</script>

<template>
	<UDashboardPanel>
		<template #header>
			<DashboardPageHeader
				title="Audit Log"
				icon="i-lucide-scroll-text"
				description="Sign-ins, password and API key changes, and admin actions"
			/>
		</template>

		<template #body>
			<DashboardPageBody>
				<DashboardAuditLogTable />
			</DashboardPageBody>
		</template>
	</UDashboardPanel>
</template>
