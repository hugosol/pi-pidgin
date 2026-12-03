/**
 * The panel session registration module's interruption rules, at the OMP extension seam (E7, E8;
 * P28, P29, P36).
 *
 * The extension is driven exactly as the loader drives it: its own OMP assembly binds the
 * definition against the double, and the command the framework registered runs with a doubled
 * session context. The panel is a fake HTTP call injected through the extension's own seam, so a
 * test can hold a `register` on the wire and then interrupt it — with an `off`, with a session
 * boundary, or with a second command.
 *
 * These are the rules the registration module owns and the reason it exists: an attempt
 * invalidated by a stop or by its owner's end can never create effects, a valid repeat is
 * serialized rather than merged, and a new activation is refused — not queued — while an
 * unregister is still in flight.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
	type PanelRequest,
	setPanelRequestForTest,
	envelopeOf,
	registered,
	cleanupPanelTest,
} from "./support/panel-protocol";
import type { HttpRequestOptions, HttpRequestResult } from "../../framework/interface/general/http";
import { botSessions } from "../../extensions/connect-bot/shared-logic/session/session";
import connectBot from "../../extensions/connect-bot/harnesses/omp";
import { type OmpDouble, ompDouble } from "./support/omp-double";

afterEach(cleanupPanelTest);

/** The extension's marker text: what the area shows while `enabled`. */
const MARKER_TEXT = "◐ connectBot";
/** The owner key the framework resolves for one main session. */
const ownerKey = (sessionId: string) => `main:${sessionId}`;

/** Arm success, verbatim, for the online count the panel reported. */
const CONNECTED = (onlineCount: number) => `已接入 herdr-bot 面板（当前 ${onlineCount} 个在线会话）`;
/** A new activation refused while the unregister the operator asked for is still on the wire. */
const DISCONNECTING = "正在断开 herdr-bot 面板，请稍后重试";
/** Off with the panel reachable. */
const DISCONNECTED = "已断开 herdr-bot 面板";

/** One outbound request the extension made, as the framework's call received it. */
interface Request {
	readonly url: string;
	readonly init: HttpRequestOptions;
}

/** The panel's answer to one request. */
const panelAnswer = (status: number, body: unknown): HttpRequestResult =>
	({ ok: true as const, response: new Response(JSON.stringify(body), { status }) });



/** Binds the extension against a fresh double and injects one panel. */
function bound(request: PanelRequest): OmpDouble {
	const double = ompDouble();
	connectBot(double.api);
	setPanelRequestForTest(request);
	return double;
}

/** Lets a promise chain — the attempt, the flusher's drain — run to its end. */
async function settleAll(): Promise<void> {
	for (let turn = 0; turn < 200; turn += 1) await Promise.resolve();
}

/** A request the test holds on the wire and releases on its own terms. */
function heldRequest(): { readonly promise: Promise<HttpRequestResult>; readonly release: (response: HttpRequestResult) => void } {
	const { promise, resolve } = Promise.withResolvers<HttpRequestResult>();
	return { promise, release: resolve };
}

/** Whether the marker area currently shows this extension's marker. */
function markerShown(double: OmpDouble): boolean {
	return double.widgets.some(write => write.lines?.includes(MARKER_TEXT) ?? false);
}

// Seam: actual panel assembly through native input; a register receipt is not an
// authenticated state acknowledgement. Keep the latter pending after registration.
test("session-identity-fork-groups P32 waits for the current panel credential to be acknowledged", async () => {
	const stateArrived = Promise.withResolvers<void>();
	const state = heldRequest();
	const host = bound(async (_url, init = {}) => {
		const { kind } = envelopeOf({ init });
		if (kind === "register") return panelAnswer(200, registered());
		if (kind !== "state") return panelAnswer(200, { outcome: "accepted" });
		stateArrived.resolve();
		return state.promise;
	});
	const ctx = host.context({ sessionId: "input-confirmed-panel", cwd: "E:/work/registration" });
	try {
		host.startSession(ctx);
		await host.submit("/connect-bot", ctx);
		await stateArrived.promise;
		let released = false;
		const input = host.submit("held until acknowledged", ctx).then(result => { released = true; return result; });
		await settleAll();
		expect(released).toBe(false);
		state.release(panelAnswer(200, { outcome: "accepted" }));
		expect(await input).toBe(true);
	} finally {
		state.release(panelAnswer(200, { outcome: "accepted" }));
		host.shutdown(ctx);
		await settleAll();
	}
});

