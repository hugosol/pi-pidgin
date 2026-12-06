import type { ToolDeclaration } from "../../../../../framework/interface/tool";
import type { WorkflowRequests } from "../../../common/requests";
import { workflowToolResult } from "../../../common/tool-result";
import { chiefArgumentErrors, chiefToolContracts, isChiefDefinitionsArguments, isChiefReadReportArguments } from "../../../common/chief-tool-contract";
import { delegate } from "../delegation";

type ChiefToolState = { readonly requests: WorkflowRequests };

const definitionRoutes = {
	bots: "/api/agent/scheduler/bots",
	tasks: "/api/agent/tasks",
	maps: "/api/agent/scheduler/maps",
	zones: "/api/agent/zones",
};

export const CHIEF_DEFINITIONS_TOOL: ToolDeclaration<ChiefToolState> = {
	...chiefToolContracts.definitions,
	async execute(state, params, delivery) {
		if (!isChiefDefinitionsArguments(params)) {
			return workflowToolResult({ isError: true, body: { code: "invalid-parameters", message: chiefArgumentErrors.definitions } });
		}
		const { kind, id } = params;
		const route = definitionRoutes[kind] + (id === undefined ? "" : `/${encodeURIComponent(id)}`);
		return workflowToolResult(await state.requests.get(delivery.sessionId, route, delivery.signal));
	},
};

export const CHIEF_READ_REPORT_TOOL: ToolDeclaration<ChiefToolState> = {
	...chiefToolContracts.readReport,
	async execute(state, params, delivery) {
		if (!isChiefReadReportArguments(params)) {
			return workflowToolResult({ isError: true, body: { code: "invalid-parameters", message: chiefArgumentErrors.readReport } });
		}
		return workflowToolResult(await state.requests.post(delivery.sessionId, `/api/chief/reports/${encodeURIComponent(params.id)}/view`, {}, delivery.signal));
	},
};

export const CHIEF_DELEGATE_TOOL: ToolDeclaration<ChiefToolState> = {
	...chiefToolContracts.delegate,
	execute: (state, params, delivery) => delegate(state.requests, params, delivery),
};

export const CHIEF_TOOLS: readonly ToolDeclaration<ChiefToolState>[] = [CHIEF_DEFINITIONS_TOOL, CHIEF_READ_REPORT_TOOL, CHIEF_DELEGATE_TOOL];
