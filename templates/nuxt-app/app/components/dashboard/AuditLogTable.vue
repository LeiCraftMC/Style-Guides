<script setup lang="ts">
/**
 * The audit log, newest first, a page at a time. Click an actor or a user target to filter by it.
 * With `userId`, only entries by or about that user (the user detail page's activity tab).
 */
import type { TableColumn } from "@nuxt/ui";
import type { AuditLogEntry, AuditLogQuery } from "~/utils/featureTypes";

const props = defineProps<{
	userId?: number;
}>();

const toast = useToast();

const columns: TableColumn<AuditLogEntry>[] = [
	{ accessorKey: "created_at", header: "Time" },
	{ id: "actor", header: "Actor" },
	{ accessorKey: "action", header: "Action" },
	{ id: "target", header: "Target" },
	{ accessorKey: "outcome", header: "Outcome" },
	{ id: "details", header: "Details" },
	{ accessorKey: "ip", header: "Address" },
];

const filters = reactive({
	action: "all",
	outcome: "all",
	actor: null as { userID: number; label: string } | null,
	target: null as { type: AuditLogQuery["target_type"]; id: string; label: string } | null,
});

const hasFilters = computed(
	() =>
		filters.action !== "all" ||
		filters.outcome !== "all" ||
		filters.actor !== null ||
		filters.target !== null,
);

function clearFilters() {
	filters.action = "all";
	filters.outcome = "all";
	filters.actor = null;
	filters.target = null;
}

function buildQuery(before: number | null): AuditLogQuery {
	return {
		limit: 50,
		before: before ?? undefined,
		user_id: props.userId,
		action: filters.action === "all" ? undefined : filters.action,
		outcome: filters.outcome === "all" ? undefined : (filters.outcome as AuditLogQuery["outcome"]),
		actor_user_id: filters.actor?.userID,
		target_type: filters.target?.type,
		target_id: filters.target?.id,
	};
}

const entries = ref<AuditLogEntry[]>([]);
const nextCursor = ref<number | null>(null);
const loading = ref(false);
// Counts the loads: an answer that arrives after a newer load started is dropped, so a slow page for
// an old filter can't replace or extend the entries of the current one.
let latestLoad = 0;

/** Load the first page, or with `more` the page after the entries shown. */
async function load(more = false) {
	const cursor = more ? nextCursor.value : null;
	if (more && cursor === null) return;
	const thisLoad = ++latestLoad;
	loading.value = true;
	const res = await useAPI((api) => api.getAdminAuditLog({ query: buildQuery(cursor) }));
	if (thisLoad !== latestLoad) return;
	loading.value = false;

	if (!res.success) {
		toast.add({ title: "Failed to load the audit log", description: res.message, color: "error" });
		return;
	}
	entries.value = more ? [...entries.value, ...res.data.items] : res.data.items;
	nextCursor.value = res.data.next_cursor;
}

// Another filter starts again at its first page: the shown entries and the cursor were the old one's.
watch(
	[filters, () => props.userId],
	() => {
		entries.value = [];
		nextCursor.value = null;
		load();
	},
	{ deep: true },
);
onMounted(() => load());

function actorLabel(entry: AuditLogEntry) {
	switch (entry.actor_type) {
		case "system":
			return "System";
		case "anonymous":
			return "Anonymous";
		default:
			return entry.actor_label ?? `#${entry.actor_user_id}`;
	}
}

function filterByActor(entry: AuditLogEntry) {
	if (entry.actor_user_id === null) return;
	filters.actor = { userID: entry.actor_user_id, label: actorLabel(entry) };
}

function targetLabel(entry: AuditLogEntry) {
	if (!entry.target_type) return null;
	const name = entry.target_label ?? entry.target_id;
	switch (entry.target_type) {
		case "user":
			return name;
		case "api_key":
			return `API key "${name}"`;
		case "invitation":
			return `Invitation for ${name}`;
		case "signup":
			return `Sign-up of ${name}`;
		case "passkey":
			return `Passkey "${name}"`;
		case "session":
			return `Session ${name?.slice(0, 8)}…`;
		default:
			return `${entry.target_type} ${name}`;
	}
}

