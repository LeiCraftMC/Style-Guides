/**
 * useSignIn — what follows a sign-in, by password, passkey or provider (docs/10 › Frontend session
 * handling): keep the session's token, load the user, and go on to what the account needs first
 * (a new password, a second factor), else to `redirect`. Also the two other changes of the token:
 * a new one for the same session (`replaceSessionToken`), and signing out (`signOut`).
 * `signInAgainAction` offers a new sign-in where the API wants a recent one.
 */
import { useOnboardingStore } from "~/composables/stores/useOnboardingStore";
import { useUserInfoStore } from "~/composables/stores/useUserStore";
import type { LoginSession } from "~/utils/types";

/** How long a remembered session cookie lives: the session's absolute limit (30 days). */
const REMEMBER_MAX_AGE_S = 60 * 60 * 24 * 30;

export function useSignIn() {
	const toast = useToast();
	const route = useRoute();

	/**
	 * Instead of the page that signed in: the link pages and the provider's callback would only say
	 * that they have nothing to do when the visitor goes back to them.
	 */
	const leave = (path: string) => navigateTo(path, { replace: true });

	/**
	 * @param options.remember Keep the session for up to 30 days, not until the browser closes.
	 * @param options.usedRecoveryCode The second step used a recovery code: say that it is gone.
	 * @param options.newAccount The session is a new account's first (a sign-up, an invitation).
	 */
	async function finish(
		session: LoginSession,
		options: {
			remember: boolean;
			redirect: string;
			usedRecoveryCode?: boolean;
			newAccount?: boolean;
		},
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

		// Fresh per-user state for the new session. Cleared first: a failed refresh keeps the state.
		const userStore = useUserInfoStore();
		await userStore.clear();
		await userStore.refresh();
		await useOnboardingStore().clear();

		if (session.password_change_required) {
			toast.add({
				title: "Choose your own password",
				description: "You signed in with a temporary password. Replace it to continue.",
				icon: "i-lucide-key-round",
				color: "warning",
			});
			await leave("/dashboard/settings/security");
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
			await leave("/dashboard/settings/security");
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
						title: options.newAccount ? "Your account is ready" : "Login Successful",
						description: options.newAccount
							? "You are signed in."
							: "You have been logged in successfully.",
						icon: "i-lucide-check",
						color: "success",
					},
		);

		await leave(options.redirect);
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
	 * per-user stores. Resolves to whether the session is known to be over on the API too.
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
		// 401: the API didn't know the token anymore, so the session had ended already.
		return result === null || result.success || (result.code as number) === 401;
	}

	/**
	 * The button of an error toast when the API refused a change because the sign-in is too old
	 * (`asksForSignIn`): sign out, and back in to this page. No button for any other `message`.
	 */
	function signInAgainAction(message: string) {
		if (!asksForSignIn(message)) return undefined;
		return [
			{
				label: "Sign in again",
				onClick: async () => {
					await signOut();
					await navigateTo(loginPathFor(route.fullPath));
				},
			},
		];
	}

	return { finish, replaceSessionToken, signOut, signInAgainAction };
}
