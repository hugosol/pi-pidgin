import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { workflowBackend, type WorkflowBackendFixture } from "../workflow-chat/support/backend";
import { chiefDock, type ChiefDock } from "../workflow-chat/support/chief-dock";

async function startChief(backend: WorkflowBackendFixture, dock: ChiefDock, host: "omp" | "pi") {
	const { data } = await dock.state();
	if (!data || typeof data !== "object" || !("sessionId" in data) || typeof data.sessionId !== "string") throw new Error("Native chief session is missing");
	const cwd = backend.root.path;
	await backend.post("/api/zones", { id: "chief/authority", path: cwd });
	const name = `${host} definition chief`;
	const created = await backend.post("/api/tasks", { name, taskType: "chief", agent: host, chatName: "{chat.no}", model: "default", prompt: "" });
	const taskId = created.tasks.find((task: { name: string }) => task.name === name).id;
	writeFileSync(join(cwd, "behavior.json"), JSON.stringify({ native_session: { source: `herdr:${host}`, agent: host, kind: "id", value: data.sessionId }, native_cwd: cwd }));
	const preview = await backend.post("/api/chats/preview", { zone: "chief/authority", taskId });
	const launch = await backend.post("/api/chats", { zone: "chief/authority", taskId, chatNo: preview.chatNo });
	const deadline = performance.now() + 20_000;
	while (performance.now() < deadline) {
		const state = await fetch(`${backend.endpoint}/api/chats/${launch.id}`).then(response => response.json());
		if (state.stage === "succeeded") return;
		if (state.stage === "failed") throw new Error(JSON.stringify(state));
		await Bun.sleep(25); // Poll the separate backend process's actual startup state.
	}
	throw new Error("Managed test chief did not become ready");
}

