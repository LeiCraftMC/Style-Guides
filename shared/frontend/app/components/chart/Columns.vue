<script setup lang="ts">
/**
 * Single-series column chart for a handful of buckets such as days or months (docs/15 › Charts).
 * Columns are at most 24px wide with a 4px rounded cap and 2px gaps. The chart is one tab stop:
 * the arrow keys, Home and End move between the columns, and the focused one shows a tooltip with
 * its exact value. The data is repeated in a screen-reader table.
 */
const props = withDefaults(
	defineProps<{
		items: { key: string; label: string; value: number; title?: string }[];
		/** What is counted: the accessible name and the data table's caption. */
		label: string;
		loading?: boolean;
	}>(),
	{
		loading: false,
	},
);

/** Round the scale up to 1/2/5 × 10ⁿ, so the top tick is a clean number. */
const scaleMax = computed(() => {
	// One pass, not Math.max(...values): spreading a long series overflows the call stack.
	let max = 1;
	for (const item of props.items) max = Math.max(max, item.value);
	const magnitude = 10 ** Math.floor(Math.log10(max));
	const step = [1, 2, 5, 10].find((s) => s * magnitude >= max) ?? 10;
	return step * magnitude;
});

/** The first, middle and last column's labels, each under its column's centre. */
const axisLabels = computed(() => {
	const last = props.items.length - 1;
	return [...new Set([0, Math.floor(last / 2), last])].flatMap((index) => {
		const item = props.items[index];
		return item ? [{ ...item, left: ((index + 0.5) / props.items.length) * 100 }] : [];
	});
});

const list = useTemplateRef<HTMLDivElement>("list");
// The column that holds the chart's one tab stop: the one focused last, the latest at first.
const activeIndex = ref<number | null>(null);
const tabStop = computed(() => Math.min(activeIndex.value ?? Infinity, props.items.length - 1));

function onKeydown(event: KeyboardEvent, index: number) {
	// With a modifier the keys are the browser's: Alt+Left goes back, Ctrl+Home scrolls to the top.
	if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;

	const last = props.items.length - 1;
	const targets: Record<string, number> = {
		ArrowLeft: Math.max(0, index - 1),
		ArrowRight: Math.min(last, index + 1),
		Home: 0,
		End: last,
	};
	const target = targets[event.key];
	if (target === undefined) return;
	event.preventDefault();
	activeIndex.value = target;
	list.value?.querySelectorAll<HTMLElement>(":scope > [role='listitem']")[target]?.focus();
}

/** 1,234,567: the exact value, for the tooltip. */
function formatExact(value: number) {
	return value.toLocaleString("en-US", { maximumFractionDigits: 20 });
}

/** 1,234 and, from 10,000 on, 12.3K, for the axis. */
function formatCount(value: number) {
	return new Intl.NumberFormat("en-US", {
		notation: value >= 10_000 ? "compact" : "standard",
		maximumFractionDigits: 1,
	}).format(value);
}
</script>

<template>
	<div :class="['transition-opacity', loading ? 'opacity-50' : '']">
		<div class="flex gap-2">
			<div
				class="flex h-36 w-8 shrink-0 flex-col justify-between text-right text-xs tabular-nums text-slate-500"
				aria-hidden="true"
			>
				<span class="-translate-y-1/2">{{ formatCount(scaleMax) }}</span>
				<span class="translate-y-1/2">0</span>
			</div>

			<div
				ref="list"
				class="relative flex h-36 flex-1 items-end gap-0.5 border-b border-slate-800"
				role="list"
				:aria-label="label"
			>
				<div class="pointer-events-none absolute inset-x-0 top-0 border-t border-slate-800/70" />

				<UTooltip
					v-for="(item, index) in items"
					:key="item.key"
					:text="`${item.title ?? item.label}: ${formatExact(item.value)}`"
					:content="{ side: 'top' }"
				>
					<div
						class="group flex h-full min-w-0 flex-1 items-end justify-center outline-none"
						:tabindex="index === tabStop ? 0 : -1"
						role="listitem"
						:aria-label="`${item.title ?? item.label}: ${item.value}`"
						@keydown="onKeydown($event, index)"
						@focus="activeIndex = index"
					>
						<div
							class="w-full max-w-6 rounded-t bg-primary-500 transition-colors group-hover:bg-primary-300 group-focus-visible:bg-primary-300"
							:style="{
								height: `${(item.value / scaleMax) * 100}%`,
								minHeight: item.value > 0 ? '2px' : '0',
							}"
						/>
					</div>
				</UTooltip>
			</div>
		</div>

		<div class="relative mt-1 ml-10 h-4 text-xs text-slate-500" aria-hidden="true">
			<span
				v-for="item in axisLabels"
				:key="item.key"
				class="absolute top-0 -translate-x-1/2 whitespace-nowrap"
				:style="{ left: `${item.left}%` }"
			>
				{{ item.label }}
			</span>
		</div>

		<!-- Around the table, not on it: a table's caption stays visible with `sr-only`. -->
		<div class="sr-only">
			<table>
				<caption>{{ label }}</caption>
				<tbody>
					<tr v-for="item in items" :key="item.key">
						<th scope="row">{{ item.title ?? item.label }}</th>
						<td>{{ item.value }}</td>
					</tr>
				</tbody>
			</table>
		</div>
	</div>
</template>
