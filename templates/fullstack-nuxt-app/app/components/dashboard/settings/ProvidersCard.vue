<script setup lang="ts">
/**
 * The sign-in providers of the security settings (docs/10 › Sign-in with a provider): the linked
 * ones, linking another (through the provider), unlinking, and whether a provider's sign-in also
 * asks for the account's second factor. Changes need the current password and a confirmed second
 * factor first (`useCurrentPassword`). Shown only where the server has providers.
 */
import { useUserInfoStore } from "~/composables/stores/useUserStore";
import type { OIDCLink, OIDCSettings } from "~/utils/featureTypes";

const toast = useToast();
const oidc = useOIDC();
const { ask: askPassword } = useCurrentPassword();
const { withConfirmation } = useSecondFactorConfirmation();
const { signInAgainAction } = useSignIn();
const userStore = useUserInfoStore();

const { data: authMethods } = await useAuthMethods();
const providers = computed(() => authMethods.value?.providers ?? []);

const { data: settings, refresh } = await useAPILazyAsyncData<OIDCSettings | null>(
	"account-oidc",
	async () => {
		const res = await useAPI((api) => api.getAccountOidc({}));
		if (!res.success) {
			toast.add({
				title: "Failed to load sign-in providers",
				description: res.message,
				color: "error",
			});
			return null;
		}
		return res.data;
	},
);

const unlinked = computed(() =>
	providers.value.filter(
		(provider) => !settings.value?.links.some((link) => link.provider === provider.id),
	),
);

function fail(title: string, message: string) {
	toast.add({
		title,
		description: message,
		icon: "i-lucide-alert-circle",
		color: "error",
		actions: signInAgainAction(message),
	});
}

function link(provider: { id: string; name: string }) {
	return askPassword(`Link ${provider.name}`, async (password) => {
		// On success the browser leaves for the provider, and comes back to /oidc/callback.
		const failure = await withConfirmation(() => oidc.link(provider.id, password));
		if (failure !== null) fail("Could not link the provider", failure);
		return failure === null;
	});
}

function unlink(entry: OIDCLink) {
	return askPassword(`Unlink ${entry.name}`, async (password) => {
		const res = await withConfirmation(() =>
			useAPI((api) =>
				api.postAccountOidcByLinkIdRemove({
					path: { linkId: entry.id },
					body: { current_password: password },
				}),
			),
		);
		if (!res.success) {
			fail("Could not unlink the provider", res.message);
			return false;
		}
		toast.add({ title: `${entry.name} unlinked`, icon: "i-lucide-check", color: "success" });
		await Promise.all([refresh(), userStore.refresh()]);
		return true;
	});
}

async function saveSecondFactor(enabled: boolean, password?: string) {
	const res = await withConfirmation(() =>
		useAPI((api) =>
			api.putAccountOidcSecondFactor({ body: { enabled, current_password: password } }),
		),
	);
	if (!res.success) {
		fail("Could not save the setting", res.message);
		return false;
	}
	await refresh();
	return true;
}

async function setSecondFactor(enabled: boolean) {
	// Asking for it is safer: no confirmation needed. Not asking needs the password.
	if (enabled) {
		await saveSecondFactor(true);
		return;
	}
	await askPassword("Stop asking for your second factor", (password) =>
		saveSecondFactor(false, password),
	);
}
</script>

<template>
	<DashboardSectionCard
		v-if="providers.length || settings?.links.length"
		title="Sign-in Providers"
		description="Sign in with an account you have elsewhere, such as your organisation's."
		icon="i-lucide-log-in"
	>
		<div v-if="!settings" class="text-sm text-slate-400">Loading…</div>
		<div v-else class="divide-y divide-slate-800">
			<div class="space-y-3 py-4 first:pt-0 last:pb-0">
				<ul v-if="settings.links.length" class="divide-y divide-slate-800 rounded-lg border border-slate-800">
					<li
						v-for="entry in settings.links"
						:key="entry.id"
						class="flex items-center justify-between gap-4 px-3 py-2"
					>
						<div class="min-w-0">
							<div class="flex items-center gap-2 font-medium text-white">
								{{ entry.name }}
								<UBadge v-if="!entry.provider" color="warning" variant="soft" size="sm">Not offered anymore</UBadge>
							</div>
							<div class="text-sm text-slate-400">
								<template v-if="entry.email">{{ entry.email }} · </template>
								Linked {{ formatDate(entry.created_at) }} ·
								{{ entry.last_used_at ? `last used ${formatRelativeTime(entry.last_used_at)}` : "never used" }}
							</div>
						</div>
						<UButton
							icon="i-lucide-unlink"
							color="error"
							variant="ghost"
							size="sm"
							aria-label="Unlink"
							@click="unlink(entry)"
						/>
					</li>
				</ul>
				<p v-else class="text-sm text-slate-400">No provider is linked yet.</p>

				<div v-if="unlinked.length" class="flex flex-wrap gap-2">
					<UButton
						v-for="provider in unlinked"
						:key="provider.id"
						:label="`Link ${provider.name}`"
						icon="i-lucide-link"
						color="primary"
						variant="soft"
						@click="link(provider)"
					/>
				</div>
			</div>

			<div
				v-if="settings.links.length"
				class="flex items-start justify-between gap-4 py-4 first:pt-0 last:pb-0 max-sm:flex-col"
			>
				<div>
					<h4 class="font-medium text-white">Second factor after a provider</h4>
					<p class="mt-1 text-sm text-slate-400">
						<template v-if="settings.second_factor.required">
							This server asks for your own second factor after a provider's sign-in, if you have one.
						</template>
						<template v-else>
							A provider's sign-in counts as both steps. Turn this on to be asked for your own second
							factor too, if you have one.
						</template>
					</p>
				</div>
				<USwitch
					v-if="!settings.second_factor.required"
					:model-value="settings.second_factor.enabled"
					aria-label="Ask for my second factor after a provider's sign-in"
					@update:model-value="setSecondFactor"
				/>
			</div>
		</div>
	</DashboardSectionCard>
</template>
