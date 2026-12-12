/**
 * useSignIn — what follows a sign-in, by password, passkey or provider (docs/10 › Frontend session
 * handling): keep the session's token, load the user, and go on to what the account needs first
 * (a new password, a second factor), else to `redirect`.
 */
import { useOnboardingStore } from "~/composables/stores/useOnboardingStore";
import { useUserInfoStore } from "~/composables/stores/useUserStore";
import type { LoginSession } from "~/utils/types";

export function useSignIn() {
	const toast = useToast();

	/**
	 * @param options.remember Keep the session for up to 30 days, not until the browser closes.
	 * @param options.usedRecoveryCode The second step used a recovery code: say that it is gone.
	 */
	async function finish(
		session: LoginSession,
		options: { remember: boolean; redirect: string; usedRecoveryCode?: boolean },
	) {
		updateAPIClient(session.token);
		// Wait for the cookie write: with "remember me" it lands on Vue's next flush, and the store
		// refresh below reads the cookie to decide whether to fetch.
		await useAppCookies().sessionToken.set(session.token, {
			// The session's absolute limit; it also ends after 7 days without use. Without "remember me"
			// the cookie lasts until the browser closes.
			maxAge: options.remember ? 60 * 60 * 24 * 30 : undefined,
		});

		// Fresh per-user state for the new session.
		const userStore = useUserInfoStore();
		await userStore.refresh();
		await useOnboardingStore().clear();

		if (session.password_change_required) {
			toast.add({
				title: "Choose your own password",
				description: "You signed in with a temporary password. Replace it to continue.",
				icon: "i-lucide-key-round",
				color: "warning",
			});
			await navigateTo("/dashboard/settings/security");
			return;
		}

		const user = await userStore.use();
		if (user.value?.second_factor_setup_required) {
			toast.add({
				title: "Set up two-factor authentication",
				description: "Your account must use a second factor. Set one up to continue.",
				icon: "i-lucide-shield-check",
				color: "warning",
			});
			await navigateTo("/dashboard/settings/security");
			return;
		}

		toast.add(
			options.usedRecoveryCode
				? {
						title: "Recovery code used",
						description: "It works only once. Your security settings show how many are left.",
						icon: "i-lucide-life-buoy",
						color: "warning",
					}
				: {
						title: "Login Successful",
						description: "You have been logged in successfully.",
						icon: "i-lucide-check",
						color: "success",
					},
		);

		await navigateTo(options.redirect);
	}

	return { finish };
}
