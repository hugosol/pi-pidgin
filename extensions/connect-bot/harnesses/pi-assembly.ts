import { setInterval, clearInterval } from "node:timers";
import { piAdapter, type PiExtensionApi, type PiExtensionContext } from "../../../adapters/pi";
import { defineImplementation } from "../../../framework/interface";
import type { DirectedCommandImplementation } from "../../../framework/interface/command";
import { CONNECT_BOT } from "../definition";
import { createConnectBotCommand, type ConnectBotActivation } from "../shared-logic/command/command";
import type { ManagedTimers } from "../shared-logic/managed-timer";
import { PanelRegistrations, type LaunchAdmission, type ReleaseResult } from "../shared-logic/panel/registration";
import { LaunchReports } from "../shared-logic/panel/launch-reports";
import type { SessionFacts } from "../shared-logic/session/session";
import { applyRoundEdge } from "../shared-logic/session/state-machine";
import { EXTENSION_REPOSITORY_ROOT, connectBotStartupMode } from "./startup-modes";

/** Pi's native context also publishes the working directory and model display name. */
type ConnectBotPiContext = PiExtensionContext & {
	readonly cwd: string;
	readonly sessionManager: { getSessionFile?(): string | undefined };
	readonly model?: { readonly name?: string };
};

function sessionFactsOf(ctx: ConnectBotPiContext): SessionFacts {
	return {
		agentType: "pi",
		sessionId: ctx.sessionManager.getSessionId(),
		sessionFile: ctx.sessionManager.getSessionFile?.(),
		cwd: ctx.cwd,
		model: ctx.model?.name,
		sessionName: ctx.sessionManager.getSessionName(),
	};
}

/** Remember native facts only while the framework is delivering the corresponding call. */
function observeSessionContext(pi: PiExtensionApi) {
	let current: ConnectBotPiContext | undefined;
	const api = Object.create(pi) as PiExtensionApi;
	function deliver<T>(ctx: PiExtensionContext, run: () => T): T {
		const previous = current;
		current = ctx as ConnectBotPiContext;
		try {
			return run();
		} finally {
			current = previous;
		}
	}
	api.registerCommand = (name, options) => pi.registerCommand(name, {
		...options,
		handler: (args, ctx) => deliver(ctx, () => options.handler(args, ctx)),
	});
	type Subscribe = (event: string, handler: (event: unknown, ctx: PiExtensionContext) => unknown) => () => void;
	const subscribe = pi.on.bind(pi) as Subscribe;
	api.on = ((event: string, handler: (event: unknown, ctx: PiExtensionContext) => unknown) =>
		subscribe(event, (nativeEvent, ctx) => deliver(ctx, () => handler(nativeEvent, ctx)))) as PiExtensionApi["on"];
	return {
		api,
		current: () => {
			if (current === undefined) throw new Error("connect-bot: the session context is read outside a delivery");
			return current;
		},
	};
}

// A replacement Pi binding inherits activation intent and the previous release barrier,
// never authority for the new native session.
const TRANSFER: unique symbol = Symbol.for("pi-pidgin.connect-bot.pi-transfer");
const processScope = globalThis as typeof globalThis & { [TRANSFER]?: PanelRegistrations };

/** Both discovery modes share this assembly; only their startup policy differs. */
export function connectBotPi(startupPolicy: string, entrypoint?: string): (pi: PiExtensionApi) => void {
	return pi => {
		const mode = connectBotStartupMode(entrypoint);
		if (mode === "skip") return;
		const observed = observeSessionContext(pi);
		let readiness: { retry(): void; close(): void } | undefined;
		const managedTimers: ManagedTimers = {
			every: (intervalMs, callback) => {
				const timer = setInterval(callback, intervalMs).unref();
				return () => clearInterval(timer);
			},
		};
		const implementation = defineImplementation<{
			readonly registrations: PanelRegistrations;
			readonly launch: LaunchReports;
			readonly command: DirectedCommandImplementation;
			readonly enable: (delivery: ConnectBotActivation, admission?: LaunchAdmission, priorRelease?: Promise<ReleaseResult>) => void;
		}>({
			create: context => {
				const registrations = processScope[TRANSFER] ?? new PanelRegistrations();
				delete processScope[TRANSFER];
				const launch = new LaunchReports();
				const command = createConnectBotCommand({
					sessionFacts: () => sessionFactsOf(observed.current()),
					readSource: context.session.forkSource,
					managedTimers: () => managedTimers,
				}, registrations);
				return {
					registrations,
					launch,
					command: command.command,
					enable: (delivery, admission, priorRelease) => {
						const ctx = observed.current();
						command.enable(delivery, {
							sessionFacts: sessionFactsOf(ctx),
							managedTimers,
							canAcceptInput: () => ctx.isIdle() && !ctx.hasPendingMessages(),
							launch: admission,
							...(priorRelease ? { priorRelease } : {}),
						});
					},
				};
			},
			subscriptions: [{
				scope: "owner",
				events: {
					session_start: (state, delivery) => {
						const ctx = observed.current();
						const facts = sessionFactsOf(ctx);
						if (processScope[TRANSFER] === state.registrations) delete processScope[TRANSFER];
						const priorRelease = state.registrations.ownerEntered(delivery);
						if (priorRelease) state.enable(delivery, undefined, priorRelease);
						state.launch.started(delivery, () => ctx.mode === "tui" ? facts : undefined);
						if (mode === "managed") {
							const admission = state.launch.takeAdmission();
							if (admission) state.enable(delivery, admission);
						}
					},
					session_ready: (state, delivery) => state.launch.ready(delivery),
					session_end: (state, delivery) => {
						state.launch.ended(delivery);
						state.registrations.ownerEnded(delivery);
						if (state.registrations.transferring) processScope[TRANSFER] = state.registrations;
					},
					round_start: (_state, delivery) => applyRoundEdge(delivery.owner, "round_start"),
					round_end: (_state, delivery) => applyRoundEdge(delivery.owner, "round_end"),
				},
			}],
			inputReadiness: { stage: "admission", wait: (state, delivery) => state.registrations.waitForInput(delivery.session.sessionId, delivery.signal) },
			commands: {
				"connect-bot": {
					run: (state, directive, delivery) => {
						state.command.run(directive, delivery);
						if (delivery.owner.kind !== "owner" || !delivery.hasUI) return;
						if (directive.kind === "deactivate") readiness?.close();
						else readiness?.retry();
					},
					unrecognized: (state, argument, delivery) => state.command.unrecognized?.(argument, delivery),
				},
			},
			startup: (state, delivery) => {
				if (mode === "normal") state.enable(delivery, state.launch.takeAdmission());
			},

		});
		// connect-bot observes and controls only its owner; it declares no child integration.
		const binding = piAdapter(CONNECT_BOT, {
			configBaseDir: EXTENSION_REPOSITORY_ROOT,
			...(mode === "normal" ? { startupPolicy } : {}),
			implementation,
		})(observed.api);
		if (binding.bound) readiness = binding.inputReadiness;
	};
}
