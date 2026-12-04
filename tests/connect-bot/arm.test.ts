/**
 * connect-bot's arm skeleton at the OMP extension seam: the empty-argument command, the
 * panel protocol it sends and the effects one successful arm has (E2, E17, E18), what
 * repeating the command on an already-armed session does (E3) and what a failed arm leaves
 * behind (E4).
 *
 * The extension is driven exactly as the loader drives it: its own OMP assembly binds the
 * definition against the double, and the command the framework registered runs with a
 * doubled session context. The panel is a fake HTTP call standing in for the framework's own
 * request at the extension's own seam, so every request is observed without a network, and each
 * test's session id is its own so nothing about one case can leak into the next. The failure
 * cases that claim nothing outlives the failure drive bun's fake timers, so "nothing later
 * happens" is established by advancing time rather than by waiting.
 */
import { afterEach, describe, expect, jest, test } from "bun:test";
import {
	EVENTS_PATH,
	type PanelRequest,
	setPanelRequestForTest,
	envelopeOf,
	registered,
	cleanupPanelTest,
} from "./support/panel-protocol";
import { connectBotConfig } from "../../extensions/connect-bot/shared-logic/panel/config";
import { botSessions } from "../../extensions/connect-bot/shared-logic/session/session";
import type { HttpRequestOptions, HttpRequestResult } from "../../framework/interface/general/http";
import connectBot from "../../extensions/connect-bot/harnesses/omp";
import connectBotPi from "../../extensions/connect-bot/harnesses/pi";
import type { PiExtensionContext } from "../../adapters/pi";
import { boundPiSurface } from "../framework/support/pi-surface-double";
import { type OmpDouble, ompDouble } from "./support/omp-double";

/** The framework's one marker-area widget, as the OMP adapter owns it. */
const MARKER_AREA_KEY = "semantic-extensions";
const MARKER_AREA_PLACEMENT = "aboveEditor";
/** The extension's marker text: what the area shows while `enabled`. */
const MARKER_TEXT = "◐ connectBot";
/** The endpoint the extension's own `config.yaml` ships; the file is the only source. */
const ENDPOINT = "http://127.0.0.1:18787";
/** The owner key the framework resolves for one main session. */
const ownerKey = (sessionId: string) => `main:${sessionId}`;

/** One outbound request the extension made, as the framework's call received it. */
interface Request {
	readonly url: string;
	readonly init: HttpRequestOptions;
}

/** The panel's answer to one request. */
const panelAnswer = (status: number, body: unknown): HttpRequestResult =>
	({ ok: true as const, response: new Response(JSON.stringify(body), { status }) });



/** Records every request and answers with `answer`. */
function panel(answer: () => Promise<HttpRequestResult>): { readonly requests: Request[]; readonly request: PanelRequest } {
	const requests: Request[] = [];
	return {
		requests,
		request: async (url, init = {}) => {
			requests.push({ url, init });
			return answer();
		},
	};
}

/** Binds the extension against a fresh double and injects one panel. */
function bound(request: PanelRequest): OmpDouble {
	const double = ompDouble();
	connectBot(double.api);
	// A real binding sends through the framework's own request; the fake takes its place.
	setPanelRequestForTest(request);
	return double;
}

/**
 * Answers one request with each scripted answer, in order: what a panel does across the two
 * runs of a re-register or a retry, where the second answer is about the panel coming back.
 *
 * A script describes what a panel answers for the attempts — the registers — it is asked. The
 * state report the arm path sends behind each of them is part of the connection rather than one of
 * those attempts, so it is answered the way a live panel answers it and consumes no script entry.
 */
function scriptedPanel(answers: ReadonlyArray<() => Promise<HttpRequestResult>>): {
	readonly requests: Request[];
	readonly request: PanelRequest;
} {
	const requests: Request[] = [];
	let scripted = 0;
	return {
		requests,
		request: async (url, init = {}) => {
			requests.push({ url, init });
			if (envelopeOf({ url, init }).kind === "state") return panelAnswer(200, { outcome: "accepted" });
			const answer = answers[scripted] ?? answers[answers.length - 1];
			scripted += 1;
			if (answer === undefined) throw new Error("scriptedPanel: the script has no answer left");
			return answer();
		},
	};
}

afterEach(cleanupPanelTest);

/** Fake timers are per-file state: a failure case must not leave them installed for the next. */
afterEach(() => {
	jest.useRealTimers();
});

