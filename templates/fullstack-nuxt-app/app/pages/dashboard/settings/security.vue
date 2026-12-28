<script setup lang="ts">
import type { FormError, FormSubmitEvent } from "@nuxt/ui";
import * as z from "zod";
import { zPutAccountPasswordBody } from "~/api-client/zod.gen";
import { useUserInfoStore } from "~/composables/stores/useUserStore";
import type { AccountSession } from "~/utils/featureTypes";

const toast = useToast();

const userStore = useUserInfoStore();
const user = await userStore.use();
// Signed in with a temporary password an admin set: the route guard keeps the user on this page,
// and the API answers little else, until it is replaced.
const passwordChangeRequired = computed(() => user.value?.password_change_required === true);
// The account must use a second factor (AUTH_REQUIRE_2FA) and this session has none yet: the same,
// until one is set up.
const secondFactorSetupRequired = computed(
	() => !passwordChangeRequired.value && user.value?.second_factor_setup_required === true,
);
const restricted = computed(() => passwordChangeRequired.value || secondFactorSetupRequired.value);
// An account that signs in with a passkey or a provider may have no password yet: it sets one.
const hasPassword = computed(() => user.value?.has_password !== false);
// Whether changes ask for the current password. If not (there is none, or password sign-in is off),
// a recent sign-in confirms them (docs/10 › Accounts without a password).
const asksPassword = computed(() => user.value?.asks_current_password !== false);
// Without password sign-in (AUTH_LOCAL_LOGIN) a password does nothing: an account without one
// doesn't need one.
const { data: authMethods } = await useAuthMethods();
const localLogin = computed(() => authMethods.value?.local_login !== false);

const { ensure: ensureSecondFactor, withConfirmation } = useSecondFactorConfirmation();
const { ask: askPassword } = useCurrentPassword();
const { replaceSessionToken, signOut, signInAgainAction } = useSignIn();

const passwordSchema = z.object({
	current_password: z.string().optional(),
	// The API's password rules, from the generated client; it also refuses common passwords.
	new_password: zPutAccountPasswordBody.shape.new_password,
	confirm_password: z.string("Confirm Password is required").min(1, "Confirm Password is required"),
});

type PasswordSchema = z.output<typeof passwordSchema>;

const password = reactive<Partial<PasswordSchema>>({
	current_password: undefined,
	new_password: undefined,
	confirm_password: undefined,
});

function validate(state: Partial<PasswordSchema>): FormError[] {
	const errors: FormError[] = [];
	if (asksPassword.value && !state.current_password) {
		errors.push({ name: "current_password", message: "Current Password is required" });
	}
	if (
		state.current_password &&
		state.new_password &&
		state.current_password === state.new_password
	) {
		errors.push({
			name: "new_password",
			message: "New password must be different from current password",
		});
	}
	if (
		state.new_password &&
		state.confirm_password &&
		state.new_password !== state.confirm_password
	) {
		errors.push({ name: "confirm_password", message: "Passwords do not match" });
	}
	return errors;
}

const passwordLoading = ref(false);

async function onPasswordSubmit(event: FormSubmitEvent<PasswordSchema>) {
	passwordLoading.value = true;

	const result = await useAPI((api) =>
		api.putAccountPassword({
			body: {
				current_password: asksPassword.value ? event.data.current_password : undefined,
				new_password: event.data.new_password,
			},
		}),
	);

	passwordLoading.value = false;

	if (result.success) {
		// This session got a new token, and the old one stopped working: keep it before anything
		// else asks the API (docs/10 › Session rotation).
		if (result.data.session_token) await replaceSessionToken(result.data.session_token);
		const wasRequired = passwordChangeRequired.value;
		toast.add({
			title: "Password updated",
			// The temporary password deleted the API keys already.
			description: wasRequired
				? "Your own password replaced the temporary one."
				: "Your other sessions were signed out; this one stays signed in. Your API keys keep working: review them under API Keys.",
			icon: "i-lucide-check",
			color: "success",
		});
		Object.assign(password, {
			current_password: undefined,
			new_password: undefined,
			confirm_password: undefined,
		});
		await userStore.refresh();
		if (wasRequired) {
			await navigateTo("/dashboard");
			return;
		}
		await refreshSessions();
	} else {
		toast.add({
			title: "Error",
			description: result.message || "An error occurred while updating your password.",
			icon: "i-lucide-alert-circle",
			color: "error",
			actions: signInAgainAction(result.message),
		});
	}
}

