import { z } from "zod";
import { WebAuthnModels } from "../../../../../utils/shared-models/webauthn";
import { AuthModel } from "../model";

export namespace PasskeyLoginModel.Options {
	export const Response = WebAuthnModels.RequestOptions;
	export type Response = z.infer<typeof Response>;
}

export namespace PasskeyLoginModel.Login {
	export const Body = z.object({
		response: WebAuthnModels.AuthenticationResponse,
	});
	export type Body = z.infer<typeof Body>;

	export const Response = AuthModel.Login.Response;
	export type Response = z.infer<typeof Response>;
}