describe("native Pi registration facts", () => {
	test("reports pi even when the session name and model suggest omp", async () => {
		const { requests, request } = panel(async () => panelAnswer(200, registered(1)));
		const surface = boundPiSurface();
		connectBotPi(surface.api);
		setPanelRequestForTest(request);
		const { promise: announced, resolve: announce } = Promise.withResolvers<void>();
		const native = { sessionId: "pi-native-registration", name: "omp", idle: true, pending: false };
		await surface.sessionStarts(native, "startup");
		const ctx = {
			cwd: "E:/work/pi-native",
			model: { name: "omp" },
			hasUI: true,
			isIdle: () => true,
			hasPendingMessages: () => false,
			sessionManager: surface.contextOf(native).sessionManager,
			ui: { notify: () => announce(), setWidget: () => {} },
		} as unknown as PiExtensionContext;
		const command = surface.commands.get("connect-bot")!;
		try {
			await command.handler("", ctx);
			await announced;
			expect(envelopeOf(requests[0]!)).toEqual({
				sessionId: "pi-native-registration",
				kind: "register",
				data: { cwd: "E:/work/pi-native", agentType: "pi", sessionName: "omp", model: "omp", pid: process.pid, business: false, forkSources: [{ kind: "unknown", sessionId: "pi-native-registration", reason: "unreadable" }] },
			});
		} finally {
			await command.handler("off", ctx);
		}
	});
});

describe("an empty argument arms this session (E2, E17, E18)", () => {
	test("registers the main session with the fixed route and envelope, then shows the marker", async () => {
		const { requests, request } = panel(async () => panelAnswer(200, registered(3)));
		const double = bound(request);
		const ctx = double.context({ sessionId: "arm-1", cwd: "E:/work/alpha", model: "deepseek", sessionName: "alpha" });

		// The framework never awaits an injected command implementation, so the arm effect's
		// own completion is what this test waits for — not a duration it guesses at.
		const announced = double.nextNotification();
		double.run("connect-bot", "", ctx);
		await announced;

		// Two requests, in order: the register the panel answered, then the state report the arm path
		// sends unconditionally. The heartbeat is scheduled, not beaten, so nothing else goes now.
		expect(requests.map(request => envelopeOf(request).kind)).toEqual(["register", "state"]);
		expect(requests[0]?.url).toBe(`${ENDPOINT}${EVENTS_PATH}`);
		expect(requests[0]?.init.method).toBe("POST");
		expect(requests[0]?.init.headers).toEqual({ "content-type": "application/json" });
		expect(requests[0]?.init.proxy).toBe(false);
		// The wait this request carries is the extension's own configured budget rather than a
		// constant here — `request-timeout.test.ts` observes it against a real panel.
		expect(requests[0]?.init.timeoutMs).toBe(connectBotConfig().requestTimeoutMs);
		// The real session facts the adapter's opaque owner key deliberately does not carry.
		expect(JSON.parse(requests[0]?.init.body ?? "")).toEqual({
			sessionId: "arm-1",
			kind: "register",
			data: { cwd: "E:/work/alpha", agentType: "omp", sessionName: "alpha", model: "deepseek", pid: process.pid, business: false, forkSources: [{ kind: "unknown", sessionId: "arm-1", reason: "unreadable" }] },
		});

		// The receipt's online count is what the operator is told, and the area shows the marker.
		expect(double.notifications).toEqual(["已接入 herdr-bot 面板（当前 3 个在线会话）"]);
		expect(double.widgets).toEqual([
			{ key: MARKER_AREA_KEY, lines: [MARKER_TEXT], placement: MARKER_AREA_PLACEMENT },
		]);
		// This session has no persistence: the declared value lives in the owner cell alone.
		expect(double.appended).toEqual([]);
		// The extension's own record for the owner it armed.
		expect(botSessions.get(ownerKey("arm-1"))?.sessionId).toBe("arm-1");
	});

	test("a session that reports no model or name sends the facts it has, and no empty value", async () => {
		const { requests, request } = panel(async () => panelAnswer(200, registered(1)));
		const double = bound(request);
		// An empty display name is not a fact: it must be omitted, not sent as an empty string.
		const ctx = double.context({ sessionId: "arm-2", cwd: "E:/work/empty", model: "", sessionName: "" });

		const announced = double.nextNotification();
		double.run("connect-bot", "", ctx);
		await announced;

		const envelope = JSON.parse(requests[0]?.init.body ?? "") as Record<string, unknown>;
		expect(Object.keys(envelope).sort()).toEqual(["data", "kind", "sessionId"]);
		expect(envelope.data).toEqual({ cwd: "E:/work/empty", agentType: "omp", pid: process.pid, business: false, forkSources: [{ kind: "unknown", sessionId: "arm-2", reason: "unreadable" }] });
	});
});

