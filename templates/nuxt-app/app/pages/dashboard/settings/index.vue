<script setup lang="ts">
import type { FormError, FormSubmitEvent } from "@nuxt/ui";
import * as z from "zod";
import { useUserInfoStore } from "~/composables/stores/useUserStore";
import type { UserInfo } from "~/utils/types";

const toast = useToast();
const { signInAgainAction } = useSignIn();

const userInfoStore = useUserInfoStore();
const userInfo = await userInfoStore.use();
if (!userInfoStore.isValid(userInfo)) {
	throw createError({ statusCode: 401, statusMessage: "Not authenticated" });
}

// Whether the server sends email: without it an address can't be verified, and a new one applies
// at once instead of waiting for its link.
const { data: authMethods } = await useAuthMethods();
const emailEnabled = computed(() => authMethods.value?.email === true);

const fullProfileSchema = z.object({
	username: usernameRule,
	display_name: displayNameRule,
	email: z.email("Invalid email").trim(),
	current_password: z.string().optional(),
});

type ProfileSchema = z.output<typeof fullProfileSchema>;
type ProfileField = UserInfo["profile_managed_fields"][number];

const profile = reactive<Partial<ProfileSchema>>({
	username: userInfo.value.username,
	display_name: userInfo.value.display_name,
	email: userInfo.value.email,
	current_password: "",
});

// A linked provider may keep some fields in step (docs/10 › Sign-in with a provider): those change
// there and follow at the next sign-in; the others change here.
const managedBy = computed(() => userInfo.value.profile_managed_by);
const lockedFields = computed(() => userInfo.value.profile_managed_fields);
const isLocked = (field: ProfileField) => lockedFields.value.includes(field);

const FIELD_NAMES: Record<ProfileField, string> = {
	username: "username",
	display_name: "display name",
	email: "email address",
};
const FIELDS = Object.keys(FIELD_NAMES) as ProfileField[];
const everythingLocked = computed(() => FIELDS.every(isLocked));
/** "Display name and email address", in the form's order. */
const lockedList = computed(() => {
	const list = new Intl.ListFormat("en-US", { type: "conjunction" }).format(
		FIELDS.filter(isLocked).map((field) => FIELD_NAMES[field]),
	);
	return list.charAt(0).toUpperCase() + list.slice(1);
});

// Locked fields are neither checked nor sent: a value the provider set must not block the others.
const profileSchema = computed(() => {
	const locked: { [Field in ProfileField]?: true } = {};
	for (const field of lockedFields.value) locked[field] = true;
	return fullProfileSchema.omit(locked);
});

// Only a new username or email needs the password (docs/17 #49). Where the API asks for none (the
// account has none, or password sign-in is off), a recent sign-in confirms instead. A locked field
// isn't sent: it never asks for it.
const passwordNeeded = computed(
	() =>
		userInfo.value.asks_current_password &&
		((!isLocked("username") && profile.username?.trim() !== userInfo.value.username) ||
			(!isLocked("email") &&
				profile.email?.trim().toLowerCase() !== userInfo.value.email.toLowerCase())),
);

function validate(state: Partial<ProfileSchema>): FormError[] {
	return passwordNeeded.value && !state.current_password
		? [{ name: "current_password", message: "Enter your current password to change these" }]
		: [];
}

const loading = ref(false);

async function onSubmit(event: FormSubmitEvent<Partial<ProfileSchema>>) {
	loading.value = true;

	// Only what the user edited: the account may have changed elsewhere since this page loaded it (a
	// new address confirmed in another tab, say). The schema leaves locked fields out.
	const { current_password, ...fields } = event.data;
	const result = await useAPI((api) =>
		api.putAccount({
			body: {
				...changedFields(fields, userInfo.value ?? {}),
				current_password: passwordNeeded.value ? current_password : undefined,
			},
		}),
	);

	loading.value = false;

	if (result.success) {
		await userInfoStore.refresh();
		// The form shows the account as it is now: a new address may wait for its link.
		if (userInfoStore.isValid(userInfo)) {
			for (const field of FIELDS) profile[field] = userInfo.value[field];
		}
		profile.current_password = "";

		toast.add({
			title: "Profile updated",
			description: result.message,
			icon: "i-lucide-check",
			color: "success",
		});
	} else {
		toast.add({
			title: "Error",
			description: result.message || "An error occurred while updating your profile.",
			icon: "i-lucide-alert-circle",
			color: "error",
			actions: signInAgainAction(result.message),
		});
		if ([400, 409].includes(result.code as number)) await reloadProfile();
	}
}

/**
 * Load the account again after a refusal: it may have changed meanwhile (409), or ask for a password
 * by now (400). The fields the user didn't edit follow it, so saving again doesn't put an old value
 * back.
 */
async function reloadProfile() {
	const before = userInfo.value;
	await userInfoStore.refresh();
	const now = userInfo.value;
	if (!before || !now) return;
	for (const field of FIELDS) {
		if (profile[field] === before[field]) profile[field] = now[field];
	}
}

const verifying = ref(false);

async function sendVerificationLink() {
	verifying.value = true;
	const result = await useAPI((api) => api.postAccountEmailVerify({}));
	verifying.value = false;

	toast.add(
		result.success
			? {
					title: "Check your inbox",
					description: result.message,
					icon: "i-lucide-mail",
					color: "success",
				}
			: { title: "Error", description: result.message, icon: "i-lucide-alert-circle", color: "error" },
	);
}

