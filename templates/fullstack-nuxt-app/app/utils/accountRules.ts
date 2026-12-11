/**
 * Form rules for account fields that people type themselves (sign-up, invitation, profile), with
 * messages they can act on. They match the API's rules (`UserDataPolicies` in the backend); the
 * generated schemas in `~/api-client/zod.gen` check the same but only say which pattern failed.
 */
import * as z from "zod";

/** 5–40 characters: lowercase letters, numbers, `.`, `_`, `-`; letter or number first. */
export const usernameRule = z
	.string("Username is required")
	.trim()
	.min(5, "Must be at least 5 characters")
	.max(40, "Must be at most 40 characters")
	.regex(/^[a-z0-9._-]+$/, "Only lowercase letters, numbers, dots, dashes and underscores")
	.regex(/^[a-z0-9]/, "Must start with a letter or number")
	.regex(/[a-z0-9_]$/, "Must end with a letter, number or underscore")
	.regex(/^(?!.*[.-]{2})/, "No two dots or dashes in a row");

export const displayNameRule = z
	.string("Display name is required")
	.trim()
	.min(1, "Display name is required")
	.max(64, "Must be at most 64 characters");
