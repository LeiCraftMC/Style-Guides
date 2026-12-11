<script setup lang="ts">
/**
 * Shows a link to choose a password that could not be emailed, so the admin can pass it on.
 * It is shown this once: the server keeps only its hash.
 */
import type { PasswordLink } from "~/utils/types";

const props = defineProps<{
	link: PasswordLink | null;
	username: string;
}>();

const open = defineModel<boolean>("open", { required: true });

const toast = useToast();

async function copyLink() {
	if (!props.link?.link) return;
	try {
		await navigator.clipboard.writeText(props.link.link);
		toast.add({ title: "Link copied", icon: "i-lucide-copy", color: "success" });
	} catch {
		toast.add({
			title: "Copying failed",
			description: "Select the link and copy it.",
			color: "error",
		});
	}
}
</script>

<template>
	<DashboardModal v-model:open="open" title="Password link" icon="i-lucide-link" icon-color="amber">
		<div class="space-y-4">
			<p class="text-sm text-slate-300">
				The link could not be emailed. Pass it on to <strong>{{ props.username }}</strong> over a channel
				you trust; anyone with it can set the account's password. It is shown only now.
			</p>

			<div class="flex items-center gap-2">
				<UInput :model-value="props.link?.link ?? ''" readonly class="w-full font-mono" />
				<UButton icon="i-lucide-copy" color="neutral" variant="outline" aria-label="Copy link" @click="copyLink" />
			</div>

			<p class="text-sm text-slate-400">Valid until {{ formatDate(props.link?.expires_at) }}.</p>

			<div class="flex justify-end pt-2">
				<UButton label="Done" color="primary" @click="open = false" />
			</div>
		</div>
	</DashboardModal>
</template>
