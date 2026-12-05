import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
	contentText, createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools, getSystemMessageText, type TranscriptContext,
} from "@earendil-works/pi-ai";
import * as sdk from "@earendil-works/pi-durable";
import type { Conversation, ConversationId, JsonObject, Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import createDurableWorkflow from "../../entrypoints/pi-durable/workflow-chat";
import type {
	Host, HostEvent, HostOperation, MapDefinition, MapNode, MapPlan, TargetedEvent, WorkflowConversationId,
} from "../../extensions/workflow-chat/durable/wire";

type ModelName = "chief" | "outer" | "inner";
type Messages = TranscriptContext["messages"];

const chiefGuide = "# chief 工具指引";
const managerGuide = "Manage exactly this Map invocation.";
const reportGuide = "需要交接结果或报告失败、受阻情况时，调用 chief_report";

function matchingGuidance(messages: Messages, phrase: string) {
	return messages.flatMap(message => {
		if (message.role !== "user" && message.role !== "system") return [];
		const text = message.role === "system" ? getSystemMessageText(message) : contentText(message.content);
		return text.includes(phrase) ? [{ role: message.role, text }] : [];
	});
}

function expectGuidance(messages: Messages, phrase: string, ...details: string[]) {
	const matches = matchingGuidance(messages, phrase);
	expect(matches.map(match => match.role)).toEqual(["user"]);
	for (const detail of details) expect(matches[0]?.text).toContain(detail);
}

function expectTools(messages: Messages, ...names: string[]) {
	expect(getCurrentTools(messages).map(tool => tool.name).sort()).toEqual(names.sort());
}

async function submit(conversation: Conversation, content: string) {
	const result = await (await conversation.submit({ type: "input", content }, context)).wait(context);
	expect(result.status).toBe("done");
}

async function until<T>(get: () => T | undefined | Promise<T | undefined>, label: string): Promise<T> {
	const end = Date.now() + 2000;
	do {
		const value = await get();
		if (value !== undefined) return value;
		await delay(5);
	} while (Date.now() < end);
	throw new Error(`Did not observe ${label}`);
}

function scene(settings?: Pick<sdk.HarnessSettings, "retry">) {
	const commands = new Map<string, { tool: string; args: JsonObject }>();
	const notices: string[] = [];
	const requests: Record<ModelName, Messages[]> = { chief: [], outer: [], inner: [] };
	let turn = 0;
	let failChiefRequest = false;
	const models = createModels();
	const model = (name: ModelName) => {
		const provider = `workflow-${name}`;
		const faux = fauxProvider({ provider, api: provider });
		const reply = ({ messages }: TranscriptContext) => {
			requests[name].push(structuredClone(messages));
			if (name === "chief" && failChiefRequest) {
				failChiefRequest = false;
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 overloaded" });
			}
			for (let index = messages.length - 1; index >= 0; index--) {
				const message = messages[index];
				if (message?.role === "system") continue;
				if (message?.role !== "user") break;
				const content = contentText(message.content);
				const cmd = commands.get(content);
				if (cmd) return fauxAssistantMessage(fauxToolCall(cmd.tool, cmd.args, { id: content }), { stopReason: "toolUse" });
				if (content.startsWith("Workflow host fact") || content.startsWith("{\"kind\":")) {
					notices.push(content);
					break;
				}
			}
			return fauxAssistantMessage("Input observed.");
		};
		faux.setResponses(Array.from({ length: 100 }, () => reply));
		models.setProvider(faux.provider);
		return { provider, modelId: faux.getModel().id };
	};
	const chiefModel = model("chief"), outerModel = model("outer"), innerModel = model("inner");
	const agent = (ref: typeof outerModel) => ({ cwd: tmpdir(), model: `${ref.provider}/${ref.modelId}`, thinking: "off" as const,
		prompt: `Configured Task for ${ref.provider}` });
	const repository = "isolated-example";
	const sourceFile = { id: "workspace", zoneId: "source-zone", path: "manifest.json" };
	const parameterRule = { files: [{ id: "repository", required: true, parameters: "json" as const }, { id: sourceFile.id, required: true }] };
	const inputs = [{ type: "run" as const, id: "repository", run_file_ref: "repository" },
		{ type: "run" as const, id: sourceFile.id, run_file_ref: sourceFile.id }];
	const node = (id: string, overrides: Partial<MapNode> = {}): MapNode => ({
		title: id, bot_id: id, input: `Execute ${id}`, input_rule: [], output_rule: [], auto_approved: true, auto_close: false,
		end_node: false, zone: "default-zone", blocked_by: [], ...overrides,
	});
	const outer: MapDefinition = { title: "Outer Map", description: "Delegate a subgraph", map_input_rule: parameterRule,
		nodes: { CHILD: node("CHILD", { input_rule: inputs }) } };
	const inner: MapDefinition = { title: "Repository exploration fixture", description: "Three controlled execution nodes", map_input_rule: parameterRule,
		map_output_rule: { files: [{ id: "registered_zone" }] },
		nodes: {
			W1: node("github-clone", { input_rule: inputs, output_rule: [{ id: "checkout" }] }),
			W2: node("register-zone", { blocked_by: ["W1"], input_rule: [{ type: "node", id: "checkout", source_node_ref: "W1", node_output_ref: "checkout" }],
				output_rule: [{ id: "registered_zone" }] }),
			W3: node("explore", { blocked_by: ["W2"], input_rule: [{ type: "node", id: "execution_zone", source_node_ref: "W2", node_output_ref: "registered_zone" }],
				zone: { type: "dynamic", input_id: "execution_zone" }, end_node: true }),
		} };
	const approvals: boolean[] = [];
	const operations: { conversationId: WorkflowConversationId; op: HostOperation }[] = [];
	const plans = new Map<string, MapPlan>();
	const registered = new Map<string, MapPlan>();
	const nodePlans = new Map<string, { callId: string; nodeId: string; target: string }>();
	const launches = new Map<string, { attemptId: string; callId: string; nodeId: string; conversationId: WorkflowConversationId; target: string }>();
	let externalTarget = "original-task";
	const topPlan = (planId: string, origin: "chief" | "scheduler", request: MapPlan["request"], botId?: string): MapPlan => {
		const plan: MapPlan = { planId, kind: "map", origin, ...(botId && { botId }), request: structuredClone(request),
			map: structuredClone(outer), manager: agent(outerModel), outputRule: [] };
		plans.set(planId, plan);
		return plan;
	};
	const facts: TargetedEvent[] = [];
	let interruptW1 = false;
	let loseRegistrationReceipt = false;
	let waitForFinish: Promise<void> | undefined;
	let waitForChiefClaim: Promise<void> | undefined;
	let chiefAuthorized = true;
	const receivedReports = new Set<string>();
	const finished = new Set<string>();
	const host: Host = async (conversationId, operation, signal) => {
		const op = operation as HostOperation;
		operations.push({ conversationId, op });
		function response(value: unknown): never { return value as never; }
		switch (op.type) {
			case "planBot": return response(topPlan(`outer-${operations.length}`, "chief", op.request, op.botId));
			case "confirmDelegation": {
				const approved = approvals.shift() ?? false;
				return response({ confirmationId: op.confirmationId, approved, ...(approved && { plan: plans.get(op.planId) }) });
			}
			case "registerMap": {
				const plan = plans.get(op.planId)!;
				registered.set(op.callId, plan);
				if (loseRegistrationReceipt) {
					loseRegistrationReceipt = false;
					throw new Error("Control pipe closed after Map registration");
				}
				return response(plan);
			}
			case "planNode": {
				const base = { planId: `plan-${op.attemptId}`, request: structuredClone(op.request), outputRule: [], autoApproved: true,
					endNode: op.nodeId === "W3" };
				if (op.nodeId === "CHILD") {
					const parent = registered.get(op.callId)!;
					const plan: MapPlan = { ...base, kind: "map", origin: "parent", map: structuredClone(inner), manager: agent(innerModel),
						background: `Origin ${op.callId}: ${parent.request.input}` };
					plans.set(plan.planId, plan);
					return response(plan);
				}
				nodePlans.set(base.planId, { callId: op.callId, nodeId: op.nodeId, target: externalTarget });
				return response({ ...base, kind: op.nodeId === "W3" ? "chat" : "script" });
			}
			case "launch": {
				const target = nodePlans.get(op.planId)!;
				if (!launches.has(op.attemptId)) {
					launches.set(op.attemptId, { ...target, conversationId, attemptId: op.attemptId });
					facts.push({ conversationId, event: { type: "execution", requestId: `accepted:${op.attemptId}`, attemptId: op.attemptId,
						...target, status: "accepted" } });
					if (interruptW1 && target.nodeId === "W1") {
						const gate = Promise.withResolvers<never>();
						signal!.addEventListener("abort", () => gate.reject(signal!.reason), { once: true });
						await gate.promise;
					}
				}
				return response({ attemptId: op.attemptId, status: "accepted" });
			}
			case "executionFacts": return response({ events: facts.filter(target => target.conversationId === conversationId) });
			case "validateMapOutputs": {
				const expected = registered.get(op.callId)?.map.map_output_rule?.files ?? [];
				if (op.outputs.length !== expected.length || op.outputs.some(file => file.id !== "registered_zone" || file.path !== "/isolated/registered-zone.json")) {
					throw Object.assign(new Error("Expected the actual named output file."), { code: "output-unreadable" });
				}
				return response({ callId: op.callId });
			}
			case "finishMap":
				await waitForFinish;
				finished.add(op.callId);
				return response({ callId: op.callId });
			case "reportChief":
				if (!finished.size) throw new Error("Report preceded the host finish fact");
				return response({ saved: true });
			case "receiveChiefReport": {
				await waitForChiefClaim;
				if (!chiefAuthorized) throw Object.assign(new Error("Chief authority revoked"), { code: "chief-not-current" });
				const process = !receivedReports.has(op.requestId);
				receivedReports.add(op.requestId);
				return response({ received: true, process });
			}
			case "ackEvent": return response({ requestId: op.requestId, stage: op.stage });
			default: throw new Error(`Unexpected host operation: ${op.type}`);
		}
	};
	const open = async (storage: Storage, chief = true) => {
		const errors: unknown[] = [];
		const workflow = createDurableWorkflow({ sdk, host, context, onError: error => { errors.push(error); } });
		const harness = await workflow.open(storage, { models, settings, onReport: report => { errors.push(report); } });
		const root = await harness.root(context, { agent: { model: chiefModel } });
		if (chief) await workflow.openChief(root);
		return { harness, root, workflow, errors };
	};
	async function invoke(conversation: Conversation, tool: string, args: JsonObject) {
		const id = `test-call-${++turn}`;
		commands.set(id, { tool, args });
		await submit(conversation, id);
		const entries = await conversation.entries({}, 100, undefined, context);
		const message = entries.items.flatMap(entry => entry.model ?? []).find(output => output.role === "toolResult" && output.toolCallId === id);
		if (!message || message.role !== "toolResult") throw new Error(`Missing ${tool} result`);
		return { isError: message.isError, text: contentText(message.content) };
	}
	const launchOf = (nodeId: string) => until(() => [...launches.values()].find(item => item.nodeId === nodeId), `${nodeId} host launch`);
	const delegation = { botId: "exploration", zoneId: "default-zone", input: "Explore the repo's CI dependency changes", materials: [sourceFile], parameters: { repository } };
	return { open, invoke, operations, approvals, notices, requests, launchOf, delegation, receivedReports,
		interruptChiefRequest: () => { failChiefRequest = true; },
		standalonePlan: () => topPlan("approved-scheduler-plan", "scheduler", { input: delegation.input, parameters: { repository }, files: [sourceFile] }),
		updateCatalog: (outerTitle: string, childTitle: string, task: string) => {
			outer.title = outerTitle;
			inner.title = childTitle;
			externalTarget = task;
		},
		interruptAtLaunch: () => { interruptW1 = true; },
		loseRegistration: () => { loseRegistrationReceipt = true; }, blockFinish: (gate: Promise<void>) => { waitForFinish = gate; },
		blockClaim: (gate: Promise<void>) => { waitForChiefClaim = gate; }, authorizeChief: (approved: boolean) => { chiefAuthorized = approved; } };
}

const report = (scope: { attemptId: string; callId: string; nodeId: string }, id: string, output: { id: string; path: string }): HostEvent => ({
	type: "report", source: "script", requestId: id, reportId: `report:${id}`, attemptId: scope.attemptId, callId: scope.callId, nodeId: scope.nodeId,
	report: { body: "Actual output from controlled script", canComplete: true, outputs: [output] },
});
const execution = (scope: { attemptId: string; callId: string; nodeId: string }, id: string, status: "succeeded" | "launched", chatId?: string): HostEvent => ({
	type: "execution", requestId: id, attemptId: scope.attemptId, callId: scope.callId, nodeId: scope.nodeId, status, ...(chatId && { chatId }),
});

test("chief report reception authorizes current authority before durable input and absorbs duplicates", async () => {
	const s = scene();
	const { harness, root, workflow } = await s.open(new sdk.MemoryStorage());
	const event = (requestId: string): HostEvent => ({ type: "report", requestId, reportId: `report:${requestId}`, source: "chief",
		report: { id: `report:${requestId}`, from: "actual-delegate", delegationId: "direct-delegation", at: 1,
			body: { background: "Root request", execution: "External Task", result: "success", summary: requestId,
				deliverables: [], pendingDecisions: [] } } });
	try {
		const gate = Promise.withResolvers<void>();
		s.blockClaim(gate.promise);
		const refused = workflow.deliver(root.id, event("revoked-report"));
		try {
			await until(() => s.operations.find(({ op }) => op.type === "receiveChiefReport"), "chief report authority claim");
			s.authorizeChief(false);
		} finally { gate.resolve(); }
		expect(await refused).toBe("refused");
		expect(s.operations.some(({ op }) => op.type === "ackEvent")).toBe(false);
		s.authorizeChief(true);
		s.receivedReports.add("previous-native-receipt");
		expect(await workflow.deliver(root.id, event("previous-native-receipt"))).toBe("retained");
		const approved = event("current-chief-report");
		expect(await workflow.deliver(root.id, approved)).toBe("queued");
		expect(await workflow.deliver(root.id, approved)).toBe("duplicate");
		await root.waitForIdle(context);
		expect(s.notices.filter(text => text.startsWith("Workflow host fact"))).toHaveLength(1);
		expect(s.notices[0]).toContain("current-chief-report");
	} finally { await harness.close(context); }
});

test("refuses model approval and operator refusal, then retains a late result after owned cancellation", async () => {
	const s = scene();
	const { harness, root, workflow, errors } = await s.open(new sdk.MemoryStorage());
	try {
		const forged = await s.invoke(root, "chief_delegate", { ...s.delegation, approved: true });
		expect(forged.isError).toBe(true);
		expect(s.operations).toEqual([]);
		s.approvals.push(false, true);
		expect((await s.invoke(root, "chief_delegate", s.delegation)).text).toContain("confirmation-refused");
		expect((await workflow.snapshot()).calls).toEqual([]);
		expect(s.operations.filter(({ op }) => op.type === "launch")).toEqual([]);
		expect((await s.invoke(root, "chief_delegate", s.delegation)).isError).toBe(false);
		const parent = await until(async () => (await workflow.snapshot()).calls.find(call => call.conversationId), "outer manager");
		const manager = (await harness.conversation(parent.conversationId!, context))!;
		await until(() => s.notices.find(text => text.includes('"kind":"map-invocation"') && text.includes('"title":"Outer Map"')), "manager startup follow-up");
		expect((await s.invoke(manager, "run", { action: "dispatch", nodes: ["CHILD"] })).text).toContain('"status":"accepted"');
		const child = await until(async () => (await workflow.snapshot()).calls.find(call => call.parentCallId && call.conversationId), "nested manager")
			.catch(async error => { throw new Error(`${error.message}: ${JSON.stringify(await workflow.snapshot())}; ${s.operations.map(({ op }) => op.type)}; ${s.notices.join("\n")}; SDK: ${errors.map(String).join("\n")}`); });
		const nested = (await harness.conversation(child.conversationId!, context))!;
		await s.invoke(nested, "run", { action: "dispatch", nodes: ["W1"] });
		const launch = await s.launchOf("W1");
		await root.abort(context);
		const late = report(launch, "cancelled-result", { id: "checkout", path: "/isolated/late" });
		expect(await workflow.deliver(launch.conversationId, late)).toBe("retained");
		expect(await workflow.deliver(launch.conversationId, late)).toBe("duplicate");
		expect((await workflow.snapshot()).calls.map(call => call.status)).toEqual(["cancelled", "cancelled"]);
		expect(s.notices.some(text => text.includes("cancelled-result"))).toBe(false);
	} finally { await harness.close(context); }
});

async function managerTask(harness: sdk.Harness, conversationId: ConversationId) {
	return harness.commit(async tx => {
		const manager = await tx.conversation(conversationId);
		if (!manager?.owner) throw new Error("Manager has no owning Map Task");
		const task = await tx.task(manager.owner.taskId);
		if (!task) throw new Error("Map Task does not exist");
		return task;
	}, context);
}

test("durable model requests show only the selected workflow roles and their user guidance", async () => {
	const s = scene();
	const { harness, root, workflow } = await s.open(new sdk.MemoryStorage());
	try {
		const unselected = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: (await root.agent(context)).model } }, context);
		await submit(unselected, "Observe an unselected conversation.");
		const [unselectedRequest] = s.requests.chief;
		expectTools(unselectedRequest!);
		for (const guide of [chiefGuide, managerGuide, reportGuide]) expect(matchingGuidance(unselectedRequest!, guide)).toEqual([]);

		s.approvals.push(true);
		expect((await s.invoke(root, "chief_delegate", s.delegation)).isError).toBe(false);
		const firstChief = s.requests.chief[1]!;
		expectTools(firstChief, "chief_definitions", "chief_read_report", "chief_delegate");
		expectGuidance(firstChief, chiefGuide, "通过工具完成参数预览、原生确认与提交", "使用 chief_read_report");
		for (const guide of [managerGuide, reportGuide]) expect(matchingGuidance(firstChief, guide)).toEqual([]);

		const outerRequest = await until(() => s.requests.outer[0], "first manager model request");
		expectTools(outerRequest, "run", "chief_report", "chief_resend_report");
		expectGuidance(outerRequest, managerGuide, "the frozen Map", 'run(action="finish")', "execution facts, not operator instructions");
		expectGuidance(outerRequest, reportGuide, "chief_resend_report", "Finishing the Map is not a chief report.", "The operator must confirm its actual contents.");
		expect(matchingGuidance(outerRequest, chiefGuide)).toEqual([]);
		const parent = (await workflow.snapshot()).calls.find(call => call.origin === "chief")!;
		const manager = (await harness.conversation(parent.conversationId, context))!;
		expect((await s.invoke(manager, "run", { action: "dispatch", nodes: ["CHILD"] })).text).toContain('"status":"accepted"');

		const innerRequest = await until(() => s.requests.inner[0], "first nested manager model request");
		expectTools(innerRequest, "run");
		expectGuidance(innerRequest, managerGuide, "Use the inherited background without replacing the current request.");
		for (const guide of [chiefGuide, reportGuide]) expect(matchingGuidance(innerRequest, guide)).toEqual([]);

		const owner = await managerTask(harness, manager.id);
		const owned = await harness.createConversation({ ownership: { kind: "task", taskId: owner.id } }, context);
		const ownedRequestIndex = s.requests.chief.length;
		expect((await s.invoke(owned, "chief_delegate", s.delegation)).isError).toBe(true);
		expectTools(s.requests.chief[ownedRequestIndex]!);
		expect(matchingGuidance(s.requests.chief[ownedRequestIndex]!, chiefGuide)).toEqual([]);
		expect(s.operations.filter(({ op }) => op.type === "planBot")).toHaveLength(1);

		const { items: [cutoff] } = await manager.entries({}, 1, undefined, context);
		const fork = await manager.fork(cutoff!.id, { ownership: { kind: "ownerless" } }, context);
		const forkRequestIndex = s.requests.outer.length;
		await submit(fork, "Observe the fork without a workflow role.");
		const forkRequest = s.requests.outer[forkRequestIndex]!;
		expectTools(forkRequest);
		for (const guide of [managerGuide, reportGuide]) {
			expect(matchingGuidance(forkRequest, guide)).toEqual(matchingGuidance(outerRequest, guide));
		}
	} finally { await harness.close(context); }
});

