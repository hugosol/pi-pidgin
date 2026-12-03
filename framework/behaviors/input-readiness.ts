import { inputReadinessTimeoutMs } from "../core/initialization-config";
import type { InputReadinessDelivery, InputReadinessResult } from "../interface/details/implementation";
import type { InitializationOutcome } from "../runtime/port";

type Stage = "initialization" | "admission" | "role";
const stageLabel: Record<Stage, string> = {
	initialization: "session initialization",
	admission: "Chat admission",
	role: "role context",
};

export interface ReadinessParticipant {
	readonly initialize: () => Promise<InitializationOutcome>;
	readonly retry: () => Promise<InitializationOutcome>;
	readonly check?: {
		readonly stage: Exclude<Stage, "initialization">;
		readonly wait: (delivery: InputReadinessDelivery) => InputReadinessResult | Promise<InputReadinessResult>;
	};
}

type Ready = Exclude<InputReadinessResult, boolean>;
interface Attempt {
	readonly stop: AbortController;
	readonly result: Promise<string | undefined>;
}

const SESSION_CHANGED = "Input cancelled: the native session changed. Submit a new input in the current session.";
const RETRIED = "Input cancelled by a readiness retry. Submit a new input; this input will not be replayed.";
const CLOSED = "Input cancelled by a readiness close. Submit a new input to continue.";

/** One deadline and one admission decision shared by all bindings serving this native entry. */
export class InputReadiness {
	readonly #participants = new Set<ReadinessParticipant>();
	readonly #facts: Omit<InputReadinessDelivery, "signal">;
	#active: Attempt | undefined;
	#failure: string | undefined;
	#closed = false;
	#ready: Map<ReadinessParticipant, Ready> | undefined;

	constructor(facts: Omit<InputReadinessDelivery, "signal">) { this.#facts = facts; }

	get empty(): boolean { return this.#participants.size === 0; }
	get closed(): boolean { return this.#closed; }

	join(participant: ReadinessParticipant): void {
		if (this.#participants.size) this.#invalidate(SESSION_CHANGED);
		this.#participants.add(participant);
	}

	leave(participant: ReadinessParticipant): void {
		this.#invalidate(SESSION_CHANGED);
		this.#participants.delete(participant);
	}

	retry(): void {
		this.#closed = false;
		this.#invalidate(RETRIED);
		for (const participant of this.#participants) void participant.retry();
	}

	close(): void {
		this.#closed = true;
		this.#invalidate(CLOSED);
	}

	#invalidate(reason: string): void {
		const active = this.#active;
		this.#active = undefined;
		this.#failure = undefined;
		this.#ready = undefined;
		active?.stop.abort(reason);
	}

	isReady(): boolean {
		if (this.#closed) return true;
		if (!this.#ready) return false;
		for (const result of this.#ready.values()) if (result.validWhile?.aborted) return false;
		return true;
	}

	prompt(participant: ReadinessParticipant): string | undefined {
		return this.isReady() ? this.#ready?.get(participant)?.systemContext : undefined;
	}

	admit(): string | undefined | Promise<string | undefined> {
		if (this.isReady()) return undefined;
		if (this.#failure) return this.#failure;
		if (this.#active) return "Input refused: another submission is waiting for readiness. Submit again after it completes.";

		let timeout: number;
		try { timeout = inputReadinessTimeoutMs(); }
		catch { return (this.#failure = "Input refused: the readiness budget configuration is invalid."); }
		const stop = new AbortController();
		const { signal } = stop;
		const settled = Promise.withResolvers<string | undefined>();
		const attempt = { stop, result: settled.promise };
		this.#active = attempt;
		let stage: Stage = "initialization";
		const refuse = (detail: string) => `Input refused: ${stageLabel[stage]} ${detail}. Retry readiness and submit a new input.`;
		const finish = (failure?: string, results?: Map<ReadinessParticipant, Ready>) => {
			clearTimeout(timer);
			if (this.#active === attempt) {
				this.#active = undefined;
				this.#failure = failure;
				this.#ready = results;
			}
			settled.resolve(failure);
			if (failure && !signal.aborted) stop.abort(failure);
		};
		const deadline = performance.now() + timeout;
		const timer = setTimeout(() => finish(refuse("timed out")), timeout);
		signal.addEventListener("abort", () => finish(String(signal.reason)), { once: true });
		const withinBudget = () => {
			if (signal.aborted) return false;
			if (performance.now() < deadline) return true;
			finish(refuse("timed out"));
			return false;
		};
		void (async () => {
			const initializations = await Promise.all(Array.from(this.#participants, participant => participant.initialize()));
			if (!withinBudget()) return;
			if (initializations.some(outcome => outcome.status !== "ready")) {
				finish(refuse(initializations.some(outcome => outcome.status === "failed" && outcome.reason === "timeout") ? "timed out" : "failed"));
				return;
			}
			const results = new Map<ReadinessParticipant, Ready>();
			const delivery = { ...this.#facts, signal };
			for (const phase of ["admission", "role"] as const) {
				stage = phase;
				const work: Promise<void>[] = [];
				for (const participant of this.#participants) {
					if (participant.check?.stage !== phase) continue;
					work.push(Promise.resolve(participant.check.wait(delivery)).then(result => {
						if (typeof result !== "boolean") results.set(participant, result);
						if (result === false && !signal.aborted) finish(refuse("is not ready"));
					}));
				}
				if (work.length) await Promise.all(work);
				if (!withinBudget()) return;
			}
			if ([...results.values()].some(result => result.validWhile?.aborted)) finish(refuse("became unavailable"));
			else finish(undefined, results);
		})().catch(() => { if (!signal.aborted) finish(refuse("failed")); });
		return attempt.result;
	}
}

// A harness may load each extension in its own module loader. Use the actual native session
// manager (weakly held), not a process-wide current session or a key merged by display name.
const SLOT: unique symbol = Symbol.for("pi-pidgin.input-readiness");
const processScope = globalThis as typeof globalThis & { [SLOT]?: WeakMap<object, Map<string, InputReadiness>> };
const scopes = processScope[SLOT] ??= new WeakMap();

export interface InputReadinessEntry {
	readonly readiness: InputReadiness;
	readonly participant: ReadinessParticipant;
	leave(): void;
}

export function joinInputReadiness(scope: object, facts: Omit<InputReadinessDelivery, "signal">, participant: ReadinessParticipant): InputReadinessEntry {
	const sessions = scopes.get(scope) ?? new Map<string, InputReadiness>();
	scopes.set(scope, sessions);
	const id = facts.session.sessionId;
	const readiness = sessions.get(id) ?? new InputReadiness(facts);
	sessions.set(id, readiness);
	readiness.join(participant);
	return { readiness, participant, leave: () => {
		readiness.leave(participant);
		if (readiness.empty) sessions.delete(id);
	} };
}

export { SESSION_CHANGED as inputSessionChanged };
