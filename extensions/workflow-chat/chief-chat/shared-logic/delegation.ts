import { isDeepStrictEqual } from "node:util";
import type { ToolExecutionDelivery } from "../../../../framework/interface/tool";
import type { WorkflowRequests, WorkflowResponse } from "../../common/requests";
import { workflowToolResult } from "../../common/tool-result";

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

function escapeControls(value: string): string {
	return value.replace(/[\x00-\x1f\x7f-\x9f]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function formatBusinessInputs(input: Record<string, unknown>): string {
	const lines: string[] = [];
	function appendEntries(entries: [string, unknown][], indent: string) {
		for (const [key, value] of entries) {
			const label = /^[\w./-]+$/.test(key) ? key : escapeControls(JSON.stringify(key));
			append(indent, `${label}:`, value);
		}
	}
	function append(indent: string, label: string, value: unknown) {
		const line = `${indent}${label}`;
		if (typeof value === "string") {
			if (value.includes("\n")) {
				lines.push(`${line} |`);
				for (const part of value.split(/\r?\n/)) lines.push(`${indent}  ${escapeControls(part)}`);
			} else lines.push(`${line} ${escapeControls(JSON.stringify(value))}`);
		} else if (Array.isArray(value) && value.length) {
			lines.push(line);
			for (const item of value) append(`${indent}  `, "-", item);
		} else if (record(value)) {
			const entries = Object.entries(value);
			if (entries.length) {
				lines.push(line);
				appendEntries(entries, `${indent}  `);
			} else lines.push(`${line} {}`);
		} else lines.push(`${line} ${JSON.stringify(value)}`);
	}
	appendEntries(Object.entries(input), "");
	return lines.join("\n");
}

/** The backend owns target resolution, one-use preview identity and commit-time revalidation. */
export async function delegate(requests: WorkflowRequests, params: unknown, delivery: ToolExecutionDelivery) {
	const invalid = () => workflowToolResult({ isError: true, body: { code: "invalid-parameters", message: "需要非空 botId、zoneId、input 与 materials:[{id,zoneId,path}]；可选 output_rule:[{id}]，Map 还须 managerTaskId。不得提供身份、预览 ID、批准字段或额外参数。" } });
	if (!record(params) || Object.keys(params).some(key => !["botId", "zoneId", "input", "materials", "managerTaskId", "output_rule"].includes(key))
		|| !text(params.botId) || !text(params.zoneId) || !text(params.input) || !Array.isArray(params.materials)
		|| params.materials.some(material => !record(material) || Object.keys(material).some(key => !["id", "zoneId", "path"].includes(key)) || !text(material.id) || !text(material.zoneId) || !text(material.path))
		|| ("managerTaskId" in params && !text(params.managerTaskId))
		|| ("output_rule" in params && (!Array.isArray(params.output_rule)
			|| params.output_rule.some(rule => !record(rule) || Object.keys(rule).length !== 1 || !text(rule.id))))) return invalid();
	// Snapshot before the first await: neither caller mutation nor a second call can
	// substitute this operation's inputs while its resolved preview awaits approval.
	const { output_rule: outputRule, ...input }: Record<string, unknown> = JSON.parse(JSON.stringify(params));
	if (outputRule !== undefined) input.outputRule = outputRule;
	const interaction = requests.interaction(delivery.sessionId, delivery.signal);
	const signal = interaction?.signal ?? AbortSignal.abort();
	const preview = await requests.post(delivery.sessionId, "/api/chief/delegations/preview", input, signal);
	if (preview.isError) return workflowToolResult(preview);
	const body = preview.body;
	const facts = record(body) ? body.facts : undefined;
	const isMap = "managerTaskId" in input;
	if (!record(body) || !text(body.previewId) || !record(facts) || !record(facts.request)
		|| !isDeepStrictEqual({ outputRule: [], ...facts.request }, { ...input, outputRule: outputRule ?? [], chatId: interaction?.chatId })
		|| !record(facts.bot) || !text(facts.bot.name) || !record(facts.task) || !text(facts.cwd) || !text(facts.name)
		|| !Array.isArray(facts.materials) || !text(facts.prompt) || (isMap && (!record(facts.map) || !text(facts.map.mapTitle) || !text(facts.task.name)))
		|| !record(facts.businessInputs) || facts.businessInputs.userInput !== input.input) {
		return workflowToolResult({ isError: true, body: { error: { kind: "protocol", message: "后端未返回与本次真实 Session 和业务参数一致的完整委派预览；未请求批准或启动。" }, response: preview.body } });
	}
	const location = escapeControls(`${facts.request.zoneId} (${facts.cwd})`);
	const mapTarget = isMap && record(facts.map)
		? `Map：${escapeControls(String(facts.map.mapTitle))}\n管理者 Task：${escapeControls(String(facts.task.name))} (${escapeControls(String(facts.request.managerTaskId))})\n` : "";
	const result: WorkflowResponse = await requests.postConfirmed(delivery.sessionId, "/api/chief/delegations", { previewId: body.previewId }, {
		title: "确认 Bot 委派启动",
		message: `Bot：${escapeControls(facts.bot.name)}\n类型：${isMap ? "Map型·发起流程" : "Task型·发起对话"}\n${mapTarget}${isMap ? "管理者执行位置" : "执行位置"}：${location}\n\n业务输入：\n${formatBusinessInputs(facts.businessInputs)}`,
		includePayload: false,
	}, signal, delivery.confirm);
	if (!result.isError && !result.notSent && (!record(result.body) || !text(result.body.id)
		|| (isMap ? result.httpStatus !== 201 || !record(result.body.run) : result.httpStatus !== 202 || !text(result.body.stage)))) {
		return workflowToolResult({ isError: true, httpStatus: result.httpStatus, body: {
			error: { kind: "protocol", message: "后端成功响应缺少可核实的启动回执，结果不确定。" }, response: result.body,
			guidance: "可能已经启动；不表示未发送或回滚，不自动重试。请先核实已有 Chat/Run。",
		} });
	}
	return workflowToolResult({ ...result, message: `${JSON.stringify(result.body)}\n这里只返回启动请求结果，不表示业务完成；不等待执行者完成。拒绝或不确定结果不自动重试，不通过其他 HTTP/本机工具绕过确认。` });
}
