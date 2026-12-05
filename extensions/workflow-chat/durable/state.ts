import type { ConversationId, JsonObject, TaskId } from "@earendil-works/pi-durable";
import type { FileBinding, FileOutput, HostEvent, LaunchReceipt, MapLaunchReceipt, MapNode, MapOrigin, MapPlan, MapResult, NodeReportEvent, WorkflowInput } from "./wire";

export type Role = { kind: "chief" } | { kind: "manager"; callId: string; origin: MapOrigin };
export type Parent = { callId: string; nodeId: string; attemptId: string };
export type InvocationOrigin = { kind: "chief" | "scheduler"; launchId: string } | { kind: "parent"; parent: Parent };
export type Attempt = { attemptId: string } & (
	| { kind: "planning"; request: WorkflowInput; zoneId?: string }
	| { kind: "external"; planId: string; execution: "script" | "chat"; fenced?: true; receipt?: LaunchReceipt; report?: NodeReportEvent }
	| { kind: "nested"; childCallId: string; result?: MapResult; cancelled?: true }
	| { kind: "rejected"; reason: string }
);
export type NodeState = {
	attempt?: Attempt;
	decision?: { kind: "completed"; outputs: FileOutput[]; reason: string } | { kind: "failed"; reason: string };
};
export type Notice = { requestId: string } & ({ text: string } | { receipt: true });
export type Invocation = {
	callId: string;
	taskId: TaskId<MapResult>;
	origin: InvocationOrigin;
	plan: MapPlan;
	conversationId: ConversationId;
	registered: boolean;
	version: number;
	lifecycle: { status: "active" } | { status: "finished"; result: MapResult; recorded?: true } | { status: "cancelled"; reason: string };
	nodes: Record<string, NodeState>;
	notices: Notice[];
};
export type Directory = {
	roles: Record<string, Role>;
	calls: string[];
	launches: Record<string, MapLaunchReceipt>;
	standaloneLaunchId?: string;
};
export type IncomingReceipt = { conversationId: ConversationId; event: HostEvent; disposition: "queued" | "retained" };
export type DirectAttempts = { attempts: Record<string, { planId: string; receipt?: LaunchReceipt }> };

export class WorkflowFault extends Error {
	constructor(readonly code: string, message: string) { super(message); }
}

export const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const text = (v: unknown): v is string => typeof v === "string" && !!v.trim();
export const has = (object: object, key: PropertyKey) => Object.prototype.hasOwnProperty.call(object, key);
export const only = (object: Record<string, unknown>, keys: readonly string[]) => Object.keys(object).every(key => keys.includes(key));
export const invalid = (message: string): never => { throw new WorkflowFault("invalid-parameters", message); };
export const refusal = (message: string): never => { throw new WorkflowFault("action-refused", message); };

export function fault(error: unknown, fallback: string): { code: string; message: string } {
	if (error !== null && typeof error === "object" && "code" in error && text(error.code) && "message" in error && text(error.message)) {
		return { code: error.code, message: error.message };
	}
	return { code: "workflow-unavailable", message: fallback };
}

export function assertInputs(plan: MapPlan): void {
	const fields = new Map(plan.map.map_input_rule?.files.map(rule => [rule.id, rule]));
	const provided = new Set<string>();
	for (const file of plan.request.files) {
		const rule = fields.get(file.id);
		if (!rule || provided.has(file.id) || !text(file.path)) refusal(`Invalid Map file binding: ${file.id}`);
		provided.add(file.id);
	}
	for (const [id, value] of Object.entries(plan.request.parameters)) {
		const rule = fields.get(id);
		if (!rule || !rule.parameters || provided.has(id) || (rule.parameters === "text" && typeof value !== "string")) {
			refusal(`Invalid named Map parameter: ${id}`);
		}
		provided.add(id);
	}
	for (const [id, rule] of fields) if (rule.required && !provided.has(id)) refusal(`Missing Map input: ${id}`);
	const outputs = new Set(plan.map.map_output_rule?.files.map(rule => rule.id));
	if (plan.outputRule.some(rule => !outputs.has(rule.id)) || new Set(plan.outputRule.map(rule => rule.id)).size !== plan.outputRule.length) {
		refusal("The plan requests an invalid Map output.");
	}
}

