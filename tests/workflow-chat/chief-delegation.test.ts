import { expect, test } from "bun:test";
import { defineExtension } from "../../framework/interface";
import { chatCredentials, openChatConnection, type ChatConnectionLease } from "../../extensions/chat-connection";
import { WorkflowRequests } from "../../extensions/workflow-chat/common/requests";
import { CHIEF_TOOLS } from "../../extensions/workflow-chat/chief-chat/shared-logic/tools";
import { portDouble } from "../framework/support/harness-port-double";
import type { ToolExecutionDelivery } from "../../framework/interface/tool";

let fixture = 0;
function scene(peer: (request: Request) => Promise<Response>) {
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
		if (request.headers.get("x-herdr-chat-id") !== "chief-registered-chat" || request.headers.get("authorization") !== "Bearer chief-test-token") {
			return Response.json({ code: "invalid-chat-credentials" }, { status: 401 });
		}
		return peer(request);
	} });
	const port = portDouble();
	let requests: WorkflowRequests | undefined;
	const binding = port.bind(defineExtension({ id: `chief-protocol-test-${++fixture}`, displayName: "Chief protocol", config: { fields: { endpoint: "non-empty-string", requestTimeoutMs: "milliseconds", reportConfirmationTimeoutMs: "milliseconds", approveConfirmationTimeoutMs: "milliseconds", collectTimeoutMs: "milliseconds" } } }), {
		factory: context => { requests = new WorkflowRequests(context); return {}; },
		config: { reader: () => `endpoint: ${server.url.origin}\nrequestTimeoutMs: 2000\nreportConfirmationTimeoutMs: 2000\napproveConfirmationTimeoutMs: 60000\ncollectTimeoutMs: 3000\n` },
	});
	if (!binding.bound || !requests) { server.stop(true); throw new Error("Fixture binding unavailable"); }
	const sessionId = "chief-native-session";
	port.deliverSession({ kind: "owner", key: "chief-test" }, { session: { sessionId, kind: "main", unavailable: [] } });
	requests.start(sessionId);
	const authority = openChatConnection(chatCredentials("chief-registered-chat", "chief-test-token"));
	return {
		disconnect: authority.close,
		call(params: unknown, confirm?: ToolExecutionDelivery["confirm"]) {
			const tool = CHIEF_TOOLS.find(tool => tool.name === "chief_delegate");
			if (!tool) throw new Error("chief_delegate is not registered");
			return tool.execute({ requests: requests! }, params, { sessionId, callId: "chief-test", confirm });
		},
		close() { authority.close(); requests!.close(); server.stop(true); },
	};
}

// Public model-callable S3 tool boundary, controlled external HTTP/user decision.
// Oracle: ticket 10 forbids replacing approved input; a mismatched backend preview
// must never open approval or commit. Native registration/UI have companion dock coverage.
test("chief rejects a preview for different business input before asking approval", async () => {
	const routes: string[] = [];
	const testScene = scene(async request => {
		routes.push(new URL(request.url).pathname);
		const body = await request.json();
		return Response.json({ previewId: "changed-input", facts: { request: { ...body, input: "Unapproved replacement" }, bot: {}, task: {}, cwd: "E:/work", name: "Example", materials: [], prompt: "Unapproved replacement" } });
	});
	try {
		let confirmations = 0;
		const result = await testScene.call({ botId: "worker", zoneId: "work/explicit", input: "Approved literal", materials: [] }, async () => { confirmations++; return true; });
		expect(result).toMatchObject({ isError: true, details: { body: { error: { kind: "protocol" } } } });
		expect(confirmations).toBe(0);
		expect(routes).toEqual(["/api/chief/delegations/preview"]);
	} finally { testScene.close(); }
});

