import { reportDiagnostic } from "../../../../framework/interface/general/diagnostics";
import type { FeedbackTransport } from "../../../../framework/interface/feedback";
import type { CanAcceptInput } from "../../../../framework/interface/command";
import type { SessionEventDelivery } from "../../../../framework/interface/session";
import type { OwnerCapabilityHandle } from "../../../../framework/interface/state";
import type { CommandDelivery } from "../../../../framework/interface/command";
import { chatCredentials, currentChatConnection, openChatConnection, type ChatCredentials } from "../../../chat-connection";
import { eventRejection, pushEvent, readRegisterOutcome } from "./client";
import { connectBotConfig } from "./config";
import { disarmLocally } from "./disarm";
import { initialHealth, pushResultObserver } from "./failure-budget";
import { publishFeedback } from "../feedback";
import { startHeartbeat } from "./heartbeat";
import type { ManagedTimers } from "../managed-timer";
import { Outbox, OutboxFlusher } from "./outbox";
import { botSessions, type BotSession, type SessionFacts, stopLocalEffects } from "../session/session";
import { reportState } from "../session/state-machine";

/**
 * The register body: the session facts the panel's session view renders beyond the envelope's
 * own session id. An optional fact this session does not report is omitted rather than sent as
 * an empty value.
 */
function registerData(facts: SessionFacts): Record<string, unknown> {
	const data: Record<string, unknown> = { cwd: facts.cwd, agentType: facts.agentType, pid: process.pid };
	if (facts.sessionFile) data.sessionFile = facts.sessionFile;
	if (facts.sessionName !== undefined && facts.sessionName.length > 0) data.sessionName = facts.sessionName;
	if (facts.model !== undefined && facts.model.length > 0) data.model = facts.model;
	return data;
}

/** Native facts may move while the request is pending. Off and disposal invalidate the attempt. */
interface PanelRegistrationAttempt {
	ownerKey: string;
	facts: SessionFacts;
	timers: ManagedTimers;
	canAcceptInput: () => boolean | undefined;
	capability: OwnerCapabilityHandle;
	readonly launch?: LaunchAdmission;
	valid: boolean;
}

/** The delivery facts an activation owns, whether a command or the startup policy began it. */
export type LaunchAdmission = { readonly launchId: string; readonly targetId: string };

export interface ActivationDelivery {
	readonly launch?: LaunchAdmission;
	/** The unified extension feedback channel of the invocation or startup delivery. */
	readonly feedback: FeedbackTransport;
	/** The owner-scoped capability the attempt retains for the effects that outlive it. */
	readonly capability: OwnerCapabilityHandle;
	/** The idle fact behind the state the successful attempt reports. */
	readonly canAcceptInput: CanAcceptInput;
}

/** One pending admission per binding. A native owner transfer moves the admission and its effects. */
export class PanelRegistrations {
	#attempt: PanelRegistrationAttempt | undefined;
	#disconnecting = false;
	#transferring: string | undefined;

