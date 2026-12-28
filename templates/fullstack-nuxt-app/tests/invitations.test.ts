import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "crypto";
import { and, desc, eq } from "drizzle-orm";
import { API } from "../server/lib/api";
import { type CapturedEmail, EmailService } from "../server/lib/api/utils/email";
import { Invitations } from "../server/lib/api/utils/invitations";
import { UserDataPolicies } from "../server/lib/api/utils/shared-models/accountData";
import type { AdminInvitationsModel } from "../server/lib/api/versions/v1/routes/admin/invitations/model";
import type { AdminUsersModel } from "../server/lib/api/versions/v1/routes/admin/users/model";
import type { InvitationsModel } from "../server/lib/api/versions/v1/routes/auth/invitations/model";
import type { AuthModel } from "../server/lib/api/versions/v1/routes/auth/model";
import { DB } from "../server/lib/db";
import { Housekeeping } from "../server/lib/utils/housekeeping";
import { whileHashing } from "./helpers/accounts";
import { makeAPIRequest } from "./helpers/api";
import { createMemoryTransport } from "./helpers/memory-transport";
import { countStatuses, newClientIP, post } from "./helpers/second-factor";
import { seedSession, seedUser } from "./helpers/seed";

const DAY_MS = 24 * 60 * 60 * 1000;
const invitations = DB.Tables.invitations;

async function newAdmin() {
	const admin = await seedUser("admin", { display_name: "Ada Admin" });
	return { admin, token: (await seedSession(admin.id)).token };
}

function newEmail() {
	return `invitee_${randomUUID().slice(0, 8)}@Example.com`;
}

function tokenOf(link: string) {
	const token = new URLSearchParams(new URL(link).hash.slice(1)).get("token");
	if (!token) throw new Error(`No token in ${link}`);
	return token;
}

function invite(adminToken: string, body: Record<string, unknown>, expectedCode = 201) {
	return makeAPIRequest<AdminInvitationsModel.Create.Response>(
		"/v1/admin/invitations",
		{ method: "POST", authToken: adminToken, body },
		expectedCode,
	);
}

function inspect(token: string, expectedCode = 200) {
	return makeAPIRequest<InvitationsModel.Inspect.Response>(
		"/v1/auth/invitations/inspect",
		{ method: "POST", body: { token } },
		expectedCode,
	);
}

function accept(body: Record<string, unknown>, expectedCode = 200, authToken?: string) {
	return makeAPIRequest<AuthModel.Login.Response>(
		"/v1/auth/invitations/accept",
		{ method: "POST", body, authToken },
		expectedCode,
	);
}

function acceptBody(token: string) {
	return {
		token,
		username: `invited_${randomUUID().slice(0, 8)}`,
		display_name: "Invited Person",
		password: "a passphrase I chose myself",
	};
}

/** A new invitation's token, without email. */
async function invitationToken(adminToken: string, body: Record<string, unknown> = {}) {
	await EmailService.reset();
	const created = await invite(adminToken, { email: newEmail(), ...body });
	return { created, token: tokenOf(created.delivery.link ?? "") };
}

afterAll(async () => {
	await EmailService.reset();
});