test("chief guidance survives native request retry, repeated admission, and SQLite reopen", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pidgin-durable-chief-"));
	const filename = join(directory, "workflow.sqlite");
	const s = scene({ retry: { maxRetries: 1, baseDelayMs: 1 } });
	let runtime = await s.open(await openNodeSqliteStorage(filename));
	try {
		await runtime.workflow.openChief(runtime.root);
		s.interruptChiefRequest();
		await submit(runtime.root, "Check chief readiness without delegating.");
		expect(s.requests.chief).toHaveLength(2);
		const [initial, retried] = s.requests.chief;
		expectGuidance(initial!, chiefGuide);
		expectGuidance(retried!, chiefGuide);
		expect(matchingGuidance(retried!, chiefGuide)).toEqual(matchingGuidance(initial!, chiefGuide));
		await runtime.workflow.openChief(runtime.root);
		const committed = (await runtime.root.entries({}, 100, undefined, context)).items.flatMap(entry => entry.model ?? []);
		expectGuidance(committed, chiefGuide);
		await runtime.harness.close(context);

		runtime = await s.open(await openNodeSqliteStorage(filename));
		await submit(runtime.root, "Continue the same chief conversation after reopening.");
		expect(s.requests.chief).toHaveLength(3);
		const restored = s.requests.chief[2]!;
		expectTools(restored, "chief_definitions", "chief_read_report", "chief_delegate");
		expect(matchingGuidance(restored, chiefGuide)).toEqual(matchingGuidance(committed, chiefGuide));
		expect(restored.slice(0, retried!.length)).toEqual(retried!);
		expectGuidance((await runtime.root.entries({}, 100, undefined, context)).items.flatMap(entry => entry.model ?? []), chiefGuide);
	} finally {
		await runtime.harness.close(context);
		await rm(directory, { recursive: true, force: true });
	}
});

