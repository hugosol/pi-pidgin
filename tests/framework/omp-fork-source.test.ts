import { describe, expect, test } from "bun:test";
import { ompAdapter, type OmpExtensionApi, type OmpSdkSurface, type OmpSessionContext, type OmpSessionEvent } from "../../adapters/omp";
import type { OmpSessionHeader as Header } from "../../adapters/omp/native/session/fork-source";
import { defineExtension, defineImplementation } from "../../framework/interface";
import type { SessionCapability } from "../../framework/interface/session";

function header(id: string, fields: Omit<Header, "type" | "id"> = {}): Header {
	return { type: "session", id, ...fields };
}

function bind(initial: Header, sdk: OmpSdkSurface = {}) {
	const handlers = new Map<string, (event: OmpSessionEvent, context: OmpSessionContext) => void>();
	const deliveries: Array<[string, string | undefined, string | undefined]> = [];
	const appended: unknown[] = [];
	let current = initial;
	let capability: SessionCapability | undefined;
	const api: OmpExtensionApi = {
		pi: sdk,
		setLabel() {},
		registerTool() {},
		registerCommand() {},
		appendEntry: (_type, data) => void appended.push(data),
		on(event: string, handler: never) {
			handlers.set(event, handler);
		},
	};
	const context: OmpSessionContext = {
		agent: { kind: "main", id: "Main" },
		sessionManager: {
			getSessionId: () => current.id,
			getHeader: () => current,
			getSessionDir: () => "session-directory",
			getBranch: () => [],
		},
		hasUI: false,
		ui: { notify() {}, setWidget() {} },
	};
	const emit = (event: OmpSessionEvent, source = context): void => handlers.get(event.type)?.(event, source);
	ompAdapter(defineExtension({ id: "omp-fork-source", displayName: "OMP fork source" }), {
		implementation: defineImplementation({
			create: ctx => {
				capability = ctx.session;
				return {};
			},
			subscriptions: [{
				scope: "session",
				events: {
					session_start: (_state, { event, session }) => void deliveries.push([event.kind, "reason" in event ? event.reason : undefined, session.sessionId]),
					session_end: (_state, { event, session }) => void deliveries.push([event.kind, "reason" in event ? event.reason : undefined, session.sessionId]),
				},
			}],
		}),
	})(api);
	return {
		start: () => emit({ type: "session_start" }),
		startChild: (child: Header) => emit({ type: "session_start" }, {
			...context,
			agent: { kind: "sub", id: "sub-agent", parentId: "Main" },
			sessionManager: { getSessionId: () => child.id, getHeader: () => child, getBranch: () => [] },
		}),
		switchTo: (next: Header) => {
			current = next;
			emit({ type: "session_switch", reason: "fork" });
		},
		forkSource: (sessionId: string) => {
			if (!capability) throw new Error("extension did not bind");
			return capability.forkSource(sessionId);
		},
		deliveries,
		appended,
	};
}