export function nodeRequest(state: Invocation, node: MapNode): WorkflowInput {
	const parameters: [string, JsonObject[string]][] = [];
	const files: FileBinding[] = [];
	for (const rule of node.input_rule) {
		if (rule.type === "file") continue; // The host resolves static files against the frozen node definition.
		if (rule.type === "run") {
			if (has(state.plan.request.parameters, rule.run_file_ref)) {
				parameters.push([rule.id, state.plan.request.parameters[rule.run_file_ref]]);
				continue;
			}
			const file = state.plan.request.files.find(file => file.id === rule.run_file_ref);
			if (file) {
				files.push({ ...file, id: rule.id });
				continue;
			}
		} else {
			const source = state.nodes[rule.source_node_ref]?.decision;
			const file = source?.kind === "completed" && source.outputs.find(file => file.id === rule.node_output_ref);
			if (file) {
				files.push({ id: rule.id, path: file.path });
				continue;
			}
		}
		refusal(`Cannot resolve node input: ${rule.id}`);
	}
	return { input: node.input, parameters: Object.fromEntries(parameters), files };
}

export function mergeExecution(previous: LaunchReceipt | undefined, next: LaunchReceipt): LaunchReceipt {
	if (!previous) return next;
	const rank = { accepted: 0, unknown: 1, launched: 2, succeeded: 3, failed: 3 };
	if (rank[next.status] <= rank[previous.status]) return previous;
	return { ...previous, ...next };
}

export function handoff(node: NodeState): boolean {
	const attempt = node.attempt;
	if (node.decision?.kind === "failed" || !attempt) return false;
	if (attempt.kind === "nested") return !!attempt.result;
	if (attempt.kind !== "external") return false;
	const receipt = attempt.receipt;
	return attempt.execution === "chat"
		? !!receipt?.chatId && (receipt.status === "launched" || receipt.status === "succeeded")
		: receipt?.status === "succeeded";
}

export function completion(node: MapNode, state: NodeState): FileOutput[] {
	const attempt = state.attempt;
	if (!attempt) return refusal("Dispatch this node first.");
	let outputs: FileOutput[];
	if (attempt.kind === "nested" && attempt.result) {
		outputs = attempt.result.outputs;
	} else if (attempt.kind === "external" && attempt.receipt?.status !== "failed" && attempt.receipt?.status !== "unknown") {
		const report = attempt.report?.report;
		if (attempt.execution === "chat") {
			if (!handoff(state) || report?.canComplete !== true || (!node.auto_approved && report.approved !== true)) {
				return refusal("An eligible, approved report from the actual node Chat is required.");
			}
		} else if (attempt.receipt?.status !== "succeeded" || report?.canComplete === false) {
			return refusal("The script has not succeeded.");
		}
		outputs = report?.outputs ?? [];
	} else {
		return refusal("No successful result has arrived for the active attempt.");
	}
	return node.output_rule.map(rule => outputs.find(file => file.id === rule.id) ?? refusal(`Required node output is missing: ${rule.id}`));
}

type NodeStatus = "pending" | "planning" | "accepted" | "launched" | "succeeded" | "failed" | "unknown" | "waiting-child" | "completed";
export type InvocationView = {
	callId: string; parentCallId?: string; mapTitle: string; conversationId: ConversationId; origin: MapOrigin;
	status: Invocation["lifecycle"]["status"];
	nodes: { nodeId: string; status: NodeStatus; attemptId?: string }[];
};

export function projectInvocation(state: Invocation): InvocationView {
	return {
		callId: state.callId,
		...(state.origin.kind === "parent" && { parentCallId: state.origin.parent.callId }),
		mapTitle: state.plan.map.title,
		conversationId: state.conversationId,
		origin: state.origin.kind,
		status: state.lifecycle.status,
		nodes: Object.entries(state.nodes).map(([nodeId, node]) => {
			const attempt = node.attempt;
			const status = node.decision?.kind ?? (attempt?.kind === "nested"
				? attempt.cancelled ? "failed" : attempt.result ? "succeeded" : "waiting-child"
				: attempt?.kind === "rejected" ? "failed" : attempt?.kind === "external" ? attempt.receipt?.status ?? "accepted" : attempt?.kind ?? "pending");
			return { nodeId, status, ...(attempt && { attemptId: attempt.attemptId }) };
		}),
	};
}
