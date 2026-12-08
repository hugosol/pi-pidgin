import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { customMessages } from "./session-log";
import { launchMap } from "../workflow-chat/support/map-launch";
import { workflowBackend } from "../workflow-chat/support/backend";
import { effectsTransport } from "../workflow-chat/support/effects-transport";
import { promptDock } from "../workflow-chat/support/prompt-dock";
import { nativeIdentity, roleCall } from "../workflow-chat/support/role-tools";

test("P1/P2/P6 node tools require Chat admission and preserve native identity", async () => {
	const backend = await workflowBackend();
	const cleanup: (() => Promise<void>)[] = [() => backend.close()];
	try {
		const transport = await effectsTransport();
		transport.connect(backend.endpoint);
		cleanup.unshift(() => transport.close());
		const config = `endpoint: ${transport.endpoint}\nrequestTimeoutMs: 3000\nreportConfirmationTimeoutMs: 20000\napproveConfirmationTimeoutMs: 60000\ncollectTimeoutMs: 6000\n`;
		const node = await promptDock("node", { config, observeIdentity: true });
		cleanup.unshift(() => node.close());
		const nodeId = await nativeIdentity(node);
		const name = "display-node-not-an-id";
		await node.session.request({ type: "set_session_name", name });
		const reading = node.session.stderr().split("\n").filter(line => line.startsWith("[workflow-identity] "))
			.map(line => JSON.parse(line.slice("[workflow-identity] ".length))).reverse().find(fact => fact?.sessionId === nodeId && fact.name === name);
		expect(reading).toMatchObject({ sessionId: nodeId, name, owner: { kind: "owner", key: expect.any(String) } });
		expect(nodeId).not.toBe(name);
		expect(nodeId).not.toBe(node.root.workDir);
		expect(nodeId).not.toBe(reading.owner.key);
		const send = (body: string, can_complete: boolean) => roleCall(node, "report", { body, can_complete });
		expect(await send("not associated yet", false)).toMatchObject({ isError: true, body: { error: { kind: "chat-unavailable" } } });
		expect(transport.calls).toEqual([]);
		const request = node.capture.requests()[0]!.json as { tools: { function: { name: string; parameters: unknown } }[] };
		const owned = request.tools.filter(tool => ["report", "approve"].includes(tool.function.name));
		expect(owned.map(tool => tool.function.name).sort()).toEqual(["approve", "report"]);
		for (const forbidden of ["sessionId", "runId", "executionId", "recipient", "target"]) expect(JSON.stringify(owned)).not.toContain(`"${forbidden}"`);
		expect(customMessages(node.session.sessionLog().entries, "node-chat:tools")).toHaveLength(1);

		const managerId = "fixture-manager-native";
		await backend.post("/api/zones", { id: "test/manager", path: backend.root.path });
		await backend.post("/api/zones", { id: "test/node", path: node.root.workDir });
		const tasks: Record<string, string> = {};
		for (const role of ["manager", "node"]) {
			const result = await backend.post("/api/tasks", { name: `identity-${role}`, taskType: role === "node" ? "normal" : "manager", agent: "omp", chatName: "{chat.no}", model: "default", thinking: "default", skill: null, prompt: `FIXED-${role}` });
			tasks[role] = result.tasks.find((task: { name: string }) => task.name === `identity-${role}`).id;
		}
		writeFileSync(join(backend.root.path, "bots/identity-worker.json"), JSON.stringify({ id: "identity-worker", name: "worker", when: "", description: "", input_rule: "", output_rule: "", task_id: tasks.node }));
		writeFileSync(join(backend.root.path, "maps/identity.json"), JSON.stringify({ title: "Native role identity", description: "independent backend acceptance", nodes: {
			A: { title: "A", bot_id: "identity-worker", input: "alpha", zone: "test/node", blocked_by: [] },
			B: { title: "B", bot_id: "identity-worker", input: "beta", zone: "test/node", blocked_by: [] },
		} }));
		backend.behavior(managerId, backend.root.path);
		const started = await launchMap(backend.endpoint, "identity.json", { managerTaskId: tasks.manager, zone: "test/manager", userInput: "Native identity acceptance" });
		const managerChat = backend.chatId(managerId);
		await backend.agentPost("/api/workflow/manager/prepare_inputs", managerId, { fileInputs: [], confirmed: true, reason: "已审阅本场景文本输入，无文件要求" });
		backend.behavior(nodeId, node.root.workDir);
		const dispatched = await backend.agentPost("/api/workflow/manager/dispatch", managerId, { nodes: ["A"] });
		expect(dispatched.results[0].status).toBe("running");
		backend.behavior(nodeId, node.root.workDir, true);
		const nodeChat = backend.chatId(nodeId);
		expect((await send("E:/acceptance/native-alpha.txt; UTF-8; independent handoff", true)).body).toMatchObject({
			saved: true, report: { runId: started.id, nodeId: "A", from: { chatId: nodeChat }, to: { chatId: managerChat } },
		});
		// Only the test-owned persisted file introduces an impossible duplicate association.
		const runPath = join(backend.root.path, "runs", started.id, "run.json");
		const originalRun = readFileSync(runPath, "utf8");
		const duplicateNode = JSON.parse(originalRun);
		duplicateNode.nodes.B = structuredClone(duplicateNode.nodes.A);
		duplicateNode.nodes.B.execution.id = "independent-ambiguous-execution";
		writeFileSync(runPath, JSON.stringify(duplicateNode));
		expect(await send("ambiguous identity must not be guessed", false)).toMatchObject({ isError: true, details: { httpStatus: 403 }, body: { code: "node-ambiguous", message: "原生身份关联不唯一。" } });
		writeFileSync(runPath, originalRun);
		const inventory = join(backend.root.path, "workspaces.json");
		const workspaces = JSON.parse(readFileSync(inventory, "utf8"));
		workspaces.push({ workspace_id: "w-conflicting-manager", label: basename(node.root.workDir) });
		writeFileSync(inventory, JSON.stringify(workspaces));
		backend.behavior("different-native-manager", node.root.workDir);
		const conflicting = await launchMap(backend.endpoint, "identity.json", { managerTaskId: tasks.manager, zone: "test/node", userInput: "Independent manager control" });
		expect((await send("same cwd must not overwrite Chat attribution", false)).body).toMatchObject({ saved: true, report: { from: { chatId: nodeChat }, to: { chatId: managerChat } } });
		const secondPath = join(backend.root.path, "runs", conflicting.id, "run.json");
		const second = JSON.parse(readFileSync(secondPath, "utf8"));
		expect(second.manager.chatId).not.toBe(nodeChat);
		second.manager.chatId = nodeChat;
		writeFileSync(secondPath, JSON.stringify(second));
		expect(await send("corrupt same-Chat role association", false)).toMatchObject({ isError: true, details: { httpStatus: 403 }, body: { code: "node-role-invalid" } });
		expect(transport.calls).toEqual([
			{ path: "/api/workflow/node/report", body: { chatId: nodeChat, body: "E:/acceptance/native-alpha.txt; UTF-8; independent handoff", canComplete: true } },
			{ path: "/api/workflow/node/report", body: { chatId: nodeChat, body: "ambiguous identity must not be guessed", canComplete: false } },
			{ path: "/api/workflow/node/report", body: { chatId: nodeChat, body: "same cwd must not overwrite Chat attribution", canComplete: false } },
			{ path: "/api/workflow/node/report", body: { chatId: nodeChat, body: "corrupt same-Chat role association", canComplete: false } },
		]);
	} finally { for (const close of cleanup) await close(); }
}, 300_000);
