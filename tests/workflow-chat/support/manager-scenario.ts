import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { launchMap } from "./map-launch";
import { workflowBackend } from "./backend";
import { type ManagerDock, managerDock } from "./manager-dock";
import { collectTransport } from "./collect-transport";

/** Preparatory public backend calls deliberately do not depend on the future dispatch tool. */
export async function managerScenario(budgets: { requestTimeoutMs?: number; collectTimeoutMs?: number } = {}, collectWaitSeconds = 1, selectEndpoint?: (backendEndpoint: string) => string) {
	const backend = await workflowBackend(collectWaitSeconds);
	const transport = await collectTransport(backend.endpoint);
	const calls = transport.calls;
	let dock: ManagerDock | undefined;
	try {
		dock = await managerDock(selectEndpoint ? selectEndpoint(backend.endpoint) : transport.endpoint, budgets);
		const managerId = await dock.nativeId();
		const handoff = { id: "handoff", path: join(backend.root.path, "alpha.txt") };
		writeFileSync(handoff.path, "Independent alpha handoff fixture; UTF-8; test only.");
		await backend.post("/api/zones", { id: "test/manager", path: backend.root.path });
		const tasks: Record<string, string> = {};
		for (const role of ["manager", "node"]) {
			const result = await backend.post("/api/tasks", { name: `state-${role}`, taskType: role === "node" ? "normal" : "manager", agent: "omp", chatName: "{chat.no}", model: "gpt-6.1-sol", thinking: "high", skill: "teach", prompt: `FIXED-${role}` });
			tasks[role] = result.tasks.find((task: { name: string }) => task.name === `state-${role}`).id;
		}
		writeFileSync(join(backend.root.path, "bots/worker.json"), JSON.stringify({ id: "worker", name: "worker", when: "", description: "", input_rule: "", output_rule: "", task_id: tasks.node }));
		writeFileSync(join(backend.root.path, "maps/fan-in.json"), JSON.stringify({ title: "A B into C", description: "independent small graph", nodes: {
			A: { title: "A", bot_id: "worker", input: "alpha", zone: "test/manager", blocked_by: [], output_rule: [{ id: "handoff" }] },
			B: { title: "B", bot_id: "worker", input: "beta", zone: "test/manager", blocked_by: [] },
			C: { title: "C", bot_id: "worker", input: "combine", zone: "test/manager", blocked_by: ["A", "B"] },
		} }));
		backend.behavior(managerId, backend.root.path);
		const started = await launchMap(backend.endpoint, "fan-in.json", { managerTaskId: tasks.manager, zone: "test/manager", userInput: "Independent A B C handoff acceptance" });
		await backend.agentPost("/api/workflow/manager/prepare_inputs", managerId, { fileInputs: [], confirmed: true, reason: "已审阅本场景文本输入，无文件要求" });
		return { backend, dock, transport, calls, managerId, handoff, runId: started.id,
			async dispatch(nodeId: string) {
				backend.behavior(`node-native-${nodeId}`, backend.root.path);
				return backend.agentPost("/api/workflow/manager/dispatch", managerId, { nodes: [nodeId] });
			},
			async approve(sessionId: string, executionId: string) {
				return backend.agentPost("/api/workflow/node/approve", sessionId, { executionId, source: "auto" });
			},
			async report(sessionId: string, body: string, can_complete: boolean, outputs?: { id: string; path: string }[]) {
				backend.behavior(sessionId, backend.root.path, true);
				return backend.agentPost("/api/workflow/node/report", sessionId, { body, canComplete: can_complete, ...(outputs ? { outputs } : {}) });
			},
			async detail() { return fetch(`${backend.endpoint}/api/workflow/runs/${started.id}`).then(response => response.json()); },
			async close() { try { await dock!.close(); } finally { await transport.close(); await backend.close(); } },
		};
	} catch (error) { await dock?.close(); await transport.close(); await backend.close(); throw error; }
}