// Seam: the native input and slash-command callbacks of the actual panel assembly.
// A refused register may not silently turn a managed input into ordinary conversation;
// retry and off must reach their commands even while a subsequent registration is held.
test("session-identity-fork-groups P40/P41/P43 panel commands bypass a pending admission without replay", async () => {
	const arrived = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	const receipt = [heldRequest(), heldRequest()];
	let attempts = 0;
	const host = bound(async (_url, init = {}) => {
		if (envelopeOf({ init }).kind === "register") {
			const index = attempts++;
			arrived[index]!.resolve();
			return receipt[index]!.promise;
		}
		return panelAnswer(200, { outcome: "accepted" });
	});
	const ctx = host.context({ sessionId: "input-panel-retry", cwd: "E:/work/registration" });
	try {
		host.startSession(ctx);
		await host.submit("/connect-bot", ctx);
		await arrived[0]!.promise;
		const first = host.submit("first input must be refused", ctx);
		receipt[0]!.release(panelAnswer(409, { code: "chat-occupied", diagnostic: "fixture-private-data" }));
		expect(await first).toBe(false);
		expect(host.notifications).toContainEqual(expect.stringContaining("Chat admission is not ready"));
		await host.submit("/connect-bot", ctx);
		await arrived[1]!.promise;
		const interrupted = host.submit("second pending input must be refused", ctx);
		await settleAll();
		await host.submit("/connect-bot off", ctx);
		expect(await interrupted).toBe(false);
		expect(await host.submit("new ordinary input after close", ctx)).toBe(true);
		expect(JSON.stringify(host.notifications)).not.toContain("fixture-private-data");
		expect(attempts).toBe(2);
	} finally {
		for (const hold of receipt) hold.release(panelAnswer(409, { code: "chat-occupied" }));
		host.shutdown(ctx);
		await settleAll();
	}
});

describe("an invalidated registration attempt never creates effects (E7, P28)", () => {
	test("an off invalidates a register still in flight", async () => {
		const held = heldRequest();
		const requests: Request[] = [];
		const double = bound(async (url, init = {}) => {
			const request = { url, init };
			requests.push(request);
			return envelopeOf(request).kind === "register" ? held.promise : panelAnswer(200, { outcome: "accepted" });
		});
		const ctx = double.context({ sessionId: "interrupted-off", cwd: "E:/work/registration" });
		double.startSession(ctx);
		double.run("connect-bot", "", ctx);
		await settleAll();
		expect(requests.map(request => envelopeOf(request).kind)).toEqual(["register"]);

		// The operator asks off before the panel has answered: the attempt is invalidated now, and
		// the successful receipt that follows it is not allowed to arm anything.
		double.run("connect-bot", "off", ctx);
		held.release(panelAnswer(200, registered(1)));
		await settleAll();

		expect(requests.map(request => envelopeOf(request).kind)).toEqual(["register", "unregister"]);
		expect(envelopeOf(requests[1]!)).toEqual({ kind: "unregister", chatId: "test-chat" });
		expect(botSessions.get(ownerKey("interrupted-off"))).toBeUndefined();
		expect(double.timers).toEqual([]);
		expect(markerShown(double)).toBe(false);
		expect(double.notifications).toEqual([DISCONNECTED]);
	});

	test("session-identity-fork-groups P30: a native switch and return retire the late admission without replay", async () => {
		const held = heldRequest();
		const requests: Request[] = [];
		const double = bound(async (url, init = {}) => {
			const request = { url, init };
			requests.push(request);
			if (envelopeOf(request).kind !== "register") return panelAnswer(200, { outcome: "accepted" });
			return requests.length === 1 ? held.promise : panelAnswer(200, registered(1, "test-chat", "fresh-test-token"));
		});
		const ctx = double.context({ sessionId: "interrupted-switch", cwd: "E:/work/registration" });
		double.startSession(ctx);
		double.run("connect-bot", "", ctx);

		await settleAll();
		// Another identity takes the session's place while the register is unanswered, and the
		// session then returns: the attempt still belongs to the life that ended.
		double.switchSession(double.context({ sessionId: "interrupted-next", cwd: "E:/work/registration" }), "new");
		double.switchSession(ctx, "resume");
		held.release(panelAnswer(200, registered(1)));
		await settleAll();

		expect(requests.map(request => envelopeOf(request).kind)).toEqual(["register", "unregister", "register", "state"]);
		expect(envelopeOf(requests[2]!).sessionId).toBe("interrupted-switch");
		expect(new Headers(requests[3]!.init.headers).get("authorization")).toBe("Bearer fresh-test-token");
		expect(double.appended).toEqual([]);
		expect(botSessions.get(ownerKey("interrupted-switch"))?.connection.chatId).toBe("test-chat");
		expect(double.timers.filter(timer => !timer.cancelled)).toHaveLength(1);
		expect(markerShown(double)).toBe(true);
		expect(double.notifications).toEqual([CONNECTED(1)]);
	});
});

