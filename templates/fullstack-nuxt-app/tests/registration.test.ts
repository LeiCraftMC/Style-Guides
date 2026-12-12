import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { solveChallenge } from "altcha-lib";
import { deriveKey } from "altcha-lib/algorithms/pbkdf2";
import { randomUUID } from "crypto";
import { eq, sql } from "drizzle-orm";
import { API } from "../server/lib/api";
import { Altcha } from "../server/lib/api/utils/altcha";
import { type CapturedEmail, EmailService } from "../server/lib/api/utils/email";
import { Registration } from "../server/lib/api/utils/registration";
import type { AdminSignupsModel } from "../server/lib/api/versions/v1/routes/admin/signups/model";
import type { AuthModel } from "../server/lib/api/versions/v1/routes/auth/model";
import { hashResetToken } from "../server/lib/api/versions/v1/routes/auth/reset-password";
import type { SignupModel } from "../server/lib/api/versions/v1/routes/auth/signup/model";
import { DB } from "../server/lib/db";
import { ConfigHandler } from "../server/lib/utils/config";
import { Housekeeping } from "../server/lib/utils/housekeeping";
import { makeAPIRequest } from "./helpers/api";
import { createMemoryTransport } from "./helpers/memory-transport";
import { seedSession, seedUser } from "./helpers/seed";

const emails: CapturedEmail[] = [];
const config = () =>
	ConfigHandler.getConfig() as NonNullable<ReturnType<typeof ConfigHandler.getConfig>>;

function setRegistration(mode: "closed" | "approval" | "open", domains?: string[]) {
	config().AUTH_REGISTRATION = mode;
	config().AUTH_REGISTRATION_EMAIL_DOMAINS = domains;
}

beforeAll(() => {
	EmailService.init(createMemoryTransport(emails));
});

afterAll(async () => {
	setRegistration("closed");
	await EmailService.reset();
});

function newSignup() {
	const id = randomUUID().slice(0, 8);
	return {
		username: `signup_${id}`,
		display_name: "New Person",
		email: `signup_${id}@example.com`,
		password: "my own long passphrase",
	};
}

/** The mail with this subject to `address`; mails are sent without waiting, so poll briefly. */
async function mailTo(address: string, subject: string) {
	const deadline = Date.now() + 2000;
	while (Date.now() < deadline) {
		const mail = emails.find((email) => email.to === address && email.subject.includes(subject));
		if (mail) return mail;
		await Bun.sleep(10);
	}
	throw new Error(`No "${subject}" mail to ${address}`);
}

function tokenIn(mail: CapturedEmail) {
	const token = mail.html.match(/href="[^"]*\?token=([^"&]+)"/)?.[1];
	if (!token) throw new Error("No token in the mail");
	return decodeURIComponent(token);
}

function signup(body: Record<string, unknown>, expectedCode = 200) {
	return makeAPIRequest("/v1/auth/signup", { method: "POST", body }, expectedCode);
}

function confirmSignup(token: string, expectedCode = 200) {
	return makeAPIRequest<SignupModel.Confirm.Response>(
		"/v1/auth/signup/confirm",
		{ method: "POST", body: { token } },
		expectedCode,
	);
}

async function login(username: string, password: string) {
	const res = await API.getApp().request("/v1/auth/login", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ username, password }),
	});
	return res.status;
}

function signupRowFor(email: string) {
	return DB.instance()
		.select()
		.from(DB.Tables.signups)
		.where(eq(sql`lower(${DB.Tables.signups.email})`, email.toLowerCase()))
		.get();
}

async function adminToken() {
	const admin = await seedUser("admin");
	return (await seedSession(admin.id)).token;
}

