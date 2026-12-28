import { z } from "zod";
import { AppConstants } from "./constants";
import { Logger } from "./logger";

interface ConfigSchemaSettings {
	[key: string]: CS.ConfigItem<z.ZodType>;
}

type ConfigLike<T extends ConfigSchemaSettings> = {
	[K in keyof T]: z.infer<T[K]["_schema"]>;
};

class CS {
	private constructor() {}

	static string() {
		return new CS.ConfigItem(z.string());
	}

	static number() {
		return new CS.ConfigItem(z.coerce.number());
	}

	/** A key or password: a string of at least `minLength` characters. */
	static secret(minLength = 32) {
		return new CS.ConfigItem(z.string().min(minLength, `Must be at least ${minLength} characters`));
	}

	static boolean() {
		return new CS.ConfigItem(
			z.union(
				[
					z.boolean(),
					z
						.string()
						.refine((val) => val === "true" || val === "false")
						.transform((val) => val === "true"),
				],
				{ error: "Expected a boolean value ('true' or 'false')" },
			),
			{ emptyIsUnset: false },
		);
	}

	static enum<const T extends readonly string[]>(values: T) {
		return new CS.ConfigItem(z.enum(values), { emptyIsUnset: false });
	}

	static array() {
		return new CS.ConfigItem(
			z.string().transform<string[]>((val) => {
				if (typeof val === "string") {
					return val
						.split(",")
						.map((v) => v.trim())
						.filter(Boolean);
				}
				return [];
			}),
		);
	}
}

namespace CS {
	export class ConfigItem<const Schema extends z.ZodType> {
		/**
		 * @param options.emptyIsUnset Whether an empty value (`KEY=`) counts as unset. On for strings,
		 * numbers and lists, where `z.coerce.number()` would make it 0 and a string "". Off for
		 * booleans and enums: there an empty value is a misconfiguration and fails at startup
		 * (docs/17 #20).
		 */
		constructor(
			public _schema: Schema,
			private readonly options: { emptyIsUnset?: boolean } = {},
		) {}

		public parse(value: unknown) {
			const emptyIsUnset = this.options.emptyIsUnset ?? true;
			if (emptyIsUnset && typeof value === "string" && value.trim() === "") {
				return this._schema.safeParse(undefined);
			}
			return this._schema.safeParse(value);
		}

		public default(value: z.util.NoUndefined<z.core.output<Schema>>) {
			this._schema = this._schema.default(value) as any;
			return this as any as ConfigItem<z.ZodDefault<Schema>>;
		}

		public optional() {
			this._schema = this._schema.optional() as any;
			return this as any as ConfigItem<z.ZodOptional<Schema>>;
		}
	}
}

class ConfigSchema<T extends ConfigSchemaSettings> {
	readonly schema: T;

	constructor(schema: T) {
		this.schema = schema;
	}

	public parse() {
		const result: ConfigLike<T> = {} as ConfigLike<T>;

		for (const [key, settings] of Object.entries(this.schema)) {
			const value = process.env[`${AppConstants.APP_ENV_PREFIX}_${key}`];

			const parseResult = settings.parse(value);
			if (!parseResult.success) {
				Logger.error(
					`Failed to read the environment variable ${key}: ${parseResult.error.issues[0]?.message}`,
				);
				process.exit(1);
			}

			// Store the parsed (coerced/defaulted) value, not the raw env string —
			// otherwise numbers/booleans stay strings and defaults/optionals are lost.
			(result[key] as any) = parseResult.data;
		}
		return result;
	}
}

export type ENVConfigLike = {
	[K in Extract<
		keyof typeof ConfigHandler.schema.schema,
		string
	> as `${typeof AppConstants.APP_ENV_PREFIX}_${K}`]: z.infer<
		(typeof ConfigHandler.schema.schema)[K]["_schema"]
	>;
};

export type ParsedConfig = ConfigLike<typeof ConfigHandler.schema.schema>;

