import { defineExtension, defineImplementation } from "../../../framework/interface";
import type { ToolExecutionDelivery, ToolExecutionResult, ToolParameterSchema } from "../../../framework/interface/tool";
import { only, record, refuse, text, WorkflowRefusal } from "./model";
import type { OutputBinding } from "./model";
import { chiefArgumentErrors, chiefToolContracts, isChiefDefinitionsArguments, isChiefDelegateArguments, isChiefReadReportArguments } from "../../workflow-chat/common/chief-tool-contract";
import type { ChiefDefinitionsArguments, ChiefDelegateArguments } from "../../workflow-chat/common/chief-tool-contract";

export type RunArguments = { action: "status" }
	| { action: "dispatch"; nodeId: string }
	| { action: "complete"; nodeId: string; reason: string }
	| { action: "finish"; outputs: OutputBinding[] };
export type ReportArguments = { body: string; canComplete: boolean; outputs: OutputBinding[] };
export type WorkflowCommand = { tool: "chief_delegate"; args: ChiefDelegateArguments }
	| { tool: "chief_definitions"; args: ChiefDefinitionsArguments }
	| { tool: "chief_read_report"; args: { id: string } }
	| { tool: "run"; args: RunArguments }
	| { tool: "report"; args: ReportArguments }
	| { tool: "approve" | "collect"; args: Record<string, never> };
export type WorkflowToolName = WorkflowCommand["tool"];

type Invoke = (command: WorkflowCommand, delivery: ToolExecutionDelivery) => Promise<ToolExecutionResult>;

export function result(value: unknown, isError = false): ToolExecutionResult {
	return { content: [{ type: "text", text: JSON.stringify(value) }], ...(isError ? { isError } : {}) };
}

function outputs(value: unknown): OutputBinding[] {
	if (!Array.isArray(value)) return refuse("Expected {id,path} output bindings");
	const ids = new Set<string>();
	return Array.from(value, file => {
		if (!record(file) || !only(file, ["id", "path"]) || !text(file.id) || !text(file.path) || ids.has(file.id)) {
			return refuse("Invalid output binding");
		}
		ids.add(file.id);
		return { id: file.id, path: file.path };
	});
}

export function parseDelegate(input: unknown): ChiefDelegateArguments {
	return isChiefDelegateArguments(input) ? input : refuse(chiefArgumentErrors.delegate);
}

function parseRun(input: Record<string, unknown>): RunArguments {
	switch (input.action) {
		case "status":
			if (only(input, ["action"])) return { action: "status" };
			break;
		case "dispatch":
			if (only(input, ["action", "nodeId"]) && text(input.nodeId)) return { action: "dispatch", nodeId: input.nodeId };
			break;
		case "complete":
			if (only(input, ["action", "nodeId", "reason"]) && text(input.nodeId) && text(input.reason)) {
				return { action: "complete", nodeId: input.nodeId, reason: input.reason };
			}
			break;
		case "finish":
			if (input.reason !== undefined) return refuse("finish does not accept reason; use complete with a node reason");
			if (only(input, ["action", "outputs"])) return { action: "finish", outputs: input.outputs === undefined ? [] : outputs(input.outputs) };
			break;
	}
	return refuse("Invalid run action arguments");
}

function parseReport(input: Record<string, unknown>): ReportArguments {
	if (!only(input, ["body", "can_complete", "outputs"]) || !text(input.body) || typeof input.can_complete !== "boolean") {
		return refuse("Expected a nonempty report body and boolean can_complete");
	}
	return { body: input.body, canComplete: input.can_complete, outputs: Object.prototype.hasOwnProperty.call(input, "outputs") ? outputs(input.outputs) : [] };
}

export function parseExternalReport(input: unknown): ReportArguments & { reportId: string } {
	if (!record(input) || !only(input, ["reportId", "body", "canComplete", "outputs"]) || !text(input.reportId)
		|| !text(input.body) || typeof input.canComplete !== "boolean") return refuse("Invalid external node report");
	return { reportId: input.reportId, body: input.body, canComplete: input.canComplete, outputs: outputs(input.outputs) };
}

export function parseEmpty(input: unknown): Record<string, never> {
	if (!record(input) || Object.keys(input).length !== 0) return refuse("Unexpected tool arguments");
	return {};
}

export function parseWorkflowCommand(name: string, input: unknown): WorkflowCommand {
	if (name === "chief_delegate") return { tool: name, args: parseDelegate(input) };
	if (name === "chief_definitions") return isChiefDefinitionsArguments(input) ? { tool: name, args: input } : refuse(chiefArgumentErrors.definitions);
	if (name === "chief_read_report") return isChiefReadReportArguments(input) ? { tool: name, args: input } : refuse(chiefArgumentErrors.readReport);
	if (name === "approve" || name === "collect") return { tool: name, args: parseEmpty(input) };
	if (!record(input)) return refuse("Expected tool arguments as an object");
	if (name === "run") return { tool: name, args: parseRun(input) };
	if (name === "report") return { tool: name, args: parseReport(input) };
	throw new Error(`Unknown native workflow tool: ${name}`);
}

const string = { type: "string" } as const;
const empty: ToolParameterSchema = { type: "object", properties: {}, additionalProperties: false };
const files: ToolParameterSchema = { type: "array", items: {
	type: "object", properties: { id: string, path: string }, required: ["id", "path"], additionalProperties: false,
} };

