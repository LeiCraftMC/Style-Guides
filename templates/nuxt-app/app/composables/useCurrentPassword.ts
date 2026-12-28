/**
 * useCurrentPassword — what a change to second factors, passkeys or sign-in providers, and deleting
 * the account, ask first (docs/17 #49): the second factor confirmed recently
 * (`useSecondFactorConfirmation`), then the current password in `DashboardPasswordModal`. Where the
 * API asks for none (`asks_current_password`: the account has none, or password sign-in is off), the
 * prompt is skipped and a recent sign-in confirms instead (docs/10 › Accounts without a password).
 *
 * Call it in `setup`: each prompt is a new dialog, removed once closed, and there is one at a time.
 * When the component goes away, an open one closes and no new one opens.
 */
import { DashboardPasswordModal } from "#components";
import { useUserInfoStore } from "~/composables/stores/useUserStore";

export function useCurrentPassword() {
	const overlay = useOverlay();
	const { ensure } = useSecondFactorConfirmation();

	let dialog: { close: () => void } | null = null;
	let disposed = false;
	onScopeDispose(() => {
		disposed = true;
		dialog?.close();
	});

	/**
	 * Run `change` with the current password (`undefined` where none is asked for). `change`
	 * returns whether it is done; after a failed attempt the prompt stays open to try again.
	 * Resolves to whether it was done: `false` when cancelled, and for a second click while the
	 * first is still being asked.
	 */
	async function ask(
		title: string,
		change: (password: string | undefined) => Promise<boolean>,
	): Promise<boolean> {
		if (!(await ensure())) return false;
		const user = await useUserInfoStore().use();
		// The page went away meanwhile: don't start the change somewhere else.
		if (disposed) return false;
		if (user.value?.asks_current_password === false) return change(undefined);

		const modal = overlay.create(DashboardPasswordModal, { destroyOnClose: true });
		dialog = modal;
		try {
			return (await modal.open({ title, run: change })) === true;
		} finally {
			dialog = null;
		}
	}

	return { ask: oneAtATime(ask) };
}
