<script setup lang="ts">
import type { ModalProps } from "@nuxt/ui";

interface Props extends /* @vue-ignore */ ModalProps {
	title: string;
	description?: string;
	icon?: string;
	iconColor?: "primary" | "info" | "amber" | "emerald" | "error" | "neutral";
	loading?: boolean;
	/** The dialog's max-width class; wider suits a form with an editor. */
	width?: string;
}

defineProps<Props>();

const open = defineModel<boolean>("open", { required: true });

// Static class names so Tailwind picks them up (no `text-${color}-400` interpolation).
const iconColorClasses: Record<NonNullable<Props["iconColor"]>, string> = {
	primary: "text-primary-400",
	info: "text-info",
	amber: "text-amber-400",
	emerald: "text-emerald-400",
	error: "text-red-400",
	neutral: "text-slate-400",
};
</script>

<template>
	<UModal
		v-model:open="open"
		:title="title"
		:description="description"
		:ui="{
			content: width ?? 'sm:max-w-lg',
			footer: 'justify-end',
		}"
	>
		<template #title>
			<div class="flex items-center gap-2">
				<UIcon v-if="icon" :name="icon" :class="iconColorClasses[iconColor ?? 'primary']" />
				<span>{{ title }}</span>
			</div>
		</template>

		<template #body>
			<div v-if="loading" class="flex items-center justify-center py-8">
				<UIcon name="i-lucide-loader-2" class="animate-spin text-2xl text-slate-400" />
			</div>
			<slot v-else />
		</template>

		<!-- Only with a footer: an empty one would still take up space. -->
		<template v-if="$slots.footer" #footer>
			<slot name="footer" />
		</template>
	</UModal>
</template>
