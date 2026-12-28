// Aliases for the template's optional features: sessions, admin pages, audit log, invitations,
// sign-ups, two-factor, passkeys and providers. The core aliases every project needs are in types.ts.
import type {
	GetAccount2FaResponses,
	GetAccountOidcResponses,
	GetAccountPasskeysResponses,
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
	PostAdminInvitationsByInvitationIdResendResponses,
	PostAdminUsersByUserIdPasswordLinkResponses,
	PostAuthInvitationsAcceptData,
	PostAuthInvitationsInspectResponses,
	PostAuthLoginResponses,
	PostAuthLoginSecondFactorData,
	PostAuthSignupInspectResponses,
} from "~/api-client";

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
/** What the person behind an invitation or a sign-up link chooses (`AuthNewAccountForm`). */
export type NewAccount = Omit<PostAuthInvitationsAcceptData["body"], "token">;

export type AuthMethods = GetAuthMethodsResponses["200"]["data"];
export type Signup = GetAdminSignupsResponses["200"]["data"]["items"][number];
export type SignupListQuery = NonNullable<GetAdminSignupsData["query"]>;
export type SignupInfo = PostAuthSignupInspectResponses["200"]["data"];

export type PendingSignIn = PostAuthLoginResponses["202"]["data"]["second_factor"];
export type SecondFactorMethod = PostAuthLoginSecondFactorData["body"]["method"];
export type TwoFactorStatus = GetAccount2FaResponses["200"]["data"];
export type AccountPasskey = GetAccountPasskeysResponses["200"]["data"][number];
export type OIDCSettings = GetAccountOidcResponses["200"]["data"];
export type OIDCLink = OIDCSettings["links"][number];
