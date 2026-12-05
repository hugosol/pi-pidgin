import { expect, test } from "bun:test";
import { defineExtension } from "../../framework/interface";
import type { SessionCapability, SessionForkSource } from "../../framework/interface/session";
import { portDouble } from "./support/harness-port-double";

const definition = defineExtension({ id: "fork-query", displayName: "Fork query" });

test("session-identity-fork-groups fork provenance is independent of binding transfers and does not cache unknown results", async () => {
	const sources = new Map<string, SessionForkSource>([
		["A", { kind: "root" }],
		["B", { kind: "fork", sessionId: "X" }],
	]);
	const double = portDouble({
		forkSource: async id => sources.get(id) ?? { kind: "unknown", reason: "Native record unavailable" },
	});
	let session!: SessionCapability;
	const events: string[] = [];
	double.bind(definition, { factory: context => {
		session = context.session;
		return { subscriptions: [{ scope: "session", events: {
			session_start: delivery => { events.push(`start:${delivery.session.sessionId}`); },
			session_end: delivery => { events.push(`end:${delivery.session.sessionId}`); },
		} }] };
	} });
	const a = { kind: "owner" as const, key: "main:A" };
	const b = { kind: "owner" as const, key: "main:B" };
	double.deliverSession(a, { session: { sessionId: "A", kind: "main", unavailable: [] } });
	expect(await session.forkSource("B")).toEqual({ kind: "fork", sessionId: "X" });
	expect(events).toEqual(["start:A"]);
	double.deliverSession(a, { event: { kind: "session_end", reason: "transferred" }, session: { sessionId: "A", kind: "main", unavailable: [] } });
	double.deliverSession(b, { event: { kind: "session_start", reason: "fork" }, session: { sessionId: "B", kind: "main", unavailable: [] } });
	expect(await session.forkSource("A")).toEqual({ kind: "root" });
	expect(await session.forkSource("B")).toEqual({ kind: "fork", sessionId: "X" });
	expect((await session.forkSource("X")).kind).toBe("unknown");
	sources.set("X", { kind: "root" });
	expect(await session.forkSource("X")).toEqual({ kind: "root" });
	expect(events).toEqual(["start:A", "end:A", "start:B"]);
});

test("session-identity-fork-groups a port without fork provenance reports unknown rather than inventing a root", async () => {
	const double = portDouble();
	let session!: SessionCapability;
	double.bind(definition, { factory: context => { session = context.session; return {}; } });
	expect(await session.forkSource("unobserved")).toEqual({
		kind: "unknown", reason: "Adapter does not provide fork provenance",
	});
});
