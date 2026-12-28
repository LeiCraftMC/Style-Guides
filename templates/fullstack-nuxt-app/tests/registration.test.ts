import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	setSystemTime,
	spyOn,
	test,
} from "bun:test";
import { solveChallenge } from "altcha-lib";
import { deriveKey } from "altcha-lib/algorithms/pbkdf2";
import { randomUUID } from "crypto";
import { eq } from "drizzle-orm";
import { API } from "../server/lib/api";
import { Altcha } from "../server/lib/api/utils/altcha";
import { type CapturedEmail, EmailService } from "../server/lib/api/utils/email";
import { Invitations } from "../server/lib/api/utils/invitations";
import { OIDC } from "../server/lib/api/utils/oidc";
import { Registration } from "../server/lib/api/utils/registration";
import type { AdminSignupsModel } from "../server/lib/api/versions/v1/routes/admin/signups/model";
import type { AuthModel } from "../server/lib/api/versions/v1/routes/auth/model";
import { hashResetToken } from "../server/lib/api/versions/v1/routes/auth/reset-password";
import type { SignupModel } from "../server/lib/api/versions/v1/routes/auth/signup/model";
import { DB } from "../server/lib/db";
import { ConfigHandler } from "../server/lib/utils/config";
import { Housekeeping } from "../server/lib/utils/housekeeping";
import { whileHashing } from "./helpers/accounts";
import { makeAPIRequest } from "./helpers/api";
import { createMemoryTransport } from "./helpers/memory-transport";
import { seedSession, seedUser } from "./helpers/seed";

const MINUTE_MS = 60 * 1000;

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

/** Mails are sent without waiting for them, so poll for the `count`th with this subject. */
async function mailTo(address: string, subject: string, count = 1) {
	for (let attempt = 0; attempt < 200; attempt++) {
		const mails = emails.filter((mail) => mail.to === address && mail.subject.includes(subject));
		const mail = mails[count - 1];
		if (mail) return mail;
		await Bun.sleep(10);
	}
	throw new Error(`No "${subject}" mail to ${address}`);
}

/** The mails `address` got, once any still on their way have arrived. */
async function mailsTo(address: string) {
	await Bun.sleep(50);
	return emails.filter((mail) => mail.to === address);
}

function tokenIn(mail: CapturedEmail) {
	const token = mail.html.match(/href="[^"]*#token=([^"&]+)"/)?.[1];
	if (!token) throw new Error("No token in the mail");
	return decodeURIComponent(token);
}

async function login(username: string, password: string) {
	const res = await API.getApp().request("/v1/auth/login", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ username, password }),
	});
	return res.status;
}

async function adminToken() {
	const admin = await seedUser("admin");
	return (await seedSession(admin.id)).token;
}