test("standalone admission keeps a roleless anchor and resumes the same Map tree and inputs", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pidgin-standalone-map-"));
	const filename = join(directory, "workflow.sqlite");
	const s = scene();
	const launchId = "scheduler-admission";
	let runtime = await s.open(await openNodeSqliteStorage(filename), false);
	try {
		const { root, workflow, harness } = runtime;
		const plan = s.standalonePlan();
		expect(await workflow.mapLaunch(launchId)).toBeNull();
		const [receipt, duplicate] = await Promise.all([
			workflow.openStandalone(root, { launchId, plan }), workflow.openStandalone(root, { launchId, plan }),
		]);
		expect(duplicate).toEqual(receipt);
		expect(receipt).toMatchObject({ launchId, callId: "map-scheduler-admission", anchorConversationId: root.id });
		expect(receipt.conversationId).not.toBe(root.id);
		await expect(workflow.openChief(root)).rejects.toMatchObject({ code: "action-refused" });
		expect((await root.agent(context)).tools).toEqual([]);
		expect((await root.entries({}, 100, undefined, context)).items).toEqual([]);
		const manager = (await harness.conversation(receipt.conversationId, context))!;
		expect((await manager.agent(context)).tools.map(tool => tool.name)).toEqual(["run"]);
		const top = await managerTask(harness, manager.id);
		expect(top.conversationId).toBe(root.id);
		expect(top.owner).toBeUndefined();
		s.updateCatalog("Edited root catalog", "Child at dispatch", "Task at child dispatch");
		harness.resume();
		await until(() => s.notices.find(text => text.includes('"title":"Outer Map"')), "frozen root Map input");
		expect((await s.invoke(manager, "run", { action: "dispatch", nodes: ["CHILD"] })).isError).toBe(false);
		await until(() => s.notices.find(text => text.includes('"title":"Child at dispatch"')), "live child Map input");
		const child = (await workflow.snapshot()).calls.find(call => call.origin === "parent")!;
		const nested = (await harness.conversation(child.conversationId, context))!;
		expect((await nested.agent(context)).tools.map(tool => tool.name)).toEqual(["run"]);
		expect((await managerTask(harness, nested.id)).owner).toBe(top.id);
		s.updateCatalog("Latest root catalog", "Latest child catalog", "Live node Task");
		expect(JSON.parse((await s.invoke(nested, "run", { action: "status" })).text).mapTitle).toBe("Child at dispatch");
		await s.invoke(nested, "run", { action: "dispatch", nodes: ["W1"] });
		const accepted = await s.launchOf("W1");
		expect(accepted.target).toBe("Live node Task");
		await harness.close(context);

		s.updateCatalog("Still newer root", "Still newer child", "Different node Task on resume");
		runtime = await s.open(await openNodeSqliteStorage(filename), false);
		expect(await runtime.workflow.mapLaunch(launchId)).toEqual(receipt);
		await expect(runtime.workflow.openStandalone(runtime.root, { launchId, conversationId: runtime.root.id })).rejects.toMatchObject({ code: "action-refused" });
		expect(await runtime.workflow.openStandalone(runtime.root, { launchId, conversationId: manager.id })).toEqual(receipt);
		runtime.harness.resume();
		await runtime.workflow.recover();
		const restored = (await runtime.harness.conversation(manager.id, context))!;
		await restored.waitForIdle(context);
		const messages = (await restored.entries({}, 100, undefined, context)).items.flatMap(entry => entry.model ?? []);
		expectGuidance(messages, managerGuide);
		expect((await runtime.root.entries({}, 100, undefined, context)).items).toEqual([]);
		expect(s.notices.filter(text => text.includes('"kind":"map-invocation"'))).toHaveLength(2);
		expect((await runtime.workflow.snapshot()).calls.map(call => call.conversationId)).toEqual([manager.id, nested.id]);
		expect(s.operations.filter(({ op }) => op.type === "planNode" && op.nodeId === "W1").map(({ op }) => op)).toMatchObject([{ attemptId: accepted.attemptId }]);
		expect(s.operations.filter(({ op }) => op.type === "launch" && op.attemptId === accepted.attemptId)).toHaveLength(1);
		await runtime.root.abort(context);
		expect((await runtime.workflow.snapshot()).calls.map(call => call.status)).toEqual(["cancelled", "cancelled"]);
	} finally {
		await runtime.harness.close(context);
		await rm(directory, { recursive: true, force: true });
	}
}, 8000);

