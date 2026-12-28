/**
 * useUserInfoStore — the signed-in user's account (`GET /account`), cached in `useState`.
 *
 * Auto-fetches on the first `use()` and resolves to `null` without a valid session. `useAPI` runs
 * with the auth redirect disabled so `auth.global.ts` decides where to send the user. Only a 401
 * says that the session is over; after any other failure `loadFailed` is set and a loaded account
 * stays. Call `clear()` on logout. See docs/07-state-and-data.md.
 */
import { ModifiableAbstractStore } from "~/utils/abstractStore";
import type { UserInfo } from "~/utils/types";

class UserInfoStore extends ModifiableAbstractStore<UserInfo, Partial<UserInfo>> {
	/** Whether the last request for the account failed without saying anything about the session. */
	readonly loadFailed = useState<boolean>("userInfo_loadFailed", () => false);

	constructor() {
		super("userInfo", {
			enableAutoFetchIfEmpty: true,
		});
	}

	protected override async fetchData() {
		this.loadFailed.value = false;
		if (!useAppCookies().sessionToken.get().value) {
			return null;
		}

		const response = await useAPI((api) => api.getAccount({}), true);
		if (response.success) return response.data satisfies UserInfo;
		if ((response.code as number) === 401) return null;

		this.loadFailed.value = true;
		return undefined;
	}

	override async update(updates: Partial<UserInfo>) {
		await this.refreshIfNeeded();
		const current = this.useRaw();

		if (!current.value) {
			console.error("Cannot update user info: no user is logged in.");
			return;
		}

		current.value = {
			...current.value,
			...updates,
		};
	}
}

export function useUserInfoStore() {
	return new UserInfoStore();
}