export class ConfigHandler {
	// Public so ENVConfigLike / ParsedConfig can derive from it without @ts-ignore.
	// Treat it as read-only.
	static schema = new ConfigSchema({
		LOG_LEVEL: CS.enum(["debug", "info", "warn", "error", "critical"]).default("info"),

		API_HOST: CS.string().default("::"),
		API_PORT: CS.number().default(12500),
		API_DISABLE_DOCS: CS.boolean().default(false),
		// Only enable when every request arrives through a reverse proxy that appends X-Forwarded-For.
		API_TRUST_PROXY: CS.boolean().default(false),

		DB_PATH: CS.string().default("./data/db.sqlite"),
		DB_AUTO_MIGRATE: CS.boolean().default(true),
		DB_MIGRATION_DIR: CS.string().default("./drizzle/migrations"),

		LOG_DIR: CS.string().default("./data/logs"),
		CONFIG_BASE_DIR: CS.string().default("./config"),

		APP_URL: CS.string(),

		SMTP_HOST: CS.string().optional(),
		SMTP_PORT: CS.number().optional(),
		SMTP_USERNAME: CS.string().optional(),
		SMTP_PASSWORD: CS.string().optional(),
		SMTP_FROM: CS.string().optional(),
		SMTP_SECURE: CS.boolean().optional(),

		// Days to keep audit log entries, and their IP addresses and user agents; 0 keeps them forever.
		AUDIT_LOG_RETENTION_DAYS: CS.number().default(365),
		AUDIT_LOG_IP_RETENTION_DAYS: CS.number().default(30),

		// Sign-in with a password, and with it sign-ups, invitations and password links (docs/10 ›
		// Turning password sign-in off). Off leaves passkeys and providers; turning it back on is the
		// way in when a provider fails.
		AUTH_LOCAL_LOGIN: CS.boolean().default(true),
		// Who can create an account (docs/10 › Registration). "approval" and "open" confirm the
		// address by email: without SMTP, registration stays closed. Invitations work in every mode.
		AUTH_REGISTRATION: CS.enum(["closed", "approval", "open"]).default("closed"),
		// Only addresses at these domains may sign up (comma-separated); unset: any.
		AUTH_REGISTRATION_EMAIL_DOMAINS: CS.array().optional(),
		// A proof-of-work bot check (ALTCHA) on the sign-up form.
		AUTH_REGISTRATION_ALTCHA: CS.boolean().default(false),

		// Encrypts the TOTP secrets in the database (docs/10 › Two-factor authentication). TOTP is
		// off until it is set; changing or losing it turns off every account's TOTP.
		AUTH_SECRET_KEY: CS.secret().optional(),
		// Who must use a second factor: nobody ("none"), admins, or everyone ("all").
		AUTH_REQUIRE_2FA: CS.enum(["none", "admins", "all"]).default("none"),
		// The domain passkeys belong to (docs/10 › Passkeys); unset: APP_URL's host. Changing it
		// later makes every passkey stop working.
		AUTH_PASSKEY_RP_ID: CS.string().optional(),

		// Sign-in with an OpenID Connect provider (docs/10 › Sign-in with a provider): one here, more
		// in AUTH_OIDC_PROVIDERS_FILE (a JSON array). Register <APP_URL>/oidc/callback/<id> at the
		// provider as the callback (redirect) URL.
		AUTH_OIDC_ISSUER: CS.string().optional(),
		AUTH_OIDC_CLIENT_ID: CS.string().optional(),
		AUTH_OIDC_CLIENT_SECRET: CS.string().optional(),
		AUTH_OIDC_ID: CS.string().default("oidc"),
		AUTH_OIDC_NAME: CS.string().default("Single Sign-On"),
		AUTH_OIDC_SCOPES: CS.string().default("openid profile email"),
		// Create accounts for people without one, optionally only at these email domains.
		AUTH_OIDC_CREATE_USERS: CS.boolean().default(false),
		AUTH_OIDC_EMAIL_DOMAINS: CS.array().optional(),
		// Link an account with the same email address on its first sign-in: an address the provider
		// verified, and the account's owner verified or an admin entered.
		AUTH_OIDC_LINK_BY_EMAIL: CS.boolean().default(false),
		// Display name and email follow the provider, and can't be changed in the app; with
		// SYNC_USERNAME (needs SYNC_PROFILE) the username too.
		AUTH_OIDC_SYNC_PROFILE: CS.boolean().default(false),
		AUTH_OIDC_SYNC_USERNAME: CS.boolean().default(false),
		// The role from the claims, like Grafana's role_attribute_path (a JMESPath expression).
		AUTH_OIDC_ROLE_ATTRIBUTE_PATH: CS.string().optional(),
		AUTH_OIDC_ROLE_ATTRIBUTE_STRICT: CS.boolean().default(false),
		AUTH_OIDC_SKIP_ROLE_SYNC: CS.boolean().default(false),
		AUTH_OIDC_PROVIDERS_FILE: CS.string().optional(),
		// Ask for the account's own second factor after a provider sign-in, for everyone. Otherwise
		// only users who ask for it get asked: the provider's sign-in counts as both factors.
		AUTH_OIDC_REQUIRE_LOCAL_2FA: CS.boolean().default(false),
	});

	private static config: ParsedConfig | null = null;

	/** You have to call {@link ConfigHandler.loadConfig} before trying to access the config. */
	static getConfig() {
		return this.config;
	}

	static async loadConfig() {
		if (this.config) return this.config;
		this.config = this.schema.parse();
		return this.config;
	}
}
