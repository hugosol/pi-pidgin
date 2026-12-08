import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { launchMap } from "./support/map-launch";
import { workflowBackend } from "./support/backend";
import { promptDock, providerMessages, roleGuidance } from "./support/prompt-dock";
import { nativeIdentity } from "./support/role-tools";

// Relay the backend's exact input through the installed OMP node entrypoint.
test("P27 node input preserves backend fixed/work sections and adds only separate tool guidance", async () => {
	const backend = await workflowBackend();
	try {
		const node = await promptDock("node");
		try {
			const nodeId = await nativeIdentity(node);
			const managerId = "input-fixture-manager-native";
			await backend.post("/api/zones", { id: "test/manager", path: backend.root.path });
			await backend.post("/api/zones", { id: "test/node", path: node.root.workDir });
			const tasks: Record<string, string> = {};
			for (const role of ["manager", "node"]) {
				const result = await backend.post("/api/tasks", { name: `input-${role}`, taskType: role === "node" ? "normal" : "manager", agent: "omp", chatName: "{chat.no}", model: "default", thinking: "default", skill: null, prompt: `TASK-FIXED-${role}-27\n固定职能原文` });
				tasks[role] = result.tasks.find((task: { name: string }) => task.name === `input-${role}`).id;
			}
			writeFileSync(join(backend.root.path, "bots/input-worker.json"), JSON.stringify({ id: "input-worker", name: "worker", when: "BOT-WHEN-27", description: "BOT-DESCRIPTION-27", input_rule: "BOT-INPUT-RULE-27", output_rule: "BOT-OUTPUT-RULE-27", task_id: tasks.node }));
			writeFileSync(join(backend.root.path, "maps/input-map.json"), JSON.stringify({ title: "MAP-TITLE-27", description: "FULL-MAP-DOCUMENT-27", nodes: { A: { title: "A handoff", bot_id: "input-worker", input: "NODE-CURRENT-WORK-27\n保持工作内容", zone: "test/node", blocked_by: [] } } }));
			backend.behavior(managerId, backend.root.path);
			await launchMap(backend.endpoint, "input-map.json", { managerTaskId: tasks.manager, zone: "test/manager", userInput: "RUN-USER-INPUT-27" });
			await backend.agentPost("/api/workflow/manager/prepare_inputs", managerId, { fileInputs: [], confirmed: true, reason: "已审阅本场景文本输入，无文件要求" });
			backend.behavior(nodeId, node.root.workDir);
			await backend.agentPost("/api/workflow/manager/dispatch", managerId, { nodes: ["A"] });
			const calls = readFileSync(join(backend.root.path, "calls.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
			const submissions = calls.filter(call => call.kind === "agent_prompt");
			expect(submissions).toHaveLength(2);
			const text = submissions[1].text as string;
			expect(text).toContain("TASK-FIXED-node-27");
			expect(text).toContain("NODE-CURRENT-WORK-27");
			expect((await node.session.prompt(text)).status).toBe("completed");
			const request = node.capture.requests()[0]!;
			const messages = providerMessages(request);
			const guide = roleGuidance(request, "node");
			expect(messages.flatMap(message => message.parts).filter(part => part === text)).toHaveLength(1);
			expect(messages.find(message => message.parts.includes(text))?.parts).not.toContain(guide);
			expect(messages.filter(message => message.content === guide)).toHaveLength(1);
			for (const forbidden of ["TASK-FIXED-", "CURRENT-WORK-27", "RUN-USER-INPUT-27"]) expect(guide).not.toContain(forbidden);
			for (const forbidden of ["BOT-WHEN-27", "BOT-DESCRIPTION-27", "BOT-INPUT-RULE-27", "BOT-OUTPUT-RULE-27", "FULL-MAP-DOCUMENT-27", "MAP-TITLE-27"]) expect(request.raw).not.toContain(forbidden);
			expect(request.raw).toContain("RUN-USER-INPUT-27");
		} finally { await node.close(); }
	} finally { await backend.close(); }
}, 300_000);
