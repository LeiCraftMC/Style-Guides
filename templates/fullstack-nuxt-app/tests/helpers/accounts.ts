import { spyOn } from "bun:test";
import { API } from "../../server/lib/api";

// Requests that something else interrupts while they are in flight, for the checks a route makes
// again in its transaction after slow work (docs/08 › Transaction boundaries).

export interface InterruptedResponse {
	status: number;
	message: string;
	data: any;
	/** Whether the API read the body, so the auth middleware had let the request through. */
	bodyRead: boolean;
}

/**
 * Send a request whose JSON body arrives only when the API reads it, which is after the auth
 * middleware checked the token. `meanwhile` runs at that moment: a sign-out, or an admin taking
 * the role away, while a slow body is still arriving.
 */
export async function requestWithSlowBody(
	path: string,
	{
		method = "POST",
		token,
		body,
	}: { method?: "POST" | "PUT"; token: string; body: Record<string, unknown> },
	meanwhile: () => void,
): Promise<InterruptedResponse> {
	let bodyRead = false;
	const stream = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				bodyRead = true;
				meanwhile();
				controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
				controller.close();
			},
		},
		// Nothing is pulled before the API asks for the body.
		{ highWaterMark: 0 },
	);
	const res = await API.getApp().request(path, {
		method,
		headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
		body: stream,
		duplex: "half",
	} as RequestInit);
	const json = (await res.json()) as { message: string; data?: unknown };
	return { status: res.status, message: json.message, data: json.data ?? null, bodyRead };
}

/**
 * Run `action` while its next password hash runs `meanwhile` first: a change another request
 * commits while this one hashes a password, before its transaction.
 */
export function whileHashing<T>(meanwhile: () => unknown, action: () => Promise<T>) {
	return whilePassword("hash", meanwhile, action);
}

/** The same while the next password is checked. */
export function whileVerifying<T>(meanwhile: () => unknown, action: () => Promise<T>) {
	return whilePassword("verify", meanwhile, action);
}

async function whilePassword<T>(
	step: "hash" | "verify",
	meanwhile: () => unknown,
	action: () => Promise<T>,
) {
	const original = Bun.password[step].bind(Bun.password) as (...args: any[]) => Promise<any>;
	let pending = true;
	const spy = spyOn(Bun.password, step).mockImplementation(async (...args: any[]) => {
		if (pending) {
			pending = false;
			await meanwhile();
		}
		return original(...args);
	});
	try {
		return await action();
	} finally {
		spy.mockRestore();
	}
}
