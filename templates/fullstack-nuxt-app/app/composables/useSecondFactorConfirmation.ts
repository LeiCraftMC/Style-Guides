/**
 * useSecondFactorConfirmation — "sudo mode" for sensitive actions (docs/10 › Two-factor
 * authentication). The API wants the second factor proven within the last 10 minutes before
 * changing second factors, creating API keys or deleting the account. `ensure()` resolves to
 * `true` when the action may go ahead: the account has no second factor, it was confirmed
 * recently, or the user confirms it now in `DashboardSecondFactorModal`.
 */
import { DashboardSecondFactorModal } from "#components";

// Ask again a minute early, so the confirmation doesn't run out on the way.
const MARGIN_MS = 60 * 1000;

export function useSecondFactorConfirmation() {
	const overlay = useOverlay();
	const modal = overlay.create(DashboardSecondFactorModal);
	const toast = useToast();

	async function ensure(): Promise<boolean> {
		const res = await useAPI((api) => api.getAccount2Fa({}));
		if (!res.success) {
			toast.add({
				title: "Could not check your second factor",
				description: res.message,
				color: "error",
			});
			return false;
		}

		const status = res.data;
		if (!status.enabled || status.confirmed_until > Date.now() + MARGIN_MS) return true;

		const confirmed = await modal.open({
			totp: status.totp.enabled && status.totp.available,
			recoveryCode: status.recovery_codes_left > 0,
			passkey: status.passkeys > 0,
		});
		return confirmed === true;
	}

	return { ensure };
}