describe("a panel that does not register this session arms nothing (E4, E17)", () => {
	/**
	 * Every way an arm can fail is the same outcome: a `404` after a herdr-bot restart, any other
	 * non-2xx, a 2xx answer that is not the registered receipt, and a request that never
	 * completed (reject or timeout — the call surfaces both as one failure).
	 */
	const unreachable: ReadonlyArray<readonly [string, () => Promise<HttpRequestResult>]> = [
		["404 after a restart", async () => panelAnswer(404, { error: "unknown-session" })],
		["a non-2xx answer", async () => panelAnswer(500, { error: "boom" })],
		["a 2xx answer that is not the receipt", async () => panelAnswer(200, { outcome: "accepted" })],
	];

	for (const [label, answer] of unreachable) {
		test(`${label} reports the arm failure and leaves the session unarmed`, async () => {
			const { requests, request } = panel(answer);
			const double = bound(request);
			const sessionId = `arm-failed-${requests.length}${label.length}`;
			const ctx = double.context({ sessionId, cwd: "E:/work/beta" });

			const announced = double.nextNotification();
			double.run("connect-bot", "", ctx);
			await announced;

			expect(requests.length).toBe(1);
			expect(double.notifications).toEqual(["无法连接 herdr-bot，未启用；请确认面板已启动"]);
			// Nothing was armed: no marker, no declared value recorded, no record for the owner.
			expect(double.widgets).toEqual([]);
			expect(double.appended).toEqual([]);
			expect(botSessions.get(ownerKey(sessionId))).toBeUndefined();
		});
	}

	test("a request that never completed reports the same failure", async () => {
		const requests: Request[] = [];
		const double = bound(async (url, init = {}) => {
			requests.push({ url, init });
			return { ok: false as const, failure: { kind: "transport" as const, error: new Error("the panel never answered") } };
		});
		const sessionId = "arm-failed-unreachable";
		const ctx = double.context({ sessionId, cwd: "E:/work/beta" });

		const announced = double.nextNotification();
		double.run("connect-bot", "", ctx);
		await announced;

		expect(requests.length).toBe(1);
		expect(double.notifications).toEqual(["无法连接 herdr-bot，未启用；请确认面板已启动"]);
		expect(double.widgets).toEqual([]);
		expect(double.appended).toEqual([]);
		expect(botSessions.get(ownerKey(sessionId))).toBeUndefined();
	});
});

describe("an arm's requests state the direct connection and the extension's own budget (E17)", () => {
	test("both of an arm's requests ask for a direct connection, at the configured wait", async () => {
		const requests: Request[] = [];
		const double = bound(async (url, init = {}) => {
			requests.push({ url, init });
			return panelAnswer(200, registered(1));
		});

		const announced = double.nextNotification();
		double.run("connect-bot", "", double.context({ sessionId: "arm-platform", cwd: "E:/work/gamma" }));
		await announced;

		// Both requests an arm makes — its register and the state report behind it — name the one
		// route and state a direct connection: the panel is never reached through an ambient proxy,
		// and the wait each of them carries is the extension's own configured budget.
		expect(requests.map(request => request.url)).toEqual([`${ENDPOINT}${EVENTS_PATH}`, `${ENDPOINT}${EVENTS_PATH}`]);
		expect(requests.map(request => request.init.proxy)).toEqual([false, false]);
		expect(requests.map(request => request.init.timeoutMs)).toEqual([
			connectBotConfig().requestTimeoutMs,
			connectBotConfig().requestTimeoutMs,
		]);
	});
});

