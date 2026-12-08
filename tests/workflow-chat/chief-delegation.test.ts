import { expect, test } from "bun:test";
import { defineExtension } from "../../framework/interface";
import { chatCredentials, openChatConnection, type ChatConnectionLease, type ChatScope } from "../../extensions/chat-connection";
import { WorkflowRequests } from "../../extensions/workflow-chat/common/requests";
import { CHIEF_TOOLS } from "../../extensions/workflow-chat/chief-chat/shared-logic/tools";
import { portDouble } from "../framework/support/harness-port-double";
import type { ToolExecutionDelivery } from "../../framework/interface/tool";

let fixture = 0;
function scene(peer: (request: Request) => Promise<Response>, scope: ChatScope = { business: true, roleReadiness: "transport-only" }) {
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
	const lifetime = new AbortController();
	const nativeScope = {};
	requests.enter(nativeScope, sessionId, lifetime.signal);
	const authority = openChatConnection(nativeScope, sessionId, chatCredentials("chief-registered-chat", "chief-test-token"), scope);
	return {
		nativeScope, sessionId,
		disconnect: authority.close,
		call(params: unknown, confirm?: ToolExecutionDelivery["confirm"]) {
			const tool = CHIEF_TOOLS.find(tool => tool.name === "chief_delegate");
			if (!tool) throw new Error("chief_delegate is not registered");
			return tool.execute({ requests: requests! }, params, { sessionId, callId: "chief-test", confirm });
		},
		close() { authority.close(); lifetime.abort(); server.stop(true); },
	};
}

function previewFacts(request: { input: string }) {
	return {
		request,
		bot: { name: "Draft reviewer" }, task: { name: "Approved manager" }, cwd: "E:/work", name: "Internal launch name",
		materials: [], prompt: "Fixed internal prompt",
		businessInputs: { userInput: request.input },
	};
}

const invalidFacts: [string, (request: { input: string }) => object][] = [
	["a different bound request", request => ({ request: { ...request, input: "Substituted request" } })],
	["no business inputs", () => ({ businessInputs: undefined })],
	["business inputs that are not an object", request => ({ businessInputs: [{ userInput: request.input }] })],
	["a missing displayed user input", () => ({ businessInputs: {} })],
	["a different displayed user input", () => ({ businessInputs: { userInput: "Substituted display" } })],
	["a blank Bot name", () => ({ bot: { name: " " } })],
];
for (const [label, change] of invalidFacts) test(`chief rejects ${label} before asking approval`, async () => {
	const routes: string[] = [];
	const testScene = scene(async request => {
		routes.push(new URL(request.url).pathname);
		const body = await request.json();
		return Response.json({ previewId: "invalid-preview", facts: { ...previewFacts(body), ...change(body) } });
	});
	try {
		let confirmations = 0;
		const result = await testScene.call({ botId: "worker", zoneId: "work/explicit", input: "Approved literal", materials: [] }, async () => { confirmations++; return true; });
		expect(result).toMatchObject({ isError: true, details: { body: { error: { kind: "protocol" } } } });
		expect(confirmations).toBe(0);
		expect(routes).toEqual(["/api/chief/delegations/preview"]);
	} finally { testScene.close(); }
});

test("chief displays Map defaults but rejects substituted explicit launch values", async () => {
	const testScene = scene(async request => {
		const body = await request.json();
		return Response.json({ previewId: "map-defaults", facts: {
			...previewFacts({ ...body, zoneId: "work/default", managerTaskId: "task-default" }),
			map: { mapTitle: "Approved Map" },
		} });
	});
	try {
		const args = { botId: "worker", input: "Approved literal", materials: [] };
		const prompts: string[] = [];
		await testScene.call(args, async ({ message }) => { prompts.push(message); return false; });
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("管理者 Task：Approved manager (task-default)");
		expect(prompts[0]).toContain("管理者执行位置：work/default (E:/work)");
		for (const explicit of [{ zoneId: "work/override" }, { managerTaskId: "task-override" }]) {
			const result = await testScene.call({ ...args, ...explicit }, async ({ message }) => { prompts.push(message); return false; });
			expect(result).toMatchObject({ isError: true, details: { body: { error: { kind: "protocol" } } } });
		}
		expect(prompts).toHaveLength(1);
	} finally { testScene.close(); }
});

