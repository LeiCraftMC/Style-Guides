<script setup lang="ts">
/**
 * DashboardPasswordModal — asks for the current password before a change that needs it. Opened by
 * `useCurrentPassword()` through `useOverlay`. `run` gets the password and returns whether the
 * modal may close: after a wrong one it stays open. Closes with `true` once `run` succeeded, and
 * with nothing when dismissed, which it can't be while `run` is on its way: the change goes on.
 */
const props = defineProps<{
	title: string;
	run: (password: string) => Promise<boolean>;
}>();

const emit = defineEmits<{ close: [done?: boolean] }>();
// Opened and closed by `useOverlay`.
const open = defineModel<boolean>("open", { default: false });

const password = ref("");
const loading = ref(false);

async function submit() {
	if (!password.value || loading.value) return;
	loading.value = true;
	const done = await props.run(password.value);
	loading.value = false;
	if (done) emit("close", true);
}
</script>

<template>
	<DashboardModal
		v-model:open="open"
		:title="props.title"
		icon="i-lucide-lock"
		:dismissible="!loading"
		:close="!loading"
	>
		<form class="space-y-4" @submit.prevent="submit">
			<UFormField label="Current password" required>
				<UInput
					v-model="password"
					type="password"
					autocomplete="current-password"
					autofocus
					class="w-full"
				/>
			</UFormField>
			<div class="flex justify-end gap-2 pt-2">
				<UButton
					label="Cancel"
					color="neutral"
					variant="ghost"
					:disabled="loading"
					@click="emit('close')"
				/>
				<UButton type="submit" label="Continue" color="primary" :loading="loading" />
			</div>
		</form>
	</DashboardModal>
</template>