describe("Registration", () => {
	beforeEach(() => {
		setRegistration("open");
	});

	test("is closed by default, and while email is off", async () => {
		setRegistration("closed");
		await signup(newSignup(), 403);
		const methods = await makeAPIRequest<AuthModel.Methods.Response>("/v1/auth/methods", {}, 200);
		expect(methods.registration).toBe("closed");

		setRegistration("open");
		await EmailService.reset();
		try {
			await signup(newSignup(), 403);
			expect(Registration.mode()).toBe("closed");
		} finally {
			EmailService.init(createMemoryTransport(emails));
		}
		expect(
			(await makeAPIRequest<AuthModel.Methods.Response>("/v1/auth/methods", {}, 200)).registration,
		).toBe("open");
	});

	test("open: the confirmation link creates a verified account and signs in", async () => {
		const body = newSignup();
		await signup(body);
		// Nothing exists yet but the sign-up.
		expect(await login(body.username, body.password)).toBe(401);

		const confirmed = await confirmSignup(
			tokenIn(await mailTo(body.email, "Confirm your email address")),
		);
		expect(confirmed.awaiting_approval).toBe(false);
		const account = await makeAPIRequest<{ username: string; email_verified_at: number | null }>(
			"/v1/account",
			{ authToken: confirmed.session?.token },
			200,
		);
		expect(account.username).toBe(body.username);
		expect(account.email_verified_at).toBeNumber();
		expect(signupRowFor(body.email)).toBeUndefined();

		// The link is used up.
		await confirmSignup(tokenIn(await mailTo(body.email, "Confirm your email address")), 400);
	});

	test("an address with an account gets a hint instead, with the same answer", async () => {
		const existing = await seedUser("user");
		const body = { ...newSignup(), email: existing.email.toUpperCase() };

		await signup(body);
		const mail = await mailTo(existing.email.toLowerCase(), "You already have an account");
		expect(mail.html).toContain(existing.username);
		expect(signupRowFor(existing.email)).toBeUndefined();
	});

	test("with the bot check on, a sign-up needs a solved challenge, once", async () => {
		const difficulty = Altcha.difficulty;
		Altcha.difficulty = { cost: 1, minAttempts: 1, maxAttempts: 50 };
		config().AUTH_REGISTRATION_ALTCHA = true;
		try {
			const methods = await makeAPIRequest<AuthModel.Methods.Response>("/v1/auth/methods", {}, 200);
			expect(methods.altcha).toBe(true);

			await signup(newSignup(), 400);
			await signup({ ...newSignup(), altcha: "not-an-answer" }, 400);

			const challenge = await makeAPIRequest<SignupModel.Altcha.Response>(
				"/v1/auth/signup/altcha",
				{},
				200,
			);
			const solution = await solveChallenge({ challenge, deriveKey });
			expect(solution).not.toBeNull();
			const altcha = btoa(JSON.stringify({ challenge, solution }));

			await signup({ ...newSignup(), altcha }, 200);
			await signup({ ...newSignup(), altcha }, 400);
		} finally {
			config().AUTH_REGISTRATION_ALTCHA = false;
			Altcha.difficulty = difficulty;
		}
	});

	test("hands out no bot-check challenge while the check is off", async () => {
		await makeAPIRequest("/v1/auth/signup/altcha", {}, 404);
		const methods = await makeAPIRequest<AuthModel.Methods.Response>("/v1/auth/methods", {}, 200);
		expect(methods.altcha).toBe(false);
	});

	test("checks usernames openly, and refuses a common password", async () => {
		const existing = await seedUser("user");
		await signup({ ...newSignup(), username: existing.username }, 409);
		await signup({ ...newSignup(), password: "qazwsxedcrfvtgb" }, 400);
	});

	test("takes only allowed domains when they are set", async () => {
		setRegistration("open", ["example.org"]);
		await signup(newSignup(), 400);
		const body = newSignup();
		await signup({ ...body, email: body.email.replace("example.com", "Example.org") });
	});

	test("approval: a confirmed sign-up waits for an admin, who approves it", async () => {
		setRegistration("approval");
		const token = await adminToken();
		const body = newSignup();
		await signup(body);

		const confirmed = await confirmSignup(
			tokenIn(await mailTo(body.email, "Confirm your email address")),
		);
		expect(confirmed).toEqual({ awaiting_approval: true, session: null });
		expect(await login(body.username, body.password)).toBe(401);

		const waiting = await makeAPIRequest<AdminSignupsModel.List.Response>(
			"/v1/admin/signups?status=awaiting_approval&limit=100",
			{ authToken: token },
			200,
		);
		const entry = waiting.items.find((item) => item.email === body.email);
		expect(entry).toBeDefined();

		await makeAPIRequest(
			`/v1/admin/signups/${entry?.id}/approve`,
			{ method: "POST", authToken: token },
			200,
		);
		await mailTo(body.email, "Your account is ready");
		expect(await login(body.username, body.password)).toBe(200);
	});

	test("approval: rejecting deletes the sign-up and tells a confirmed one", async () => {
		setRegistration("approval");
		const token = await adminToken();
		const body = newSignup();
		await signup(body);
		await confirmSignup(tokenIn(await mailTo(body.email, "Confirm your email address")));
		const id = signupRowFor(body.email)?.id;

		await makeAPIRequest(`/v1/admin/signups/${id}/reject`, { method: "POST", authToken: token }, 200);
		await mailTo(body.email, "Your sign-up");
		expect(signupRowFor(body.email)).toBeUndefined();
	});

	test("an unconfirmed sign-up can't be approved", async () => {
		setRegistration("approval");
		const token = await adminToken();
		const body = newSignup();
		await signup(body);
		const id = signupRowFor(body.email)?.id;
		await makeAPIRequest(
			`/v1/admin/signups/${id}/approve`,
			{ method: "POST", authToken: token },
			409,
		);
	});

	test("resending gives a new link, and the old one stops working", async () => {
		const body = newSignup();
		// A sign-up whose first mail went missing: no mail has gone to this address yet.
		DB.instance()
			.insert(DB.Tables.signups)
			.values({
				username: body.username,
				display_name: body.display_name,
				email: body.email,
				password_hash: await Bun.password.hash(body.password),
				token_hash: Registration.hashToken("old-token"),
				expires_at: Date.now() + Registration.CONFIRMATION_TTL_MS,
			})
			.run();

		await makeAPIRequest(
			"/v1/auth/signup/resend",
			{ method: "POST", body: { email: body.email } },
			200,
		);
		const token = tokenIn(await mailTo(body.email, "Confirm your email address"));

		await confirmSignup("old-token", 400);
		await confirmSignup(token);
	});

	test("expired sign-ups are refused and removed by housekeeping", async () => {
		const body = newSignup();
		await signup(body);
		const token = tokenIn(await mailTo(body.email, "Confirm your email address"));
		DB.instance()
			.update(DB.Tables.signups)
			.set({ expires_at: Date.now() - 1000 })
			.where(eq(sql`lower(${DB.Tables.signups.email})`, body.email))
			.run();

		await confirmSignup(token, 400);
		Housekeeping.run();
		expect(signupRowFor(body.email)).toBeUndefined();
	});
});

