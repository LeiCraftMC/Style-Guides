import type {
	GetAccountApikeysResponses,
	GetAccountResponses,
	GetAdminAuditLogData,
	GetAdminAuditLogResponses,
	PostAccountApikeysData,
} from "~/api-client";

export namespace UtilityTypes {
	export type SomePartial<T, K extends keyof T> = Partial<Pick<T, K>> & Omit<T, K>;
}

export type UserInfo = GetAccountResponses["200"]["data"];

export type APIKey = GetAccountApikeysResponses["200"]["data"][number];
export type NewAPIKey = NonNullable<PostAccountApikeysData["body"]>;

export type AuditLogEntry = GetAdminAuditLogResponses["200"]["data"]["items"][number];
export type AuditLogQuery = NonNullable<GetAdminAuditLogData["query"]>;
