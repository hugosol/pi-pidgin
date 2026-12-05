import { expect, test } from "bun:test";
import { roleContractDock } from "../workflow-chat/support/role-contract-dock";
import { headlessTool } from "../workflow-chat/support/headless-tool";
import { createServer } from "node:http";
import type { Socket } from "node:net";

// Approved S3 enabling seam: shipped tools, actual native UI/Session, real HTTP.
// Controlled provider/peer test protocol only, not GPT-6-luna responsibility or S2 semantics.
// Plausible violation: dispatching before approval or replacing the confirmed target/input.
for (const host of ["omp", "pi"] as const) {
	for (const kind of ["task", "map"] as const) {
		test(`${host} ${kind} chief dispatches only the complete native-approved preview`, async () => {
			const requests: { route: string; body: unknown }[] = [];
			const work = { botId: `literal-${kind}-bot`, zoneId: "work/explicit", input: "Summarize the approved draft\nKeep the author's wording", materials: [
				{ id: "draft", zoneId: "work/source", path: "draft.txt" },
				...(kind === "map" ? [{ id: "clone_request", zoneId: "work/source", path: "scratch/clone_request.json" }] : []),
			], ...(kind === "map" ? { managerTaskId: "literal-manager" } : {}) };
			const params = { ...work, output_rule: [{ id: "published-summary" }] };
			const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
				const route = new URL(request.url).pathname;
				if (request.method !== "POST" || !["/api/chief/delegations/preview", "/api/chief/delegations"].includes(route)) return new Response(null, { status: 404 });
				const body = await request.json(); requests.push({ route, body });
				if (route.endsWith("/preview")) {
					return Response.json({ previewId: `literal-preview-${kind}`, facts: {
						...controlledFacts(body, kind),
						bot: { id: work.botId, name: "Draft reviewer", when: "Private routing description" },
						cwd: "E:/isolated/launch", prompt: "Fixed business instructions",
						materials: work.materials.map(material => ({ ...material, path: `E:/isolated/source/${material.path}` })),
						businessInputs: { userInput: work.input, materials: [work.materials[0]], outputRule: params.output_rule,
							...(kind === "map" ? { parameters: { clone_request: {
								repositoryUrl: "https://github.com/example/drafts", parentDirectory: "E:/isolated/clones",
								settings: { includeAppendix: false, maxRetries: 0 }, sections: ["summary", "appendix"],
							} } } : {}) },
					} });
				}
				return Response.json(kind === "map" ? { id: "literal-run", run: { nodes: { A: { status: "pending" } } }, managed: true, startupError: null } : { id: "literal-preview-task", stage: "starting" }, { status: kind === "map" ? 201 : 202 });
			} });
			const dock = await roleContractDock(host, server.url.origin, 2000, "chief", 2000).catch(error => { server.stop(true); throw error; });
			let pending: Promise<void> | undefined;
			try {
				const state = await dock.state();
				const data = state.data;
				if (!data || typeof data !== "object" || !("sessionId" in data) || typeof data.sessionId !== "string") throw new Error("Native Session identity unavailable");
				const chatId = `fixture-chat-${data.sessionId}`;
				pending = dock.call(params);
				const dialog = await dock.confirmation();
				expect(requests).toEqual([{ route: "/api/chief/delegations/preview", body: { ...work, outputRule: [{ id: "published-summary" }], chatId } }]);
				expect(dialog.title).toBe("确认 Bot 委派启动");
				if (typeof dialog.message !== "string") throw new Error("Native confirmation has no message");
				for (const line of ["Bot：Draft reviewer", `类型：${kind === "map" ? "Map型·发起流程" : "Task型·发起对话"}`,
					`${kind === "map" ? "管理者执行位置" : "执行位置"}：work/explicit (E:/isolated/launch)`,
					"userInput: |\n  Summarize the approved draft\n  Keep the author's wording",
					'path: "draft.txt"', 'id: "published-summary"',
				]) expect(dialog.message).toContain(line);
				if (kind === "map") for (const line of ["Map：Approved Map", "管理者 Task：Approved manager (literal-manager)", "clone_request:", 'repositoryUrl: "https://github.com/example/drafts"',
					'parentDirectory: "E:/isolated/clones"', "includeAppendix: false", "maxRetries: 0", '- "summary"', '- "appendix"',
				]) expect(dialog.message).toContain(line);
				for (const hidden of [work.botId, "literal-target", "Literal Chat", "Private routing description",
					"Fixed business instructions", "E:/isolated/source/", "work/node", "internal-review-map.json", "clone_request.json", "完整 HTTP JSON",
					"previewId", "chatId", `literal-preview-${kind}`, chatId,
				]) expect(dialog.message).not.toContain(hidden);
				dock.answerConfirmation(String(dialog.id), true);
				await pending;
				expect(requests[1]).toEqual({ route: "/api/chief/delegations", body: { previewId: `literal-preview-${kind}`, chatId } });
				expect(dock.lastResult()).toMatchObject({ details: { httpStatus: kind === "map" ? 201 : 202 }, content: [{ text: expect.stringContaining("不表示业务完成") }] });
				// Native child-process timers cannot be advanced by this process’s fake clock.
				// Observe both configured 2000ms request/confirmation budgets; no business wait.
				await Bun.sleep(2100);
				expect(requests).toHaveLength(2);
				console.log(JSON.stringify({ host, kind, dialog, requests, result: dock.lastResult(), confirmationMs: 2000, observationMs: 2100 }));
			} finally {
				try { if (pending) { await dock.cancel(); await pending; } }
				finally { try { await dock.close(); } finally { server.stop(true); } }
			}
		}, 300000);

		// Existing Session-bound confirmation must also govern both new operation kinds.
		// Violation: chat agreement, late UI approval or an ended Session revives a dispatch.
		test(`${host} ${kind} chief denial cancellation timeout late approval and Session end never dispatch`, async () => {
			let committed = 0;
			const params = { botId: "literal-bot", zoneId: "work/explicit", input: "User said yes in chat, not in native UI", materials: [], ...(kind === "map" ? { managerTaskId: "literal-manager" } : {}) };
			const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
				const route = new URL(request.url).pathname;
				if (request.method !== "POST" || !["/api/chief/delegations/preview", "/api/chief/delegations"].includes(route)) return new Response(null, { status: 404 });
				const body = await request.json();
				if (new URL(request.url).pathname.endsWith("/preview")) return Response.json({ previewId: "literal-preview", facts: controlledFacts(body, kind) });
				committed++; return Response.json({ id: "must-not-start" }, { status: 202 });
			} });
			const dock = await roleContractDock(host, server.url.origin, 2000, "chief", 2000).catch(error => { server.stop(true); throw error; });
			let pending: Promise<void> | undefined;
			try {
				for (const condition of ["denied", "dismissed", "cancelled", "timeout", "session-ended"] as const) {
					pending = dock.call(params);
					const dialog = await dock.confirmation();
					if (condition === "denied") dock.answerConfirmation(String(dialog.id), false);
					else if (condition === "dismissed") dock.answerConfirmation(String(dialog.id));
					else if (condition === "cancelled") await dock.cancel();
					else if (condition === "session-ended") await dock.endSession();
					await pending;
					if (condition === "denied" || condition === "dismissed" || condition === "timeout") expect(dock.lastResult()).toMatchObject({ details: { body: { sent: false } } });
					dock.answerConfirmation(String(dialog.id), true);
					// Real native child-process clock: bounded no-revival observation covers
					// both 2000ms confirmation/HTTP budgets; fake timers cannot drive the host.
					await Bun.sleep(2100);
					expect({ condition, committed }).toEqual({ condition, committed: 0 });
					console.log(JSON.stringify({ host, kind, condition, dialog, committed, result: dock.lastResult(), confirmationMs: 2000, requestMs: 2000, observationMs: 2100 }));
				}
			} finally {
				try { if (pending) { await dock.cancel(); await pending; } }
				finally { try { await dock.close(); } finally { server.stop(true); } }
			}
		}, 300000);

		test(`${host} ${kind} chief rejects malformed and forged native tool arguments before HTTP`, async () => {
			let requests = 0;
			const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
				const route = new URL(request.url).pathname;
				if (request.method !== "POST" || !["/api/chief/delegations/preview", "/api/chief/delegations"].includes(route)) return new Response(null, { status: 404 });
				requests++; return Response.json({ previewId: "unexpected", facts: controlledFacts(await request.json(), kind) });
			} });
			const dock = await roleContractDock(host, server.url.origin, 2000, "chief", 2000).catch(error => { server.stop(true); throw error; });
			try {
				const valid = { botId: "literal-bot", zoneId: "work/explicit", input: "Literal request", materials: [], ...(kind === "map" ? { managerTaskId: "literal-manager" } : {}) };
				for (const params of [{ ...valid, sessionId: "forged" }, { ...valid, approved: true }, { ...valid, input: 7 }, { ...valid, materials: [{ id: "source", zoneId: "work/source", path: "source.txt", approved: true }] }]) {
					await dock.call(params);
					expect(dock.lastResult()).toMatchObject({ details: { body: { code: "invalid-parameters" } } });
				}
				expect(requests).toBe(0);
			} finally { try { await dock.close(); } finally { server.stop(true); } }
		}, 300000);

		test(`${host} ${kind} chief cannot approve in actual headless mode`, async () => {
			let committed = 0;
			const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
				const route = new URL(request.url).pathname;
				if (request.method !== "POST" || !["/api/chief/delegations/preview", "/api/chief/delegations"].includes(route)) return new Response(null, { status: 404 });
				const body = await request.json();
				if (new URL(request.url).pathname.endsWith("/preview")) return Response.json({ previewId: "literal-preview", facts: controlledFacts(body, kind) });
				committed++; return Response.json({ id: "must-not-start" }, { status: 202 });
			} });
			try {
				const result = await headlessTool(host, server.url.origin, "chief", { botId: "literal-bot", zoneId: "work/explicit", input: "No UI must not approve", materials: [], ...(kind === "map" ? { managerTaskId: "literal-manager" } : {}) });
				expect(result).toMatchObject({ details: { body: { sent: false } } });
				expect(committed).toBe(0);
			} finally { server.stop(true); }
		}, 300000);
	}
}

