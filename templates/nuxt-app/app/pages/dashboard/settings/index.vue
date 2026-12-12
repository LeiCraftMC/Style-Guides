<script setup lang="ts">
import type { FormError, FormSubmitEvent } from "@nuxt/ui";
import * as z from "zod";
import { useUserInfoStore } from "~/composables/stores/useUserStore";

const toast = useToast();

const userInfoStore = useUserInfoStore();
const userInfo = await userInfoStore.use();
if (!userInfoStore.isValid(userInfo)) {
	throw createError({ statusCode: 401, statusMessage: "Not authenticated" });
}

// Whether the server sends email: without it an address can't be verified, and a new one applies
// at once instead of waiting for its link.
const { data: authMethods } = await useAuthMethods();
const emailEnabled = computed(() => authMethods.value?.email === true);

const profileSchema = z.object({
	username: usernameRule,
	display_name: displayNameRule,
	email: z.email("Invalid email").trim(),
	current_password: z.string().optional(),
});

type ProfileSchema = z.output<typeof profileSchema>;

const profile = reactive<Partial<ProfileSchema>>({
	username: userInfo.value.username,
	display_name: userInfo.value.display_name,
	email: userInfo.value.email,
	current_password: "",
});

// A linked provider keeps username, display name and email (docs/10 › Sign-in with a provider):
// they change there, and follow at the next sign-in.
const managedBy = computed(() => userInfo.value.profile_managed_by ?? null);

// Only a new username or email needs the password (docs/17 #49); an account without one confirms
// with a recent sign-in instead, so there is nothing to ask.
const passwordNeeded = computed(
	() =>
		userInfo.value.has_password &&
		(profile.username?.trim() !== userInfo.value.username ||
			profile.email?.trim().toLowerCase() !== userInfo.value.email.toLowerCase()),
);

function validate(state: Partial<ProfileSchema>): FormError[] {
	return passwordNeeded.value && !state.current_password
		? [{ name: "current_password", message: "Enter your current password to change these" }]
		: [];
}

const loading = ref(false);

async function onSubmit(event: FormSubmitEvent<ProfileSchema>) {
	loading.value = true;

	const result = await useAPI((api) =>
		api.putAccount({
			body: {
				username: event.data.username,
				display_name: event.data.display_name,
				email: event.data.email,
				current_password: passwordNeeded.value ? event.data.current_password : undefined,
			},
		}),
	);

	loading.value = false;

	if (result.success) {
		await userInfoStore.refresh();
		// A new address may wait for its link; the field shows the one the account has.
		if (userInfoStore.isValid(userInfo)) profile.email = userInfo.value.email;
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
		});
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
				v-if="managedBy"
				color="info"
				variant="soft"
				icon="i-lucide-log-in"
				:title="`Your profile comes from ${managedBy}`"
				:description="`Change your username, display name and email at ${managedBy}: they update here at your next sign-in.`"
				class="mb-4"
			/>

			<UForm
				id="settings"
				:schema="profileSchema"
				:state="profile"
				:validate="validate"
				:disabled="managedBy !== null"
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
					<UInput v-model="profile.username" placeholder="Enter username" class="w-full sm:w-96" />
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

				<div v-if="!managedBy" class="pt-4">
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