// Approved S3 development seam, not P7/P8 cross-repository acceptance.
// Source: ticket 06 requires a real native role independent of Suite and existing
// definition query results. Violation: an unloaded role, empty/fake lookup, or
// Suite-only assembly. Real loader, shared implementation, HTTP and backend stay
// in path; a controlled provider selects protocol calls only (no model claims).
for (const host of ["omp", "pi"] as const) {
	test(`${host} chief loads without Suite and returns existing Bot.when definitions`, async () => {
	const backend = await workflowBackend();
	let dock: ChiefDock | undefined;
	try {
		const created = await backend.post("/api/tasks", { name: "chief-lookup-task", taskType: "normal", agent: "omp", chatName: "{chat.no}", model: "default", thinking: "default", skill: null, prompt: "Independent definition lookup fixture" });
		const task = created.tasks.find((item: { name: string }) => item.name === "chief-lookup-task");
		writeFileSync(join(backend.root.path, "bots", "chief-lookup.json"), JSON.stringify({ id: "chief-lookup", name: "Lookup evidence", when: "Use for independent chief lookup evidence", description: "", input_rule: "", output_rule: "", task_id: task.id }));
		dock = await chiefDock(host, backend.endpoint);
		await startChief(backend, dock, host);
		const result = await dock.call({ kind: "bots" });
		expect(result.isError).toBe(false);
		expect(result.details.httpStatus).toBe(200);
		expect(result.content[0]!.text).toContain("Use for independent chief lookup evidence");
		expect(result.content[0]!.text).toContain(task.id);
		const request = dock.capture.requests()[0]!.json as { tools: { function: { name: string } }[] };
		const names = request.tools.map(tool => tool.function.name);
		expect(names).toContain("chief_definitions");
		for (const absent of ["run", "collect", "report", "chief_dispatch", "chief_report"]) expect(names).not.toContain(absent);
		// Injection/history proves native consumption only, never responsibility adherence.
		expect(await dock.history()).toContain("chief-chat:tools");
		// S3, approved §§8–9: ask the user about a capability gap, not a
		// prescribed creation branch. Checking delivered guidance is not model evidence.
		const messages = JSON.stringify(dock.capture.requests()[0]!.json);
		expect(messages).toContain("补齐影响本次委派的必要信息");
		expect(messages).toContain("存在能力缺口时，与用户确定下一步");
		expect(messages).toContain("创建能力与执行原始业务是不同委托");
		expect(messages).not.toContain("单执行者能力缺口选择创建 Task");
		expect(messages).not.toContain("多步骤流程缺口选择创建 Map");
		expect(messages).toContain("用户明确要求委派后");
		expect(messages).toContain("不自主扫描积压或重放报告，不因收到成果发起后续执行");
	} finally { try { await dock?.close(); } finally { await backend.close(); } }
	}, 180_000);

	// Source: real Bot targets require Task/Map definitions and explicit registered
	// zones. Violation: returning only summaries or substituting the chief's cwd.
	test(`${host} chief reads real target definitions and registered zones`, async () => {
		const backend = await workflowBackend();
		let dock: ChiefDock | undefined;
		try {
			const created = await backend.post("/api/tasks", { name: "chief-target", taskType: "normal", agent: "omp", chatName: "{chat.no}", model: "default", thinking: "default", skill: null, prompt: "TARGET-DEFINITION-BUSINESS-GUIDANCE" });
			const task = created.tasks.find((item: { name: string }) => item.name === "chief-target");
			writeFileSync(join(backend.root.path, "maps", "chief flow.json"), JSON.stringify({ title: "CHIEF-MAP-TARGET", description: "Independent map", map_input_rule: { description: "Named source required", files: [{ id: "source", required: true }] }, nodes: {} }));
			await backend.post("/api/zones", { id: "chief/explicit-worker", path: backend.root.workDir });
			dock = await chiefDock(host, backend.endpoint);
			await startChief(backend, dock, host);
			const detail = await dock.call({ kind: "tasks", id: task.id });
			expect(detail).toMatchObject({ isError: false, details: { httpStatus: 200, body: { task: { id: task.id, prompt: "TARGET-DEFINITION-BUSINESS-GUIDANCE" } } } });
			const tasks = await dock.call({ kind: "tasks" });
			expect(tasks.content[0]!.text).toContain("chief-target");
			const map = await dock.call({ kind: "maps", id: "chief flow.json" });
			expect(map).toMatchObject({ isError: false, details: { httpStatus: 200, body: { title: "CHIEF-MAP-TARGET", map_input_rule: { description: "Named source required", files: [{ id: "source", required: true }] } } } });
			const maps = await dock.call({ kind: "maps" });
			expect(maps.content[0]!.text).toContain("chief flow.json");
			const zones = await dock.call({ kind: "zones" });
			expect(zones.content[0]!.text).toContain("chief/explicit-worker");
			expect(zones.content[0]!.text).toContain(backend.root.workDir.replace(/\\/g, "\\\\"));
		} finally { try { await dock?.close(); } finally { await backend.close(); } }
	}, 180_000);

	// Existing common error semantics already satisfy this criterion: a missing
	// target is a real backend refusal, not a fabricated empty successful match.
	test(`${host} chief preserves missing-definition errors and rejects caller identities`, async () => {
		const backend = await workflowBackend();
		let dock: ChiefDock | undefined;
		try {
			dock = await chiefDock(host, backend.endpoint);
			await startChief(backend, dock, host);
			const missing = await dock.call({ kind: "tasks", id: "absent-chief-target" });
			expect(missing).toMatchObject({ isError: true, details: { httpStatus: 404, body: { code: "task-not-found" } } });
			const invalid = await dock.call({ kind: "bots", sessionId: "forged-chief" });
			expect(invalid).toMatchObject({ isError: true, details: { body: { code: "invalid-parameters" } } });
			const invalidId = await dock.call({ kind: "zones", id: "not-a-zone-filter" });
			expect(invalidId).toMatchObject({ isError: true, details: { body: { code: "invalid-parameters" } } });
		} finally { try { await dock?.close(); } finally { await backend.close(); } }
	}, 180_000);
}