describe("session-identity-fork-groups OMP direct fork provenance", () => {
	test("a fork transfers the binding from the previous session, not the fork source", async () => {
		const previous = header("previous", { parentSession: "previous-parent" });
		const destination = header("destination", { parentSession: "/sessions/source-copy.jsonl" });
		const binding = bind(previous, {
			findSessionFiles: async id => id === "previous" ? ["/sessions/previous.jsonl"] : [],
			visitEntriesFromFileStream: async (file, visit) => {
				if (file === "/sessions/previous.jsonl") visit(previous);
			},
			readSessionHeaderId: async file => file === "/sessions/source-copy.jsonl" ? "actual-source" : undefined,
		});
		binding.start();
		binding.switchTo(destination);
		expect(await binding.forkSource("destination")).toEqual({ kind: "fork", sessionId: "actual-source" });
		expect(await binding.forkSource("previous")).toEqual({ kind: "fork", sessionId: "previous-parent" });
		binding.switchTo(destination);
		expect(await binding.forkSource("destination")).toEqual({ kind: "fork", sessionId: "actual-source" });
		expect(binding.deliveries).toEqual([
			["session_start", "initial", "previous"],
			["session_end", "transferred", "previous"],
			["session_start", "fork", "destination"],
		]);
		expect(binding.appended).toEqual([]);
	});

	test("P11: spawning a live subagent is not a fork or a main-session transfer", async () => {
		const child = header("sub-session");
		const sub = {
			id: "sub-agent",
			parentId: "Main",
			session: { sessionManager: { getSessionId: () => child.id, getHeader: () => child } },
		};
		const main = { id: "Main", kind: "main", session: { sessionManager: { getSessionId: () => "main-session" } } };
		const binding = bind(header("main-session"), {
			AgentRegistry: { global: () => ({ get: id => id === main.id ? main : undefined, list: () => [main, sub] }) },
		});
		binding.start();
		binding.startChild(child);
		binding.switchTo(header("forked-session", { parentSession: "distinct-source" }));
		expect(await binding.forkSource("sub-session")).toEqual({ kind: "root" });
		expect(await binding.forkSource("sub-agent")).toMatchObject({ kind: "unknown" });
		expect(await binding.forkSource("forked-session")).toEqual({ kind: "fork", sessionId: "distinct-source" });
		expect(binding.deliveries).toEqual([
			["session_start", "initial", "main-session"],
			["session_start", "initial", "sub-session"],
			["session_end", "transferred", "main-session"],
			["session_start", "fork", "forked-session"],
		]);
	});

	test("a custom session directory can contain an old fork under a different file name", async () => {
		const binding = bind(header("current"), {
			findSessionFiles: async () => [],
			FileSessionStorage: class {
				listFilesSync(directory: string) {
					return directory === "session-directory" ? ["imported-session.jsonl"] : [];
				}
			},
			visitEntriesFromFileStream: async (file, visit) => {
				if (file === "imported-session.jsonl") visit(header("old-fork", { parentSession: "old-source" }));
			},
		});
		binding.start();
		expect(await binding.forkSource("old-fork")).toEqual({ kind: "fork", sessionId: "old-source" });
	});

	test("an unreadable native session directory does not establish a root", async () => {
		const binding = bind(header("current"), {
			FileSessionStorage: class {
				listFilesSync(): readonly string[] { throw new Error("Access denied"); }
			},
			visitEntriesFromFileStream: async () => {},
		});
		binding.start();
		expect(await binding.forkSource("missing")).toMatchObject({ kind: "unknown" });
	});

	// P10 / P58, public OMP adapter seam: a live identity needs a native session header, not
	// just a record with the same ID. A readable historical header can still establish provenance.
	test("P10: OMP accepts only native session headers as evidence", async () => {
		const nonHeader = (id: string) => ({ type: "message", id }) as unknown as Header;
		const binding = bind(nonHeader("current"), {
			AgentRegistry: { global: () => ({ get: () => undefined, list: () => [{
				id: "sub-agent",
				session: { sessionManager: { getSessionId: () => "registered", getHeader: () => nonHeader("registered") } },
			}] }) },
			findSessionFiles: async id => id === "current" ? ["/sessions/current.jsonl"] : [],
			visitEntriesFromFileStream: async (_file, visit) => visit(header("current", { parentSession: "actual-source" })),
		});
		binding.start();
		expect(await binding.forkSource("current")).toEqual({ kind: "fork", sessionId: "actual-source" });
		expect(await binding.forkSource("registered")).toMatchObject({ kind: "unknown" });
	});

	test("P10: only a readable exact header can establish root, and an unavailable read can recover", async () => {
		const files = new Map<string, Header>([
			["prefix.jsonl", header("missing-prefix")],
			["continuation.jsonl", header("continuation", { parentSession: "root", continuationOf: "root" })],
			["detached.jsonl", header("detached", { parentSession: "/sessions/missing.jsonl" })],
			["conflict-a.jsonl", header("conflict")],
			["conflict-b.jsonl", header("conflict", { parentSession: "different-source" })],
		]);
		const binding = bind(header("root"), {
			findSessionFiles: async id => {
				if (id === "missing") return ["prefix.jsonl"];
				if (id === "conflict") return ["conflict-a.jsonl", "conflict-b.jsonl"];
				return [`${id}.jsonl`];
			},
			visitEntriesFromFileStream: async (file, visit) => {
				if (file === "recoverable.jsonl" && !files.has(file)) throw new Error("unreadable");
				const entry = files.get(file);
				if (entry) visit(entry);
			},
		});
		binding.start();
		expect(await binding.forkSource("root")).toEqual({ kind: "root" });
		for (const id of ["missing", "continuation", "detached", "conflict", "recoverable"]) {
			expect(await binding.forkSource(id)).toMatchObject({ kind: "unknown", reason: expect.any(String) });
		}
		files.set("recoverable.jsonl", header("recoverable"));
		expect(await binding.forkSource("recoverable")).toEqual({ kind: "root" });
	});
});