describe("one registration may be pending for the process", () => {
	test("a second activation sends no request while the first is pending", async () => {
		const first = heldRequest();
		let registerCount = 0;
		const requests: Request[] = [];
		const double = bound(async (url, init = {}) => {
			const request = { url, init };
			requests.push(request);
			if (envelopeOf(request).kind !== "register") return panelAnswer(200, { outcome: "accepted" });
			registerCount += 1;
			return registerCount === 1 ? first.promise : panelAnswer(200, registered(2));
		});
		const ctx = double.context({ sessionId: "serialized", cwd: "E:/work/registration" });
		double.startSession(ctx);

		const announced = double.nextNotification();
		double.run("connect-bot", "", ctx);
		double.run("connect-bot", "", ctx);
		await settleAll();
		expect(requests.map(request => envelopeOf(request).kind)).toEqual(["register"]);
		first.release(panelAnswer(200, registered(1)));
		await announced;
		await settleAll();
		expect(requests.map(request => envelopeOf(request).kind)).toEqual(["register", "state"]);
		expect(double.timers).toHaveLength(1);
		expect(double.notifications).toEqual([CONNECTED(1)]);
		expect(botSessions.get(ownerKey("serialized"))?.sessionId).toBe("serialized");
	});
});

describe("registration completion failures stay owned", () => {
	test.each(["feedback", "state"] as const)("a failed %s completion diagnoses once and continues queued and future registrations", async failure => {
		const first = heldRequest();
		let registerCount = 0;
		const double = bound(async (_url, init = {}) => {
			if (envelopeOf({ url: "", init }).kind !== "register") return panelAnswer(200, { outcome: "accepted" });
			registerCount += 1;
			return registerCount === 1 ? first.promise : panelAnswer(200, registered(registerCount));
		});
		const ctx = double.context({ sessionId: `completion-${failure}`, cwd: "E:/work/registration" });
		double.startSession(ctx);
		const notify = ctx.ui.notify;
		let fail = true;
		ctx.ui.notify = (message, level) => {
			if (failure === "feedback" && fail) {
				fail = false;
				throw new Error("injected feedback completion failure");
			}
			notify(message, level);
		};
		ctx.isIdle = () => {
			if (failure === "state" && fail) {
				fail = false;
				throw new Error("injected state completion failure");
			}
			return true;
		};
		const diagnostics = spyOn(process.stderr, "write").mockImplementation(() => true);
		const unhandled: unknown[] = [];
		const onUnhandled = (error: unknown) => { unhandled.push(error); };
		process.on("unhandledRejection", onUnhandled);
		try {
			double.run("connect-bot", "", ctx);
			double.run("connect-bot", "", ctx);
			// The feedback fault also covers the continuation after a failed HTTP request.
			first.release(failure === "feedback"
				? { ok: false, failure: { kind: "transport", error: new Error("panel unavailable") } }
				: panelAnswer(200, registered(1)));
			await settleAll();
			expect(registerCount).toBe(1);
			expect(double.notifications).toEqual([]);
			expect(diagnostics).toHaveBeenCalledTimes(1);
			expect(String(diagnostics.mock.calls[0]?.[0])).toMatch(/connect-bot.*registration.*failed/i);
			expect(String(diagnostics.mock.calls[0]?.[0])).not.toContain(`injected ${failure} completion failure`);

			double.run("connect-bot", "", ctx);
			await settleAll();
			const turn = Promise.withResolvers<void>();
			setImmediate(turn.resolve);
			await turn.promise;
			expect(registerCount).toBe(2);
			expect(double.notifications).toEqual([CONNECTED(2)]);
			expect(botSessions.get(ownerKey(`completion-${failure}`))?.sessionId).toBe(`completion-${failure}`);
			expect(diagnostics).toHaveBeenCalledTimes(1);
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
			diagnostics.mockRestore();
		}
	});

	test("an unregister feedback failure diagnoses once, clears disconnecting and permits reactivation", async () => {
		const unregister = heldRequest();
		let registerCount = 0;
		const double = bound(async (_url, init = {}) => {
			const kind = envelopeOf({ url: "", init }).kind;
			if (kind === "register") return panelAnswer(200, registered(++registerCount));
			return kind === "unregister" ? unregister.promise : panelAnswer(200, { outcome: "accepted" });
		});
		const ctx = double.context({ sessionId: "off-completion-failure", cwd: "E:/work/registration" });
		double.startSession(ctx);
		double.run("connect-bot", "", ctx);
		await settleAll();
		const notify = ctx.ui.notify;
		ctx.ui.notify = (message, level) => {
			if (message === DISCONNECTED) throw new Error("injected unregister completion failure");
			notify(message, level);
		};
		const diagnostics = spyOn(process.stderr, "write").mockImplementation(() => true);
		const unhandled: unknown[] = [];
		const onUnhandled = (error: unknown) => { unhandled.push(error); };
		process.on("unhandledRejection", onUnhandled);
		try {
			double.run("connect-bot", "off", ctx);
			unregister.release(panelAnswer(200, { outcome: "accepted" }));
			await settleAll();
			expect(botSessions.get(ownerKey("off-completion-failure"))).toBeUndefined();
			expect(diagnostics).toHaveBeenCalledTimes(1);
			expect(String(diagnostics.mock.calls[0]?.[0])).toMatch(/connect-bot.*unregister.*failed/i);
			expect(String(diagnostics.mock.calls[0]?.[0])).not.toContain("injected unregister completion failure");

			double.run("connect-bot", "", ctx);
			await settleAll();
			const turn = Promise.withResolvers<void>();
			setImmediate(turn.resolve);
			await turn.promise;
			expect(registerCount).toBe(2);
			expect(double.notifications).toEqual([CONNECTED(1), CONNECTED(2)]);
			expect(botSessions.get(ownerKey("off-completion-failure"))).toBeDefined();
			expect(diagnostics).toHaveBeenCalledTimes(1);
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
			diagnostics.mockRestore();
		}
	});
});

