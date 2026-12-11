import type {
	GetAccountApikeysResponses,
	GetAccountResponses,
	GetAccountSessionsResponses,
	GetAdminAuditLogData,
	GetAdminAuditLogResponses,
	GetAdminUsersByUserIdResponses,
	GetAdminUsersListData,
	GetAdminUsersListResponses,
	PostAccountApikeysData,
	PostAdminUsersByUserIdPasswordLinkResponses,
} from "~/api-client";

export namespace UtilityTypes {
	export type SomePartial<T, K extends keyof T> = Partial<Pick<T, K>> & Omit<T, K>;
}

export type UserInfo = GetAccountResponses["200"]["data"];

export type APIKey = GetAccountApikeysResponses["200"]["data"][number];
export type NewAPIKey = NonNullable<PostAccountApikeysData["body"]>;

export type AuditLogEntry = GetAdminAuditLogResponses["200"]["data"]["items"][number];
export type AuditLogQuery = NonNullable<GetAdminAuditLogData["query"]>;

export type AccountSession = GetAccountSessionsResponses["200"]["data"][number];

export type AdminUser = GetAdminUsersListResponses["200"]["data"]["items"][number];
export type AdminUserDetail = GetAdminUsersByUserIdResponses["200"]["data"];
export type AdminUserListQuery = NonNullable<GetAdminUsersListData["query"]>;
export type PasswordLink = PostAdminUsersByUserIdPasswordLinkResponses["200"]["data"];
