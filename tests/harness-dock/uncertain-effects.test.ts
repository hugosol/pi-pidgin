import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { effectsTransport } from "../workflow-chat/support/effects-transport";
import { launchMap } from "../workflow-chat/support/map-launch";
import { workflowBackend } from "../workflow-chat/support/backend";
import { nodeDock, toolText } from "../workflow-chat/support/node-dock";

test("P22 P23 P24 saved report remains queryable after disconnect and explicit new report remains usable", async () => {
	const backend = await workflowBackend();
	const cleanup: (() => Promise<void>)[] = [() => backend.close()];
	try {
		const transport = await effectsTransport();
		transport.connect(backend.endpoint);
		cleanup.unshift(() => transport.close());
		const body = "P22 first material: E:/evidence/accepted.txt; read-only, not production";
		const node = await nodeDock(transport.endpoint, { body, can_complete: false });
		cleanup.unshift(() => node.close());
		const state = await node.session.request({ type: "get_state" });
		if (!state.data || typeof state.data !== "object" || !("sessionId" in state.data) || typeof state.data.sessionId !== "string") throw new Error("No native node identity");
		const nativeId = state.data.sessionId;
		const managerId = "effects-fixture-manager";
		await backend.post("/api/zones", { id: "test/manager", path: backend.root.path });
		await backend.post("/api/zones", { id: "test/node", path: node.root.workDir });
		const tasks: Record<string, string> = {};
		for (const role of ["manager", "node"]) {
			const result = await backend.post("/api/tasks", { name: `effects-${role}`, taskType: role === "node" ? "normal" : "manager", agent: "omp", chatName: "{chat.no}", model: "default", prompt: `FIXED-${role}` });
			tasks[role] = result.tasks.find((task: { name: string }) => task.name === `effects-${role}`).id;
		}
		writeFileSync(join(backend.root.path, "bots/worker.json"), JSON.stringify({ id: "worker", name: "worker", when: "", description: "", input_rule: "", output_rule: "", task_id: tasks.node }));
		writeFileSync(join(backend.root.path, "maps/effects.json"), JSON.stringify({ title: "Report effects", description: "Independent report recovery", nodes: { A: { title: "A", bot_id: "worker", input: "alpha", zone: "test/node", blocked_by: [] } } }));
		backend.behavior(managerId, backend.root.path);
		const started = await launchMap(backend.endpoint, "effects.json", { managerTaskId: tasks.manager, zone: "test/manager", userInput: "Observe one saved report after disconnect" });
		const detail = () => fetch(`${backend.endpoint}/api/workflow/runs/${started.id}`).then(response => response.json());
		await backend.agentPost("/api/workflow/manager/prepare_inputs", managerId, { fileInputs: [], confirmed: true, reason: "已审阅本场景文本输入，无文件要求" });
		backend.behavior(nativeId, node.root.workDir);
		expect((await backend.agentPost("/api/workflow/manager/dispatch", managerId, { nodes: ["A"] })).results[0].status).toBe("running");
		backend.behavior(nativeId, node.root.workDir, true);
		const gate = transport.hold("/api/workflow/node/report");
		const pending = node.session.prompt("提交一次本次报告，等待工具完成，不自主重报。");
		const accepted = await gate.accepted.promise;
		expect(accepted.status).toBe(200);
		expect(accepted.body).toMatchObject({ saved: true, report: { body, from: { chatId: backend.chatId(nativeId) } }, notification: { status: "failed" }, diagnostic: { status: "written" } });
		const callsPath = join(backend.root.path, "calls.jsonl");
		const external = readFileSync(callsPath, "utf8");
		expect((await node.session.request({ type: "abort" })).success).toBe(true);
		await pending;
		await gate.closed.promise;
		const frames = node.session.frames().filter(frame => frame.type === "tool_execution_end");
		const end = frames[frames.length - 1];
		expect(end?.result).toMatchObject({ details: { body: { error: { kind: "cancelled" }, guidance: expect.stringContaining("无法确认报告是否已保存") } } });
		// The installed host's clock owns retries; fake timers cannot drive this quiet window.
		await Bun.sleep(250);
		expect(transport.calls.map(call => call.path)).toEqual(["/api/workflow/node/report"]);
		expect(readFileSync(callsPath, "utf8")).toBe(external);
		gate.release.resolve();
		const saved = await detail();
		expect(saved.reports).toHaveLength(1);
		expect(saved.reports[0]).toMatchObject({ body, from: { chatId: backend.chatId(nativeId) } });
		expect(saved.run.nodes.A.status).toBe("running");
		const secondBody = "P24 distinct explicit follow-up material, not an automatic retry";
		expect((await node.beginReport({ body: secondBody, can_complete: true })).status).toBe("completed");
		const second = JSON.parse(toolText(node));
		expect(second).toMatchObject({ saved: true, report: { body: secondBody, from: { chatId: backend.chatId(nativeId) } }, notification: { status: "failed" }, diagnostic: { status: "written" } });
		const afterExplicit = readFileSync(callsPath, "utf8");
		await Bun.sleep(250);
		expect(transport.calls.map(call => call.path)).toEqual(["/api/workflow/node/report", "/api/workflow/node/report"]);
		expect(readFileSync(callsPath, "utf8")).toBe(afterExplicit);
		expect((await detail()).reports).toHaveLength(2);
	} finally { for (const close of cleanup) await close(); }
}, 300_000);