describe("the disconnecting window refuses a new activation and then reopens (E7, P28)", () => {
	test("an activation during an unregister is refused, not queued, and works after it settles", async () => {
		const unregister = heldRequest();
		let registerCount = 0;
		const requests: Request[] = [];
		const double = bound(async (url, init = {}) => {
			const request = { url, init };
			requests.push(request);
			const kind = envelopeOf(request).kind;
			if (kind === "register") {
				registerCount += 1;
				return panelAnswer(200, registered(registerCount));
			}
			return kind === "unregister" ? unregister.promise : panelAnswer(200, { outcome: "accepted" });
		});
		const ctx = double.context({ sessionId: "window", cwd: "E:/work/registration" });
		double.startSession(ctx);

		const connected = double.nextNotification();
		double.run("connect-bot", "", ctx);
		await connected;
		await settleAll();

		// Off stops locally at once and leaves its unregister on the wire.
		double.run("connect-bot", "off", ctx);
		// A new activation in that window is refused and not queued: no second register goes out.
		double.run("connect-bot", "", ctx);
		expect(double.notifications).toEqual([CONNECTED(1), DISCONNECTING]);
		expect(requests.filter(request => envelopeOf(request).kind === "register")).toHaveLength(1);
		expect(botSessions.get(ownerKey("window"))).toBeUndefined();

		// The unregister settles: the window reopens and the operator may connect again.
		const disconnected = double.nextNotification();
		unregister.release(panelAnswer(200, { outcome: "accepted" }));
		await disconnected;
		await settleAll();
		expect(double.notifications).toEqual([CONNECTED(1), DISCONNECTING, DISCONNECTED]);

		const reconnected = double.nextNotification();
		double.run("connect-bot", "", ctx);
		await reconnected;
		await settleAll();
		expect(double.notifications).toEqual([CONNECTED(1), DISCONNECTING, DISCONNECTED, CONNECTED(2)]);
		expect(requests.filter(request => envelopeOf(request).kind === "register")).toHaveLength(2);
	});
});