describe("Email addresses", () => {
	async function changeEmail(user: { password: string }, token: string, email: string) {
		return makeAPIRequest(
			"/v1/account",
			{ method: "PUT", authToken: token, body: { email, current_password: user.password } },
			200,
		);
	}

	function storedUser(id: number) {
		return DB.instance().select().from(DB.Tables.users).where(eq(DB.Tables.users.id, id)).get();
	}

	test("a new address waits for its link, and the old one gets a notice", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);
		const newEmail = `moved_${randomUUID().slice(0, 8)}@example.com`;

		await changeEmail(user, token, newEmail);
		expect(storedUser(user.id)?.email).toBe(user.email);
		const account = await makeAPIRequest<{ pending_email: string | null }>(
			"/v1/account",
			{ authToken: token },
			200,
		);
		expect(account.pending_email).toBe(newEmail);

		const notice = await mailTo(user.email, "Your email address is being changed");
		expect(notice.html).toContain(newEmail);
		const link = tokenIn(await mailTo(newEmail, "Confirm your new email address"));

		// A reset link mailed to the old address stops working with the change.
		DB.instance()
			.insert(DB.Tables.passwordResets)
			.values({
				token: hashResetToken(randomUUID()),
				user_id: user.id,
				expires_at: Date.now() + 60 * 60 * 1000,
			})
			.run();

		await makeAPIRequest("/v1/auth/email/confirm", { method: "POST", body: { token: link } }, 200);
		expect(storedUser(user.id)).toMatchObject({ email: newEmail });
		expect(storedUser(user.id)?.email_verified_at).toBeNumber();
		expect(
			DB.instance()
				.select()
				.from(DB.Tables.passwordResets)
				.where(eq(DB.Tables.passwordResets.user_id, user.id))
				.all(),
		).toHaveLength(0);
	});

	test("an address another account took meanwhile is refused", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);
		const newEmail = `contested_${randomUUID().slice(0, 8)}@example.com`;

		await changeEmail(user, token, newEmail);
		const link = tokenIn(await mailTo(newEmail, "Confirm your new email address"));
		await seedUser("user", { email: newEmail });

		await makeAPIRequest("/v1/auth/email/confirm", { method: "POST", body: { token: link } }, 409);
		expect(storedUser(user.id)?.email).toBe(user.email);
	});

	test("without email the change applies at once, unverified", async () => {
		await EmailService.reset();
		try {
			const user = await seedUser("user", { email_verified_at: Date.now() });
			const { token } = await seedSession(user.id);
			const newEmail = `direct_${randomUUID().slice(0, 8)}@example.com`;

			await changeEmail(user, token, newEmail);
			expect(storedUser(user.id)).toMatchObject({ email: newEmail, email_verified_at: null });
		} finally {
			EmailService.init(createMemoryTransport(emails));
		}
	});

	test("the current address can be verified, once", async () => {
		const user = await seedUser("user");
		const { token } = await seedSession(user.id);

		await makeAPIRequest("/v1/account/email/verify", { method: "POST", authToken: token }, 200);
		const link = tokenIn(await mailTo(user.email, "Verify your email address"));
		await makeAPIRequest("/v1/auth/email/confirm", { method: "POST", body: { token: link } }, 200);

		expect(storedUser(user.id)?.email_verified_at).toBeNumber();
		await makeAPIRequest("/v1/account/email/verify", { method: "POST", authToken: token }, 409);
	});

	describe("a pending change of address is cancelled", () => {
		const NEW_PASSWORD = "a different long passphrase";

		async function pendingChange() {
			const user = await seedUser("user");
			const { token } = await seedSession(user.id);
			const newEmail = `pending_${randomUUID().slice(0, 8)}@example.com`;
			await changeEmail(user, token, newEmail);
			const link = tokenIn(await mailTo(newEmail, "Confirm your new email address"));
			return { user, token, link };
		}

		async function expectLinkDead(user: { id: number; email: string }, link: string) {
			await makeAPIRequest("/v1/auth/email/confirm", { method: "POST", body: { token: link } }, 400);
			expect(storedUser(user.id)?.email).toBe(user.email);
		}

		test("by the user", async () => {
			const { user, token, link } = await pendingChange();

			await makeAPIRequest("/v1/account/email/pending", { method: "DELETE", authToken: token }, 200);
			const account = await makeAPIRequest<{ pending_email: string | null }>(
				"/v1/account",
				{ authToken: token },
				200,
			);
			expect(account.pending_email).toBeNull();
			await expectLinkDead(user, link);
		});

		test("by a password change", async () => {
			const { user, token, link } = await pendingChange();

			await makeAPIRequest(
				"/v1/account/password",
				{
					method: "PUT",
					authToken: token,
					body: { current_password: user.password, new_password: NEW_PASSWORD },
				},
				200,
			);
			await expectLinkDead(user, link);
		});

		test("by a password reset", async () => {
			const { user, link } = await pendingChange();
			const resetToken = randomUUID();
			DB.instance()
				.insert(DB.Tables.passwordResets)
				.values({
					token: hashResetToken(resetToken),
					user_id: user.id,
					expires_at: Date.now() + 60 * 60 * 1000,
				})
				.run();

			await makeAPIRequest(
				"/v1/auth/reset-password",
				{ method: "POST", body: { reset_token: resetToken, new_password: NEW_PASSWORD } },
				200,
			);
			await expectLinkDead(user, link);
		});

		test("by an admin's sign-out", async () => {
			const { user, link } = await pendingChange();

			await makeAPIRequest(
				`/v1/admin/users/${user.id}/sign-out`,
				{ method: "POST", authToken: await adminToken(), body: { include_api_keys: false } },
				200,
			);
			await expectLinkDead(user, link);
		});
	});

	test("an admin's change of address leaves it unverified", async () => {
		const user = await seedUser("user", { email_verified_at: Date.now() });
		const newEmail = `admin_set_${randomUUID().slice(0, 8)}@example.com`;
		await makeAPIRequest(
			`/v1/admin/users/${user.id}`,
			{ method: "PUT", authToken: await adminToken(), body: { email: newEmail } },
			200,
		);
		expect(storedUser(user.id)).toMatchObject({ email: newEmail, email_verified_at: null });
	});
});
