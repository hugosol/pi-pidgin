import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type * as PiDurable from "@earendil-works/pi-durable";
import type { JsonObject, ToolExecutionApi, ToolRegistration } from "@earendil-works/pi-durable";
import type { ToolDeclaration, ToolParameterSchema } from "../../../framework/interface/tool";
import { CHIEF_TOOLS } from "../chief-chat/shared-logic/tools";
import { CHIEF_REPORT_TOOL, CHIEF_RESEND_REPORT_TOOL, isReportBody } from "../common/chief-report";
import { MANAGER_TOOLS } from "../manager-chat/shared-logic/tools";
import { fault, invalid, only, record, text } from "./state";
import type { FileBinding, FileOutput, HostOperation } from "./wire";

export type DurableSDK = typeof PiDurable;
export type ToolCall = { api: ToolExecutionApi; context: Context };
type Declaration = Pick<ToolDeclaration<never>, "name" | "description" | "parameters">;

const sourceTools = [...CHIEF_TOOLS, ...MANAGER_TOOLS, CHIEF_REPORT_TOOL, CHIEF_RESEND_REPORT_TOOL];

function source(name: string): Declaration {
	const item = sourceTools.find(tool => tool.name === name);
	if (!item) throw new Error(`Missing workflow declaration: ${name}`);
	return { name: item.name, description: item.description, parameters: structuredClone(item.parameters) };
}

const definition = source("chief_definitions");
const readReport = source("chief_read_report");
const delegation = source("chief_delegate");
const run = source("run");
export type RunAction = { action: "status" }
	| { action: "dispatch"; nodes: string[]; zoneIds: Record<string, string> }
	| { action: "complete" | "fail"; nodeId: string; reason: string }
	| { action: "finish"; summary: string; outputs: FileOutput[] };

function fileOutput(input: unknown): FileOutput[] {
	if (!Array.isArray(input)) return invalid("Expected a list of file outputs.");
	return input.map(file => {
		if (!record(file) || !only(file, ["id", "path"]) || !text(file.id) || !text(file.path)) return invalid("Expected {id,path} output bindings.");
		return { id: file.id, path: file.path };
	});
}

function parseRun(input: unknown): RunAction {
	if (!record(input)) return invalid("Expected a run action.");
	switch (input.action) {
		case "status":
			if (only(input, ["action"])) return { action: input.action };
			break;
		case "dispatch": {
			if (!only(input, ["action", "nodes", "zoneIds"]) || !Array.isArray(input.nodes) || input.nodes.length === 0
				|| !input.nodes.every(text) || new Set(input.nodes).size !== input.nodes.length) break;
			const { nodes } = input;
			const zoneIds = input.zoneIds === undefined ? {} : input.zoneIds;
			if (!record(zoneIds) || !Object.entries(zoneIds).every(([key, value]) => nodes.includes(key) && text(value))) break;
			return { action: "dispatch", nodes, zoneIds: zoneIds as Record<string, string> };
		}
		case "complete": case "fail":
			if (only(input, ["action", "nodeId", "reason"]) && text(input.nodeId) && text(input.reason)) {
				return { action: input.action, nodeId: input.nodeId, reason: input.reason };
			}
			break;
		case "finish": {
			if (!only(input, ["action", "map_output", "summary"]) || (input.summary !== undefined && !text(input.summary))) break;
			const output = input.map_output;
			if (output !== undefined && (!record(output) || !only(output, ["files"]))) break;
			return { action: "finish", summary: input.summary ?? "Map finished.", outputs: output === undefined ? [] : fileOutput(output.files) };
		}
	}
	return invalid("Invalid run action arguments. Identity and approval are not accepted as tool arguments.");
}

function json(value: unknown): value is JsonValue {
	if (value === null || typeof value === "boolean" || typeof value === "string") return true;
	if (typeof value === "number") return Number.isFinite(value);
	return Array.isArray(value) ? value.every(json) : record(value) && Object.values(value).every(json);
}

function parseDelegation(input: unknown): HostOperation<"planBot"> {
	if (!record(input) || !only(input, ["botId", "zoneId", "input", "materials", "parameters", "managerTaskId", "output_rule"])
		|| !text(input.botId) || !text(input.zoneId) || !text(input.input) || !Array.isArray(input.materials)
		|| (input.managerTaskId !== undefined && !text(input.managerTaskId))) return invalid("Expected Bot, zone, business input and named input bindings.");
	const files: FileBinding[] = input.materials.map(file => {
		if (!record(file) || !only(file, ["id", "path", "zoneId"]) || !text(file.id) || !text(file.path) || !text(file.zoneId)) {
			return invalid("Each material needs an id, zoneId and path.");
		}
		return { id: file.id, path: file.path, zoneId: file.zoneId };
	});
	const parameters = input.parameters === undefined ? {} : input.parameters;
	if (!record(parameters) || !Object.entries(parameters).every(([key, value]) => text(key) && json(value))) return invalid("Named parameters must be JSON values.");
	const ids = [...files.map(file => file.id), ...Object.keys(parameters)];
	if (new Set(ids).size !== ids.length) return invalid("Input binding IDs must be unique.");
	const rule = input.output_rule;
	if (rule !== undefined && (!Array.isArray(rule) || rule.some(item => !record(item) || !only(item, ["id"]) || !text(item.id)))) {
		return invalid("Expected output_rule to name output IDs.");
	}
	return {
		type: "planBot", botId: input.botId, zoneId: input.zoneId,
		request: { input: input.input, parameters: parameters as JsonObject, files },
		...(input.managerTaskId && { managerTaskId: input.managerTaskId }),
		...(rule && { outputRule: rule as { id: string }[] }),
	};
}