describe("a session that never armed does nothing at all (E5)", () => {
	test("binding alone sends no request, schedules no timer and writes no state", () => {
		const { requests, request } = panel(async () => panelAnswer(200, registered(1)));
		const double = bound(request);

		// Binding is the whole of what happened: the command is registered and the marker is
		// declared, and nothing about any session has been touched.
		expect(double.commandNames()).toEqual(["connect-bot"]);
		expect(double.labels).toEqual(["connectBot"]);
		expect(requests).toEqual([]);
		expect(double.appended).toEqual([]);
		expect(double.widgets).toEqual([]);
		expect(double.notifications).toEqual([]);
		expect(double.timers).toEqual([]);
		expect(botSessions.get(ownerKey("never-armed"))).toBeUndefined();
	});

	test("`off` in a session that never armed sends no request and changes nothing", () => {
		const { requests, request } = panel(async () => panelAnswer(200, registered(1)));
		const double = bound(request);
		const ctx = double.context({ sessionId: "never-armed-off", cwd: "E:/work/delta" });

		double.run("connect-bot", "off", ctx);

		expect(requests).toEqual([]);
		expect(double.appended).toEqual([]);
		expect(double.widgets).toEqual([]);
		expect(double.notifications).toEqual([]);
		expect(botSessions.get(ownerKey("never-armed-off"))).toBeUndefined();
	});
});

describe("running connect while connected keeps the current admission", () => {
	test("a repeat does not register, unregister, or send initial state again", async () => {
		const { requests, request } = panel(async () => panelAnswer(200, registered(2)));
		const double = bound(request);
		const ctx = double.context({ sessionId: "reregister-1", cwd: "E:/work/reconnect", model: "deepseek" });

		const first = double.nextNotification();
		double.run("connect-bot", "", ctx);
		await first;

		double.run("connect-bot", "", ctx);
		const envelopes = requests.map(envelopeOf);
		expect(envelopes.map(envelope => envelope.kind)).toEqual(["register", "state"]);
		expect(envelopes[0]?.sessionId).toBe("reregister-1");
		expect(envelopes[1]?.chatId).toBe("test-chat");

		// This owner keeps exactly the one record, naming the one session it registered.
		expect(botSessions.get(ownerKey("reregister-1"))?.sessionId).toBe("reregister-1");
	});

	test("the repeat preserves one marker and one heartbeat", async () => {
		const { request } = panel(async () => panelAnswer(200, registered(3)));
		const double = bound(request);
		const ctx = double.context({ sessionId: "reregister-2", cwd: "E:/work/reconnect" });

		const announced = double.nextNotification();
		double.run("connect-bot", "", ctx);
		await announced;
		double.run("connect-bot", "", ctx);
		expect(double.notifications).toEqual(["已接入 herdr-bot 面板（当前 3 个在线会话）"]);
		// No write of the repeat ever takes the marker line out of the area.
		expect(double.widgets.length).toBeGreaterThanOrEqual(1);
		expect(double.widgets.every(write => write.lines?.join("") === MARKER_TEXT)).toBe(true);
		// `enabled` lives in memory: a repeat writes no session entry, and it starts no second
		// timer — the one heartbeat the first arm scheduled is the one the repeat keeps.
		expect(double.appended).toEqual([]);
		expect(double.timers).toHaveLength(1);
	});
});

