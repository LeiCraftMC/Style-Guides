import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "crypto";
import { desc, eq } from "drizzle-orm";
import { API } from "../server/lib/api";
import { type CapturedEmail, EmailService } from "../server/lib/api/utils/email";
import { Invitations } from "../server/lib/api/utils/invitations";
import { UserDataPolicies } from "../server/lib/api/utils/shared-models/accountData";
import type { AdminInvitationsModel } from "../server/lib/api/versions/v1/routes/admin/invitations/model";
import type { InvitationsModel } from "../server/lib/api/versions/v1/routes/auth/invitations/model";
import type { AuthModel } from "../server/lib/api/versions/v1/routes/auth/model";
import { DB } from "../server/lib/db";
import { Housekeeping } from "../server/lib/utils/housekeeping";
import { makeAPIRequest } from "./helpers/api";
import { createMemoryTransport } from "./helpers/memory-transport";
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