// Violation: retaining mutable caller arguments across either await, or reusing a
// previous approval after changed Bot/input/zone/manager/materials. Expected literal
// requests are independent of serialization, and the final peer sees the actual HTTP.
for (const kind of ["task", "map"] as const) test(`${kind} approval pins all inputs and another work requires a fresh confirmation`, async () => {
	const sent: unknown[] = [];
	const previews: unknown[] = [];
	const shown = Promise.withResolvers<Parameters<NonNullable<ToolExecutionDelivery["confirm"]>>[0]>();
	const approval = Promise.withResolvers<boolean>();
	const testScene = scene(async request => {
		const body = await request.json();
		if (new URL(request.url).pathname.endsWith("/preview")) {
			previews.push(body);
			return Response.json({ previewId: `literal-preview-${previews.length}`, facts: { request: body, bot: {}, task: {}, cwd: "E:/original", name: "Original Chat", materials: [{ id: "source", zoneId: "work/source", path: "E:/original/source.txt" }], prompt: "Original business input", ...(kind === "map" ? { map: { zoneBindings: { "work/node": "E:/node" } } } : {}) } });
		}
		sent.push(body); return Response.json(kind === "map" ? { id: "literal-run", run: { nodes: {} } } : { id: "literal-start", stage: "starting" }, { status: kind === "map" ? 201 : 202 });
	});
	const params = { botId: "original-bot", zoneId: "work/original", input: "Original business input", materials: [{ id: "source", zoneId: "work/source", path: "source.txt" }], ...(kind === "map" ? { managerTaskId: "original-manager" } : {}) };
	try {
		const pending = testScene.call(params, async request => { shown.resolve(request); return approval.promise; });
		const preview = await shown.promise;
		expect(previews).toEqual([{ botId: "original-bot", zoneId: "work/original", input: "Original business input", materials: [{ id: "source", zoneId: "work/source", path: "source.txt" }], ...(kind === "map" ? { managerTaskId: "original-manager" } : {}), chatId: "chief-registered-chat" }]);
		expect(sent).toEqual([]);
		expect(preview.message).toContain("E:/original/source.txt");
		params.botId = "replacement-bot"; params.zoneId = "work/replacement"; params.input = "Replacement business";
		params.materials[0]!.path = "replacement.txt";
		if (kind === "map") params.managerTaskId = "replacement-manager";
		approval.resolve(true); await pending;
		expect(sent).toEqual([{ previewId: "literal-preview-1", chatId: "chief-registered-chat" }]);
		let freshConfirmations = 0;
		await testScene.call(params, async request => { freshConfirmations++; expect(request.message).toContain("replacement-bot"); expect(request.message).toContain("Replacement business"); return false; });
		expect(freshConfirmations).toBe(1);
		expect(previews).toHaveLength(2);
		expect(sent).toHaveLength(1);
	} finally { approval.resolve(false); testScene.close(); }
});

// S3: an output rule participates in the same Task/Map preview, approval and
// commit as the other inputs; a substituted rule must never be approved.
test("chief previews and pins the requested output IDs for Task and Map", async () => {
	const requests: unknown[] = [];
	let substitute = false;
	const testScene = scene(async request => {
		const body = await request.json();
		requests.push(body);
		if (new URL(request.url).pathname.endsWith("/preview")) return Response.json({
			previewId: "output-preview", facts: {
				request: substitute ? { ...body, outputRule: [{ id: "unexpected-result" }] } : body,
				bot: {}, task: {}, map: {}, cwd: "E:/work", name: "Literal Chat", materials: [], prompt: "Literal input",
			},
		});
		return Response.json({ id: "queued-task", stage: "starting" }, { status: 202 });
	});
	try {
		const params = { botId: "worker", zoneId: "work/explicit", input: "Literal input", materials: [], output_rule: [{ id: "requested-result" }] };
		const prompts: string[] = [];
		const confirm = async ({ message }: { message: string }) => { prompts.push(message); return prompts.length === 1; };
		const result = await testScene.call(params, confirm);
		expect(result.details).toMatchObject({ body: { id: "queued-task", stage: "starting" } });
		await testScene.call({ ...params, managerTaskId: "map-manager" }, confirm);
		substitute = true;
		const changed = await testScene.call(params, confirm);
		expect(changed).toMatchObject({ isError: true, details: { body: { error: { kind: "protocol" } } } });
		expect(prompts).toHaveLength(2);
		for (const prompt of prompts) expect(prompt).toContain('"id": "requested-result"');
		expect(requests).toEqual([
			{ botId: "worker", zoneId: "work/explicit", input: "Literal input", materials: [], outputRule: [{ id: "requested-result" }], chatId: "chief-registered-chat" },
			{ previewId: "output-preview", chatId: "chief-registered-chat" },
			{ botId: "worker", zoneId: "work/explicit", input: "Literal input", materials: [], outputRule: [{ id: "requested-result" }], managerTaskId: "map-manager", chatId: "chief-registered-chat" },
			{ botId: "worker", zoneId: "work/explicit", input: "Literal input", materials: [], outputRule: [{ id: "requested-result" }], chatId: "chief-registered-chat" },
		]);
	} finally { testScene.close(); }
});