	get transferring(): boolean { return this.#transferring !== undefined; }

	activate(delivery: ActivationDelivery, ownerKey: string, facts: SessionFacts, timers: ManagedTimers): void {
		if (currentChatConnection() !== undefined) return;
		if (this.#disconnecting || this.#attempt?.valid === false) {
			publishFeedback(delivery.feedback, { trigger: "disconnecting" });
			return;
		}
		if (this.#attempt !== undefined) return;
		const attempt: PanelRegistrationAttempt = {
			ownerKey, facts, timers, canAcceptInput: delivery.canAcceptInput, capability: delivery.capability,
			...(delivery.launch ? { launch: delivery.launch } : {}), valid: true,
		};
		this.#attempt = attempt;
		void this.#register(attempt).catch(() => {
			reportDiagnostic(`[connect-bot] Registration completion failed`);
		}).finally(() => { if (this.#attempt === attempt) this.#attempt = undefined; });
	}

	deactivate(delivery: CommandDelivery, ownerKey: string): void {
		if (this.#attempt?.ownerKey === ownerKey) this.#attempt.valid = false;
		const record = botSessions.get(ownerKey);
		if (record === undefined) return;
		this.#disconnecting = true;
		try {
			disarmLocally(delivery.capability.state, ownerKey);
		} finally {
			void releaseRow(record.connection).finally(() => { this.#disconnecting = false; }).then(panelAnswered => {
				publishFeedback(delivery.capability.feedback, { trigger: "off", enabledBefore: true, panelAnswered });
			}).catch(() => reportDiagnostic(`[connect-bot] Unregister completion failed`));
		}
	}

	ownerEnded(delivery: SessionEventDelivery): void {
		if (delivery.event.kind !== "session_end" || delivery.owner.kind !== "owner" || delivery.session.kind !== "main") return;
		const ownerKey = delivery.owner.key;
		if (delivery.event.reason === "transferred") {
			if (botSessions.get(ownerKey) || this.#attempt?.ownerKey === ownerKey || this.#disconnecting) this.#transferring = ownerKey;
			return;
		}
		if (this.#attempt?.ownerKey === ownerKey) this.#attempt.valid = false;
		stopLocalEffects(ownerKey);
	}

	ownerStarted(delivery: SessionEventDelivery, facts: SessionFacts, canAcceptInput: CanAcceptInput, timers?: ManagedTimers): void {
		if (delivery.owner.kind !== "owner" || delivery.session.kind !== "main" || this.#transferring === undefined) return;
		const oldKey = this.#transferring;
		this.#transferring = undefined;
		const newKey = delivery.owner.key;
		const attempt = this.#attempt;
		if (attempt?.ownerKey === oldKey) {
			attempt.ownerKey = newKey;
			attempt.facts = facts;
			attempt.capability = delivery.capability;
			attempt.canAcceptInput = canAcceptInput;
			if (timers !== undefined) attempt.timers = timers;
		}
		const record = botSessions.get(oldKey);
		if (record === undefined) return;
		record.ownerKey = newKey;
		record.capability = delivery.capability;
		if (timers !== undefined) {
			record.heartbeat?.();
			record.heartbeat = startHeartbeat(timers, record);
		}
		delivery.capability.state.write(true);
		this.#publishSession(record, facts);
		const idle = canAcceptInput();
		const state = idle === true ? "idle" : idle === false ? "working" : record.state;
		if (state !== record.state) {
			record.state = state;
			reportState(record.ownerKey, state);
		}
	}

	/** Read a cancelled admission's receipt only to release its backend row. */
	async #register(attempt: PanelRegistrationAttempt): Promise<void> {
		const initialFacts = attempt.facts;
		const data = registerData(initialFacts);
		if (attempt.launch) data.launch = attempt.launch;
		const { endpoint, requestTimeoutMs } = connectBotConfig();
		const outcome = await pushEvent(endpoint, { sessionId: initialFacts.sessionId, kind: "register", data }, requestTimeoutMs).catch(() => undefined);
		const receipt = outcome && readRegisterOutcome(outcome);
		if (receipt === undefined) {
			this.#attempt = undefined;
			if (attempt.valid) publishFeedback(attempt.capability.feedback, { trigger: "arm", register: undefined });
			return;
		}
		const { chatId, token, ...feedback } = receipt;
		const credentials = chatCredentials(chatId, token);
		if (!attempt.valid || currentChatConnection() !== undefined) {
			await releaseRow(credentials);
			return;
		}
		let acceptsInput: boolean | undefined;
		try {
			acceptsInput = attempt.canAcceptInput();
		} catch (error) {
			await releaseRow(credentials);
			throw error;
		}
		const state = acceptsInput === true ? "idle" : "working";
		const authority = openChatConnection(credentials);
		const record: BotSession = {
			ownerKey: attempt.ownerKey, sessionId: initialFacts.sessionId,
			capability: attempt.capability, state,
			connection: authority.connection, closeConnection: authority.close,
			health: initialHealth(), outbox: new OutboxFlusher(
				new Outbox(),
				async queued => {
					const result = await pushEvent(endpoint, queued, requestTimeoutMs, authority.connection);
					if (queued.kind !== "session" || result.status !== 409 || eventRejection(result) !== "chat-offline" || authority.connection.signal.aborted) return result;
					const recovered = await pushEvent(endpoint, { kind: "heartbeat", chatId, data: { value: record.state } }, requestTimeoutMs, authority.connection);
					if (!recovered.ok || authority.connection.signal.aborted) return recovered;
					return pushEvent(endpoint, queued, requestTimeoutMs, authority.connection);
				},
				pushResultObserver(() => record),
			),
		};
		botSessions.record(record);
		try {
			record.heartbeat = startHeartbeat(attempt.timers, record);
			attempt.capability.state.write(true);
			this.#publishSession(record, attempt.facts);
			reportState(record.ownerKey, state);
		} catch (error) {
			stopLocalEffects(record.ownerKey);
			await releaseRow(credentials);
			throw error;
		}
		this.#attempt = undefined;
		publishFeedback(attempt.capability.feedback, { trigger: "arm", register: feedback });
	}

	#publishSession(record: BotSession, facts: SessionFacts): void {
		if (record.sessionId === facts.sessionId) return;
		record.sessionId = facts.sessionId;
		record.outbox.enqueue({ kind: "session", chatId: record.connection.chatId, data: { ...registerData(facts), sessionId: facts.sessionId } });
	}
}

async function releaseRow(connection: ChatCredentials): Promise<boolean> {
	const { endpoint, requestTimeoutMs } = connectBotConfig();
	try {
		await pushEvent(endpoint, { chatId: connection.chatId, kind: "unregister" }, requestTimeoutMs, connection);
		return true;
	} catch {
		return false;
	}
}
