import { expect, test } from "bun:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { contentText, createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import * as sdk from "@earendil-works/pi-durable";
import { createPiDurableDeployment } from "../../adapters/pi-durable";
import { defineExtension, defineImplementation } from "../../framework/interface";

test("durable prompt slots append once per native run without changing the earlier model prefix", async () => {
	const deployment = createPiDurableDeployment(sdk, context);
	const first = "Give observations before conclusions.";
	const second = "Distinguish confirmed findings from guesses.";
	const reminder = "Name the input that supports each conclusion.";
	const receipts: string[] = [];
	const selected = deployment.bind(defineExtension({
		id: "durable-review-fixture",
		displayName: "Review fixture",
		prompts: [
			{ tag: "reminder", strategy: "every-enabled-run", content: reminder },
			{ tag: "first", strategy: "first-enabled-run", content: first },
			{ tag: "second", strategy: "first-enabled-run", content: second },
		],
	}), { implementation: defineImplementation({
		create: () => ({ receipts }),
		tools: [{
			name: "record_review",
			label: "Record review",
			description: "Record the review in the controlled destination.",
			parameters: { type: "object", properties: {}, additionalProperties: false },
			execute(state) {
				state.receipts.push("review-accepted");
				return { content: [{ type: "text", text: "Review accepted." }] };
			},
		}],
	}) });
	const models = createModels();
	const faux = fauxProvider({ provider: "durable-prompt-test", api: "durable-prompt-test" });
	const requests: TranscriptContext["messages"][] = [];
	const reply = ({ messages }: TranscriptContext) => {
		const request = requests.push(structuredClone(messages));
		if (request === 1) return fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 overloaded" });
		if (request === 2) return fauxAssistantMessage(fauxToolCall("record_review", {}, { id: "first-review" }), { stopReason: "toolUse" });
		return fauxAssistantMessage("Review turn answered.");
	};
	faux.setResponses(Array.from({ length: 6 }, () => reply));
	models.setProvider(faux.provider);
	const harness = await deployment.open(new sdk.MemoryStorage(), { models, settings: { retry: { maxRetries: 1, baseDelayMs: 1 } } });
	try {
		const root = await harness.root(context, { agent: { model: { provider: faux.provider.id, modelId: faux.getModel().id } } });
		await root.commit(tx => deployment.select(tx, root.id, [selected]), context);
		const inputs = ["Review the first record.", "Review the second record.", "Review the third record.", "Review the fourth record."] as const;
		for (const content of inputs) {
			const result = await (await root.submit({ type: "input", content }, context)).wait(context);
			expect(result.status).toBe("done");
		}

		expect(receipts).toEqual(["review-accepted"]);
		expect(requests).toHaveLength(6);
		const [attempt, retry, afterTool, next, repeating, repeated] = requests;
		expect(afterTool!.find(message => message.role === "toolResult")).toMatchObject({
			toolCallId: "first-review", isError: false, content: [{ type: "text", text: "Review accepted." }],
		});
		const userText = (messages: TranscriptContext["messages"]) => messages.flatMap(message =>
			message.role === "user" ? [contentText(message.content)] : []);
		const firstRun = [inputs[0], first];
		for (const messages of [attempt, retry, afterTool]) expect(userText(messages!)).toEqual(firstRun);
		const secondRun = [...firstRun, inputs[1], second];
		const thirdRun = [...secondRun, inputs[2], reminder];
		expect(userText(next!)).toEqual(secondRun);
		expect(userText(repeating!)).toEqual(thirdRun);
		expect(userText(repeated!)).toEqual([...thirdRun, inputs[3], reminder]);
		for (const [before, after] of [[afterTool!, next!], [next!, repeating!], [repeating!, repeated!]] as const) {
			expect(after.slice(0, before.length)).toEqual(before);
		}
	} finally { await harness.close(context); }
});
