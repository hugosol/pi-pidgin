import type { CommandDelivery, CanAcceptInput } from "../../../../framework/interface/command";
import type { FeedbackTransport } from "../../../../framework/interface/feedback";
import { reportDiagnostic } from "../../../../framework/interface/general/diagnostics";
import type { SessionCapability, SessionEventDelivery } from "../../../../framework/interface/session";
import type { OwnerCapabilityHandle } from "../../../../framework/interface/state";
import { chatCredentials, currentChatConnection, openChatConnection, type ChatConnection, type ChatCredentials } from "../../../chat-connection";
import { publishFeedback } from "../feedback";
import type { ManagedTimers } from "../managed-timer";
import { botSessions, type BotSession, type SessionFacts, stopLocalEffects } from "../session/session";
import { reportState } from "../session/state-machine";
import { eventRejection, pushEvent, readRegisterOutcome } from "./client";
import { connectBotConfig } from "./config";
import { disarmLocally } from "./disarm";
import { initialHealth, pushResultObserver } from "./failure-budget";
import { startHeartbeat } from "./heartbeat";
import { Outbox, OutboxFlusher } from "./outbox";

function registerData(facts: SessionFacts): Record<string, unknown> {
	const data: Record<string, unknown> = { cwd: facts.cwd, agentType: facts.agentType, pid: process.pid };
	if (facts.sessionFile) data.sessionFile = facts.sessionFile;
	if (facts.sessionName) data.sessionName = facts.sessionName;
	if (facts.model) data.model = facts.model;
	return data;
}

type Source =
	| { readonly kind: "root"; readonly sessionId: string }
	| { readonly kind: "fork"; readonly sessionId: string; readonly parentSessionId: string }
	| { readonly kind: "unknown"; readonly sessionId: string; readonly reason: "unreadable" | "queryFailed" };

/** Carry native evidence, not a locally resolved group. The backend checks existing assignments first. */
async function readSources(read: SessionCapability["forkSource"], sessionId: string, signal: AbortSignal): Promise<Source[]> {
	const evidence: Source[] = [];
	const visited = new Set<string>();
	const deadline = Promise.withResolvers<undefined>();
	const interrupt = () => deadline.resolve(undefined);
	signal.addEventListener("abort", interrupt, { once: true });
	try {
		// Match the backend's maximum number of identities in one source traversal.
		while (!signal.aborted && visited.size < 64 && !visited.has(sessionId)) {
			visited.add(sessionId);
			try {
				const source = await Promise.race([read(sessionId), deadline.promise]);
				if (source?.kind === "fork") {
					evidence.push({ kind: "fork", sessionId, parentSessionId: source.sessionId });
					sessionId = source.sessionId;
					continue;
				}
				evidence.push(source?.kind === "root" ? { kind: "root", sessionId }
					: { kind: "unknown", sessionId, reason: source ? "unreadable" : "queryFailed" });
			} catch {
				evidence.push({ kind: "unknown", sessionId, reason: "queryFailed" });
			}
			break;
		}
		return evidence;
	} finally {
		signal.removeEventListener("abort", interrupt);
	}
}

export type LaunchAdmission = { readonly launchId: string; readonly targetId: string };

export interface ActivationDelivery {
	readonly launch?: LaunchAdmission;
	readonly feedback: FeedbackTransport;
	readonly capability: OwnerCapabilityHandle;
	readonly canAcceptInput: CanAcceptInput;
	readonly readSource: SessionCapability["forkSource"];
}

// No receipt is owed if no write was sent or the backend definitely rejected admission.
export type ReleaseResult = "accepted" | "unconfirmed" | "not-needed";

interface Attempt {
	readonly ownerKey: string;
	readonly stopped: AbortController;
	readonly finished: Promise<ReleaseResult>;
}

/** One binding's admission intent. Native entries never share a credential. */
export class PanelRegistrations {
	#attempt: Attempt | undefined;
	#input = { required: false, lifetime: new AbortController() };
	#confirmed: { readonly connection: ChatConnection; readonly result: Promise<boolean> } | undefined;

	#setRequired(required: boolean): void {
		if (this.#input.required === required) return;
		this.#input.lifetime.abort();
		this.#input = { required, lifetime: new AbortController() };
	}