describe("Invitations", () => {
	const emails: CapturedEmail[] = [];

	beforeEach(async () => {
		await EmailService.reset();
	});

	test("are emailed, and accepting creates a verified account with the role and signs in", async () => {
		EmailService.init(createMemoryTransport(emails));
		const { token: adminToken } = await newAdmin();
		const email = newEmail();

		const created = await invite(adminToken, { email, role: "admin" });
		expect(created).toMatchObject({ email: email.toLowerCase(), role: "admin", status: "pending" });
		expect(created.delivery).toMatchObject({ email_sent: true, link: null });

		const mail = emails.at(-1);
		expect(mail?.to).toBe(email.toLowerCase());
		expect(mail?.html).toContain("Ada Admin invited you");
		const link = mail?.html.match(/href="([^"]*\/invitation#token=[^"]*)"/)?.[1] ?? "";
		const token = tokenOf(link.replaceAll("&amp;", "&"));

		expect(await inspect(token)).toMatchObject({
			email: email.toLowerCase(),
			role: "admin",
			invited_by: "Ada Admin",
		});

		const body = acceptBody(token);
		const session = await accept(body);
		const account = await makeAPIRequest<{
			username: string;
			role: string;
			email_verified_at: number;
		}>("/v1/account", { authToken: session.token }, 200);
		expect(account).toMatchObject({ username: body.username, role: "admin" });
		expect(account.email_verified_at).toBeNumber();

		// Used up.
		await inspect(token, 400);
		const stored = DB.instance()
			.select()
			.from(invitations)
			.where(eq(invitations.id, created.id))
			.get();
		expect(stored?.accepted_user_id).toBe(session.user_id);
	});

	test("a link the admin passed on doesn't prove the address, also when it is sent again", async () => {
		const verified = (userID: number) =>
			DB.instance()
				.select({
					email_verified_at: DB.Tables.users.email_verified_at,
					email_set_by_admin: DB.Tables.users.email_set_by_admin,
				})
				.from(DB.Tables.users)
				.where(eq(DB.Tables.users.id, userID))
				.get();
		const { token: adminToken } = await newAdmin();
		const byHand = await invitationToken(adminToken);
		const session = await accept(acceptBody(byHand.token));
		expect(verified(session.user_id)).toEqual({
			email_verified_at: null,
			email_set_by_admin: true,
		});

		// Mailed first, then sent again while email is off: the new link goes through the admin.
		EmailService.init(createMemoryTransport(emails));
		const mailed = await invite(adminToken, { email: newEmail() });
		expect(mailed.delivery.email_sent).toBe(true);
		await EmailService.reset();
		const again = await makeAPIRequest<AdminInvitationsModel.Delivery>(
			`/v1/admin/invitations/${mailed.id}/resend`,
			{ method: "POST", authToken: adminToken },
			200,
		);
		const second = await accept(acceptBody(tokenOf(again.link ?? "")));
		expect(verified(second.user_id)).toEqual({ email_verified_at: null, email_set_by_admin: true });
	});

	test("a mail server that doesn't answer in time gives the link back", async () => {
		EmailService.init(createMemoryTransport(emails));
		const { token: adminToken } = await newAdmin();
		const wait = EmailService.DELIVERY_WAIT_MS;
		const send = spyOn(EmailService, "sendInvitationEmail").mockImplementation(
			() => new Promise<boolean>(() => {}),
		);
		Object.assign(EmailService, { DELIVERY_WAIT_MS: 20 });
		try {
			const created = await invite(adminToken, { email: newEmail() });
			expect(created.delivery.email_sent).toBe(false);
			await inspect(tokenOf(created.delivery.link ?? ""));
		} finally {
			Object.assign(EmailService, { DELIVERY_WAIT_MS: wait });
			send.mockRestore();
		}
		// Bun closes a connection that waits for 10 s.
		expect(wait).toBeLessThan(10_000);
	});

	test("without email the link comes back to the admin", async () => {
		const { token: adminToken } = await newAdmin();
		const created = await invite(adminToken, { email: newEmail() });
		expect(created.delivery.email_sent).toBe(false);
		expect(created.delivery.link).toContain("/invitation#token=");
	});

	test("are refused for an address with an account, or with an open invitation", async () => {
		const { token: adminToken } = await newAdmin();
		const existing = await seedUser("user");
		await invite(adminToken, { email: existing.email.toUpperCase() }, 409);

		const email = newEmail();
		await invite(adminToken, { email });
		await invite(adminToken, { email: email.toUpperCase() }, 409);
	});

	test("an expired invitation is replaced by a new one", async () => {
		const { token: adminToken } = await newAdmin();
		const email = newEmail();
		const first = await invite(adminToken, { email });
		DB.instance()
			.update(invitations)
			.set({ expires_at: Date.now() - 1000 })
			.where(eq(invitations.id, first.id))
			.run();

		await invite(adminToken, { email });
	});

	test("sending again gives a new link, valid as long as first chosen", async () => {
		const { token: adminToken } = await newAdmin();
		const { created, token: oldToken } = await invitationToken(adminToken, { valid_for_days: 3 });

		const delivery = await makeAPIRequest<AdminInvitationsModel.Delivery>(
			`/v1/admin/invitations/${created.id}/resend`,
			{ method: "POST", authToken: adminToken },
			200,
		);
		expect(delivery.expires_at).toBeGreaterThan(Date.now() + 3 * DAY_MS - 60_000);
		expect(delivery.expires_at).toBeLessThanOrEqual(Date.now() + 3 * DAY_MS);

		await inspect(oldToken, 400);
		await inspect(tokenOf(delivery.link ?? ""));
	});

	test("revoking ends the link; an accepted invitation can't be revoked", async () => {
		const { token: adminToken } = await newAdmin();
		const { created, token } = await invitationToken(adminToken);
		await makeAPIRequest(
			`/v1/admin/invitations/${created.id}`,
			{ method: "DELETE", authToken: adminToken },
			200,
		);
		await inspect(token, 400);

		const accepted = await invitationToken(adminToken);
		await accept(acceptBody(accepted.token));
		await makeAPIRequest(
			`/v1/admin/invitations/${accepted.created.id}`,
			{ method: "DELETE", authToken: adminToken },
			409,
		);
	});

	test("are listed with their status", async () => {
		const { token: adminToken } = await newAdmin();
		const pending = await invitationToken(adminToken);
		const accepted = await invitationToken(adminToken);
		await accept(acceptBody(accepted.token));

		const list = (status: string) =>
			makeAPIRequest<AdminInvitationsModel.List.Response>(
				`/v1/admin/invitations?status=${status}&limit=100`,
				{ authToken: adminToken },
				200,
			);
		expect((await list("pending")).items.map((item) => item.id)).toContain(pending.created.id);
		expect((await list("accepted")).items.map((item) => item.id)).toContain(accepted.created.id);
		expect((await list("pending")).items.map((item) => item.id)).not.toContain(accepted.created.id);
	});
});