const cancelling = ref(false);

async function cancelEmailChange() {
	cancelling.value = true;
	const result = await useAPI((api) => api.deleteAccountEmailPending({}));
	cancelling.value = false;

	if (!result.success) {
		toast.add({
			title: "Error",
			description: result.message,
			icon: "i-lucide-alert-circle",
			color: "error",
		});
		return;
	}
	await userInfoStore.refresh();
	toast.add({ title: "Email change cancelled", icon: "i-lucide-check", color: "success" });
}
</script>

<template>
	<div class="space-y-6">
		<div>
			<h2 class="text-xl font-semibold text-white">Profile Settings</h2>
			<p class="mt-1 text-sm text-slate-400">Manage your public profile information</p>
		</div>

		<DashboardSectionCard
			title="Profile Information"
			description="Update your account profile details"
			icon="i-lucide-user"
		>
			<UAlert
				v-if="userInfo.pending_email"
				color="info"
				variant="soft"
				icon="i-lucide-mail"
				title="New address waiting for confirmation"
				:description="`We sent a link to ${userInfo.pending_email}. Your address stays ${userInfo.email} until you open it.`"
				:actions="[
					{
						label: 'Cancel change',
						color: 'neutral',
						variant: 'outline',
						loading: cancelling,
						onClick: cancelEmailChange,
					},
				]"
				class="mb-4"
			/>
			<UAlert
				v-if="managedBy && lockedFields.length"
				color="info"
				variant="soft"
				icon="i-lucide-log-in"
				:title="`Your profile comes from ${managedBy}`"
				:description="`${lockedList} can only be changed at ${managedBy}; changes there show here after your next sign-in.`"
				class="mb-4"
			/>

			<UForm
				id="settings"
				:schema="profileSchema"
				:state="profile"
				:validate="validate"
				class="divide-y divide-slate-800"
				@submit="onSubmit"
			>
				<UFormField
					name="username"
					label="Username"
					description="Your unique username for logging in."
					required
					class="flex items-start justify-between gap-4 py-4 first:pt-0 last:pb-0 max-sm:flex-col"
					:ui="{ root: 'w-full sm:w-auto', container: 'w-full sm:w-auto' }"
				>
					<UInput
						v-model="profile.username"
						placeholder="Enter username"
						:disabled="isLocked('username')"
						class="w-full sm:w-96"
					/>
				</UFormField>

				<UFormField
					name="display_name"
					label="Display Name"
					description="Shown to other users."
					required
					class="flex items-start justify-between gap-4 py-4 first:pt-0 last:pb-0 max-sm:flex-col"
					:ui="{ root: 'w-full sm:w-auto', container: 'w-full sm:w-auto' }"
				>
					<UInput
						v-model="profile.display_name"
						placeholder="Enter display name"
						:disabled="isLocked('display_name')"
						class="w-full sm:w-96"
					/>
				</UFormField>

				<UFormField
					name="email"
					label="Email"
					description="Used for notifications and password resets."
					required
					class="flex items-start justify-between gap-4 py-4 first:pt-0 last:pb-0 max-sm:flex-col"
					:ui="{ root: 'w-full sm:w-auto', container: 'w-full sm:w-auto' }"
				>
					<UInput
						v-model="profile.email"
						type="email"
						placeholder="Enter email"
						:disabled="isLocked('email')"
						class="w-full sm:w-96"
					/>
					<template #help>
						<span v-if="userInfo.email_verified_at" class="inline-flex items-center gap-1 text-success">
							<UIcon name="i-lucide-badge-check" class="size-4" />
							Verified
						</span>
						<span v-else class="inline-flex flex-wrap items-center gap-2">
							<span class="inline-flex items-center gap-1 text-warning">
								<UIcon name="i-lucide-triangle-alert" class="size-4" />
								Not verified
							</span>
							<UButton
								v-if="emailEnabled"
								label="Send verification link"
								size="xs"
								variant="link"
								:loading="verifying"
								@click="sendVerificationLink"
							/>
						</span>
					</template>
				</UFormField>

				<UFormField
					v-if="passwordNeeded"
					name="current_password"
					label="Current Password"
					description="Needed to change your username or email."
					required
					class="flex items-start justify-between gap-4 py-4 first:pt-0 last:pb-0 max-sm:flex-col"
					:ui="{ root: 'w-full sm:w-auto', container: 'w-full sm:w-auto' }"
				>
					<UInput
						v-model="profile.current_password"
						type="password"
						placeholder="Enter current password"
						class="w-full sm:w-96"
					/>
				</UFormField>

				<div v-if="!everythingLocked" class="pt-4">
					<UButton
						label="Save Changes"
						color="primary"
						type="submit"
						:loading="loading"
						icon="i-lucide-save"
					/>
				</div>
			</UForm>
		</DashboardSectionCard>

		<!-- Account summary -->
		<div class="rounded-xl border border-slate-800 bg-slate-900/60 p-6 backdrop-blur-sm">
			<div class="flex items-center gap-4">
				<Gravatar :email="userInfo.email" :alt="userInfo.display_name" size="xl" />
				<div>
					<p class="font-medium text-white">{{ userInfo.display_name || userInfo.username }}</p>
					<p class="text-sm text-slate-400">@{{ userInfo.username }}</p>
				</div>
				<div class="ml-auto">
					<UBadge :label="userInfo.role" :color="getRoleColor(userInfo.role)" variant="soft" />
				</div>
			</div>
		</div>
	</div>
</template>
