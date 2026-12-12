import type {
	GetAccount2FaResponses,
	GetAccountApikeysResponses,
	GetAccountOidcResponses,
	GetAccountPasskeysResponses,
	GetAccountResponses,
	GetAccountSessionsResponses,
	GetAdminAuditLogData,
	GetAdminAuditLogResponses,
	GetAdminInvitationsData,
	GetAdminInvitationsResponses,
	GetAdminSignupsData,
	GetAdminSignupsResponses,
	GetAdminUsersByUserIdResponses,
	GetAdminUsersListData,
	GetAdminUsersListResponses,
	GetAuthMethodsResponses,
	PostAccountApikeysData,
	PostAdminInvitationsByInvitationIdResendResponses,
	PostAdminUsersByUserIdPasswordLinkResponses,
	PostAuthInvitationsInspectResponses,
	PostAuthLoginResponses,
	PostAuthLoginSecondFactorData,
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

export type Invitation = GetAdminInvitationsResponses["200"]["data"]["items"][number];
export type InvitationListQuery = NonNullable<GetAdminInvitationsData["query"]>;
export type InvitationDelivery = PostAdminInvitationsByInvitationIdResendResponses["200"]["data"];
export type InvitationInfo = PostAuthInvitationsInspectResponses["200"]["data"];

export type AuthMethods = GetAuthMethodsResponses["200"]["data"];
export type Signup = GetAdminSignupsResponses["200"]["data"]["items"][number];
export type SignupListQuery = NonNullable<GetAdminSignupsData["query"]>;

export type LoginSession = PostAuthLoginResponses["200"]["data"];
export type PendingSignIn = PostAuthLoginResponses["202"]["data"]["second_factor"];
export type SecondFactorMethod = PostAuthLoginSecondFactorData["body"]["method"];
export type TwoFactorStatus = GetAccount2FaResponses["200"]["data"];
export type AccountPasskey = GetAccountPasskeysResponses["200"]["data"][number];
export type OIDCSettings = GetAccountOidcResponses["200"]["data"];
export type OIDCLink = OIDCSettings["links"][number];