describe("an arm that fails leaves nothing behind and can be retried (E4, story 64)", () => {
	/** The arm failure the operator is told, verbatim: the same words for every failed attempt. */
	const ARM_FAILED = "无法连接 herdr-bot，未启用；请确认面板已启动";

	test("a rejected register reports the failure, and no timer or request outlives it", async () => {
		jest.useFakeTimers();
		const attempts: Request[] = [];
		const double = bound(async (url, init = {}) => {
			attempts.push({ url, init });
			return { ok: false as const, failure: { kind: "transport" as const, error: new Error("the panel never answered") } };
		});
		const sessionId = "arm-failed-reject";
		const ctx = double.context({ sessionId, cwd: "E:/work/beta" });

		const announced = double.nextNotification();
		double.run("connect-bot", "", ctx);
		await announced;

		expect(attempts.length).toBe(1);
		expect(double.notifications).toEqual([ARM_FAILED]);
		// Nothing was armed: no marker, no session entry, no record for the owner.
		expect(double.widgets).toEqual([]);
		expect(double.appended).toEqual([]);
		expect(botSessions.get(ownerKey(sessionId))).toBeUndefined();

		// Nothing outlives the failure: no further request however long the session runs, no timer
		// left behind for an arm that never happened, and nothing more said to the operator.
		jest.advanceTimersByTime(60_000);
		expect(attempts.length).toBe(1);
		expect(double.timers).toEqual([]);
		expect(double.notifications).toEqual([ARM_FAILED]);
	});

	test("a register the panel never answers fails within its configured budget", async () => {
		jest.useFakeTimers();
		const attempts: Request[] = [];
		const sent = Promise.withResolvers<void>();
		const double = bound(
			(url, init = {}) =>
				new Promise<HttpRequestResult>((resolve) => {
					attempts.push({ url, init });
					sent.resolve();
					// A panel that is gone never answers: the call is abandoned when the wait it declared
					// runs out — the same budget a real one would be imposed under. The clock is this
					// file's own fake one, advanced by exactly that declared wait below.
					setTimeout(() => resolve({ ok: false, failure: { kind: "timeout", error: new Error("register budget exceeded") } }), init.timeoutMs);
				}),
		);
		const sessionId = "arm-failed-timeout";
		const ctx = double.context({ sessionId, cwd: "E:/work/beta" });

		const announced = double.nextNotification();
		double.run("connect-bot", "", ctx);
		await sent.promise;
		// In flight, and nothing has been reported yet: the request owns its own budget.
		expect(attempts.length).toBe(1);
		expect(double.notifications).toEqual([]);
		expect(attempts[0]?.init.timeoutMs).toBe(connectBotConfig().requestTimeoutMs);

		// The request's own budget: the extension's configured value, advanced to rather than waited out.
		jest.advanceTimersByTime(connectBotConfig().requestTimeoutMs);
		await announced;

		// A timeout is the same outcome as a reject: the request is abandoned, the operator is told
		// this session is not connected, and nothing was armed.
		expect(double.notifications).toEqual([ARM_FAILED]);
		expect(double.widgets).toEqual([]);
		expect(botSessions.get(ownerKey(sessionId))).toBeUndefined();

		// The abandoned attempt leaves nothing behind either: no retry, no timer, no further word.
		jest.advanceTimersByTime(60_000);
		expect(attempts.length).toBe(1);
		expect(double.timers).toEqual([]);
		expect(double.notifications).toEqual([ARM_FAILED]);
	});

	test("an invalid connection token disarms without registering again", async () => {
		jest.useFakeTimers();
		const { requests, request } = scriptedPanel([
			async () => panelAnswer(200, registered(4)),
			async () => panelAnswer(401, { code: "invalid-chat-credentials" }),
		]);
		const double = bound(request);
		const sessionId = "reregister-refused";
		const ctx = double.context({ sessionId, cwd: "E:/work/reconnect" });

		const armed = double.nextNotification();
		double.run("connect-bot", "", ctx);
		await armed;
		expect(botSessions.get(ownerKey(sessionId))?.sessionId).toBe(sessionId);
		const timersWhileArmed = double.timers.length;

		const refused = double.nextNotification();
		double.timers[0]?.callback();
		await refused;

		expect(requests.map(request => envelopeOf(request).kind)).toEqual(["register", "state", "heartbeat"]);
		expect(double.widgets[double.widgets.length - 1]).toEqual({
			key: MARKER_AREA_KEY,
			lines: undefined,
			placement: MARKER_AREA_PLACEMENT,
		});
		expect(botSessions.get(ownerKey(sessionId))).toBeUndefined();
		jest.advanceTimersByTime(60_000);
		expect(requests.length).toBe(3);
		expect(double.timers.length).toBe(timersWhileArmed);
	});

	test("a failed arm can be retried: the next empty argument arms the session", async () => {
		const { requests, request } = scriptedPanel([
			async () => panelAnswer(404, { error: "unknown-session" }),
			async () => panelAnswer(200, registered(1)),
		]);
		const double = bound(request);
		const sessionId = "arm-retry";
		const ctx = double.context({ sessionId, cwd: "E:/work/gamma", model: "deepseek" });

		const refused = double.nextNotification();
		double.run("connect-bot", "", ctx);
		await refused;
		expect(double.notifications).toEqual([ARM_FAILED]);
		expect(double.widgets).toEqual([]);
		expect(botSessions.get(ownerKey(sessionId))).toBeUndefined();

		// The panel is back: running the same command again arms this session, with nothing about
		// the failed attempt in the way.
		const armed = double.nextNotification();
		double.run("connect-bot", "", ctx);
		await armed;

		expect(double.notifications).toEqual([ARM_FAILED, "已接入 herdr-bot 面板（当前 1 个在线会话）"]);
		expect(double.widgets).toEqual([
			{ key: MARKER_AREA_KEY, lines: [MARKER_TEXT], placement: MARKER_AREA_PLACEMENT },
		]);
		expect(botSessions.get(ownerKey(sessionId))?.sessionId).toBe(sessionId);
		// The failed attempt sent its register alone; the retry sent its register and the state
		// report that follows it.
		expect(requests.map(request => envelopeOf(request).kind)).toEqual(["register", "register", "state"]);
	});
});