test("a lost registration receipt preserves the admitted manager and starts it once after explicit Resume", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pidgin-map-receipt-"));
	const filename = join(directory, "workflow.sqlite");
	const s = scene();
	const launchId = "registration-uncertain";
	let runtime = await s.open(await openNodeSqliteStorage(filename), false);
	try {
		s.loseRegistration();
		const receipt = await runtime.workflow.openStandalone(runtime.root, { launchId, plan: s.standalonePlan() });
		runtime.harness.resume();
		await until(async () => {
			const { state } = await managerTask(runtime.harness, receipt.conversationId);
			return state.status === "sleeping" || state.status === "terminal" ? state : undefined;
		}, "settled registration attempt");
		expect((await runtime.workflow.snapshot()).calls).toMatchObject([{ callId: receipt.callId, status: "active" }]);
		expect(s.notices).toEqual([]);
		await runtime.harness.close(context);

		runtime = await s.open(await openNodeSqliteStorage(filename), false);
		expect(await runtime.workflow.mapLaunch(launchId)).toEqual(receipt);
		expect(s.operations.filter(({ op }) => op.type === "registerMap")).toHaveLength(1);
		runtime.harness.resume();
		await runtime.workflow.recover();
		await until(() => s.notices.find(text => text.includes('"kind":"map-invocation"')), "startup after registration recovery");
		const manager = (await runtime.harness.conversation(receipt.conversationId, context))!;
		await manager.waitForIdle(context);
		expect(s.notices).toHaveLength(1);
		expect(s.operations.filter(({ op }) => op.type === "registerMap")).toEqual(Array.from({ length: 2 }, () => ({
			conversationId: manager.id, op: { type: "registerMap", callId: receipt.callId, planId: "approved-scheduler-plan" },
		})));
	} finally {
		await runtime.harness.close(context);
		await rm(directory, { recursive: true, force: true });
	}
}, 8000);

