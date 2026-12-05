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

// P11: a spawn and a fork both carry links, but only the true fork has copied history and moves the main binding.
test("session-identity-fork-groups P10/P11: Pi distinguishes a spawned child from a real fork even after restart", async () => {
	const files = sessionFileDir();
	const root = storedSession(files, "a.jsonl", "pi-root", undefined, original);
	const parent = storedSession(files, "b.jsonl", "pi-source", root.sessionFile, original);
	const fork = storedSession(files, "c.jsonl", "pi-fork", parent.sessionFile, { ...original, parentId: "different" });
	const left = storedSession(files, "different-conversation.jsonl", "pi-left", undefined, { ...original, id: "left" });
	const child = storedSession(files, "spawned.jsonl", "pi-child", left.sessionFile, { ...original, id: "child" });
	const surface = boundPiSurface();
	await surface.sessionStarts(left, "startup");
	await surface.sessionStarts({ ...child, providerParentSessionId: left.sessionId }, "startup");
	const query = surface.implemented().session.forkSource;
	await expect(query(child.sessionId)).resolves.toMatchObject({ kind: "unknown" });
	await surface.sessionStarts({ ...fork, providerParentSessionId: parent.sessionId }, "fork");
	await surface.sessionStarts(fork, "fork");
	await expect(query(fork.sessionId)).resolves.toEqual({ kind: "fork", sessionId: parent.sessionId });
	expect(surface.sessions.map(({ event, session }) => [event, session.sessionId])).toEqual([
		[{ kind: "session_start", reason: "initial" }, left.sessionId],
		[{ kind: "session_start", reason: "initial" }, child.sessionId],
		[{ kind: "session_end", reason: "transferred" }, left.sessionId],
		[{ kind: "session_start", reason: "fork" }, fork.sessionId],
	]);

	const restarted = boundPiSurface();
	await restarted.sessionStarts(left, "startup");
	await expect(restarted.implemented().session.forkSource(child.sessionId)).resolves.toMatchObject({ kind: "unknown" });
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

test("session-identity-fork-groups P10/P11: an ambiguous link is not an agent parent or fork, and cannot suppress a live fork transfer", async () => {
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

test("session-identity-fork-groups P11: a provider's child can carry copied history and its own independent Owner relation", async () => {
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

// P10, public adapter seam: a header proves an unpersisted root only for its own active
// identity. Treating absence as root, requiring disk, or reusing a previous header fails here.
test("session-identity-fork-groups P10: Pi reads the current memory header without guessing from a missing file", async () => {
	const files = sessionFileDir();
	const source = storedSession(files, "source.jsonl", "pi-disk-root", undefined, original);
	const newSession = {
		sessionId: "pi-live-root", sessionFile: files.path("live.jsonl"),
		header: { type: "session", id: "pi-live-root" },
	};
	const surface = boundPiSurface();
	await surface.sessionStarts(newSession, "startup");
	const query = surface.implemented().session.forkSource;
	await expect(query("pi-live-root")).resolves.toEqual({ kind: "root" });
	await expect(query("pi-disk-root")).resolves.toEqual({ kind: "root" });

	await surface.sessionShutsDown(newSession, "new");
	await expect(query("pi-live-root")).resolves.toMatchObject({ kind: "unknown" });
	const noHeader = { sessionId: "pi-no-header", sessionFile: files.path("no-header.jsonl") };
	await surface.sessionStarts(noHeader, "new");
	await expect(query("pi-no-header")).resolves.toMatchObject({ kind: "unknown" });
	await surface.sessionStarts({
		sessionId: "pi-mismatched",
		header: { type: "session", id: "pi-live-root" },
	}, "new");
	await expect(query("pi-mismatched")).resolves.toMatchObject({ kind: "unknown" });
	await expect(query("pi-live-root")).resolves.toMatchObject({ kind: "unknown" });
	await surface.sessionStarts({
		sessionId: "pi-link-only",
		header: { type: "session", id: "pi-link-only", parentSession: source.sessionFile },
		sessionFile: files.path("link-only.jsonl"),
	}, "new");
	await expect(query("pi-link-only")).resolves.toMatchObject({ kind: "unknown" });
});

test("session-identity-fork-groups P10: only readable native root identity returns root; missing source identity stays unknown", async () => {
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
