import type { ChiefDelegateArguments } from "../../workflow-chat/common/chief-tool-contract";

type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;

type NodeFields = {
	readonly approval: "auto" | "manual";
	readonly request?: string;
	readonly map?: string;
	readonly target?: JsonObject;
	readonly parameterBindings?: Readonly<Record<string, string>>;
	readonly end?: boolean;
};

export type NodeDefinition = NodeFields & { readonly outputs: readonly string[]; readonly dependsOn?: readonly string[] };

export type MapDefinition = {
	readonly limit: number;
	readonly outputs: readonly string[];
	readonly nodes: Readonly<Record<string, NodeDefinition>>;
	readonly request?: string;
};

export type FrozenMapDefinition = Omit<MapDefinition, "outputs" | "nodes"> & {
	outputs: string[];
	nodes: Record<string, NodeFields & { outputs: string[]; dependsOn?: string[] }>;
};

export type JsonObject = { [key: string]: JsonValue };
export type OutputBinding = { id: string; path: string };
export type WorkflowModel = { provider: string; modelId: string };
type ChiefDelegationPreview = { title: string; message: string };
export type ChiefDelegationPlan = ChiefDelegationPreview & ({ kind: "task" } | {
	kind: "map";
	map: string;
	definition: MapDefinition;
	request: string;
	parameters?: JsonObject;
	instructions?: string;
	thinkingLevel?: WorkflowThinking;
	cwd?: string;
	model?: WorkflowModel;
});
type ApprovedChiefPlan = Extract<ChiefDelegationPlan, { kind: "task" }>
	| (Extract<ChiefDelegationPlan, { kind: "map" }> & { definition: FrozenMapDefinition });

export type ParentNode = { callId: string; nodeId: string; attemptId: string };
export type WorkflowRole = { origin: "root" }
	| { manages: string; parent?: ParentNode }
	| { parent: ParentNode };

export type NodeDispatch = {
	attemptId: string;
	taskId: number;
	execution: { kind: "native"; conversationId: number; childCallId?: string }
		| { kind: "external"; chatId?: string }
		| { kind: "script"; pid?: number }
		| { kind: "end"; chatId?: string };
	approved: null | "auto" | "manual";
	collected: boolean;
	latestReportIndex?: number;
	outputs: OutputBinding[];
} & ({ decision: "pending" } | { decision: "completed"; reason: string });

export type WorkflowReport = {
	id: string;
	attemptId: string;
	nodeId: string;
	body: string;
	canComplete: boolean;
	outputs: OutputBinding[];
};

export type Collection = {
	reason: "notification" | "completed" | "no-running";
	reports: WorkflowReport[];
	pendingReports: Record<string, string>;
	occupied: number;
};

export type WorkflowThinking = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
export type MapOrigin = { kind: "chief"; conversationId: number; zoneId: string; outputIds: string[] }
	| { kind: "scheduler"; launchId: string; instructions?: string; thinkingLevel?: WorkflowThinking }
	| { kind: "parent"; parent: ParentNode; zoneId?: string };

export type MapInvocation = {
	id: string;
	origin: MapOrigin;
	map: string;
	definition: FrozenMapDefinition;
	taskId: number;
	conversationId: number;
	request: string;
	parameters?: JsonObject;
	nodes: Record<string, NodeDispatch>;
	reports: WorkflowReport[];
	checked: number;
	waiter: null | { taskId: number; key: string };
} & ({ status: "active"; outputs: [] } | { status: "finished"; outputs: OutputBinding[] });

export type ApprovalOperation = { tool: "chief_delegate"; args: ChiefDelegateArguments; target: { kind: "chief" }; plan: ApprovedChiefPlan }
	| { tool: "approve"; args: Record<string, never>; target: { kind: "node"; parent: ParentNode } };
export type WorkflowApproval = ApprovalOperation & {
	id: string;
	taskId: number;
	conversationId: number;
	status: "pending" | "approved" | "refused" | "closed";
};
export type PendingApproval = WorkflowApproval & { status: "pending" };

export type WorkflowSnapshot = {
	calls: Record<string, MapInvocation>;
	roles: Record<string, WorkflowRole>;
	approvals: Record<string, WorkflowApproval>;
};

export class WorkflowRefusal extends Error {}

export function refuse(message: string): never {
	throw new WorkflowRefusal(message);
}

