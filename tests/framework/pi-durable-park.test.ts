import { expect, test } from "bun:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { contentText, createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import * as sdk from "@earendil-works/pi-durable";
import { createPiDurableDeployment } from "../../adapters/pi-durable";
import { defineExtension, defineImplementation } from "../../framework/interface";

async function until<T>(read: () => Promise<T | undefined>, description: string): Promise<T> {
	const deadline = Date.now() + 2000;
	while (Date.now() < deadline) {
		const value = await read();
		if (value !== undefined) return value;
		await delay(5);
	}
	throw new Error(`Did not observe ${description}`);
}

test("durable binding composes prompt and approval hooks with parked tools and cancellation", async () => {
	const models = createModels();
	const provider = fauxProvider({ provider: "durable-park-test", api: "durable-park-test" });
	provider.setResponses([
		fauxAssistantMessage(fauxToolCall("pause", {}, { id: "first" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("Work completed."),
		fauxAssistantMessage(fauxToolCall("pause", {}, { id: "second" }), { stopReason: "toolUse" }),
	]);
	models.setProvider(provider.provider);
	const gate = sdk.defineSignal({ name: "adapter.test.gate", version: 1, schema: { type: "boolean" } });
	const ready = sdk.defineSignal({ name: "adapter.test.ready", version: 1, schema: { type: "boolean" } });
	const deployment = createPiDurableDeployment(sdk, context);
	let executed = 0;
	const gates: sdk.TaskId[] = [];
	const parked: sdk.TaskId[] = [];
	const cancelled: string[] = [];
	const selected = deployment.bind(defineExtension({
		id: "durable-park-fixture", displayName: "Durable park fixture",
		prompts: [{ tag: "tools", strategy: "first-enabled-run", content: "Wait for the pause result before answering." }],
	}), {
		implementation: defineImplementation({
			create: () => ({}),
			tools: [{ name: "pause", label: "Pause", description: "Wait for work to become ready.",
				parameters: { type: "object", properties: {}, additionalProperties: false },
				execute() { executed++; return { content: [{ type: "text", text: "work-ready" }] }; },
			}],
		}),
		replay: "safe",
		hooks: [sdk.hook(sdk.ToolTask, {
			async beforeTool(_call, api, ctx) {
				if ((await api.readSignal(gate, "gate", ctx))?.kind === "value") return;
				gates.push(api.taskId);
				return { sleep: { signals: [gate.key("gate")] } };
			},
		})],
		executeTool: async (execute, args, delivery, api) => {
			if (api.checkpoint === true) return execute(args, delivery);
			parked.push(api.taskId);
			return { kind: "sleep", checkpoint: true, signals: [ready.key("ready")] };
		},
		async cancelTool(name) { cancelled.push(name); },
	});
	const harness = await deployment.open(new sdk.MemoryStorage(), { models });
	try {
		const conversation = await harness.root(context, { agent: { model: { provider: provider.provider.id, modelId: provider.getModel().id } } });
		await conversation.commit(tx => deployment.select(tx, conversation.id, [selected]), context);
		const first = await conversation.submit({ type: "input", content: "Pause until work is ready." }, context);
		const firstTask = await until(async () => gates[0], "approval gate");
		expect(executed).toBe(0);
		await harness.commit(tx => tx.signal(firstTask, gate, "gate", true), context);
		await until(async () => parked[0], "tool park after approval");
		expect(executed).toBe(0);
		await harness.commit(tx => tx.signal(firstTask, ready, "ready", true), context);
		expect((await first.wait(context)).status).toBe("done");
		expect(executed).toBe(1);
		const entries = await conversation.entries({}, 100, undefined, context);
		const messages = entries.items.flatMap(entry => entry.model ?? []);
		expect(messages.some(message => message.role === "user" && contentText(message.content) === "Wait for the pause result before answering.")).toBe(true);
		expect(messages.find(message => message.role === "toolResult" && message.toolCallId === "first")).toMatchObject({
			isError: false, content: [{ type: "text", text: "work-ready" }],
		});
		const second = await conversation.submit({ type: "input", content: "Pause again." }, context);
		const secondTask = await until(async () => gates.find(id => id !== firstTask), "second gate");
		await harness.commit(tx => tx.signal(secondTask, gate, "gate", true), context);
		await until(async () => parked.find(id => id === secondTask), "second tool park");
		await conversation.abort(context);
		await second.wait(context);
		expect(cancelled).toEqual(["pause"]);
		expect(executed).toBe(1);
	} finally { await harness.close(context); }
});