test("chief displays complete nested values without executing terminal controls", async () => {
	const userInput = "\n  Keep this indentation\r\nSecond line\x1b[2J\rstill here\n\n";
	const testScene = scene(async request => {
		const body = await request.json();
		return Response.json({ previewId: "literal-preview", facts: {
			...previewFacts(body), map: { mapTitle: "Approved Map" },
			businessInputs: { userInput: body.input, parameters: {
				settings: { values: [false, "false", 0, "0", null, "null", "", [], {}, [true], { "odd\x9bkey\n": "kept" }] },
				instructions: "Line one\n  Line two\tindented",
			} },
		} });
	});
	try {
		const prompts: string[] = [];
		await testScene.call({ botId: "worker", zoneId: "work/explicit", managerTaskId: "manager", input: userInput, materials: [] },
			async ({ message }) => { prompts.push(message); return false; });
		expect(prompts).toHaveLength(1);
		const [prompt] = prompts;
		expect(prompt).toContain("Map：Approved Map");
		expect(prompt).toContain("管理者 Task：Approved manager (manager)");
		expect(prompt).toContain([
			"userInput: |", "  ", "    Keep this indentation", "  Second line\\u001b[2J\\u000dstill here", "  ", "  ",
			"parameters:", "  settings:", "    values:", "      - false", '      - "false"', "      - 0", '      - "0"',
			"      - null", '      - "null"', '      - ""', "      - []", "      - {}", "      -", "        - true",
			"      -", '        "odd\\u009bkey\\n": "kept"',
			"  instructions: |", "    Line one", "      Line two\\u0009indented",
		].join("\n"));
		expect(prompt).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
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
			return Response.json({ previewId: `literal-preview-${previews.length}`, facts: {
				...previewFacts(body), cwd: "E:/original",
				businessInputs: { userInput: body.input, materials: body.materials },
				...(kind === "map" ? { map: { mapTitle: "Approved Map", zoneBindings: { "work/node": "E:/node" } } } : {}),
			} });
		}
		sent.push(body); return Response.json(kind === "map" ? { id: "literal-run", run: { nodes: {} } } : { id: "literal-start", stage: "starting" }, { status: kind === "map" ? 201 : 202 });
	});
	const params = { botId: "original-bot", zoneId: "work/original", input: "Original business input", materials: [{ id: "source", zoneId: "work/source", path: "source.txt" }], ...(kind === "map" ? { managerTaskId: "original-manager" } : {}) };
	try {
		const pending = Promise.resolve(testScene.call(params, async request => { shown.resolve(request); return approval.promise; }));
		const preview = await Promise.race([shown.promise, pending.then(() => { throw new Error("expected native confirmation"); })]);
		expect(previews).toEqual([{ botId: "original-bot", zoneId: "work/original", input: "Original business input", materials: [{ id: "source", zoneId: "work/source", path: "source.txt" }], ...(kind === "map" ? { managerTaskId: "original-manager" } : {}), chatId: "chief-registered-chat" }]);
		expect(sent).toEqual([]);
		expect(preview.message).toContain('path: "source.txt"');
		params.botId = "replacement-bot"; params.zoneId = "work/replacement"; params.input = "Replacement business";
		params.materials[0]!.path = "replacement.txt";
		if (kind === "map") params.managerTaskId = "replacement-manager";
		approval.resolve(true); await pending;
		expect(sent).toEqual([{ previewId: "literal-preview-1", chatId: "chief-registered-chat" }]);
		const prompts: string[] = [];
		const declined = await testScene.call(params, async ({ message }) => { prompts.push(message); return false; });
		expect(declined.details).toMatchObject({ body: { sent: false } });
		expect(prompts).toEqual([expect.stringContaining("work/replacement")]);
		expect(prompts[0]).toContain('userInput: "Replacement business"');
		expect(prompts[0]).toContain('path: "replacement.txt"');
		expect(previews).toHaveLength(2);
		expect(sent).toHaveLength(1);
	} finally { approval.resolve(false); testScene.close(); }
});

// S3: an output rule participates in the same Task/Map preview, approval and
// commit as the other inputs; a substituted rule must never be approved.
test("an ordinary Chat credential cannot preview a chief delegation", async () => {
	let calls = 0;
	const ordinary = scene(async () => { calls += 1; return Response.json({ previewId: "forbidden" }); }, { business: false });
	try {
		expect(await ordinary.call({ botId: "worker", zoneId: "owned-zone", input: "Work", materials: [] }))
			.toMatchObject({ isError: true, details: { body: { error: { kind: "chat-unavailable" } } } });
		expect(calls).toBe(0);
	} finally { ordinary.close(); }
});

test("chief previews and pins the requested output IDs for Task and Map", async () => {
	const requests: unknown[] = [];
	let substitute = false;
	const testScene = scene(async request => {
		const body = await request.json();
		requests.push(body);
		if (new URL(request.url).pathname.endsWith("/preview")) return Response.json({
			previewId: "output-preview", facts: {
				...previewFacts(body),
				request: substitute ? { ...body, outputRule: [{ id: "unexpected-result" }] } : body,
				...(body.managerTaskId ? { map: { mapTitle: "Approved Map" } } : {}),
				businessInputs: { userInput: body.input, outputRule: body.outputRule },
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
		for (const prompt of prompts) expect(prompt).toContain('outputRule:\n  -\n    id: "requested-result"');
		expect(requests).toEqual([
			{ botId: "worker", zoneId: "work/explicit", input: "Literal input", materials: [], outputRule: [{ id: "requested-result" }], chatId: "chief-registered-chat" },
			{ previewId: "output-preview", chatId: "chief-registered-chat" },
			{ botId: "worker", zoneId: "work/explicit", input: "Literal input", materials: [], outputRule: [{ id: "requested-result" }], managerTaskId: "map-manager", chatId: "chief-registered-chat" },
			{ botId: "worker", zoneId: "work/explicit", input: "Literal input", materials: [], outputRule: [{ id: "requested-result" }], chatId: "chief-registered-chat" },
		]);
	} finally { testScene.close(); }
});

test("session-identity-fork-groups P30/P47: disconnect cancels an open approval without replay on the new admission", async () => {
	const sent: string[] = [];
	const sceneUnderTest = scene(async request => {
		sent.push(new URL(request.url).pathname);
		return Response.json({ previewId: "old-preview", facts: previewFacts(await request.json()) });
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
		replacement = openChatConnection(sceneUnderTest.nativeScope, sceneUnderTest.sessionId, chatCredentials("different-chat", "different-token"), { business: true, roleReadiness: "transport-only" });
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
		if (new URL(request.url).pathname.endsWith("/preview")) return Response.json({ previewId: "literal-preview", facts: previewFacts(body) });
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