test("disconnect revokes already-open delegation approval without replay under a new Chat", async () => {
	const sent: string[] = [];
	const sceneUnderTest = scene(async request => {
		sent.push(new URL(request.url).pathname);
		return Response.json({ previewId: "old-preview", facts: { request: await request.json(), bot: {}, task: {}, cwd: "E:/owned", name: "Owned Chat", materials: [], prompt: "Work" } });
	});
	const shown = Promise.withResolvers<Parameters<NonNullable<ToolExecutionDelivery["confirm"]>>[0]>();
	const approval = Promise.withResolvers<boolean>();
	let replacement: ChatConnectionLease | undefined;
	try {
		const params = { botId: "worker", zoneId: "owned-zone", input: "Work", materials: [] };
		const pending = Promise.resolve(sceneUnderTest.call(params, async preview => { shown.resolve(preview); return approval.promise; }));
		const preview = await Promise.race([shown.promise, pending.then(() => { throw new Error("expected native confirmation"); })]);
		expect(preview.message).not.toContain("chief-test-token");
		sceneUnderTest.disconnect();
		expect(preview.signal?.aborted).toBe(true);
		expect(await sceneUnderTest.call(params)).toMatchObject({ isError: true, details: { body: { error: { kind: "chat-unavailable" } } } });
		replacement = openChatConnection(chatCredentials("different-chat", "different-token"));
		approval.resolve(true);
		expect(await pending).toMatchObject({ details: { body: { sent: false } } });
		expect(sent).toEqual(["/api/chief/delegations/preview"]);
	} finally {
		approval.resolve(false);
		replacement?.close();
		sceneUnderTest.close();
	}
});

test("chief keeps a successful HTTP response with no startup receipt uncertain", async () => {
	const testScene = scene(async request => {
		const body = await request.json();
		if (new URL(request.url).pathname.endsWith("/preview")) return Response.json({ previewId: "literal-preview", facts: { request: body, bot: {}, task: {}, cwd: "E:/work", name: "Literal Chat", materials: [], prompt: "Literal input" } });
		return Response.json({ sent: false });
	});
	try {
		expect(await testScene.call({ botId: "worker", zoneId: "work/explicit", input: "Literal input", materials: [] }, async () => true)).toMatchObject({ isError: true, details: { body: { error: { kind: "protocol" }, response: { sent: false } } } });
	} finally { testScene.close(); }
});

test("chief rejects forged approval identity and malformed materials before preview", async () => {
	let requests = 0;
	const testScene = scene(async () => { requests++; return Response.json({}); });
	try {
		const valid = { botId: "worker", zoneId: "work/explicit", input: "Literal request", materials: [] };
		for (const params of [
			{ ...valid, sessionId: "forged" }, { ...valid, previewId: "previous-work" }, { ...valid, approved: true },
			{ ...valid, managerTaskId: 7 }, { ...valid, input: " " }, { ...valid, materials: "source" },
			{ ...valid, materials: [{ id: "source", zoneId: "work/source", path: "source.txt", approved: true }] },
			{ ...valid, materials: [{ id: "source", path: "source.txt" }] }, { ...valid, materials: [{ id: 7, zoneId: "work/source", path: "source.txt" }] },
		]) expect(await testScene.call(params, async () => true)).toMatchObject({ isError: true, details: { body: { code: "invalid-parameters" } } });
		expect(requests).toBe(0);
	} finally { testScene.close(); }
});