function parseDefinitions(input: unknown): HostOperation<"chiefDefinitions"> {
	if (!record(input) || !only(input, ["kind", "id"])) return invalid("Expected a definition kind.");
	const { kind, id } = input;
	if ((kind !== "bots" && kind !== "tasks" && kind !== "maps" && kind !== "zones")
		|| (id !== undefined && ((kind !== "tasks" && kind !== "maps") || !text(id)))) return invalid("Invalid definition kind or ID.");
	return { type: "chiefDefinitions", kind, ...(id !== undefined && { id }) };
}

function parseId(input: unknown): string {
	if (!record(input) || !only(input, ["id"]) || !text(input.id)) return invalid("Expected one report ID.");
	return input.id;
}

function parseBody(input: unknown): HostOperation<"reportChief">["body"] {
	if (!record(input) || !only(input, ["body"]) || !record(input.body)
		|| !only(input.body, ["background", "execution", "result", "summary", "deliverables", "pendingDecisions", "outputs"])
		|| !isReportBody(input.body)) return invalid("Expected the report body without sender or recipient identity.");
	return input.body;
}

function asObject(schema: ToolParameterSchema): Extract<ToolParameterSchema, { type: "object" }> {
	if (!("type" in schema) || schema.type !== "object") throw new Error("Expected an object schema.");
	return schema;
}

const delegateParameters = asObject(delegation.parameters);
const runVariants = "anyOf" in run.parameters ? run.parameters.anyOf : [];
const runParameters = { anyOf: runVariants.flatMap(schema => {
	const variant = asObject(schema);
	const action = variant.properties.action;
	if (!("type" in action) || action.type !== "string") return [];
	const name = action.enum?.[0];
	if (name === "finish") return [{ ...variant, properties: { ...variant.properties, summary: { type: "string" as const } } }];
	return name === "status" || name === "dispatch" || name === "complete" || name === "fail" ? [variant] : [];
}) };

export function roleTools(sdk: DurableSDK, control: {
	definitions: (value: HostOperation<"chiefDefinitions">, call: ToolCall) => Promise<JsonValue>;
	readReport: (id: string, call: ToolCall) => Promise<JsonValue>;
	delegate: (value: HostOperation<"planBot">, call: ToolCall) => Promise<JsonValue>;
	run: (value: RunAction, call: ToolCall) => Promise<JsonValue>;
	report: (value: HostOperation<"reportChief">["body"], call: ToolCall) => Promise<JsonValue>;
	resend: (id: string, call: ToolCall) => Promise<JsonValue>;
}) {
	function bind<I>(declaration: Declaration, parse: (value: unknown) => I, invoke: (value: I, call: ToolCall) => Promise<JsonValue>): ToolRegistration {
		return sdk.defineTool({
			name: declaration.name,
			description: declaration.description,
			parameters: declaration.parameters,
			executionMode: "sequential",
			callers: ["model"],
			async execute(args, api, context) {
				try {
					return { output: [{ type: "text", text: JSON.stringify(await invoke(parse(args), { api, context })) }] };
				} catch (error) {
					return { isError: true, output: [{ type: "text", text: JSON.stringify(fault(error, "The workflow action could not be verified. Do not retry an uncertain external effect.")) }] };
				}
			},
		});
	}
	return {
		chief: [
			bind(definition, parseDefinitions, control.definitions),
			bind(readReport, parseId, control.readReport),
			bind({ ...delegation, parameters: { ...delegateParameters, properties: { ...delegateParameters.properties,
				parameters: { type: "object", properties: {}, additionalProperties: true, description: "本次具名 JSON 参数，与 materials 文件绑定分开。" },
			} } }, parseDelegation, control.delegate),
		],
		manager: [bind({ ...run, description: "查询或显式推进本次 Map。派发只接受请求；结果会主动发送到当前对话。", parameters: runParameters }, parseRun, control.run)],
		reporter: [bind(source("chief_report"), parseBody, control.report), bind(source("chief_resend_report"), parseId, control.resend)],
	};
}
