/**
 * useCurrentPassword — what a change to second factors, passkeys or sign-in providers asks first
 * (docs/17 #49): the second factor confirmed recently (`useSecondFactorConfirmation`), then the
 * current password in `DashboardPasswordModal`. An account without a password skips the prompt:
 * the API takes a recent sign-in instead (docs/10 › Accounts without a password).
 */
import { DashboardPasswordModal } from "#components";
import { useUserInfoStore } from "~/composables/stores/useUserStore";

export function useCurrentPassword() {
	const overlay = useOverlay();
	const modal = overlay.create(DashboardPasswordModal);
	const { ensure } = useSecondFactorConfirmation();

	/**
	 * Run `change` with the current password (`undefined` without one). It returns whether it is
	 * done; a failed attempt keeps the prompt open to try again.
	 */
	async function ask(title: string, change: (password: string | undefined) => Promise<boolean>) {
		if (!(await ensure())) return;
		const user = await useUserInfoStore().use();
		if (user.value?.has_password === false) {
			await change(undefined);
			return;
		}
		await modal.open({ title, run: change });
	}

	return { ask };
}