const {
	data: sessions,
	loading: sessionsLoading,
	refresh: refreshSessions,
} = await useAPILazyAsyncData<AccountSession[]>("account-sessions", async () => {
	if (restricted.value) return [];
	const res = await useAPI((api) => api.getAccountSessions({}));
	if (!res.success) {
		toast.add({ title: "Failed to load sessions", description: res.message, color: "error" });
		return [];
	}
	return res.data;
});

const otherSessions = computed(() => (sessions.value ?? []).filter((session) => !session.current));

/** `last_used_at` is updated at most once an hour. */
function lastActive(session: AccountSession) {
	if (session.current) return "Active now";
	if (session.last_used_at && Date.now() - session.last_used_at < 60 * 60 * 1000) {
		return "Active within the last hour";
	}
	return `Last active ${formatRelativeTime(session.last_used_at)}`;
}

async function signOutSession(session: AccountSession) {
	const res = await useAPI((api) =>
		api.deleteAccountSessionsBySessionId({ path: { sessionId: session.id } }),
	);
	if (!res.success) {
		toast.add({ title: "Signing out failed", description: res.message, color: "error" });
		return;
	}
	toast.add({ title: "Session signed out", color: "success" });
	await refreshSessions();
}

async function signOutOtherSessions() {
	const res = await useAPI((api) => api.deleteAccountSessions({}));
	if (!res.success) {
		toast.add({ title: "Signing out failed", description: res.message, color: "error" });
		return;
	}
	toast.add({ title: `${res.data.revoked} other sessions signed out`, color: "success" });
	await refreshSessions();
}

async function onTwoFactorChanged() {
	const wasRequired = secondFactorSetupRequired.value;
	await userStore.refresh();
	if (wasRequired && !secondFactorSetupRequired.value) {
		await navigateTo("/dashboard");
		return;
	}
	// Turning two-factor on signs out the other sessions.
	await refreshSessions();
}

const deleteConfirmOpen = ref(false);

async function openDeleteAccount() {
	if (await ensureSecondFactor()) deleteConfirmOpen.value = true;
}

/**
 * Once "DELETE" is typed: the current password, or where none is asked for a recent sign-in, then
 * the deletion. Cancelling the password prompt closes the confirmation too.
 */
async function onDeleteAccount() {
	if (!(await askPassword("Delete your account", deleteAccount))) return;

	toast.add({
		title: "Account deleted",
		description: "Your account has been permanently deleted.",
		icon: "i-lucide-check",
		color: "success",
	});
	// The API ended the sessions with the account.
	await signOut({ callApi: false });
	await navigateTo("/");
}

async function deleteAccount(currentPassword: string | undefined) {
	// `{}` without a password: the body is always sent.
	const result = await withConfirmation(() =>
		useAPI((api) => api.postAccountDelete({ body: { current_password: currentPassword } })),
	);
	if (result.success) return true;

	toast.add({
		title: "Could not delete your account",
		description: result.message || "An error occurred while deleting your account.",
		icon: "i-lucide-alert-circle",
		color: "error",
		actions: signInAgainAction(result.message),
	});
	return false;
}
</script>