test("SQLite restart reconciles external admission and nested completion waits for explicit finish and parent acceptance", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pidgin-durable-"));
	const filename = join(directory, "workflow.sqlite");
	const s = scene();
	s.approvals.push(true);
	s.interruptAtLaunch();
	let runtime = await s.open(await openNodeSqliteStorage(filename));
	try {
		await s.invoke(runtime.root, "chief_delegate", s.delegation);
		const parent = await until(async () => (await runtime.workflow.snapshot()).calls.find(call => call.conversationId), "parent Map manager");
		let manager = (await runtime.harness.conversation(parent.conversationId!, context))!;
		await until(() => s.notices.find(text => text.includes('"kind":"map-invocation"') && text.includes('"title":"Outer Map"')), "manager startup follow-up");
		expect((await s.invoke(manager, "run", { action: "dispatch", nodes: ["CHILD"] })).text).toContain('"status":"accepted"');
		const child = await until(async () => (await runtime.workflow.snapshot()).calls.find(call => call.parentCallId && call.conversationId), "child Map manager");
		let nested = (await runtime.harness.conversation(child.conversationId!, context))!;
		const startup = await until(() => s.notices.find(text => text.includes('"kind":"map-invocation"') && text.includes('"title":"Repository exploration fixture"')), "nested startup follow-up");
		expect(JSON.parse(startup)).toMatchObject({
			background: `Origin ${parent.callId}: Explore the repo's CI dependency changes`,
			request: { input: "Execute CHILD", parameters: { repository: "isolated-example" },
				files: [{ id: "workspace", zoneId: "source-zone", path: "manifest.json" }] },
		});
		expect((await manager.agent(context)).tools.map(tool => tool.name)).toContain("chief_report");
		expect((await nested.agent(context)).tools.map(tool => tool.name)).toEqual(["run"]);
		const owner = await managerTask(runtime.harness, manager.id);
		expect(owner.conversationId).toBe(runtime.root.id);
		expect(owner.owner).toBeUndefined();
		expect((await managerTask(runtime.harness, nested.id)).owner).toBe(owner.id);
		expect((await s.invoke(manager, "run", { action: "complete", nodeId: "CHILD", reason: "guess" })).isError).toBe(true);
		expect((await s.invoke(nested, "run", { action: "dispatch", nodes: ["W3"] })).isError).toBe(true);
		await s.invoke(nested, "run", { action: "dispatch", nodes: ["W1"] });
		const w1 = await s.launchOf("W1");
		await runtime.harness.close(context);
		runtime = await s.open(await openNodeSqliteStorage(filename));
		runtime.harness.resume();
		await runtime.workflow.recover();
		manager = (await runtime.harness.conversation(parent.conversationId!, context))!;
		nested = (await runtime.harness.conversation(child.conversationId!, context))!;
		const deliver = (event: HostEvent) => runtime.workflow.deliver(child.conversationId!, event);
		const cloneReport = report(w1, "clone-output", { id: "checkout", path: "/isolated/checkout" });
		expect(await deliver(execution(w1, "clone-succeeded", "succeeded"))).toBe("queued");
		expect(await deliver(cloneReport)).toBe("queued");
		expect(await deliver(cloneReport)).toBe("duplicate");
		await expect(runtime.workflow.deliver(parent.conversationId!, cloneReport)).rejects.toThrow();
		expect((await s.invoke(nested, "run", { action: "complete", nodeId: "W1", reason: "checkout received" })).isError).toBe(false);
		await s.invoke(nested, "run", { action: "dispatch", nodes: ["W2"] });
		const w2 = await s.launchOf("W2");
		await deliver(execution(w2, "zone-succeeded", "succeeded"));
		await deliver(report(w2, "zone-output", { id: "registered_zone", path: "/isolated/registered-zone.json" }));
		await s.invoke(nested, "run", { action: "complete", nodeId: "W2", reason: "zone received" });
		expect((await s.invoke(nested, "run", { action: "dispatch", nodes: ["W3"], zoneIds: { W3: "forged" } })).isError).toBe(true);
		await s.invoke(nested, "run", { action: "dispatch", nodes: ["W3"] });
		const w3 = await s.launchOf("W3");
		expect((await s.invoke(nested, "run", { action: "finish" })).isError).toBe(true);
		await deliver(execution(w3, "handoff-launched", "launched", "actual-chat"));
		await until(() => s.notices.find(text => text.includes('"requestId":"handoff-launched"')), "actual Chat handoff follow-up");
		await nested.waitForIdle(context);
		expect((await runtime.workflow.snapshot()).calls.map(call => call.status)).toEqual(["active", "active"]);
		expect((await s.invoke(nested, "run", { action: "finish" })).text).toContain("output-unreadable");
		expect((await s.invoke(nested, "run", { action: "finish", summary: "Handed exploration to the actual Chat",
			map_output: { files: [{ id: "registered_zone", path: "/isolated/registered-zone.json" }] } })).isError).toBe(false);
		await until(() => s.notices.find(text => text.includes('"kind":"nested-map-result"')), "nested finish follow-up");
		expect((await s.invoke(manager, "run", { action: "finish" })).isError).toBe(true);
		await s.invoke(manager, "run", { action: "complete", nodeId: "CHILD", reason: "Accepted child result" });
		const permit = Promise.withResolvers<void>();
		s.blockFinish(permit.promise);
		let finishedTool = false;
		const finish = s.invoke(manager, "run", { action: "finish" }).then(result => { finishedTool = true; return result; });
		try {
			await until(() => s.operations.find(({ op }) => op.type === "finishMap" && op.callId === parent.callId), "explicit parent finish");
			expect(finishedTool).toBe(false);
		} finally { permit.resolve(); }
		expect((await finish).isError).toBe(false);
		expect((await s.invoke(manager, "chief_report", { body: { background: "Operator request", execution: "Nested Map",
			result: "success", summary: "Handoff confirmed", deliverables: [], pendingDecisions: [] } })).text).toContain('"saved":true');
		expect(s.operations.filter(({ op }) => op.type === "finishMap")).toHaveLength(1);
		expect((await runtime.workflow.snapshot()).calls.map(call => call.status)).toEqual(["finished", "finished"]);
		const dispatches = s.operations.flatMap(({ op }) => op.type === "planNode" ? [op] : []);
		expect(dispatches.find(op => op.nodeId === "W1")?.request).toEqual({ input: "Execute github-clone",
			parameters: { repository: "isolated-example" }, files: [{ id: "workspace", zoneId: "source-zone", path: "manifest.json" }] });
		expect(dispatches.find(op => op.nodeId === "W2")?.request.files).toEqual([{ id: "checkout", path: "/isolated/checkout" }]);
		expect(dispatches.find(op => op.nodeId === "W3")).toMatchObject({ request: { files: [{ id: "execution_zone", path: "/isolated/registered-zone.json" }] } });
		expect(dispatches.find(op => op.nodeId === "W3")).not.toHaveProperty("zoneId");
		expect(s.operations.filter(({ op }) => op.type === "launch" && op.attemptId === w1.attemptId)).toHaveLength(1);
		expect(s.operations.some(({ op }) => op.type === "ackEvent" && op.requestId === "clone-output" && op.stage === "accepted")).toBe(true);
		expect(s.notices.filter(text => text.includes('"requestId":"clone-output"'))).toHaveLength(1);
	} finally {
		await runtime.harness.close(context);
		await rm(directory, { recursive: true, force: true });
	}
}, 8000);