export const WORKFLOW_EXTENSION_IDS = ["durable-workflow-chief", "durable-workflow-manager", "durable-workflow-node"] as const;
export const WORKFLOW_TOOL_NAMES: readonly WorkflowToolName[] = ["chief_definitions", "chief_delegate", "chief_read_report", "run", "collect", "approve", "report"];

async function execute(invoke: Invoke, name: WorkflowToolName, args: unknown, delivery: ToolExecutionDelivery): Promise<ToolExecutionResult> {
	try {
		return await invoke(parseWorkflowCommand(name, args), delivery);
	} catch (error) {
		if (!(error instanceof WorkflowRefusal)) throw error;
		return result({ error: error.message }, true);
	}
}

export function workflowTools(invoke: Invoke) {
	return {
		chief: {
			definition: defineExtension({ id: WORKFLOW_EXTENSION_IDS[0], displayName: "Durable workflow chief", prompts: [{
				tag: "role", strategy: "first-enabled-run", content: [
					"You are the workflow chief. Use chief_definitions to look up available Bots, their actual Task or Map definitions, and registered zones when needed. Do not query or delegate when the operator only asks you to wait or be ready.",
					"When the operator requests delegation, use chief_delegate with the Bot ID, current business input, and materials. Task Bots require zoneId and do not accept managerTaskId. For Map Bots, supply zoneId and managerTaskId unless the Map defines the corresponding defaults. A Map input that declares parameters: \"json\" is a named parameter: read the Map definition by file ID and fill every schema-required field in the parameters object keyed by that input ID, and keep it out of materials. If the operator must supply missing fields, ask before delegating. Only real file inputs go in materials; pass an empty array when there are none. output_rule selects required files by ID; for Maps these must be public outputs. Conversation consent is not a substitute for the tool's operator approval.",
					"Present the startup receipt. It is not a completed result. Do not wait for the work, retry an uncertain launch automatically, or bypass a refusal; verify current facts before any new delegation.",
					"A Chief report input contains a received Task report. A Workflow result input contains a finished Map result with output paths. Present the facts and limitations without claiming that receipt means reading or acceptance. For an explicit operator request to view a saved report, use chief_read_report. Do not scan for reports, replay them, or delegate more work merely because a result arrived.",
				].join("\n"),
			}] }),
			implementation: defineImplementation<Invoke>({ create: () => invoke, tools: [{
				...chiefToolContracts.definitions, execute: (state, args, delivery) => execute(state, "chief_definitions", args, delivery),
			}, {
				...chiefToolContracts.delegate, execute: (state, args, delivery) => execute(state, "chief_delegate", args, delivery),
			}, {
				...chiefToolContracts.readReport, execute: (state, args, delivery) => execute(state, "chief_read_report", args, delivery),
			}] }),
		},
		manager: {
			definition: defineExtension({ id: WORKFLOW_EXTENSION_IDS[1], displayName: "Durable workflow manager", prompts: [{
				tag: "role", strategy: "first-enabled-run", content: "Manage only the Map in your work input. Use run status to see the current state. Dispatch ready nodes within the Map's limit, then use collect to receive new reports without polling. A true report consumed by collect releases a slot, but does not approve or complete the node. An end node completes when its Chat startup is confirmed; it produces no report and does not consume a slot. Review the latest report and actual output bindings. Once approved and ready, complete the node with your reason. Finish after all nodes are complete. Select public outputs by their declared names and use accepted file paths. If this Map declares no public outputs, finish without outputs. Never send a reason to finish. If you are also a node executor, continue with its approval and report after this Map finishes.",
			}] }),
			implementation: defineImplementation({ create: () => invoke, tools: [{
				name: "run", label: "Manage Map",
				description: "Inspect status, dispatch a ready node, accept a node's reported work, or finish this Map. Omit outputs when the Map declares none.",
				parameters: { type: "object", properties: { action: { type: "string", enum: ["status", "dispatch", "complete", "finish"] }, nodeId: string, reason: string, outputs: files }, required: ["action"], additionalProperties: false },
				execute: (state, args, delivery) => execute(state, "run", args, delivery),
			}, {
				name: "collect", label: "Collect reports",
				description: "Consume new reports. Wait natively if there is work occupying a slot and no new report.", parameters: empty,
				execute: (state, args, delivery) => execute(state, "collect", args, delivery),
			}] }),
		},
		node: {
			definition: defineExtension({ id: WORKFLOW_EXTENSION_IDS[2], displayName: "Durable workflow node", prompts: [{
				tag: "role", strategy: "first-enabled-run", content: "Execute only the node in your work input. Use available tools to do the work and produce the required files. Report progress or blockers with can_complete=false. When the work is ready, call approve, then report with can_complete=true and the actual named output file paths. A refusal does not complete or fail the node. If you manage a child Map, finish that Map first and omit outputs from your ready report. The parent manager decides whether to complete the node.",
			}] }),
			implementation: defineImplementation({ create: () => invoke, tools: [{
				name: "approve", label: "Approve node outputs",
				description: "Record approval for this dispatch. Manual approval requires an operator answer.", parameters: empty,
				execute: (state, args, delivery) => execute(state, "approve", args, delivery),
			}, {
				name: "report", label: "Report node work",
				description: "Send work, progress, or blockers to this node's manager, with actual named output bindings when available.",
				parameters: { type: "object", properties: { body: string, can_complete: { type: "boolean" }, outputs: files }, required: ["body", "can_complete"], additionalProperties: false },
				execute: (state, args, delivery) => execute(state, "report", args, delivery),
			}] }),
		},
	};
}
