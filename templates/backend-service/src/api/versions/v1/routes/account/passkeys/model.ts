import { createSelectSchema } from "drizzle-zod";
import { z } from "zod";
import { DB } from "../../../../../../db";
import { WebAuthnModels } from "../../../../../utils/shared-models/webauthn";

const PasskeyName = z
	.string()
	.trim()
	.min(1, "Name cannot be empty")
	.max(100, "Name cannot exceed 100 characters");

export namespace AccountPasskeysModel.GetById {
	export const Response = createSelectSchema(DB.Tables.passkeys).omit({
		user_id: true,
		public_key: true,
		counter: true,
	});
	export type Response = z.infer<typeof Response>;
}

export namespace AccountPasskeysModel.GetAll {
	export const Response = z.array(AccountPasskeysModel.GetById.Response);
	export type Response = z.infer<typeof Response>;
}

export namespace AccountPasskeysModel.RegistrationOptions {
	export const Body = z.object({
		current_password: z
			.string()
			.min(1)
			.describe("Current password — required to add a sign-in method"),
	});
	export type Body = z.infer<typeof Body>;

	export const Response = WebAuthnModels.CreationOptions;
	export type Response = z.infer<typeof Response>;
}

export namespace AccountPasskeysModel.Create {
	export const Body = z.object({
		name: PasskeyName,
		response: WebAuthnModels.RegistrationResponse,
	});
	export type Body = z.infer<typeof Body>;

	export const Response = AccountPasskeysModel.GetById.Response;
	export type Response = z.infer<typeof Response>;
}

export namespace AccountPasskeysModel.Update {
	export const Body = z.object({
		name: PasskeyName,
	});
	export type Body = z.infer<typeof Body>;
}

/** Strip the fields a client never needs (public key, counter, owner). */
export function toPasskeyResponse(
	passkey: DB.Models.Passkey,
): AccountPasskeysModel.GetById.Response {
	return {
		id: passkey.id,
		name: passkey.name,
		transports: passkey.transports,
		device_type: passkey.device_type,
		backed_up: passkey.backed_up,
		created_at: passkey.created_at,
		last_used_at: passkey.last_used_at,
	};
}