describe("Accepting an invitation", () => {
	beforeEach(async () => {
		await EmailService.reset();
	});

	test("is refused while signed in", async () => {
		const { token: adminToken } = await newAdmin();
		const { token } = await invitationToken(adminToken);
		const someone = await seedUser("user");
		const session = await seedSession(someone.id);

		await accept(acceptBody(token), 403, session.token);
		await inspect(token);
	});

	test("refuses a taken username, an address that got an account, a common password", async () => {
		const { token: adminToken } = await newAdmin();

		const takenName = await invitationToken(adminToken);
		const existing = await seedUser("user");
		await accept({ ...acceptBody(takenName.token), username: existing.username }, 409);

		const takenEmail = await invitationToken(adminToken);
		await seedUser("user", { email: takenEmail.created.email ?? "" });
		await accept(acceptBody(takenEmail.token), 409);

		const commonPassword = await invitationToken(adminToken);
		const res = await API.getApp().request("/v1/auth/invitations/accept", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ ...acceptBody(commonPassword.token), password: "qazwsxedcrfvtgb" }),
		});
		expect(res.status).toBe(400);
		expect(((await res.json()) as { message: string }).message).toBe(
			UserDataPolicies.COMMON_PASSWORD_MESSAGE,
		);
		// Still open.
		await inspect(commonPassword.token);
	});

	test("a taken username costs no password hash, however often it is tried", async () => {
		const { token: adminToken } = await newAdmin();
		const { token } = await invitationToken(adminToken);
		const existing = await seedUser("user");

		const hash = spyOn(Bun.password, "hash");
		try {
			for (let attempt = 0; attempt < 8; attempt++) {
				await accept({ ...acceptBody(token), username: existing.username }, 409);
			}
			expect(hash).not.toHaveBeenCalled();
		} finally {
			hash.mockRestore();
		}
		await accept(acceptBody(token));
	});

	test("a username or address taken while the password is hashed is refused", async () => {
		const { token: adminToken } = await newAdmin();

		const takenName = acceptBody((await invitationToken(adminToken)).token);
		await whileHashing(
			() => seedUser("user", { username: takenName.username }),
			() => accept(takenName, 409),
		);

		const { created, token } = await invitationToken(adminToken);
		await whileHashing(
			() => seedUser("user", { email: created.email ?? "" }),
			() => accept(acceptBody(token), 409),
		);
	});

	test("an invitation accepted many times at once creates one account, with few password hashes", async () => {
		const { token: adminToken } = await newAdmin();
		const { created, token } = await invitationToken(adminToken);

		const hash = spyOn(Bun.password, "hash");
		try {
			const counts = await countStatuses(
				Array.from({ length: 12 }, () => post("/v1/auth/invitations/accept", acceptBody(token))),
			);
			// Five are hashed; the first of them uses the invitation up.
			expect(counts).toEqual({ 200: 1, 400: 4, 429: 7 });
			expect(hash).toHaveBeenCalledTimes(5);
		} finally {
			hash.mockRestore();
		}
		const accounts = DB.instance()
			.select()
			.from(DB.Tables.users)
			.where(eq(DB.Tables.users.email, created.email ?? ""))
			.all();
		expect(accounts).toHaveLength(1);
	});

	test("unknown tokens are limited per client", async () => {
		const clientIP = "2001:db8:1e5:7::9";
		const tryToken = () =>
			API.getApp().request(
				"/v1/auth/invitations/inspect",
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ token: randomUUID() }),
				},
				{ clientIP },
			);

		for (let attempt = 0; attempt < 10; attempt++) {
			expect((await tryToken()).status).toBe(400);
		}
		expect((await tryToken()).status).toBe(429);
	});

	test("is recorded in the audit log", async () => {
		const { token: adminToken } = await newAdmin();
		const { created, token } = await invitationToken(adminToken);
		const session = await accept(acceptBody(token));

		const [entry] = DB.instance()
			.select()
			.from(DB.Tables.auditLog)
			.where(eq(DB.Tables.auditLog.actor_user_id, session.user_id))
			.orderBy(desc(DB.Tables.auditLog.id))
			.all();
		expect(entry).toMatchObject({
			action: "invitation.accept",
			target_type: "invitation",
			target_id: String(created.id),
		});
	});
});

