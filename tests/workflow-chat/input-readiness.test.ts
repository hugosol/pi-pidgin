import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ompAdapter } from "../../adapters/omp";
import { nativeSessionScope } from "../../framework/behaviors/input-readiness";
import { defineExtension } from "../../framework/interface";
import { chatCredentials, openChatConnection } from "../../extensions/chat-connection";
import { MANAGER_CHAT } from "../../extensions/workflow-chat/manager-chat/definition";
import { MANAGER_IMPLEMENTATION } from "../../extensions/workflow-chat/manager-chat/shared-logic/implementation";
import { ompDouble } from "../connect-bot/support/omp-double";

// Seam: shipped manager implementation through the native OMP adapter, with only HTTP and
// the host loader doubled. A register receipt exists before the backend publishes the manager
// association; interpreting that temporary absence as readiness, or copying the backend's
// response into the provider prompt, fails this scenario.
test("session-identity-fork-groups P32/P47 requires authenticated manager readback and keeps credentials out of the native prompt", async () => {
	const directory = mkdtempSync(join(tmpdir(), "role-readiness-"));
	const token = "fixture-role-secret-9b88";
	const sessionId = "manager-readiness-native";
	const chatId = "ready-manager-chat";
	const held = Promise.withResolvers<void>();
	const arrived = Promise.withResolvers<void>();
	const authenticated: boolean[] = [];
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
		if (new URL(request.url).pathname !== "/api/workflow/manager/status") return new Response(null, { status: 404 });
		const authorized = request.headers.get("authorization") === `Bearer ${token}`;
		authenticated.push(authorized);
		if (!authorized || request.headers.get("x-herdr-chat-id") !== chatId || (await request.json()).chatId !== chatId) return new Response(null, { status: 400 });
		if (authenticated.length === 1) return Response.json({ code: "manager-unassociated", message: token }, { status: 403 });
		arrived.resolve();
		await held.promise;
		return Response.json({ snapshot: { id: "current-run-56", initialInput: "do not replay initial input", diagnostic: token }, token });
	} });
	const config = join(directory, "workflow.yaml");
	writeFileSync(config, `endpoint: "${server.url.origin}"\nrequestTimeoutMs: 2000\ncollectTimeoutMs: 2000\nreportConfirmationTimeoutMs: 2000\napproveConfirmationTimeoutMs: 2000\n`);
	const host = ompDouble();
	const ctx = host.context({ sessionId, cwd: directory });
	const lease = openChatConnection(nativeSessionScope(ctx.sessionManager), sessionId, chatCredentials(chatId, token), { business: true, roleReadiness: "required" });
	try {
		const definition = defineExtension({ ...MANAGER_CHAT, id: "manager-role-readiness-fixture", config: { ...MANAGER_CHAT.config!, path: config } });
		const binding = ompAdapter(definition, { implementation: MANAGER_IMPLEMENTATION })(host.api);
		expect(binding.bound).toBe(true);
		host.startSession(ctx);
		let allowed = false;
		const input = host.submit("new business input", ctx).then(result => { allowed = result; return result; });
		const arm = await Promise.race([arrived.promise.then(() => "role read pending"), input.then(() => "input escaped")]);
		expect(arm).toBe("role read pending");
		expect(allowed).toBe(false);
		held.resolve();
		expect(await input).toBe(true);
		expect(authenticated).toEqual([true, true]);
		const prompt = JSON.stringify(await host.prepareModel(ctx));
		expect(prompt).toContain("current-run-56");
		expect(prompt).not.toContain(token);
		expect(prompt).not.toContain("do not replay initial input");
		expect(JSON.stringify(host.notifications)).not.toContain(token);
	} finally {
		held.resolve();
		host.shutdown(ctx);
		lease.close();
		server.stop(true);
		rmSync(directory, { recursive: true, force: true });
	}
});
