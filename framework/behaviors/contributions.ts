import type { ExtensionDefinition } from "../interface/details/definition";
import type { PromptDeclaration } from "../interface/prompt";
import type { BoundTool, HarnessPort, PromptContribution } from "../runtime/port";

/** Tool registration and Prompt planning share the extension binding's delivery lifetime. */
export function createContributionBinding(
	definition: ExtensionDefinition,
	tools: readonly BoundTool[],
	delivering: () => boolean,
) {
	return {
		registerTools(port: Pick<HarnessPort, "registerTool">) {
			for (const tool of tools) {
				port.registerTool?.({ ...tool, execute: (params, delivery) => {
					if (!delivering()) throw new Error("Tool implementation is disposed");
					return tool.execute(params, delivery);
				} });
			}
		},
		planPrompt(contributed: ReadonlySet<string>): PromptContribution | undefined {
			if (!delivering()) return undefined;
			let repeating: PromptDeclaration | undefined;
			for (const slot of definition.prompts ?? []) {
				if (slot.strategy === "first-enabled-run") {
					const identity = `${definition.id}:${slot.tag}`;
					if (!contributed.has(identity)) return contribution(slot, identity);
				} else if (slot.strategy === "every-enabled-run") {
					repeating ??= slot;
				}
			}
			return repeating === undefined ? undefined : contribution(repeating, `${definition.id}:${repeating.tag}`);
		},
	};
}

function contribution(slot: PromptDeclaration, identity: string): PromptContribution {
	return { identity, content: slot.content, display: false, attribution: "agent" };
}