describe("An admin who can no longer invite", () => {
	beforeEach(async () => {
		await EmailService.reset();
	});

	function stored(id: number) {
		return DB.instance().select().from(invitations).where(eq(invitations.id, id)).get();
	}

	function revocation(id: number) {
		return DB.instance()
			.select()
			.from(DB.Tables.auditLog)
			.where(
				and(
					eq(DB.Tables.auditLog.action, "invitation.revoke"),
					eq(DB.Tables.auditLog.target_id, String(id)),
				),
			)
			.get();
	}

	function setUser(userID: number, values: Partial<DB.Models.User>) {
		DB.instance().update(DB.Tables.users).set(values).where(eq(DB.Tables.users.id, userID)).run();
	}

	/** Accept from an address of its own: refusals are audited, and the audit log limits per client. */
	async function rawAccept(body: Record<string, unknown>) {
		const res = await API.getApp().request(
			"/v1/auth/invitations/accept",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			},
			{ clientIP: newClientIP() },
		);
		return { status: res.status, message: ((await res.json()) as { message: string }).message };
	}

	function accountNamed(username: string) {
		return DB.instance()
			.select()
			.from(DB.Tables.users)
			.where(eq(DB.Tables.users.username, username))
			.get();
	}

	test("demoting, disabling or deleting them revokes their open invitations, audited", async () => {
		const { admin: actor, token: actorToken } = await newAdmin();
		const changes = [
			{
				reason: "inviter_demoted",
				apply: (id: number) =>
					makeAPIRequest(
						`/v1/admin/users/${id}`,
						{ method: "PUT", authToken: actorToken, body: { role: "user" } },
						200,
					),
			},
			{
				reason: "inviter_disabled",
				apply: (id: number) =>
					makeAPIRequest(
						`/v1/admin/users/${id}/disable`,
						{ method: "POST", authToken: actorToken, body: {} },
						200,
					),
			},
			{
				reason: "inviter_deleted",
				apply: (id: number) =>
					makeAPIRequest(`/v1/admin/users/${id}`, { method: "DELETE", authToken: actorToken }, 200),
			},
		];

		for (const { reason, apply } of changes) {
			const { admin: inviter, token } = await newAdmin();
			const open = await invitationToken(token);
			const accepted = await invitationToken(token);
			await accept(acceptBody(accepted.token));

			await apply(inviter.id);

			expect(stored(open.created.id)).toBeUndefined();
			await inspect(open.token, 400);
			// What was accepted stays.
			expect(stored(accepted.created.id)?.accepted_at).toBeNumber();
			expect(revocation(open.created.id)).toMatchObject({
				actor_user_id: actor.id,
				target_label: open.created.email,
				details: { reason },
			});
		}
	});

	test("an admin who deletes their own account revokes theirs too", async () => {
		const { admin, token } = await newAdmin();
		await newAdmin();
		const open = await invitationToken(token);

		await makeAPIRequest(
			"/v1/account/delete",
			{ method: "POST", authToken: token, body: { current_password: admin.password } },
			200,
		);
		expect(stored(open.created.id)).toBeUndefined();
		expect(revocation(open.created.id)).toMatchObject({
			actor_user_id: admin.id,
			details: { reason: "inviter_deleted" },
		});
	});

	test("accepting checks that the inviter is still an active admin", async () => {
		const { admin, token: adminToken } = await newAdmin();
		const { created, token } = await invitationToken(adminToken);

		// Changed outside the admin routes, which would have revoked the invitation.
		for (const [lost, restored] of [
			[{ role: "user" }, { role: "admin" }],
			[{ disabled_at: Date.now() }, { disabled_at: null }],
		] as const) {
			setUser(admin.id, lost);
			const body = acceptBody(token);
			expect(await rawAccept(body)).toEqual({
				status: 409,
				message: Invitations.INVITER_GONE_MESSAGE,
			});
			expect(accountNamed(body.username)).toBeUndefined();
			await inspect(token, 409);
			setUser(admin.id, restored);
		}

		const denied = DB.instance()
			.select()
			.from(DB.Tables.auditLog)
			.where(
				and(
					eq(DB.Tables.auditLog.action, "invitation.accept"),
					eq(DB.Tables.auditLog.target_id, String(created.id)),
				),
			)
			.all();
		expect(denied).toHaveLength(2);
		expect(denied[0]).toMatchObject({ outcome: "denied", details: { reason: "inviter_not_admin" } });

		await accept(acceptBody(token));
	});

	test("an inviter who lost the role while the password was hashed is refused", async () => {
		const { admin, token: adminToken } = await newAdmin();
		const { token } = await invitationToken(adminToken);
		const body = acceptBody(token);

		const result = await whileHashing(
			() => setUser(admin.id, { role: "user" }),
			() => rawAccept(body),
		);
		expect(result.status).toBe(409);
		expect(accountNamed(body.username)).toBeUndefined();
	});

	test("an invitation whose admin is gone can't be accepted", async () => {
		const { admin, token: adminToken } = await newAdmin();
		const { token } = await invitationToken(adminToken);
		DB.instance().delete(DB.Tables.users).where(eq(DB.Tables.users.id, admin.id)).run();

		await inspect(token, 409);
		expect((await rawAccept(acceptBody(token))).status).toBe(409);
	});
});