describe("Registration", () => {
	const LINK_SUBJECT = "Finish your sign-up";

	beforeEach(() => {
		setRegistration("open");
	});

	function newEmail() {
		return `signup_${randomUUID().slice(0, 8)}@example.com`;
	}

	/** What someone chooses on the page behind the link. */
	function newChoice() {
		return {
			username: `signup_${randomUUID().slice(0, 8)}`,
			display_name: "New Person",
			password: "my own long passphrase",
		};
	}

	function signup(email: string, expectedCode = 200, altcha?: string) {
		return makeAPIRequest(
			"/v1/auth/signup",
			{ method: "POST", body: { email, altcha } },
			expectedCode,
		);
	}

	/** Ask for a link and open the mail: the token of the address's `count`th link. */
	async function mailedLink(email: string, count = 1) {
		await signup(email);
		return tokenIn(await mailTo(email.toLowerCase(), LINK_SUBJECT, count));
	}

	function inspect(token: string, expectedCode = 200) {
		return makeAPIRequest<SignupModel.Inspect.Response>(
			"/v1/auth/signup/inspect",
			{ method: "POST", body: { token } },
			expectedCode,
		);
	}

	function confirm(token: string, choice: ReturnType<typeof newChoice>, expectedCode = 200) {
		return makeAPIRequest<SignupModel.Confirm.Response>(
			"/v1/auth/signup/confirm",
			{ method: "POST", body: { token, ...choice } },
			expectedCode,
		);
	}

	/** The statuses of requests sent at once, all from the client at `ip`. */
	async function sendAtOnce(count: number, ip: string, path: string, body: unknown) {
		config().API_TRUST_PROXY = true;
		try {
			const responses = await Promise.all(
				Array.from({ length: count }, () =>
					API.getApp().request(path, {
						method: "POST",
						headers: { "Content-Type": "application/json", "X-Forwarded-For": ip },
						body: JSON.stringify(body),
					}),
				),
			);
			return responses.map((res) => res.status);
		} finally {
			config().API_TRUST_PROXY = false;
		}
	}

	/** Run `action` as if `ms` had passed since now. */
	async function later<T>(ms: number, action: () => Promise<T>) {
		setSystemTime(new Date(Date.now() + ms));
		try {
			return await action();
		} finally {
			setSystemTime();
		}
	}

	function linksOf(email: string) {
		return DB.instance()
			.select()
			.from(DB.Tables.signupLinks)
			.where(eq(DB.Tables.signupLinks.email, email))
			.all();
	}

	function waitingSignup(email: string) {
		return DB.instance()
			.select()
			.from(DB.Tables.signups)
			.where(eq(DB.Tables.signups.email, email))
			.get();
	}

	function accountOf(email: string) {
		return DB.instance().select().from(DB.Tables.users).where(eq(DB.Tables.users.email, email)).get();
	}

	/** A sign-up that waits for an admin, or did until `expiresAt`. */
	async function seedWaitingSignup(expiresAt = Date.now() + Registration.APPROVAL_TTL_MS) {
		const choice = newChoice();
		const { id, email } = DB.instance()
			.insert(DB.Tables.signups)
			.values({
				username: choice.username,
				display_name: choice.display_name,
				email: newEmail(),
				password_hash: await Bun.password.hash(choice.password),
				expires_at: expiresAt,
			})
			.returning()
			.get();
		return { ...choice, id, email };
	}

	function decide(
		id: number | undefined,
		decision: "approve" | "reject",
		token: string,
		code = 200,
	) {
		return makeAPIRequest(
			`/v1/admin/signups/${id}/${decision}`,
			{ method: "POST", authToken: token },
			code,
		);
	}

	test("is closed by default, and while email is off", async () => {
		const token = await mailedLink(newEmail());

		setRegistration("closed");
		await signup(newEmail(), 403);
		// Links from before stop working too.
		await inspect(token, 403);
		await confirm(token, newChoice(), 403);
		const methods = await makeAPIRequest<AuthModel.Methods.Response>("/v1/auth/methods", {}, 200);
		expect(methods.registration).toBe("closed");

		setRegistration("open");
		await EmailService.reset();
		try {
			await signup(newEmail(), 403);
			expect(Registration.mode()).toBe("closed");
		} finally {
			EmailService.init(createMemoryTransport(emails));
		}
		expect(
			(await makeAPIRequest<AuthModel.Methods.Response>("/v1/auth/methods", {}, 200)).registration,
		).toBe("open");
	});

	test("open: the link leads to a verified account and signs in", async () => {
		const email = newEmail();
		const choice = newChoice();
		const token = await mailedLink(email);
		// Nothing exists yet but the link, and looking at it changes nothing.
		expect(accountOf(email)).toBeUndefined();
		for (let i = 0; i < 2; i++) {
			expect(await inspect(token)).toEqual({
				email,
				needs_approval: false,
				expires_at: linksOf(email)[0]?.expires_at as number,
			});
		}

		const confirmed = await confirm(token, choice);
		expect(confirmed.awaiting_approval).toBe(false);
		const account = await makeAPIRequest<Record<string, unknown>>(
			"/v1/account",
			{ authToken: confirmed.session?.token },
			200,
		);
		expect(account).toMatchObject({
			username: choice.username,
			display_name: choice.display_name,
			email,
			role: "user",
		});
		expect(account.email_verified_at).toBeNumber();
		expect(await login(choice.username, choice.password)).toBe(200);

		// The link is used up.
		await inspect(token, 400);
		await confirm(token, newChoice(), 400);
	});

	test("approval: a sign-up waits for an admin, who approves it", async () => {
		setRegistration("approval");
		const admin = await adminToken();
		const email = newEmail();
		const choice = newChoice();
		const token = await mailedLink(email);
		expect((await inspect(token)).needs_approval).toBe(true);

		expect(await confirm(token, choice)).toEqual({ awaiting_approval: true, session: null });
		expect(await login(choice.username, choice.password)).toBe(401);
		expect(accountOf(email)).toBeUndefined();
		await confirm(token, newChoice(), 400);

		const list = await makeAPIRequest<AdminSignupsModel.List.Response>(
			"/v1/admin/signups?limit=100",
			{ authToken: admin },
			200,
		);
		const waiting = waitingSignup(email);
		expect(list.items.find((item) => item.email === email)).toEqual({
			id: waiting?.id as number,
			username: choice.username,
			display_name: choice.display_name,
			email,
			created_at: waiting?.created_at as number,
			expires_at: waiting?.expires_at as number,
		});

		await decide(waiting?.id, "approve", admin);
		await mailTo(email, "Your account is ready");
		expect(await login(choice.username, choice.password)).toBe(200);
		// Verified when the link was used, not when the admin got to it.
		expect(accountOf(email)?.email_verified_at).toBe(waiting?.created_at as number);
		await decide(waiting?.id, "approve", admin, 404);
	});

	test("approval: rejecting deletes the sign-up and tells the person", async () => {
		const admin = await adminToken();
		const { id, email } = await seedWaitingSignup();

		await decide(id, "reject", admin);
		await mailTo(email, "Your sign-up");
		expect(waitingSignup(email)).toBeUndefined();
		await decide(id, "reject", admin, 404);
		await decide(id, "approve", admin, 404);
	});

	test("a sign-up stops waiting when its address gets an account another way", async () => {
		const admin = await adminToken();
		const username = () => `other_way_${randomUUID().slice(0, 8)}`;
		const otherWays: Record<string, (email: string) => Promise<unknown>> = {
			"an admin creates it": (email) =>
				makeAPIRequest(
					"/v1/admin/users",
					{
						method: "POST",
						authToken: admin,
						body: { username: username(), display_name: "By an admin", email, role: "user" },
					},
					201,
				),
			"an invitation is accepted": async (email) => {
				const token = Invitations.createToken();
				DB.instance()
					.insert(DB.Tables.invitations)
					.values({
						token_hash: Invitations.hashToken(token),
						email,
						invited_by: (await seedUser("admin")).id,
						valid_for_ms: 60_000,
						expires_at: Date.now() + 60_000,
					})
					.run();
				const { password } = newChoice();
				return makeAPIRequest(
					"/v1/auth/invitations/accept",
					{
						method: "POST",
						body: { token, username: username(), display_name: "Invited", password },
					},
					200,
				);
			},
			"a provider's first sign-in creates it": async (email) =>
				OIDC.createUser(
					{
						issuer: "https://idp.example",
						subject: randomUUID(),
						email,
						emailVerified: true,
						preferredUsername: username(),
						name: null,
						claims: {},
					},
					"user",
					"unusable",
				),
		};

		for (const [name, createAccount] of Object.entries(otherWays)) {
			setRegistration("approval");
			const email = newEmail();
			await confirm(await mailedLink(email), newChoice());
			const waiting = waitingSignup(email);
			expect(waiting, name).toBeDefined();
			await createAccount(email);
			expect(waitingSignup(email), name).toBeUndefined();
			await decide(waiting?.id, "reject", admin, 404);
		}
	});

	test("nobody replaces a sign-up that waits for an admin", async () => {
		setRegistration("approval");
		const waiting = await seedWaitingSignup();
		// A link of its address that is still around.
		const token = Registration.createToken();
		DB.instance()
			.insert(DB.Tables.signupLinks)
			.values({
				token_hash: Registration.hashToken(token),
				email: waiting.email,
				expires_at: Date.now() + Registration.SIGNUP_LINK_TTL_MS,
			})
			.run();

		// Asking gets the same answer as for any address, and no mail.
		await signup(waiting.email.toUpperCase());
		expect(await mailsTo(waiting.email)).toHaveLength(0);
		await inspect(token, 409);
		await confirm(token, newChoice(), 409);

		await decide(waiting.id, "approve", await adminToken());
		expect(await login(waiting.username, waiting.password)).toBe(200);
	});

	test("a sign-up that expired while it waited is gone", async () => {
		setRegistration("approval");
		const admin = await adminToken();
		const expired = await seedWaitingSignup(Date.now() - 1000);

		await decide(expired.id, "approve", admin, 404);
		await decide(expired.id, "reject", admin, 404);
		const list = await makeAPIRequest<AdminSignupsModel.List.Response>(
			"/v1/admin/signups?limit=100",
			{ authToken: admin },
			200,
		);
		expect(list.items.some((item) => item.id === expired.id)).toBe(false);

		// Its address and its username are free again, before housekeeping runs.
		const again = { ...newChoice(), username: expired.username };
		await confirm(await mailedLink(expired.email), again);
		expect(waitingSignup(expired.email)).toMatchObject({ username: expired.username });
		expect(waitingSignup(expired.email)?.id).not.toBe(expired.id);
	});

	test("an address with an account gets a hint instead, with the same answer", async () => {
		const existing = await seedUser("user");
		const answers = [];
		for (const email of [existing.email.toUpperCase(), newEmail()]) {
			const res = await API.getApp().request("/v1/auth/signup", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ email }),
			});
			// Nothing was looked up or stored yet: the time the answer took says nothing either.
			expect(linksOf(email)).toHaveLength(0);
			answers.push({ status: res.status, body: await res.json() });
		}
		expect(answers[0]).toEqual(answers[1]);
		expect(answers[0]?.status).toBe(200);

		const mail = await mailTo(existing.email, "You already have an account");
		expect(mail.html).toContain(existing.username);
		expect(linksOf(existing.email)).toHaveLength(0);
		// It shares the address's one mail per 15 minutes.
		await signup(existing.email);
		expect(await mailsTo(existing.email)).toHaveLength(1);
	});

	test("a stranger who asks first gets nothing, and doesn't block the owner", async () => {
		const email = newEmail();
		// The stranger's request, then the owner's: one mail, to the owner's mailbox.
		await signup(email.toUpperCase());
		await signup(email);
		const mails = await mailsTo(email);
		expect(mails).toHaveLength(1);

		// Its link asks the owner to choose, whoever caused it.
		const owner = newChoice();
		const confirmed = await confirm(tokenIn(mails[0] as CapturedEmail), owner);
		expect(confirmed.session).not.toBeNull();
		expect(accountOf(email)).toMatchObject({ username: owner.username });
		expect(await login(owner.username, owner.password)).toBe(200);
	});

	test("a stranger who keeps asking doesn't end the link the owner got", async () => {
		const email = newEmail();
		const token = await mailedLink(email);
		for (let round = 1; round <= 3; round++) {
			await later(round * 16 * MINUTE_MS, () => mailedLink(email, round + 1));
		}

		const owner = newChoice();
		await confirm(token, owner);
		expect(await login(owner.username, owner.password)).toBe(200);
	});

	test("asking again mails another link only after 15 minutes, and earlier ones keep working", async () => {
		const email = newEmail();
		// Also when the requests come at once.
		await Promise.all(Array.from({ length: 10 }, () => signup(email)));
		const first = tokenIn(await mailTo(email, LINK_SUBJECT));
		await later(14 * MINUTE_MS, async () => {
			await signup(email);
			expect(await mailsTo(email)).toHaveLength(1);
		});
		await inspect(first);

		const second = await later(16 * MINUTE_MS, () => mailedLink(email, 2));
		expect(second).not.toBe(first);
		await inspect(first);
		await inspect(second);

		// Using one ends the others of the address, and only those.
		const other = await mailedLink(newEmail());
		await confirm(second, newChoice());
		expect(linksOf(email)).toHaveLength(0);
		await inspect(first, 400);
		await confirm(first, newChoice(), 400);
		await inspect(other);
	});

	test("a link used several times at once creates one account, and few password hashes", async () => {
		const email = newEmail();
		const token = await mailedLink(email);
		const hash = spyOn(Bun.password, "hash");
		try {
			const results = await Promise.all(
				Array.from({ length: 12 }, async () => {
					const choice = newChoice();
					const res = await API.getApp().request("/v1/auth/signup/confirm", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ token, ...choice }),
					});
					return { status: res.status, username: choice.username };
				}),
			);
			const created = results.filter((result) => result.status === 200);
			expect(created).toHaveLength(1);
			expect(accountOf(email)).toMatchObject({ username: created[0]?.username as string });
			expect(results.filter((result) => result.status === 400)).toHaveLength(4);
			expect(results.filter((result) => result.status === 429)).toHaveLength(7);
			expect(hash).toHaveBeenCalledTimes(5);
		} finally {
			hash.mockRestore();
		}
	});

	test("usernames are checked openly, against accounts and waiting sign-ups", async () => {
		const account = await seedUser("user");
		const waiting = await seedWaitingSignup();
		const token = await mailedLink(newEmail());

		await confirm(token, { ...newChoice(), username: account.username }, 409);
		await confirm(token, { ...newChoice(), username: waiting.username }, 409);
		// Taken by someone else while the password was hashed.
		const contested = newChoice();
		await whileHashing(
			() => {
				DB.instance()
					.insert(DB.Tables.users)
					.values({
						username: contested.username,
						display_name: "Faster",
						email: newEmail(),
						password_hash: "unusable",
					})
					.run();
			},
			() => confirm(token, contested, 409),
		);

		// The link still works with another one.
		await confirm(token, newChoice());
	});

	test("a common password is refused, and the link keeps working", async () => {
		const token = await mailedLink(newEmail());
		await confirm(token, { ...newChoice(), password: "qazwsxedcrfvtgb" }, 400);
		await confirm(token, { ...newChoice(), password: "too short" }, 400);
		await confirm(token, newChoice());
	});

	test("an account created with the address meanwhile is a conflict", async () => {
		const email = newEmail();
		const token = await mailedLink(email);
		await whileHashing(
			() => {
				DB.instance()
					.insert(DB.Tables.users)
					.values({
						username: `meanwhile_${randomUUID().slice(0, 8)}`,
						display_name: "Invited",
						email,
						password_hash: "unusable",
					})
					.run();
			},
			() => confirm(token, newChoice(), 409),
		);
		await inspect(token, 409);
		await confirm(token, newChoice(), 409);
	});

	test("two links of an address used at once leave one waiting sign-up", async () => {
		setRegistration("approval");
		const email = newEmail();
		const first = await mailedLink(email);
		const second = await later(16 * MINUTE_MS, () => mailedLink(email, 2));

		const statuses = await Promise.all(
			[first, second].map(async (token) => {
				const res = await API.getApp().request("/v1/auth/signup/confirm", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ token, ...newChoice() }),
				});
				return res.status;
			}),
		);
		expect(statuses.sort()).toEqual([200, 400]);
		expect(waitingSignup(email)).toBeDefined();
	});

	test("signed in, nobody signs up", async () => {
		const token = await mailedLink(newEmail());
		const session = await seedSession((await seedUser("user")).id);
		const request = (path: string, body: Record<string, unknown>) =>
			makeAPIRequest(path, { method: "POST", authToken: session.token, body }, 403);

		await request("/v1/auth/signup", { email: newEmail() });
		await request("/v1/auth/signup/confirm", { token, ...newChoice() });
		await confirm(token, newChoice());
	});

	test("limits sign-ups and invalid links per client, also when they come at once", async () => {
		const accepted = await sendAtOnce(15, "198.51.100.41", "/v1/auth/signup", { email: newEmail() });
		expect(accepted.filter((status) => status === 200)).toHaveLength(10);
		expect(accepted.filter((status) => status === 429)).toHaveLength(5);

		// Looking at a link and using one count together.
		const token = "not-a-link";
		const ip = "198.51.100.42";
		const inspected = await sendAtOnce(6, ip, "/v1/auth/signup/inspect", { token });
		expect(inspected).toEqual(Array(6).fill(400));
		const body = { token, ...newChoice() };
		const confirmed = await sendAtOnce(10, ip, "/v1/auth/signup/confirm", body);
		expect(confirmed.filter((status) => status === 400)).toHaveLength(4);
		expect(confirmed.filter((status) => status === 429)).toHaveLength(6);

		// Valid ones don't count.
		const valid = await mailedLink(newEmail());
		const looks = await sendAtOnce(15, "198.51.100.43", "/v1/auth/signup/inspect", { token: valid });
		expect(looks).toEqual(Array(15).fill(200));
	});

	test("with the bot check on, a sign-up needs a solved challenge, once", async () => {
		const difficulty = Altcha.difficulty;
		Altcha.difficulty = { cost: 1, minAttempts: 1, maxAttempts: 50 };
		config().AUTH_REGISTRATION_ALTCHA = true;
		try {
			const methods = await makeAPIRequest<AuthModel.Methods.Response>("/v1/auth/methods", {}, 200);
			expect(methods.altcha).toBe(true);

			await signup(newEmail(), 400);
			await signup(newEmail(), 400, "not-an-answer");

			const challenge = await makeAPIRequest<SignupModel.Altcha.Response>(
				"/v1/auth/signup/altcha",
				{},
				200,
			);
			const solution = await solveChallenge({ challenge, deriveKey });
			expect(solution).not.toBeNull();
			const altcha = btoa(JSON.stringify({ challenge, solution }));

			await signup(newEmail(), 200, altcha);
			await signup(newEmail(), 400, altcha);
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

	test("takes only allowed domains when they are set", async () => {
		setRegistration("open", ["example.org"]);
		const email = newEmail();
		await signup(email, 400);
		await signup(email.replace("example.com", "Example.org"));
	});

	test("takes addresses up to the 254 characters mail servers take", async () => {
		const address = (length: number) =>
			`${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(length - 197)}.com`;
		expect(address(254)).toHaveLength(254);

		await signup(address(255), 400);
		await signup(address(254), 200);
	});

	test("expired links are refused, and housekeeping removes them and expired sign-ups", async () => {
		const [email, fresh] = [newEmail(), newEmail()];
		const [token, freshToken] = [await mailedLink(email), await mailedLink(fresh)];
		const expired = await seedWaitingSignup(Date.now() - 1000);
		const waiting = await seedWaitingSignup();
		DB.instance()
			.update(DB.Tables.signupLinks)
			.set({ expires_at: Date.now() - 1000 })
			.where(eq(DB.Tables.signupLinks.email, email))
			.run();

		await inspect(token, 400);
		await confirm(token, newChoice(), 400);

		Housekeeping.run();
		expect(linksOf(email)).toHaveLength(0);
		expect(waitingSignup(expired.email)).toBeUndefined();
		// What hasn't expired stays.
		await inspect(freshToken);
		expect(waitingSignup(waiting.email)).toBeDefined();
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
		// An address an admin typed: the user's own replaces it.
		const user = await seedUser("user", { email_set_by_admin: true });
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
		expect(storedUser(user.id)).toMatchObject({ email: newEmail, email_set_by_admin: false });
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
			const user = await seedUser("user", {
				email_verified_at: Date.now(),
				email_set_by_admin: true,
			});
			const { token } = await seedSession(user.id);
			const newEmail = `direct_${randomUUID().slice(0, 8)}@example.com`;

			await changeEmail(user, token, newEmail);
			expect(storedUser(user.id)).toMatchObject({
				email: newEmail,
				email_verified_at: null,
				email_set_by_admin: false,
			});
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
		expect(storedUser(user.id)).toMatchObject({
			email: newEmail,
			email_verified_at: null,
			email_set_by_admin: true,
		});
	});
});
