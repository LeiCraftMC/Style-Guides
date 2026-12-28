import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "crypto";
import { Secret, TOTP } from "otpauth";
import { type CapturedEmail, EmailService } from "../server/lib/api/utils/email";
import type { AccountModel } from "../server/lib/api/versions/v1/routes/account/model";
import { hashResetToken } from "../server/lib/api/versions/v1/routes/auth/reset-password";
import { DB } from "../server/lib/db";
import { makeAPIRequest } from "./helpers/api";
import { createMemoryTransport } from "./helpers/memory-transport";
import { type SeededUser, seedSession, seedUser } from "./helpers/seed";

const emails: CapturedEmail[] = [];

beforeAll(() => {
	EmailService.init(createMemoryTransport(emails));
});

afterAll(async () => {
	await EmailService.reset();
});

/** The subjects of the mails `user` got; they go out after the change commits, so wait a moment. */
async function subjectsFor(user: SeededUser, count: number) {
	for (let attempt = 0; attempt < 50; attempt++) {
		const subjects = emails.filter((email) => email.to === user.email).map((email) => email.subject);
		if (subjects.length >= count) return subjects;
		await Bun.sleep(10);
	}
	return emails.filter((email) => email.to === user.email).map((email) => email.subject);
}

function totpCode(secret: string) {
	return new TOTP({
		secret: Secret.fromBase32(secret),
		algorithm: "SHA1",
		digits: 6,
		period: 30,
	}).generate();
}

describe("Security notices", () => {
	test("a new password, an API key and the authenticator app are emailed", async () => {
		const user = await seedUser();
		const { token } = await seedSession(user.id);

		const newPassword = "a brand new long passphrase";
		// The change gives the session a new token.
		const { session_token } = await makeAPIRequest<AccountModel.UpdatePassword.Response>(
			"/v1/account/password",
			{
				method: "PUT",
				authToken: token,
				body: { current_password: user.password, new_password: newPassword },
			},
			200,
		);
		await makeAPIRequest(
			"/v1/account/apikeys",
			{
				method: "POST",
				authToken: session_token,
				body: { description: "Deploy script", expires_at: "30d" },
			},
			200,
		);
		const setup = await makeAPIRequest<{ secret: string }>(
			"/v1/account/2fa/totp",
			{ method: "POST", authToken: session_token, body: { current_password: newPassword } },
			200,
		);
		await makeAPIRequest(
			"/v1/account/2fa/totp/confirm",
			{ method: "POST", authToken: session_token, body: { code: totpCode(setup.secret) } },
			200,
		);

		const subjects = await subjectsFor(user, 3);
		expect(subjects.some((subject) => subject.includes("Your password was changed"))).toBe(true);
		expect(subjects.some((subject) => subject.includes("An API key was created"))).toBe(true);
		expect(subjects.some((subject) => subject.includes("An authenticator app was set up"))).toBe(
			true,
		);
		const apiKeyMail = emails.find((email) => email.subject.includes("An API key was created"));
		expect(apiKeyMail?.html).toContain("Deploy script");
	});

	test("an administrator's two-factor reset is emailed", async () => {
		const admin = await seedUser("admin");
		const { token: adminToken } = await seedSession(admin.id);
		const user = await seedUser();
		const { token } = await seedSession(user.id);
		const setup = await makeAPIRequest<{ secret: string }>(
			"/v1/account/2fa/totp",
			{ method: "POST", authToken: token, body: { current_password: user.password } },
			200,
		);
		await makeAPIRequest(
			"/v1/account/2fa/totp/confirm",
			{ method: "POST", authToken: token, body: { code: totpCode(setup.secret) } },
			200,
		);

		await makeAPIRequest(
			`/v1/admin/users/${user.id}/2fa/reset`,
			{ method: "POST", authToken: adminToken },
			200,
		);
		const subjects = await subjectsFor(user, 2);
		expect(subjects.some((subject) => subject.includes("Your second factors were removed"))).toBe(
			true,
		);
		const resetMail = emails.find(
			(email) => email.to === user.email && email.subject.includes("Your second factors were removed"),
		);
		expect(resetMail?.html).toContain("If you didn&#39;t ask an administrator for this");
	});

	test("a reset link says reset; an account's first password says set", async () => {
		const withPassword = await seedUser();
		// An account an admin created without a password, choosing one with its setup link.
		const withoutPassword = await seedUser("user", { has_password: false });
		for (const [user, purpose] of [
			[withPassword, "reset"],
			[withoutPassword, "setup"],
		] as const) {
			const token = `notice_${randomUUID().replace(/-/g, "")}`;
			DB.instance()
				.insert(DB.Tables.passwordResets)
				.values({
					token: hashResetToken(token),
					user_id: user.id,
					purpose,
					expires_at: Date.now() + 600_000,
				})
				.run();
			await makeAPIRequest(
				"/v1/auth/reset-password",
				{
					method: "POST",
					body: { reset_token: token, new_password: "a brand new long passphrase" },
				},
				200,
			);
		}

		expect(await subjectsFor(withPassword, 1)).toEqual([
			expect.stringContaining("Your password was reset"),
		]);
		expect(await subjectsFor(withoutPassword, 1)).toEqual([
			expect.stringContaining("A password was set"),
		]);
	});

	test("an administrator's change of the address tells the old one", async () => {
		const admin = await seedUser("admin");
		const user = await seedUser();
		const newEmail = `${randomUUID()}@example.com`;

		await makeAPIRequest(
			`/v1/admin/users/${user.id}`,
			{ method: "PUT", authToken: (await seedSession(admin.id)).token, body: { email: newEmail } },
			200,
		);
		expect(await subjectsFor(user, 1)).toEqual([
			expect.stringContaining("Your email address was changed"),
		]);
		const notice = emails.find((email) => email.to === user.email);
		expect(notice?.html).toContain(newEmail);
		expect(notice?.html).toContain("If you didn&#39;t ask an administrator for this");
		expect(emails.filter((email) => email.to === newEmail)).toHaveLength(0);
	});

	test("deleting the account tells its address, once it is gone", async () => {
		const user = await seedUser();
		const { token } = await seedSession(user.id);

		await makeAPIRequest(
			"/v1/account/delete",
			{ method: "POST", authToken: token, body: { current_password: user.password } },
			200,
		);
		expect(await subjectsFor(user, 1)).toEqual([expect.stringContaining("Your account was deleted")]);
		const notice = emails.find((email) => email.to === user.email);
		expect(notice?.html).toContain("If you didn&#39;t delete it, tell an administrator");
		expect(notice?.html).toContain("This is the last email about this account.");
	});

	test("a refused change sends nothing", async () => {
		const user = await seedUser();
		const { token } = await seedSession(user.id);
		await makeAPIRequest(
			"/v1/account/password",
			{
				method: "PUT",
				authToken: token,
				body: { current_password: "not the password", new_password: "a brand new long passphrase" },
			},
			400,
		);
		await Bun.sleep(50);
		expect(emails.filter((email) => email.to === user.email)).toHaveLength(0);
	});

	test("without email, nothing is sent", async () => {
		await EmailService.reset();
		try {
			expect(
				await EmailService.sendSecurityNoticeEmail("someone@example.com", { kind: "password_changed" }),
			).toBe(false);
		} finally {
			EmailService.init(createMemoryTransport(emails));
		}
	});
});