	/** Admission is a live receipt for this session, not the command's enabled intent. */
	async waitForInput(sessionId: string, signal: AbortSignal) {
		const intent = this.#input;
		if (!intent.required) return { validWhile: intent.lifetime.signal };
		const read = () => {
			const connection = currentChatConnection();
			return connection?.sessionId === sessionId ? connection : undefined;
		};
		const waiting = AbortSignal.any([signal, intent.lifetime.signal]);
		const interrupted = Promise.withResolvers<false>();
		const stop = () => interrupted.resolve(false);
		waiting.addEventListener("abort", stop, { once: true });
		try {
			if (waiting.aborted) return false;
			let connection = read();
			if (!connection && this.#attempt) {
				await Promise.race([this.#attempt.finished, interrupted.promise]);
				connection = read();
			}
			const confirmed = this.#confirmed;
			if (waiting.aborted || !connection || confirmed?.connection !== connection) return false;
			if (!(await Promise.race([confirmed.result, interrupted.promise]))) return false;
			const validWhile = AbortSignal.any([intent.lifetime.signal, connection.signal]);
			return !waiting.aborted && !validWhile.aborted ? { validWhile } : false;
		} finally { waiting.removeEventListener("abort", stop); }
	}
	#launch: { readonly ownerKey: string; readonly admission: LaunchAdmission } | undefined;
	#retiring: Promise<ReleaseResult> | undefined;
	#transfer: { readonly renew: boolean; readonly release: Promise<ReleaseResult> } | undefined;

	get transferring(): boolean { return this.#transfer !== undefined; }

	ownerEntered(delivery: SessionEventDelivery): Promise<ReleaseResult> | undefined {
		const transfer = this.#transfer;
		this.#transfer = undefined;
		if (transfer?.renew) return transfer.release;
		// An explicit off may have started before the previous owner was retired.
		if (transfer) this.#reportRelease(transfer.release, delivery.capability.feedback);
		return undefined;
	}

	activate(delivery: ActivationDelivery, ownerKey: string, facts: SessionFacts, timers: ManagedTimers, previousRelease?: Promise<ReleaseResult>): void {
		this.#setRequired(true);
		if (currentChatConnection() !== undefined || this.#attempt !== undefined) return;
		if (this.#retiring && !previousRelease) {
			publishFeedback(delivery.feedback, { trigger: "disconnecting" });
			return;
		}
		if (delivery.launch) this.#launch = { ownerKey, admission: delivery.launch };
		const stopped = new AbortController();
		const { promise: finished, resolve } = Promise.withResolvers<ReleaseResult>();
		const attempt: Attempt = { ownerKey, stopped, finished };
		this.#attempt = attempt;
		void this.#register(attempt, delivery, facts, timers, previousRelease).then(resolve, () => {
			reportDiagnostic("[connect-bot] Registration completion failed");
			resolve("unconfirmed");
		}).finally(() => { if (this.#attempt === attempt) this.#attempt = undefined; });
	}

	deactivate(delivery: CommandDelivery, ownerKey: string): void {
		this.#setRequired(false);
		const connection = botSessions.get(ownerKey)?.connection;
		if (this.#launch?.ownerKey === ownerKey) this.#launch = undefined;
		const attempt = this.#stopAttempt(ownerKey);
		disarmLocally(delivery.capability.state, ownerKey);
		const completion = connection ? releaseRow(connection) : attempt?.finished;
		if (!completion) return;
		this.#reportRelease(this.#trackRelease(completion), delivery.capability.feedback);
	}

	ownerEnded(delivery: SessionEventDelivery): void {
		if (delivery.event.kind !== "session_end" || delivery.owner.kind !== "owner" || delivery.session.kind !== "main") return;
		const ownerKey = delivery.owner.key;
		const renew = this.#input.required;
		this.#setRequired(false);
		const record = botSessions.get(ownerKey);
		if (this.#launch?.ownerKey === ownerKey) this.#launch = undefined;
		const attempt = this.#stopAttempt(ownerKey);
		stopLocalEffects(ownerKey);
		if (delivery.event.reason !== "transferred") return;
		const release = record ? this.#trackRelease(releaseRow(record.connection))
			: this.#retiring ?? (attempt && this.#trackRelease(attempt.finished));
		if (release || renew) this.#transfer = { renew, release: release ?? Promise.resolve("not-needed") };
	}

	#reportRelease(completion: Promise<ReleaseResult>, feedback: FeedbackTransport): void {
		void completion.then(release => {
			if (release !== "not-needed") publishFeedback(feedback, { trigger: "off", enabledBefore: true, releaseConfirmed: release === "accepted" });
		}).catch(() => reportDiagnostic("[connect-bot] Unregister completion failed"));
	}

	#stopAttempt(ownerKey: string): Attempt | undefined {
		const attempt = this.#attempt;
		if (attempt?.ownerKey !== ownerKey) return undefined;
		this.#attempt = undefined;
		attempt.stopped.abort();
		return attempt;
	}

	#trackRelease(completion: Promise<ReleaseResult>): Promise<ReleaseResult> {
		this.#retiring = completion;
		void completion.then(() => {
			if (this.#retiring === completion) this.#retiring = undefined;
		});
		return completion;
	}

	async #register(
		attempt: Attempt,
		delivery: ActivationDelivery,
		facts: SessionFacts,
		timers: ManagedTimers,
		previousRelease: Promise<ReleaseResult> | undefined,
	): Promise<ReleaseResult> {
		const { ownerKey, stopped: { signal } } = attempt;
		if (previousRelease) {
			const release = await previousRelease;
			if (signal.aborted) return release;
			if (release === "unconfirmed") {
				this.#attempt = undefined;
				publishFeedback(delivery.capability.feedback, { trigger: "off", enabledBefore: true, releaseConfirmed: false });
				return "not-needed";
			}
		}
		const { endpoint, requestTimeoutMs } = connectBotConfig();
		const forkSources = await readSources(delivery.readSource, facts.sessionId, AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]));
		if (signal.aborted) return "not-needed";
		const data = registerData(facts);
		data.forkSources = forkSources;
		const launch = this.#launch?.ownerKey === ownerKey ? this.#launch.admission : undefined;
		if (launch) data.launch = launch;
		// Do not abort this write on leave. A late successful receipt is needed for unregister.
		const outcome = await pushEvent(endpoint, { sessionId: facts.sessionId, kind: "register", data }, requestTimeoutMs).catch(() => undefined);
		const receipt = outcome && readRegisterOutcome(outcome);
		if (receipt === undefined) {
			if (!signal.aborted) {
				this.#attempt = undefined;
				const code = outcome && eventRejection(outcome);
				if (code === "session-ungrouped") publishFeedback(delivery.capability.feedback, { trigger: "ungrouped" });
				else if (code === "chat-occupied") publishFeedback(delivery.capability.feedback, { trigger: "occupied" });
				else if (code === "history-save-failed") publishFeedback(delivery.capability.feedback, { trigger: "history-unavailable" });
				else publishFeedback(delivery.capability.feedback, { trigger: "arm", register: undefined });
			}
			return outcome && outcome.status >= 400 && outcome.status < 500 ? "not-needed" : "unconfirmed";
		}
		const { chatId, token, ...feedback } = receipt;
		const credentials = chatCredentials(chatId, token);
		if (signal.aborted || currentChatConnection() !== undefined) return releaseRow(credentials);
		this.#launch = undefined;

		let acceptsInput: boolean | undefined;
		try {
			acceptsInput = delivery.canAcceptInput();
		} catch (error) {
			await releaseRow(credentials);
			throw error;
		}
		const state = acceptsInput === true ? "idle" : "working";
		const authority = openChatConnection(facts.sessionId, credentials, launch ? "required" : "discover");
		const acknowledged = Promise.withResolvers<boolean>();
		this.#confirmed = { connection: authority.connection, result: acknowledged.promise };
		authority.connection.signal.addEventListener("abort", () => {
			acknowledged.resolve(false);
			if (this.#confirmed?.connection === authority.connection) this.#confirmed = undefined;
		}, { once: true });
		const observeHealth = pushResultObserver(() => record);
		const record: BotSession = {
			ownerKey, sessionId: facts.sessionId, capability: delivery.capability, state,
			connection: authority.connection, closeConnection: authority.close,
			health: initialHealth(), outbox: new OutboxFlusher(
				new Outbox(),
				queued => pushEvent(endpoint, queued, requestTimeoutMs, authority.connection, authority.connection.signal),
				outcome => {
					if (outcome?.ok && (outcome.body as { outcome?: unknown } | null | undefined)?.outcome === "accepted") acknowledged.resolve(true);
					if (outcome && eventRejection(outcome) === "invalid-chat-credentials") acknowledged.resolve(false);
					observeHealth(outcome);
				},
			),
		};
		botSessions.record(record);
		try {
			record.heartbeat = startHeartbeat(timers, record);
			delivery.capability.state.write(true);
			reportState(ownerKey, state);
		} catch (error) {
			stopLocalEffects(ownerKey);
			await releaseRow(credentials);
			throw error;
		}
		this.#attempt = undefined;
		publishFeedback(delivery.capability.feedback, { trigger: "arm", register: feedback });
		return "not-needed";
	}
}

async function releaseRow(connection: ChatCredentials): Promise<ReleaseResult> {
	const { endpoint, requestTimeoutMs } = connectBotConfig();
	try {
		const result = await pushEvent(endpoint, { chatId: connection.chatId, kind: "unregister" }, requestTimeoutMs, connection);
		return result.ok && (result.body as { outcome?: unknown } | null | undefined)?.outcome === "accepted" ? "accepted" : "unconfirmed";
	} catch {
		return "unconfirmed";
	}
}
