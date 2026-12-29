<script setup lang="ts">
/**
 * The sign-in providers linked to a user, for an admin, with a button to unlink each (not on the
 * admin's own account, whose security settings do that). Unlinking needs the acting admin's second
 * factor confirmed (docs/10 › Account states and user management). Emits `changed` afterwards.
 */
import type { AdminUserDetail } from "~/utils/featureTypes";

type Provider = AdminUserDetail["providers"][number];

const props = withDefaults(defineProps<{ user: AdminUserDetail; isSelf?: boolean }>(), {
	isSelf: false,
});

const emit = defineEmits<{ changed: [] }>();

const toast = useToast();
const { ensure: ensureSecondFactor, withConfirmation } = useSecondFactorConfirmation();

const open = ref(false);
const selected = ref<Provider | null>(null);
// Why the API refused it (409): the user would have no way to sign in.
const refusal = ref<string | null>(null);

async function openUnlink(provider: Provider) {
	if (!(await ensureSecondFactor())) return;
	selected.value = provider;
	refusal.value = null;
	open.value = true;
}

async function submitUnlink() {
	const provider = selected.value;
	if (!provider) return;
	const res = await withConfirmation(() =>
		useAPI((api) =>
			api.deleteAdminUsersByUserIdOidcByLinkId({
				path: { userId: props.user.id, linkId: provider.id },
			}),
		),
	);
	if (!res.success) {
		// Shown in the dialog, next to what unlinking would do.
		if ((res.code as number) === 409) {
			refusal.value = res.message;
			return;
		}
		toast.add({
			title: "Could not unlink the provider",
			description: res.message,
			icon: "i-lucide-alert-circle",
			color: "error",
		});
		return;
	}

	toast.add({ title: `${provider.name} unlinked`, color: "success" });
	open.value = false;
	emit("changed");
}
</script>

<template>
	<ul class="space-y-2">
		<li v-for="provider in user.providers" :key="provider.id" class="flex items-center justify-between gap-3">
			<span class="min-w-0 break-words">
				{{ provider.name }}<template v-if="provider.email"> ({{ provider.email }})</template>,
				{{ provider.last_used_at ? `last used ${formatRelativeTime(provider.last_used_at)}` : "never used" }}
			</span>
			<UButton
				v-if="!isSelf"
				label="Unlink"
				:aria-label="`Unlink ${provider.name}`"
				icon="i-lucide-unlink"
				color="neutral"
				variant="soft"
				size="xs"
				class="shrink-0"
				loading-auto
				@click="openUnlink(provider)"
			/>
		</li>
	</ul>

	<DashboardModal
		v-model:open="open"
		:title="`Unlink ${selected?.name ?? 'the provider'} from ${user.username}`"
		icon="i-lucide-unlink"
		icon-color="amber"
	>
		<div class="space-y-4">
			<p class="text-sm text-slate-300">
				{{ selected?.name }} can't sign in to this account anymore, and the user's sessions end. Their API
				keys keep working. Use this when the provider made the user's account anew, or when the
				linked one isn't theirs.
			</p>
			<p class="text-sm text-slate-300">
				If the provider links accounts by email, the next sign-in with this account's address links
				it again.
			</p>
			<UAlert
				v-if="refusal"
				color="error"
				variant="soft"
				icon="i-lucide-alert-circle"
				title="Not unlinked"
				:description="refusal"
			/>

			<div class="flex justify-end gap-2 pt-4">
				<UButton label="Cancel" color="neutral" variant="ghost" @click="open = false" />
				<UButton
					label="Unlink"
					color="warning"
					loading-auto
					:disabled="refusal !== null"
					@click="submitUnlink"
				/>
			</div>
		</div>
	</DashboardModal>
</template>