function filterByTarget(entry: AuditLogEntry) {
	if (!entry.target_type || !entry.target_id) return;
	filters.target = {
		// Stored as text; the filter accepts the target types the backend writes.
		type: entry.target_type as AuditLogQuery["target_type"],
		id: entry.target_id,
		label: targetLabel(entry) ?? entry.target_id,
	};
}
</script>

<template>
	<div class="space-y-4">
		<div class="flex flex-wrap items-center gap-2">
			<USelect v-model="filters.action" :items="AUDIT_ACTION_GROUPS" class="w-52" />
			<USelect v-model="filters.outcome" :items="AUDIT_OUTCOMES" class="w-40" />

			<UBadge v-if="filters.actor" color="neutral" variant="outline" class="gap-1">
				Actor: {{ filters.actor.label }}
				<UButton
					icon="i-lucide-x"
					size="xs"
					variant="link"
					color="neutral"
					aria-label="Remove the actor filter"
					@click="filters.actor = null"
				/>
			</UBadge>
			<UBadge v-if="filters.target" color="neutral" variant="outline" class="gap-1">
				Target: {{ filters.target.label }}
				<UButton
					icon="i-lucide-x"
					size="xs"
					variant="link"
					color="neutral"
					aria-label="Remove the target filter"
					@click="filters.target = null"
				/>
			</UBadge>

			<UButton v-if="hasFilters" label="Clear filters" variant="ghost" color="neutral" @click="clearFilters" />
			<UButton
				icon="i-lucide-refresh-cw"
				variant="ghost"
				color="neutral"
				class="ms-auto"
				aria-label="Reload"
				:loading="loading"
				@click="load()"
			/>
		</div>

		<UTable :data="entries" :columns="columns" :loading="loading" class="w-full">
			<template #created_at-cell="{ row }">
				<span class="whitespace-nowrap text-sm">{{ formatDate(row.original.created_at) }}</span>
			</template>

			<template #actor-cell="{ row }">
				<UButton
					v-if="row.original.actor_user_id !== null && !filters.actor"
					:label="actorLabel(row.original)"
					variant="link"
					color="neutral"
					class="p-0"
					@click="filterByActor(row.original)"
				/>
				<span v-else class="text-slate-400">{{ actorLabel(row.original) }}</span>
				<span v-if="row.original.actor_type === 'api_key'" class="ms-1 text-xs text-slate-500">(API key)</span>
			</template>

			<template #action-cell="{ row }">
				<span class="font-medium">{{ auditActionLabel(row.original.action) }}</span>
			</template>

			<template #target-cell="{ row }">
				<template v-if="targetLabel(row.original)">
					<UButton
						v-if="!filters.target"
						:label="targetLabel(row.original) ?? ''"
						variant="link"
						color="neutral"
						class="p-0"
						@click="filterByTarget(row.original)"
					/>
					<span v-else>{{ targetLabel(row.original) }}</span>
				</template>
				<span v-else class="text-slate-500">-</span>
			</template>

			<template #outcome-cell="{ row }">
				<UBadge :color="auditOutcomeColor(row.original.outcome)" variant="soft">
					{{ row.original.outcome }}
				</UBadge>
			</template>

			<template #details-cell="{ row }">
				<div class="space-y-0.5 text-sm text-slate-400">
					<div v-for="line in auditDetailLines(row.original.details)" :key="line">{{ line }}</div>
				</div>
			</template>

			<template #ip-cell="{ row }">
				<span class="font-mono text-sm text-slate-400">{{ row.original.ip ?? "-" }}</span>
			</template>

			<template #empty>
				<div class="py-8 text-center text-slate-400">No entries</div>
			</template>
		</UTable>

		<div v-if="nextCursor !== null" class="flex justify-center">
			<UButton label="Load more" variant="outline" color="neutral" :loading="loading" @click="load(true)" />
		</div>
	</div>
</template>
