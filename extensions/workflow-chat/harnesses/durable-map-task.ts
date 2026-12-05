import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, NextTaskState, SessionDocFamilyToken, SessionDocToken, Task, TaskId, TaskRuntime, Tx } from "@earendil-works/pi-durable";
import { isDeepStrictEqual } from "node:util";
import type { DurableSDK } from "../../../adapters/pi-durable";
import { assertInputs, fault, mergeExecution, refusal, type Directory, type IncomingReceipt, type Invocation, type InvocationOrigin, type Notice, type Parent } from "../durable/state";
import type { AgentConfig, Host, MapOrigin, MapPlan, MapResult, WorkflowConversationId } from "../durable/wire";

type WorkflowDocuments = {
	directory: SessionDocToken<Directory>;
	map: SessionDocFamilyToken<{ value?: Invocation }, null>;
	receipt: SessionDocFamilyToken<{ value?: IncomingReceipt }, null>;
};

export function workflowDocuments(sdk: DurableSDK): WorkflowDocuments {
	return {
		directory: sdk.defineDoc<Directory>({ kind: "workflow.directory", scope: "session", version: 2,
			initial: () => ({ roles: {}, calls: [], launches: {} }), checkpointWhen: () => true }),
		map: sdk.defineDocFamily<{ value?: Invocation }, null>({ kind: "workflow.map", scope: "session", family: true, version: 2,
			initial: () => ({}), checkpointWhen: (_state, _ops, info) => info.deltasSinceBase >= 32 }),
		receipt: sdk.defineDocFamily<{ value?: IncomingReceipt }, null>({ kind: "workflow.receipt", scope: "session", family: true, version: 1,
			initial: () => ({}), checkpointWhen: () => true }),
	};
}

type Input = { callId: string };
type Checkpoint = { phase: "register" } | { phase: "drive"; turn: number };
type MapTask = Task<Input, Checkpoint, MapResult, object>;
type Runtime = TaskRuntime<Input, Checkpoint, MapResult, object>;
type Next = NextTaskState<Checkpoint, MapResult>;
type Admission = { plan: MapPlan } & (
	| { origin: Extract<InvocationOrigin, { launchId: string }>; owner: ConversationId }
	| { origin: Extract<InvocationOrigin, { parent: Parent }>; owner: Invocation }
);