// Violation: an uncertain commit is retried, stale facts are silently reapproved,
// or a Run startup failure loses its already-created Run/partial effects.
for (const host of ["omp", "pi"] as const) for (const kind of ["task", "map"] as const) {
	test(`${host} ${kind} chief retains stale startup and uncertain commit outcomes without retry`, async () => {
		let condition = "stale";
		let commits = 0;
		let previews = 0;
		const sockets = new Set<Socket>();
		const peer = createServer(async (incoming, response) => {
			if (incoming.method !== "POST" || !["/api/chief/delegations/preview", "/api/chief/delegations"].includes(incoming.url ?? "")) { response.writeHead(404); response.end(); return; }
			let raw = ""; for await (const chunk of incoming) raw += String(chunk);
			if (incoming.url?.endsWith("/preview")) {
				previews++; response.end(JSON.stringify({ previewId: "literal-preview", facts: controlledFacts(JSON.parse(raw), kind) })); return;
			}
			commits++;
			if (condition === "lost-response") { incoming.socket.destroy(); return; }
			if (condition === "invalid-json") { response.end('{"id":'); return; }
			if (condition === "invalid-receipt") { response.end('{"sent":false}'); return; }
			if (condition === "stale") { response.writeHead(409); response.end(JSON.stringify({ code: "delegation-preview-stale", message: "Target or zone changed; reconfirm affected parameters" })); return; }
			response.writeHead(500); response.end(JSON.stringify({ id: "literal-created-run", run: { nodes: {} }, startupError: "controlled manager startup refusal", effects: { chatCreated: true } }));
		});
		peer.on("connection", socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
		const ready = Promise.withResolvers<void>(); peer.listen(0, "127.0.0.1", ready.resolve); await ready.promise;
		const address = peer.address(); if (!address || typeof address === "string") throw new Error("Missing peer port");
		const dock = await roleContractDock(host, `http://127.0.0.1:${address.port}`, 2000, "chief", 2000);
		let pending: Promise<void> | undefined;
		try {
			for (const failure of ["stale", "startup-failed", "lost-response", "invalid-json", "invalid-receipt"]) {
				condition = failure;
				const before = { commits, previews };
				pending = dock.call({ botId: "literal-bot", zoneId: "work/explicit", input: "Explicit business request", materials: [], ...(kind === "map" ? { managerTaskId: "literal-manager" } : {}) });
				const dialog = await dock.confirmation(); dock.answerConfirmation(String(dialog.id), true); await pending;
				const result = dock.lastResult();
				if (failure === "stale") expect(result).toMatchObject({ details: { httpStatus: 409, body: { code: "delegation-preview-stale" } } });
				else if (failure === "startup-failed") expect(result).toMatchObject({ details: { httpStatus: 500, body: { id: "literal-created-run", startupError: "controlled manager startup refusal", effects: { chatCreated: true } } } });
				else expect(result).toMatchObject({ details: { body: { error: { kind: failure === "lost-response" ? "transport" : failure === "invalid-json" ? "parse" : "protocol" }, guidance: expect.stringContaining("不") } } });
				expect(result).not.toMatchObject({ details: { body: { sent: false } } });
				// No fake clock can advance these real native child processes; observe both budgets.
				await Bun.sleep(2100);
				expect({ commits: commits - before.commits, previews: previews - before.previews }).toEqual({ commits: 1, previews: 1 });
				console.log(JSON.stringify({ host, kind, failure, result, confirmationMs: 2000, requestMs: 2000, observationMs: 2100 }));
			}
		} finally {
			try { if (pending) { await dock.cancel(); await pending; } }
			finally { try { await dock.close(); } finally {
				for (const socket of sockets) socket.destroy();
				const closed = Promise.withResolvers<void>(); peer.close(error => error ? closed.reject(error) : closed.resolve()); await closed.promise;
			} }
		}
	}, 300000);
}

function controlledFacts(request: { input: string }, kind: "task" | "map") {
	return {
		request, bot: { id: "literal-bot", name: "Draft reviewer" }, task: { id: "literal-target", name: "Approved manager" }, cwd: "E:/isolated/worker",
		name: "Literal Chat", materials: [], prompt: "Fixed internal instructions", businessInputs: { userInput: request.input },
		...(kind === "map" ? { map: { mapTitle: "Approved Map", file: "internal-review-map.json", zoneBindings: { "work/node": "E:/isolated/node" } } } : {}),
	};
}

