import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import type { SessionForkSource } from "../../../../../framework/interface/session";
import type { PiSessionAnchor, PiSessionManager } from "../extensions/types";
import { PI_SESSION_HEADER_LIMIT, parsePiSessionAnchor, parsePiSessionRecord, piSessionManagerAnchor } from "./ancestry";

interface NativeMessage {
	readonly id: string;
	readonly timestamp: string;
	readonly message: Record<string, unknown>;
}

async function* sessionLines(file: string, headerOnly = false): AsyncGenerator<string> {
	const input = createReadStream(file, headerOnly ? { end: PI_SESSION_HEADER_LIMIT, highWaterMark: 4096 } : undefined);
	const lines = createInterface({ input, crlfDelay: Infinity });
	try {
		yield* lines;
	} finally {
		lines.close();
		input.destroy();
	}
}

async function readAnchor(file: string): Promise<PiSessionAnchor | undefined> {
	try {
		for await (const line of sessionLines(file, true)) {
			return Buffer.byteLength(line) <= PI_SESSION_HEADER_LIMIT ? parsePiSessionAnchor(line) : undefined;
		}
	} catch {
		// Missing and unreadable files do not state identity.
	}
	return undefined;
}

async function* conversationMessages(file: string): AsyncGenerator<NativeMessage> {
	for await (const line of sessionLines(file)) {
		const entry = parsePiSessionRecord(line);
		if (entry?.type !== "message" || typeof entry.id !== "string" || !entry.id || typeof entry.timestamp !== "string" || !entry.timestamp) continue;
		const message = entry.message;
		if (message === null || typeof message !== "object" || !("role" in message)) continue;
		if (message.role === "user" || message.role === "assistant") {
			yield { id: entry.id, timestamp: entry.timestamp, message: message as Record<string, unknown> };
		}
	}
}

async function hasCopiedHistory(file: string, source: string): Promise<boolean> {
	// Pi's branch and clone writers retain entry IDs, timestamps and messages. A header alone
	// cannot distinguish them from a fresh session started with a lineage link.
	try {
		for await (const first of conversationMessages(file)) {
			for await (const original of conversationMessages(source)) {
				if (original.id === first.id && original.timestamp === first.timestamp) {
					return isDeepStrictEqual(original.message, first.message);
				}
			}
			return false;
		}
	} catch {
		return false;
	}
	return false;
}

export interface PiForkSources {
	observe(manager: PiSessionManager): void;
	forkSource(sessionId: string, current?: PiSessionManager): Promise<SessionForkSource>;
}

/** Locates native sessions in the directories Pi exposes without switching the binding. */
export function piForkSources(): PiForkSources {
	const directories = new Set<string>();
	const files = new Map<string, string>();

	return {
		observe(manager: PiSessionManager): void {
			const directory = manager.getSessionDir?.();
			if (directory !== undefined) directories.add(resolve(directory));
			const file = manager.getSessionFile?.();
			if (file === undefined) return;
			const path = resolve(file);
			directories.add(dirname(path));
			files.set(manager.getSessionId(), path);
		},
		async forkSource(sessionId: string, current?: PiSessionManager): Promise<SessionForkSource> {
			const live = current === undefined ? undefined : piSessionManagerAnchor(current);
			const liveAnchor = live?.id === sessionId ? live : undefined;
			if (liveAnchor !== undefined && liveAnchor.parentSession === undefined) return { kind: "root" };

			let file = files.get(sessionId);
			let anchor = file === undefined ? undefined : await readAnchor(file);
			if (anchor?.id !== sessionId) {
				file = undefined;
				anchor = undefined;
				for (const directory of directories) {
					const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
					for (const entry of entries) {
						if (!entry.name.endsWith(".jsonl") || !(entry.isFile() || entry.isSymbolicLink())) continue;
						const candidate = join(directory, entry.name);
						const header = await readAnchor(candidate);
						if (header?.id !== sessionId) continue;
						if (file !== undefined) return { kind: "unknown", reason: "Multiple Pi files report this session id" };
						file = candidate;
						anchor = header;
					}
				}
			}
			if (file === undefined || anchor === undefined) return { kind: "unknown", reason: "No readable Pi session header for this id" };
			if (liveAnchor !== undefined && liveAnchor.parentSession !== anchor.parentSession) {
				return { kind: "unknown", reason: "Pi memory and file headers disagree about the fork source" };
			}
			if (anchor.parentSession === undefined) return { kind: "root" };
			const source = await readAnchor(anchor.parentSession);
			if (source === undefined || source.id === sessionId) return { kind: "unknown", reason: "No readable, distinct Pi source session" };
			if (!await hasCopiedHistory(file, anchor.parentSession)) return { kind: "unknown", reason: "Pi's lineage link does not establish copied history" };
			return { kind: "fork", sessionId: source.id };
		},
	};
}