describe("Sending an invitation again", () => {
	beforeEach(async () => {
		await EmailService.reset();
	});

	test("is refused once the address has an account", async () => {
		const { token: adminToken } = await newAdmin();
		const { created } = await invitationToken(adminToken);
		await seedUser("user", { email: created.email?.toUpperCase() ?? "" });

		const res = await API.getApp().request(`/v1/admin/invitations/${created.id}/resend`, {
			method: "POST",
			headers: { Authorization: `Bearer ${adminToken}` },
		});
		expect(res.status).toBe(409);
		expect(((await res.json()) as { message: string }).message).toBe(
			"An account with this email already exists",
		);
	});

	test("makes the admin who sends it the inviter", async () => {
		const { token: firstToken } = await newAdmin();
		const second = await seedUser("admin", { display_name: "Grace Admin" });
		const secondToken = (await seedSession(second.id)).token;
		const { created } = await invitationToken(firstToken);

		const delivery = await makeAPIRequest<AdminInvitationsModel.Delivery>(
			`/v1/admin/invitations/${created.id}/resend`,
			{ method: "POST", authToken: secondToken },
			200,
		);
		expect(
			DB.instance().select().from(invitations).where(eq(invitations.id, created.id)).get()?.invited_by,
		).toBe(second.id);
		expect(await inspect(tokenOf(delivery.link ?? ""))).toMatchObject({
			invited_by: "Grace Admin",
		});
	});
});