export function record(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object") return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

export function only(value: Record<string, unknown>, keys: readonly string[]): boolean {
	return Object.keys(value).every(key => keys.includes(key));
}

export function text(value: unknown): value is string {
	return typeof value === "string" && value.trim() !== "";
}

export function own<T>(values: Readonly<Record<string, T>>, key: string): T | undefined {
	return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : undefined;
}

function name(value: unknown): value is string {
	return text(value) && value !== "__proto__" && value !== "constructor" && value !== "prototype";
}

function checkNames(value: unknown, field: string): asserts value is string[] {
	if (!Array.isArray(value) || !value.every(name) || new Set(value).size !== value.length) {
		throw new Error(`${field} must list distinct nonempty names`);
	}
}

function rejectCycles(keys: readonly string[], next: (key: string) => readonly string[], label: string) {
	const visiting = new Set<string>();
	const done = new Set<string>();
	function visit(key: string) {
		if (done.has(key)) return;
		if (visiting.has(key)) throw new Error(`${label} contains a cycle at ${key}`);
		visiting.add(key);
		for (const dependency of next(key)) visit(dependency);
		visiting.delete(key);
		done.add(key);
	}
	for (const key of keys) visit(key);
}

export function validateDefinition(map: string, definition: unknown): asserts definition is FrozenMapDefinition {
	if (!name(map) || !record(definition) || !only(definition, ["limit", "outputs", "nodes", "request"])
		|| typeof definition.limit !== "number" || !Number.isSafeInteger(definition.limit) || definition.limit <= 0
		|| !record(definition.nodes) || (definition.request !== undefined && !text(definition.request))) throw new Error(`Invalid Map definition: ${map}`);
	const { nodes, outputs } = definition;
	const availableOutputs = new Set<string>();
	const dependencies = new Map<string, string[]>();
	for (const [nodeId, node] of Object.entries(nodes)) {
		if (!name(nodeId) || !record(node) || !only(node, ["map", "target", "approval", "outputs", "request", "dependsOn", "parameterBindings", "end"])
			|| (node.approval !== "auto" && node.approval !== "manual") || (node.request !== undefined && !text(node.request))
			|| (node.map !== undefined && (!name(node.map) || node.target !== undefined))
			|| (node.target !== undefined && !record(node.target))
			|| (node.end !== undefined && typeof node.end !== "boolean")
			|| (node.parameterBindings !== undefined && (node.target === undefined || !record(node.parameterBindings)
				|| !Object.entries(node.parameterBindings).every(([id, source]) => text(id) && text(source))))) throw new Error(`Invalid node definition: ${map}/${nodeId}`);
		const { outputs, dependsOn } = node;
		checkNames(outputs, `${map}/${nodeId} outputs`);
		if (node.end === true && (node.target === undefined || node.map !== undefined || outputs.length > 0)) {
			throw new Error(`Invalid end node definition: ${map}/${nodeId}`);
		}
		for (const id of outputs) availableOutputs.add(id);
		if (dependsOn === undefined) continue;
		checkNames(dependsOn, `${map}/${nodeId} dependencies`);
		for (const dependency of dependsOn) {
			if (own(nodes, dependency) === undefined) throw new Error(`Unknown dependency of ${map}/${nodeId}: ${dependency}`);
		}
		dependencies.set(nodeId, dependsOn);
	}
	checkNames(outputs, `${map} outputs`);
	for (const id of outputs) {
		if (!availableOutputs.has(id)) throw new Error(`No node of ${map} declares public output ${id}`);
	}
	rejectCycles([...dependencies.keys()], id => dependencies.get(id) ?? [], `${map} dependencies`);
}

export function sameConfig(left: unknown, right: unknown): boolean {
	if (left === right) return true;
	if (Array.isArray(left)) return Array.isArray(right) && left.length === right.length && left.every((item, index) => sameConfig(item, right[index]));
	return record(left) && record(right) && Object.keys(left).length === Object.keys(right).length
		&& Object.keys(left).every(key => Object.prototype.hasOwnProperty.call(right, key) && sameConfig(left[key], right[key]));
}

export function occupied(call: MapInvocation): number {
	let count = 0;
	for (const node of Object.values(call.nodes)) if (node.execution.kind !== "end" && !node.collected) count++;
	return count;
}

export function checkOutputs(outputs: readonly OutputBinding[], ids: readonly string[], required: boolean) {
	if (outputs.some(output => !ids.includes(output.id))) refuse("Invalid output binding");
	if (required && ids.some(id => !outputs.some(output => output.id === id))) refuse("Missing declared output");
}

export function mergeOutputs(existing: readonly OutputBinding[], submitted: readonly OutputBinding[]): OutputBinding[] {
	const outputs = new Map(existing.map(file => [file.id, file]));
	for (const file of submitted) outputs.set(file.id, file);
	return [...outputs.values()];
}