<template>
	<div class="space-y-6">
		<div>
			<h2 class="text-xl font-semibold text-white">Security Settings</h2>
			<p class="mt-1 text-sm text-slate-400">Manage your password and account security</p>
		</div>

		<UAlert
			v-if="passwordChangeRequired"
			color="warning"
			variant="soft"
			icon="i-lucide-key-round"
			title="Choose your own password"
			description="An administrator set a temporary password for your account. Replace it to continue."
		/>
		<UAlert
			v-if="secondFactorSetupRequired"
			color="warning"
			variant="soft"
			icon="i-lucide-shield-check"
			title="Set up two-factor authentication"
			description="Your account must use a second factor. Set one up below to continue."
		/>

		<DashboardSectionCard
			v-if="!secondFactorSetupRequired && (localLogin || hasPassword)"
			:title="hasPassword ? 'Change Password' : 'Set a Password'"
			:description="
				!localLogin
					? 'Signing in with a password is turned off, so yours isn\'t used at the moment.'
					: hasPassword
						? 'Update your password to keep your account secure'
						: 'Your account has no password yet. Set one to also sign in with it.'
			"
			icon="i-lucide-key-round"
		>
			<UForm
				:schema="passwordSchema"
				:state="password"
				:validate="validate"
				class="divide-y divide-slate-800"
				@submit="onPasswordSubmit"
			>
				<UFormField
					v-if="asksPassword"
					name="current_password"
					label="Current Password"
					description="Enter your current password to verify."
					required
					class="flex items-start justify-between gap-4 py-4 first:pt-0 last:pb-0 max-sm:flex-col"
					:ui="{ root: 'w-full sm:w-auto', container: 'w-full sm:w-auto' }"
				>
					<UInput
						v-model="password.current_password"
						type="password"
						placeholder="Current password"
						class="w-full sm:w-96"
					/>
				</UFormField>

				<UFormField
					name="new_password"
					label="New Password"
					description="15–128 characters. Common passwords are refused."
					required
					class="flex items-start justify-between gap-4 py-4 first:pt-0 last:pb-0 max-sm:flex-col"
					:ui="{ root: 'w-full sm:w-auto', container: 'w-full sm:w-auto' }"
				>
					<UInput
						v-model="password.new_password"
						type="password"
						placeholder="New password"
						class="w-full sm:w-96"
					/>
				</UFormField>

				<UFormField
					name="confirm_password"
					label="Confirm Password"
					description="Re-enter your new password."
					required
					class="flex items-start justify-between gap-4 py-4 first:pt-0 last:pb-0 max-sm:flex-col"
					:ui="{ root: 'w-full sm:w-auto', container: 'w-full sm:w-auto' }"
				>
					<UInput
						v-model="password.confirm_password"
						type="password"
						placeholder="Confirm password"
						class="w-full sm:w-96"
					/>
				</UFormField>

				<div class="pt-4">
					<UButton
						:label="hasPassword ? 'Update Password' : 'Set Password'"
						type="submit"
						color="primary"
						:loading="passwordLoading"
						icon="i-lucide-lock"
					/>
				</div>
			</UForm>
		</DashboardSectionCard>

		<DashboardSettingsTwoFactorCard v-if="!passwordChangeRequired" @changed="onTwoFactorChanged" />

		<DashboardSettingsProvidersCard v-if="!restricted" />

		<DashboardSectionCard
			v-if="!restricted"
			title="Active Sessions"
			description="Where your account is signed in. Sign out what you don't recognise."
			icon="i-lucide-monitor-smartphone"
		>
			<div v-if="sessionsLoading && !sessions?.length" class="text-sm text-slate-400">Loading…</div>
			<div v-else class="divide-y divide-slate-800">
				<div
					v-for="session in sessions ?? []"
					:key="session.id"
					class="flex items-center justify-between gap-4 py-3 first:pt-0 last:pb-0"
				>
					<div class="min-w-0">
						<div class="flex items-center gap-2 font-medium text-white">
							{{ describeUserAgent(session.user_agent) }}
							<UBadge v-if="session.current" color="primary" variant="soft" size="sm">This session</UBadge>
						</div>
						<div class="text-sm text-slate-400">
							{{ session.ip ?? "Unknown network" }} · {{ lastActive(session) }} · Signed in
							{{ formatDate(session.created_at) }}
						</div>
					</div>
					<UButton
						v-if="!session.current"
						label="Sign out"
						color="neutral"
						variant="soft"
						size="sm"
						loading-auto
						@click="signOutSession(session)"
					/>
				</div>
			</div>

			<div class="pt-4">
				<UButton
					label="Sign out all other sessions"
					icon="i-lucide-log-out"
					color="neutral"
					variant="soft"
					:disabled="otherSessions.length === 0"
					loading-auto
					@click="signOutOtherSessions"
				/>
			</div>
		</DashboardSectionCard>

		<DashboardSectionCard
			v-if="!restricted"
			title="Danger Zone"
			description="Irreversible and destructive actions"
			icon="i-lucide-alert-triangle"
			tone="danger"
		>
			<div class="flex flex-col gap-4 md:flex-row md:items-center">
				<div class="flex-1">
					<h4 class="font-medium text-white">Delete Account</h4>
					<p class="mt-1 text-sm text-slate-400">
						Permanently delete your account and all associated data. This action cannot be undone.
					</p>
				</div>
				<UButton
					label="Delete Account"
					color="error"
					variant="soft"
					icon="i-lucide-trash-2"
					@click="openDeleteAccount"
				/>
			</div>
		</DashboardSectionCard>

		<DashboardDeleteModal
			v-model:open="deleteConfirmOpen"
			title="Delete Account"
			warning-text="All your data and account information will be permanently deleted. This action cannot be reversed."
			:on-delete="onDeleteAccount"
		/>
	</div>
</template>
