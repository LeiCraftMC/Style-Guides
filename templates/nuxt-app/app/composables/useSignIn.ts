/**
 * useSignIn — what follows a sign-in, by password, passkey or provider (docs/10 › Frontend session
 * handling): keep the session's token, load the user, and go on to what the account needs first
 * (a new password, a second factor), else to `redirect`. Also the two other changes of the token:
 * a new one for the same session (`replaceSessionToken`), and signing out (`signOut`).
 */
import { useOnboardingStore } from "~/composables/stores/useOnboardingStore";
import { useUserInfoStore } from "~/composables/stores/useUserStore";
import type { LoginSession } from "~/utils/types";

/** How long a remembered session cookie lives: the session's absolute limit (30 days). */
const REMEMBER_MAX_AGE_S = 60 * 60 * 24 * 30;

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
		const cookies = useAppCookies();
		// The session's absolute limit; it also ends after 7 days without use. Without "remember me"
		// the cookie lasts until the browser closes.
		const maxAge = options.remember ? REMEMBER_MAX_AGE_S : undefined;
		await cookies.sessionToken.set(session.token, { maxAge });
		await cookies.sessionRemember.set(options.remember ? "1" : null, { maxAge });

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

	/**
	 * Keep the new token of the current session: a password change and the account's first second
	 * factor give the session one (docs/10 › Session rotation), and the old token stops working.
	 * Keeps "Remember me" as it was.
	 */
	async function replaceSessionToken(token: string) {
		const cookies = useAppCookies();
		const remember = cookies.sessionRemember.get().value === "1";
		updateAPIClient(token);
		await cookies.sessionToken.set(token, { maxAge: remember ? REMEMBER_MAX_AGE_S : undefined });
	}

	/**
	 * End the session: tell the API (skip it with `callApi: false` when the API already ended the
	 * session), then drop the local state either way: the cookies, the API client's token and the
	 * per-user stores. Resolves to whether the API confirmed it.
	 */
	async function signOut(options: { callApi?: boolean } = {}) {
		const result =
			options.callApi === false ? null : await useAPI((api) => api.postAuthLogout({}), true);
		const cookies = useAppCookies();
		await cookies.sessionToken.set(null);
		await cookies.sessionRemember.set(null);
		updateAPIClient(null);
		await useUserInfoStore().clear();
		await useOnboardingStore().clear();
		return result === null || result.success;
	}

	return { finish, replaceSessionToken, signOut };
}