export function mapEngine(sdk: DurableSDK, docs: WorkflowDocuments, host: Host, adapter: {
	configureManager: (tx: Tx, conversationId: ConversationId, config: AgentConfig, origin: MapOrigin) => Promise<void>;
	read: (callId: string, context: Context) => Promise<Invocation>;
	publish: (conversationId: WorkflowConversationId, notice: Notice, context: Context) => Promise<void>;
	reconcile: (conversationId: WorkflowConversationId, callId: string, signal?: AbortSignal) => Promise<void>;
	recordFinish: (conversationId: WorkflowConversationId, callId: string, result: MapResult) => Promise<void>;
}) {
	const signal = sdk.defineSignal({ name: "workflow.map.change", version: 1, schema: { type: "boolean" } as const });
	const next = (turn: number): Next => ({ status: "running", checkpoint: { phase: "drive", turn: turn + 1 } });

	async function edit(tx: Tx, callId: string) {
		return (await tx.doc(docs.map, callId, null)).value ?? refusal("Unknown Map invocation.");
	}

	async function wake(tx: Tx, state: Pick<Invocation, "taskId" | "version">) {
		const result = await tx.signal(state.taskId as TaskId, signal, String(++state.version), true);
		return result === "delivered" || result === "duplicate";
	}

	async function create(tx: Tx, { origin, plan, owner }: Admission) {
		if (origin.kind !== plan.origin) return refusal("The Map plan is not authorized for this origin.");
		const callId = `map-${origin.kind === "parent" ? origin.parent.attemptId : origin.launchId}`;
		const document = await tx.doc(docs.map, callId, null);
		const existing = document.value;
		if (existing) {
			if (existing.plan.planId !== plan.planId || !isDeepStrictEqual(existing.origin, origin)) return refusal("This Map identity is already in use.");
			return { callId, conversationId: existing.conversationId as ConversationId };
		}
		assertInputs(plan);
		const directory = await tx.doc(docs.directory);
		const taskId = await tx.createTask(task, { callId }, typeof owner === "number"
			? { ownership: { kind: "conversation" }, conversationId: owner }
			: { ownership: { kind: "task", taskId: owner.taskId as TaskId<MapResult> } });
		const { id: conversationId } = await tx.createConversation({ ownership: { kind: "task", taskId } });
		await adapter.configureManager(tx, conversationId, plan.manager, origin.kind);
		document.value = {
			callId, taskId, origin, plan, conversationId, registered: false, version: 0, lifecycle: { status: "active" },
			nodes: Object.fromEntries(Object.keys(plan.map.nodes).map(id => [id, {}])), notices: [],
		};
		directory.calls.push(callId);
		directory.roles[String(conversationId)] = { kind: "manager", callId, origin: origin.kind };
		if (origin.kind !== "parent" && typeof owner === "number") {
			directory.launches[origin.launchId] = { launchId: origin.launchId, callId, conversationId, anchorConversationId: owner };
		}
		return { callId, conversationId };
	}

	async function informParent(tx: Tx, parent: Parent, childCallId: string, result: MapResult | undefined) {
		const state = await edit(tx, parent.callId);
		const attempt = state.nodes[parent.nodeId]?.attempt;
		if (state.lifecycle.status !== "active" || attempt?.kind !== "nested" || attempt.childCallId !== childCallId
			|| attempt.attemptId !== parent.attemptId || !await wake(tx, state)) return;
		if (result) attempt.result = result;
		else attempt.cancelled = true;
		state.notices.push({ requestId: `workflow:child:${childCallId}`, text: JSON.stringify({
			kind: "nested-map-result", nodeId: parent.nodeId, childCallId, status: result ? "finished" : "cancelled", ...(result && { result }),
		}) });
	}

	async function stop(state: Invocation, reason: string, runtime: Runtime, context: Context) {
		const { origin, callId } = state;
		await runtime.commit(async tx => {
			const latest = await edit(tx, callId);
			if (latest.lifecycle.status === "finished") {
				const result = latest.lifecycle.result;
				if (origin.kind === "parent") await informParent(tx, origin.parent, callId, result);
				return { status: "terminal", outcome: { status: "completed", result } };
			}
			if (latest.lifecycle.status === "active") {
				latest.lifecycle = { status: "cancelled", reason };
				if (origin.kind === "parent") await informParent(tx, origin.parent, callId, undefined);
			}
			return { status: "terminal", outcome: { status: "aborted", reason } };
		}, context);
	}

	async function step(state: Invocation, runtime: Runtime, context: Context, turn: number) {
		const { conversationId, origin, callId } = state;
		if (state.lifecycle.status === "finished") {
			const { result } = state.lifecycle;
			if (origin.kind !== "parent") await adapter.recordFinish(conversationId, callId, result);
			await runtime.commit(async tx => {
				if (origin.kind === "parent") await informParent(tx, origin.parent, callId, result);
				return { status: "terminal", outcome: { status: "completed", result } };
			}, context);
			return;
		}
		if (state.lifecycle.status === "cancelled") return stop(state, state.lifecycle.reason, runtime, context);

		const notice = state.notices[0];
		if (notice) {
			await adapter.publish(conversationId, notice, context);
			await runtime.commit(async tx => {
				(await edit(tx, state.callId)).notices.shift();
				return next(turn);
			}, context);
			return;
		}

		const work = Object.entries(state.nodes).find(([, node]) => !node.decision && (node.attempt?.kind === "planning"
			|| (node.attempt?.kind === "external" && !node.attempt.receipt)));
		if (!work) {
			await runtime.commit(async tx => {
				const latest = await edit(tx, state.callId);
				return latest.version === state.version
					? { status: "sleeping", checkpoint: { phase: "drive", turn: turn + 1 }, signals: [signal.key(String(latest.version + 1))] }
					: next(turn);
			}, context);
			return;
		}
		const [nodeId, node] = work;
		const attempt = node.attempt!;
		try {
			if (attempt.kind === "planning") {
				const { attemptId } = attempt;
				const plan = await host(conversationId, { type: "planNode", callId, nodeId, attemptId,
					request: attempt.request, ...(attempt.zoneId && { zoneId: attempt.zoneId }) }, runtime.signal);
				await runtime.commit(async tx => {
					const latest = await edit(tx, callId);
					const target = latest.nodes[nodeId];
					if (latest.lifecycle.status !== "active" || target.decision) return next(turn);
					if (plan.kind === "map") {
						const child = await create(tx, { origin: { kind: "parent", parent: { callId, nodeId, attemptId } }, plan, owner: state });
						target.attempt = { kind: "nested", attemptId, childCallId: child.callId };
					} else {
						target.attempt = { kind: "external", attemptId, planId: plan.planId, execution: plan.kind };
					}
					return next(turn);
				}, context);
			} else if (attempt.kind === "external") {
				if (attempt.fenced) {
					await adapter.reconcile(conversationId, state.callId, runtime.signal);
					const known = (await adapter.read(state.callId, context)).nodes[nodeId].attempt;
					if (known?.kind === "external" && known.receipt) {
						await runtime.commit(() => next(turn), context);
						return;
					}
				} else {
					await runtime.commit(async tx => {
						const planned = (await edit(tx, state.callId)).nodes[nodeId].attempt;
						if (planned?.kind === "external") planned.fenced = true;
					}, context);
				}
				const receipt = await host(conversationId, { type: "launch", planId: attempt.planId, attemptId: attempt.attemptId }, runtime.signal);
				if (receipt.attemptId !== attempt.attemptId) refusal("The host returned a receipt for another attempt.");
				await runtime.commit(async tx => {
					const target = (await edit(tx, state.callId)).nodes[nodeId].attempt;
					if (target?.kind === "external") target.receipt = mergeExecution(target.receipt, receipt);
					return next(turn);
				}, context);
			}
		} catch (error) {
			if (runtime.signal.aborted) throw error;
			runtime.report(error);
			const detail = fault(error, "The host did not return a verifiable result.");
			await runtime.commit(async tx => {
				const latest = await edit(tx, state.callId);
				const target = latest.nodes[nodeId];
				if (attempt.kind === "planning") {
					target.attempt = { kind: "rejected", attemptId: attempt.attemptId, reason: detail.message };
				} else if (target.attempt?.kind === "external" && !target.attempt.receipt) {
					target.attempt.receipt = { attemptId: attempt.attemptId, status: "unknown", failure: detail };
				}
				latest.notices.push({ requestId: `workflow:error:${attempt.attemptId}`, text: JSON.stringify({ kind: "dispatch-error", nodeId, ...detail }) });
				return next(turn);
			}, context);
		}
	}

	const task: MapTask = sdk.defineTask<Input, Checkpoint, MapResult>({
		name: "workflow.MapInvocation", version: 2,
		initial: () => ({ phase: "register" }),
		phases: {
			register: async ({ input }, runtime, context) => {
				const state = await adapter.read(input.callId, context);
				try {
					const plan = await host(state.conversationId, { type: "registerMap", callId: state.callId, planId: state.plan.planId }, runtime.signal);
					if (plan.planId !== state.plan.planId || plan.kind !== "map" || plan.origin !== state.origin.kind) {
						refusal("The registered Map does not match the frozen plan.");
					}
				} catch (error) {
					if (runtime.signal.aborted) throw error;
					const detail = fault(error, "Map registration receipt was not received.");
					if (detail.code === "action-refused" || detail.code === "durable-operation-invalid" || detail.code === "durable-operation-forbidden") {
						return stop(state, detail.message, runtime, context);
					}
					return runtime.commit(async tx => {
						const latest = await edit(tx, input.callId);
						return { status: "sleeping", checkpoint: { phase: "register" }, signals: [signal.key(String(latest.version + 1))] };
					}, context);
				}
				await runtime.commit(async tx => {
					const latest = await edit(tx, input.callId);
					latest.registered = true;
					latest.notices.push({ requestId: `workflow:start:${input.callId}`, text: JSON.stringify({
						kind: "map-invocation", map: state.plan.map, request: state.plan.request, outputRule: state.plan.outputRule,
						...(state.plan.background !== undefined && { background: state.plan.background }),
					}) });
					return next(0);
				}, context);
			},
			drive: async ({ input, state }, runtime, context) => step(await adapter.read(input.callId, context), runtime, context, state.checkpoint.turn),
		},
		abort: async ({ input }, runtime, context) => stop(await adapter.read(input.callId, context), "Map invocation cancelled.", runtime, context),
	});
	return { task, create, edit, wake };
}
