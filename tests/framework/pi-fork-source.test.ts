import { appendFileSync, writeFileSync } from "node:fs";
import { afterEach, expect, test } from "bun:test";
import { disposeSessionFiles, sessionFileDir, type PiSessionFileDir } from "./support/pi-session-files";
import { boundPiSurface } from "./support/pi-surface-double";

afterEach(disposeSessionFiles);

const original = {
	type: "message", id: "78c5a2e1", parentId: "754413ff", timestamp: "2026-01-01T01:00:00.000Z",
	message: { role: "user", content: "Use the existing checks", timestamp: 1767229200000 },
};

function storedSession(files: PiSessionFileDir, name: string, id: string, parentSession?: string, entry?: typeof original) {
	const header = { type: "session", id, parentSession };
	files.write(name, header);
	const sessionFile = files.path(name);
	if (entry !== undefined) appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
	return { sessionId: id, header, sessionFile };
}

test("Pi answers the direct native fork source without switching the binding, even after restart", async () => {
	const files = sessionFileDir();
	const root = storedSession(files, "a.jsonl", "pi-root", undefined, original);
	const parent = storedSession(files, "b.jsonl", "pi-source", root.sessionFile, original);
	const fork = storedSession(files, "c.jsonl", "pi-fork", parent.sessionFile, { ...original, parentId: "different" });
	const left = storedSession(files, "different-conversation.jsonl", "pi-left");
	const surface = boundPiSurface();
	await surface.sessionStarts(left, "startup");
	await surface.sessionStarts({ ...fork, providerParentSessionId: parent.sessionId }, "fork");
	await surface.sessionStarts(fork, "fork");
	const query = surface.implemented().session.forkSource;
	await expect(query(fork.sessionId)).resolves.toEqual({ kind: "fork", sessionId: parent.sessionId });
	expect(surface.sessions.map(({ event, session }) => [event, session.sessionId])).toEqual([
		[{ kind: "session_start", reason: "initial" }, left.sessionId],
		[{ kind: "session_end", reason: "transferred" }, left.sessionId],
		[{ kind: "session_start", reason: "fork" }, fork.sessionId],
	]);

	const restarted = boundPiSurface();
	await restarted.sessionStarts(left, "startup");
	await expect(restarted.implemented().session.forkSource(fork.sessionId)).resolves.toEqual({ kind: "fork", sessionId: parent.sessionId });
	expect(restarted.sessions.map(({ session }) => session.sessionId)).toEqual([left.sessionId]);
	await restarted.sessionStarts(fork, "resume");
	expect(restarted.sessions[restarted.sessions.length - 1]).toMatchObject({
		event: { kind: "session_start", reason: "resume" },
		session: { sessionId: fork.sessionId, kind: "main" },
		owner: { kind: "owner", key: `main:${fork.sessionId}` },
	});
	expect(restarted.sessions[restarted.sessions.length - 1]?.session.parentSessionId).toBeUndefined();
});

test("an ambiguous link is not an agent parent or fork, and cannot suppress a live fork transfer", async () => {
	const files = sessionFileDir();
	const left = storedSession(files, "left.jsonl", "pi-left", undefined, original);
	const fork = storedSession(files, "fresh.jsonl", "pi-fresh", left.sessionFile, { ...original, id: "about-other-history" });
	const surface = boundPiSurface();
	await surface.sessionStarts(left, "startup");
	await surface.sessionStarts(fork, "fork");
	await expect(surface.implemented().session.forkSource(fork.sessionId)).resolves.toMatchObject({ kind: "unknown" });
	expect(surface.sessions.slice(1).map(({ event, session }) => [event.kind, session.sessionId])).toEqual([
		["session_end", left.sessionId], ["session_start", fork.sessionId],
	]);

	const restarted = boundPiSurface();
	await restarted.sessionStarts(left, "startup");
	await restarted.sessionStarts({ ...fork, systemPrompt: '<active_agent name="local-prompt"/>' }, "resume");
	await expect(restarted.implemented().session.forkSource(fork.sessionId)).resolves.toMatchObject({ kind: "unknown" });
	expect(restarted.sessions[restarted.sessions.length - 1]?.owner).toEqual({ kind: "unresolved" });
	expect(restarted.sessions[restarted.sessions.length - 1]?.session.parentSessionId).toBeUndefined();
	expect(restarted.sessions.map(({ event, session }) => [event.kind, session.sessionId])).toEqual([
		["session_start", left.sessionId], ["session_end", left.sessionId], ["session_start", fork.sessionId],
	]);
});

test("a provider's child can carry copied history and its own independent Owner relation", async () => {
	const files = sessionFileDir();
	const root = storedSession(files, "root.jsonl", "pi-parent", undefined, original);
	const child = storedSession(files, "child.jsonl", "pi-child", root.sessionFile, original);
	const surface = boundPiSurface();
	await surface.sessionStarts({ ...child, providerParentSessionId: root.sessionId }, "startup");
	await expect(surface.implemented().session.forkSource(child.sessionId)).resolves.toEqual({ kind: "fork", sessionId: root.sessionId });
	expect(surface.sessions[0]).toMatchObject({
		session: { kind: "sub", parentSessionId: root.sessionId },
		owner: { kind: "inherited", key: `main:${root.sessionId}` },
	});
});

test("only readable native root identity returns root; missing source identity stays unknown", async () => {
	const files = sessionFileDir();
	const root = storedSession(files, "unrelated.jsonl", "pi-root");
	storedSession(files, "missing-source.jsonl", "pi-missing-source", files.path("absent.jsonl"), original);
	storedSession(files, "broken-link.jsonl", "pi-broken-link", "");
	writeFileSync(files.path("pi-corrupt.jsonl"), "{bad json\n");
	const surface = boundPiSurface();
	await surface.sessionStarts(root, "startup");
	const query = surface.implemented().session.forkSource;
	await expect(query(root.sessionId)).resolves.toEqual({ kind: "root" });
	for (const id of ["pi-absent", "pi-corrupt", "pi-missing-source", "pi-broken-link"]) {
		await expect(query(id)).resolves.toMatchObject({ kind: "unknown" });
	}
});
