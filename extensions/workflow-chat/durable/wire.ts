import type { ChiefReport } from "../common/chief-report";

export type WorkflowConversationId = number;
export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
export type JsonObject = { [key: string]: JsonValue };

export type FileOutput = { id: string; path: string };
export type FileBinding = FileOutput & { zoneId?: string };
export type WorkflowInput = { input: string; parameters: JsonObject; files: FileBinding[] };
export type OutputRule = { id: string; description?: string };
export type AgentConfig = { cwd: string; model: string; thinking: "off" | "minimal" | "low" | "medium" | "high" | "xhigh"; prompt: string };
export type InputRule = { id: string } & (
	| { type: "file"; path: string; zone_id?: string }
	| { type: "node"; source_node_ref: string; node_output_ref: string }
	| { type: "run"; run_file_ref: string }
);
export type MapNode = {
	title: string;
	bot_id: string;
	manager_task_id?: string;
	input: string;
	input_rule: InputRule[];
	output_rule: OutputRule[];
	auto_approved: boolean;
	auto_close: boolean;
	end_node: boolean;
	zone: string | { type: "dynamic"; input_id?: string };
	blocked_by: string[];
};
export type MapDefinition = {
	title: string;
	description: string;
	map_input_rule?: { description?: string; files: { id: string; required: boolean; parameters?: "json" | "text"; description?: string }[] };
	map_output_rule?: { description?: string; files: OutputRule[] };
	nodes: Record<string, MapNode>;
};
type PlanBase = { planId: string; request: WorkflowInput; outputRule: OutputRule[] };
export type MapOrigin = "chief" | "scheduler" | "parent";
export type MapPlan = PlanBase & { kind: "map"; origin: MapOrigin; botId?: string; map: MapDefinition; manager: AgentConfig; background?: string };
export type BotPlan = MapPlan | (PlanBase & { kind: "task" | "script"; botId: string });
export type MapLaunchReceipt = { launchId: string; callId: string; conversationId: WorkflowConversationId; anchorConversationId: WorkflowConversationId };
type DelegationDecision = { confirmationId: string } & ({ approved: false } | { approved: true; plan: BotPlan });
export type NodePlan = (MapPlan | (PlanBase & { kind: "chat" | "script" })) & { autoApproved: boolean; endNode: boolean };
export type MapResult = { summary: string; outputs: FileOutput[] };
export type ExecutionStatus = "accepted" | "launched" | "succeeded" | "failed" | "unknown";
export type LaunchReceipt = { attemptId: string; status: ExecutionStatus; chatId?: string; failure?: JsonValue };
export type ExecutionEvent = LaunchReceipt & { type: "execution"; requestId: string; callId?: string; nodeId?: string };
type ReportHeader = { type: "report"; requestId: string; reportId: string; callId?: string; nodeId?: string };
export type NodeReportEvent = ReportHeader & { attemptId: string; source: "node" | "script";
	report: { body: string | JsonObject; canComplete?: boolean; outputs?: FileOutput[]; approved?: boolean } };
type ChiefReportDocument = Omit<ChiefReport, "body"> & { body: Omit<ChiefReport["body"], "outputs"> & { outputs?: FileOutput[] } };
export type ReportEvent = NodeReportEvent | (ReportHeader & { attemptId?: string; source: "chief"; report: ChiefReportDocument });
export type HostEvent = ExecutionEvent | ReportEvent;
export type TargetedEvent = { conversationId: WorkflowConversationId; event: HostEvent };

type Operations = {
	chiefDefinitions: [{ kind: "bots" | "tasks" | "maps" | "zones"; id?: string }, JsonValue];
	chiefReadReport: [{ reportId: string }, JsonValue];
	receiveChiefReport: [{ requestId: string }, { received: true; process: boolean }];
	planBot: [{ botId: string; request: WorkflowInput; zoneId?: string; managerTaskId?: string; outputRule?: OutputRule[] }, BotPlan];
	confirmDelegation: [{ confirmationId: string; planId: string }, DelegationDecision];
	cancelConfirmation: [{ confirmationId: string }, { confirmationId: string; approved: false }];
	registerMap: [{ callId: string; planId: string }, MapPlan];
	planNode: [{ callId: string; nodeId: string; attemptId: string; request: WorkflowInput; zoneId?: string }, NodePlan];
	launch: [{ attemptId: string; planId: string }, LaunchReceipt];
	executionFacts: [{ callId?: string }, { events: TargetedEvent[] }];
	validateMapOutputs: [{ callId: string; outputs: FileOutput[] }, { callId: string }];
	finishMap: [{ callId: string; result: MapResult }, { callId: string }];
	reportChief: [{ confirmationId: string; body: ChiefReport["body"] }, JsonValue];
	resendChiefReport: [{ confirmationId: string; reportId: string }, JsonValue];
	ackEvent: [{ requestId: string; stage: "accepted" }, JsonValue];
};
export type HostOperation<K extends keyof Operations = keyof Operations> = {
	[P in K]: { type: P } & Operations[P][0]
}[K];
export type Host = <K extends keyof Operations>(conversationId: WorkflowConversationId, operation: HostOperation<K>, signal?: AbortSignal) => Promise<Operations[K][1]>;
