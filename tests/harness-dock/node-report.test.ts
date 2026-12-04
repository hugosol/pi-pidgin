import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { launchMap } from "../workflow-chat/support/map-launch";
import { workflowBackend } from "../workflow-chat/support/backend";
import { nodeDock, toolText } from "../workflow-chat/support/node-dock";

// S1/P15/P16: actual node entry, public Session, real HTTP and actual backend routes/storage.
// The external Herdr process is explicitly controlled: it exposes this already-running OMP's
// native identity for backend association. This proves real backend integration, not real Herdr
// launching OMP or a real model choosing when/how to report (the fan-in acceptance owns that).
test("P15/P16 actual node report is backend-attributed, saved and retrievable despite real notification refusal, without completing node", async () => {
	const backend = await workflowBackend();
	const body = "独立正文：E:/acceptance/material-node-37.txt；UTF-8，只读样本，不适用于生产。";
	const dock = await nodeDock(backend.endpoint, { body, can_complete: true, outputs: [{ id: "sample", path: "E:/acceptance/material-node-37.txt" }] });
	try {
		const state = await dock.session.request({ type: "get_state" });
		if (!state.data || typeof state.data !== "object" || !("sessionId" in state.data) || typeof state.data.sessionId !== "string") throw new Error("No native Session identity");
		const nativeId = state.data.sessionId;
		await backend.post("/api/zones", { id: "test/manager", path: backend.root.path });
		await backend.post("/api/zones", { id: "test/node", path: dock.root.workDir });
		const tasks: Record<string, string> = {};
		for (const role of ["manager", "node"]) {
			const result = await backend.post("/api/tasks", { name: `dock-${role}`, taskType: role === "node" ? "normal" : "manager", agent: "omp", chatName: "{chat.no}", model: "gpt-6.1-sol", thinking: "high", skill: "teach", prompt: `FIXED-${role}` });
			const task = result.tasks.find((task: { name: string }) => task.name === `dock-${role}`);
			if (!task) throw new Error(`Missing created ${role} Task`);
			tasks[role] = task.id;
		}
		writeFileSync(join(backend.root.path, "bots/worker.json"), JSON.stringify({ id: "worker", name: "worker", when: "not injected", description: "not injected", input_rule: "not injected", output_rule: "not injected", task_id: tasks.node }));
		writeFileSync(join(backend.root.path, "maps/work.json"), JSON.stringify({ title: "Node report interop", description: "not injected", nodes: { A: { title: "A", bot_id: "worker", input: "node input", zone: "test/node", blocked_by: [], output_rule: [{ id: "sample" }] } } }));
		const managerId = "interop-manager-not-an-owner-key";
		backend.behavior(managerId, backend.root.path);
		const started = await launchMap(backend.endpoint, "work.json", { managerTaskId: tasks.manager, zone: "test/manager", userInput: "Independent backend report acceptance" });
		await backend.agentPost("/api/workflow/manager/prepare_inputs", managerId, { fileInputs: [], confirmed: true, reason: "已审阅本场景文本输入，无文件要求" });
		backend.behavior(nativeId, dock.root.workDir);
		const dispatched = await backend.agentPost("/api/workflow/manager/dispatch", managerId, { nodes: ["A"] });
		expect(dispatched.results[0].status).toBe("running");
		const execution = dispatched.snapshot.nodes.A.execution;
		expect(execution.chat.chatId).toBe(backend.chatId(nativeId));
		backend.behavior(nativeId, dock.root.workDir, true);
		expect((await dock.session.prompt("独立提交节点交接正文一次；后续收尾尚未完成。")).status).toBe("completed");
		const result = JSON.parse(toolText(dock));
		expect(result.saved).toBe(true);
		expect(result.notification.status).toBe("failed");
		expect(result.diagnostic.status).toBe("written");
		expect(result.report).toMatchObject({ type: "report", runId: started.id, nodeId: "A", executionId: execution.id, from: execution.chat, to: started.run.manager, body, canComplete: true, outputs: [{ id: "sample", path: "E:/acceptance/material-node-37.txt" }] });
		expect(result.report.id).toBeString();
		expect(result.report.at).toBeNumber();
		const detail = await fetch(`${backend.endpoint}/api/workflow/runs/${started.id}`).then(response => response.json());
		expect(detail.reports).toEqual([result.report]);
		expect(detail.pendingReports).toEqual({ A: result.report.id });
		expect(detail.run.nodes.A.status).toBe("running");
		expect(detail.run.status).toBe("running");
		const stored = readFileSync(join(backend.root.path, "runs", started.id, "messages.jsonl"), "utf8");
		expect(JSON.parse(stored.trim())).toEqual(result.report);
		const callsBefore = readFileSync(join(backend.root.path, "calls.jsonl"), "utf8");
		// Real child/Herdr fixture clocks cannot be controlled by the test's fake timers.
		await Bun.sleep(150);
		expect(readFileSync(join(backend.root.path, "calls.jsonl"), "utf8")).toBe(callsBefore);
		expect(backend.output.join("")).toContain("workflow-report-delivery");
	} finally { await dock.close(); await backend.close(); }
}, 300_000);