describe("Password links of an admin who loses the role", () => {
	beforeEach(async () => {
		await EmailService.reset();
	});

	const newPassword = "a passphrase from the link";

	function reset(token: string, expectedCode: number) {
		return makeAPIRequest(
			"/v1/auth/reset-password",
			{ method: "POST", body: { reset_token: token, new_password: newPassword } },
			expectedCode,
		);
	}

	/** A link to choose `userID`'s password, handed back to the admin. */
	async function passwordLink(adminToken: string, userID: number) {
		const { link } = await makeAPIRequest<{ link: string | null }>(
			`/v1/admin/users/${userID}/password-link`,
			{ method: "POST", authToken: adminToken },
			200,
		);
		return tokenOf(link ?? "");
	}

	test("stop working, also for an account they created; another admin's stay", async () => {
		const { admin: actor, token: actorToken } = await newAdmin();
		const changes = [
			{
				reason: "issuer_demoted",
				apply: (id: number) =>
					makeAPIRequest(
						`/v1/admin/users/${id}`,
						{ method: "PUT", authToken: actorToken, body: { role: "user" } },
						200,
					),
			},
			{
				reason: "issuer_disabled",
				apply: (id: number) =>
					makeAPIRequest(
						`/v1/admin/users/${id}/disable`,
						{ method: "POST", authToken: actorToken, body: {} },
						200,
					),
			},
			{
				reason: "issuer_deleted",
				apply: (id: number) =>
					makeAPIRequest(`/v1/admin/users/${id}`, { method: "DELETE", authToken: actorToken }, 200),
			},
		];

		for (const { reason, apply } of changes) {
			const { admin: rogue, token } = await newAdmin();
			const [target, bystander] = [await seedUser("admin"), await seedUser("user")];
			const link = await passwordLink(token, target.id);
			const others = await passwordLink(actorToken, bystander.id);
			const created = await makeAPIRequest<AdminUsersModel.Create.Response>(
				"/v1/admin/users",
				{
					method: "POST",
					authToken: token,
					body: {
						username: `made_${randomUUID().slice(0, 8)}`,
						display_name: "Made by the admin",
						email: newEmail(),
						role: "admin",
					},
				},
				201,
			);

			await apply(rogue.id);

			await reset(link, 400);
			await reset(tokenOf(created.password_link?.link ?? ""), 400);
			await reset(others, 200);
			const revoked = DB.instance()
				.select()
				.from(DB.Tables.auditLog)
				.where(eq(DB.Tables.auditLog.action, "user.password_link_revoke"))
				.orderBy(desc(DB.Tables.auditLog.id))
				.limit(2)
				.all();
			for (const entry of revoked) {
				expect(entry).toMatchObject({ actor_user_id: actor.id, details: { reason } });
			}
			expect(revoked.map((entry) => entry.target_id).sort()).toEqual(
				[String(target.id), String(created.id)].sort(),
			);
		}
	});

	test("stop working when the admin deletes their own account", async () => {
		const { admin, token } = await newAdmin();
		await newAdmin();
		const user = await seedUser("user");
		const link = await passwordLink(token, user.id);
		await makeAPIRequest(
			"/v1/account/delete",
			{ method: "POST", authToken: token, body: { current_password: admin.password } },
			200,
		);
		await reset(link, 400);
	});
});

describe("Invitation housekeeping", () => {
	test("removes long-expired invitations and the address of long-accepted ones", async () => {
		const { token: adminToken } = await newAdmin();
		const expired = await invitationToken(adminToken);
		const accepted = await invitationToken(adminToken);
		await accept(acceptBody(accepted.token));

		const longAgo = Date.now() - Invitations.RETENTION_MS - DAY_MS;
		DB.instance()
			.update(invitations)
			.set({ expires_at: longAgo })
			.where(eq(invitations.id, expired.created.id))
			.run();
		DB.instance()
			.update(invitations)
			.set({ accepted_at: longAgo })
			.where(eq(invitations.id, accepted.created.id))
			.run();

		Housekeeping.run();

		const row = (id: number) =>
			DB.instance().select().from(invitations).where(eq(invitations.id, id)).get();
		expect(row(expired.created.id)).toBeUndefined();
		expect(row(accepted.created.id)?.email).toBeNull();
	});
});
