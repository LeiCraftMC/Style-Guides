/**
 * useSecondFactorConfirmation — "sudo mode" for sensitive actions (docs/10 › Two-factor
 * authentication). The API wants the second factor proven within the last 10 minutes before
 * changing second factors, creating API keys, deleting the account, and what an admin does that can
 * end in control of another account (making an admin, changing an email address or a password).
 *
 * - `ensure()` resolves to `true` when the action may go ahead: the account has no second factor,
 *   it was confirmed recently, or the user confirms it now in `DashboardSecondFactorModal`.
 * - `withConfirmation(request)` runs the action, and when the API still asks for the second factor,
 *   asks for it and runs the action once more (`retryAfterConfirmation`): `ensure()` judges
 *   "recently" by this browser's clock, which may run behind the server's.
 *
 * Call it in `setup`: each prompt is a new dialog, removed once closed, and there is one at a time.
 * When the component goes away (a 401 sent the user to the login, say), an open one closes and no
 * new one opens.
 */
import { DashboardSecondFactorModal } from "#components";
import type { TwoFactorStatus } from "~/utils/featureTypes";

// Ask again a minute early, so the confirmation doesn't run out on the way.
const MARGIN_MS = 60 * 1000;

export function useSecondFactorConfirmation() {
	const overlay = useOverlay();
	const toast = useToast();

	let dialog: { close: () => void } | null = null;
	let disposed = false;
	onScopeDispose(() => {
		disposed = true;
		dialog?.close();
	});

	async function loadStatus(): Promise<TwoFactorStatus | null> {
		const res = await useAPI((api) => api.getAccount2Fa({}));
		if (res.success) return res.data;
		toast.add({
			title: "Could not check your second factor",
			description: res.message,
			color: "error",
		});
		return null;
	}

	/** Ask for the second factor now; resolves to whether the API took it. */
	async function confirm(status: TwoFactorStatus): Promise<boolean> {
		if (disposed) return false;
		const modal = overlay.create(DashboardSecondFactorModal, { destroyOnClose: true });
		dialog = modal;
		try {
			const confirmed = await modal.open({
				totp: status.totp.enabled && status.totp.available,
				recoveryCode: status.recovery_codes_left > 0,
				passkey: status.passkeys > 0,
			});
			return confirmed === true;
		} finally {
			dialog = null;
		}
	}

	/**
	 * Whether the second factor is confirmed, asking for it if it isn't. `refused`: the API just said
	 * that it isn't, whatever this browser's clock makes of `confirmed_until`. `false` for a second
	 * click while the first is still being asked.
	 */
	const check = oneAtATime(async (refused: boolean) => {
		const status = await loadStatus();
		if (!status) return false;
		// No second factor, nothing to confirm; a refusal stands (it was removed meanwhile).
		if (!status.enabled) return !refused;
		if (!refused && status.confirmed_until > Date.now() + MARGIN_MS) return true;
		return confirm(status);
	});

	function ensure(): Promise<boolean> {
		return check(false);
	}

	/**
	 * Run `request`, a sensitive action. When the API answers that it needs the second factor
	 * confirmed first, ask for it and run `request` once more. Resolves to the last answer, so a
	 * cancelled prompt leaves the API's refusal to show.
	 */
	function withConfirmation<T>(request: () => Promise<T>): Promise<T> {
		return retryAfterConfirmation(request, () => check(true));
	}

	return { ensure, withConfirmation };
}
