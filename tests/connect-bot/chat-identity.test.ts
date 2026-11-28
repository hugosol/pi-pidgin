import { afterEach, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import connectBotAuto from "../../entrypoints/omp-auto/connect-bot";
import connectBotManual from "../../entrypoints/omp/connect-bot";
import connectBotPi from "../../entrypoints/pi-auto/connect-bot";
import { currentChatConnection } from "../../extensions/chat-connection";
import type { PiExtensionApi, PiExtensionContext } from "../../adapters/pi";
import { boundPiSurface } from "../framework/support/pi-surface-double";
import { ompDouble } from "./support/omp-double";
import { cleanupPanelTest, envelopeOf, registered, setPanelRequestForTest, type WireEnvelope } from "./support/panel-protocol";

afterEach(cleanupPanelTest);

function panel() {
	const events: WireEnvelope[] = [];
	const firstState = Promise.withResolvers<void>();
	const changed = Promise.withResolvers<void>();
	const unregistered = Promise.withResolvers<void>();
	const nextState = Promise.withResolvers<void>();
	let attempts = 0;
	setPanelRequestForTest(async (_url, init = {}) => {
		const event = envelopeOf({ init });
		events.push(event);
		if (event.kind === "register") {
			attempts += 1;
			return { ok: true, response: Response.json(registered(1, `chat-${attempts}`, `token-${attempts}`)) };
		}
		if (event.kind === "state") (attempts === 1 ? firstState : nextState).resolve();
		if (event.kind === "session") changed.resolve();
		if (event.kind === "unregister") unregistered.resolve();
		return { ok: true, response: Response.json({ outcome: "accepted" }) };
	});
	return { events, firstState: firstState.promise, changed: changed.promise, unregistered: unregistered.promise, nextState: nextState.promise };
}

test("managed admission selects just one wrapper and consumes launch proof before fresh off/on", async () => {
	const previous = { launchId: process.env.HERDR_BOT_LAUNCH_ID, targetId: process.env.HERDR_BOT_LAUNCH_TARGET_ID, entrypoint: process.env.HERDR_BOT_CONNECT_BOT_ENTRYPOINT };
	process.env.HERDR_BOT_LAUNCH_ID = "toolkit-owned-launch";
	process.env.HERDR_BOT_LAUNCH_TARGET_ID = "toolkit-owned-target";
	process.env.HERDR_BOT_CONNECT_BOT_ENTRYPOINT = fileURLToPath(new URL("../../entrypoints/omp/connect-bot.ts", import.meta.url));
	const observations = panel();
	const host = ompDouble();
	let commandRegistrations = 0;
	const registerCommand = host.api.registerCommand.bind(host.api);
	host.api.registerCommand = (name, options) => { commandRegistrations += 1; registerCommand(name, options); };
	connectBotAuto(host.api);
	connectBotManual(host.api);
	const ctx = Object.assign(host.context({ sessionId: "resume-native", cwd: "E:/owned/resume" }), { mode: "tui" as const });
	Object.assign(ctx.sessionManager, { getSessionFile: () => "E:/owned/resume/history.jsonl" });
	try {
		expect(commandRegistrations).toBe(1);
		host.startSession(ctx);
		await observations.firstState;
		expect(observations.events.find(event => event.kind === "register")).toEqual({
			kind: "register", sessionId: "resume-native", data: { agentType: "omp", cwd: "E:/owned/resume", pid: process.pid,
				sessionFile: "E:/owned/resume/history.jsonl", launch: { launchId: "toolkit-owned-launch", targetId: "toolkit-owned-target" } },
		});
		const old = currentChatConnection();
		expect(old?.chatId).toBe("chat-1");
		host.run("connect-bot", "", ctx);
		const disconnected = host.nextNotification();
		host.run("connect-bot", "off", ctx);
		expect(currentChatConnection()).toBeUndefined();
		expect(old?.signal.aborted).toBe(true);
		await observations.unregistered;
		await disconnected;
		host.run("connect-bot", "", ctx);
		await observations.nextState;
		expect(currentChatConnection()?.chatId).toBe("chat-2");
		const registers = observations.events.filter(event => event.kind === "register");
		expect(registers).toHaveLength(2);
		expect(registers[1]?.data).not.toHaveProperty("launch");
	} finally {
		host.shutdown(ctx);
		if (previous.launchId === undefined) delete process.env.HERDR_BOT_LAUNCH_ID;
		else process.env.HERDR_BOT_LAUNCH_ID = previous.launchId;
		if (previous.targetId === undefined) delete process.env.HERDR_BOT_LAUNCH_TARGET_ID;
		else process.env.HERDR_BOT_LAUNCH_TARGET_ID = previous.targetId;
		if (previous.entrypoint === undefined) delete process.env.HERDR_BOT_CONNECT_BOT_ENTRYPOINT;
		else process.env.HERDR_BOT_CONNECT_BOT_ENTRYPOINT = previous.entrypoint;
	}
});

function piRuntime() {
	const surface = boundPiSurface();
	const api = Object.create(surface.api) as PiExtensionApi;
	const on = surface.api.on as (event: string, listener: (event: unknown, ctx: PiExtensionContext) => unknown) => () => void;
	api.on = ((event: string, listener: (event: unknown, ctx: PiExtensionContext) => unknown) =>
		on(event, (delivery, ctx) => listener(delivery, Object.assign(ctx, { cwd: "E:/owned/pi" })))) as PiExtensionApi["on"];
	connectBotPi(api);
	return surface;
}

test("Pi replacement bindings share one admitted Chat without sharing native owner state", async () => {
	const observations = panel();
	const first = piRuntime();
	const original = { sessionId: "pi-original-native", idle: true, pending: false };
	const fork = { sessionId: "pi-fork-native", idle: true, pending: false };
	first.sessionStarts(original, "startup");
	await observations.firstState;
	const authority = currentChatConnection();
	expect(authority?.chatId).toBe("chat-1");
	await first.sessionShutsDown(original, "fork");
	const second = piRuntime();
	try {
		second.sessionStarts(fork, "fork");
		await observations.changed;
		expect(currentChatConnection()).toBe(authority);
		expect(authority?.signal.aborted).toBe(false);
		expect(second.widgets[second.widgets.length - 1]?.content).toEqual(["◐ connectBot"]);
		expect(observations.events).toContainEqual({ kind: "session", chatId: "chat-1", data: { sessionId: "pi-fork-native", agentType: "pi", cwd: "E:/owned/pi", pid: process.pid } });
		expect(observations.events.filter(event => event.kind === "register" || event.kind === "unregister").map(event => event.kind)).toEqual(["register"]);
	} finally {
		await second.sessionShutsDown(fork, "quit");
	}
	expect(currentChatConnection()).toBeUndefined();
});
