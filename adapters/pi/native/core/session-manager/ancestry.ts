/** Pi session-manager file headers: cached direct parents and ancestry, never provider protocol. */
import { closeSync, openSync, readSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import type { PiSessionAnchor, PiSessionManager } from "../extensions/types";

export type PiAnchorReader = (sessionFile: string) => PiSessionAnchor | undefined;

// Pi caps the header scan at 1 MiB.
export const PI_SESSION_HEADER_LIMIT = 1024 * 1024;

export function parsePiSessionRecord(line: string): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(line);
		return value !== null && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

function isSessionAnchor(header: Readonly<{ type?: unknown; id?: unknown; parentSession?: unknown }> | null | undefined): header is PiSessionAnchor {
	return header?.type === "session" && typeof header.id === "string" && header.id.trim().length > 0
		&& (header.parentSession === undefined || (typeof header.parentSession === "string" && header.parentSession.trim().length > 0));
}

export function parsePiSessionAnchor(line: string): PiSessionAnchor | undefined {
	const header = parsePiSessionRecord(line);
	return isSessionAnchor(header) ? { id: header.id, parentSession: header.parentSession } : undefined;
}

export function piSessionManagerAnchor(manager: PiSessionManager): PiSessionAnchor | undefined {
	const header = manager.getHeader?.();
	return isSessionAnchor(header) && header.id === manager.getSessionId() ? header : undefined;
}

export function readPiSessionAnchor(sessionFile: string): PiSessionAnchor | undefined {
	try {
		const fd = openSync(sessionFile, "r");
		try {
			const buffer = Buffer.allocUnsafe(4096);
			const decoder = new StringDecoder("utf8");
			let line = "";
			let scanned = 0;
			while (scanned <= PI_SESSION_HEADER_LIMIT) {
				const count = readSync(fd, buffer, 0, buffer.length, null);
				const chunk = buffer.subarray(0, count);
				const newline = chunk.indexOf(10);
				scanned += newline < 0 ? count : newline;
				if (scanned > PI_SESSION_HEADER_LIMIT) break;
				line += decoder.write(newline < 0 ? chunk : chunk.subarray(0, newline));
				if (newline >= 0 || count === 0) return parsePiSessionAnchor(line + decoder.end());
			}
		} finally {
			closeSync(fd);
		}
	} catch {
		// A missing or unreadable file states no anchor.
	}
	return undefined;
}

export function piSessionFileAnchors(): PiAnchorReader {
	const read = new Map<string, PiSessionAnchor>();
	return sessionFile => {
		const known = read.get(sessionFile);
		if (known !== undefined) return known;
		const anchor = readPiSessionAnchor(sessionFile);
		if (anchor !== undefined) read.set(sessionFile, anchor);
		return anchor;
	};
}

/** Native parent and nearest top-level identities; Session decides their Owner meaning. */
export function piSpawnedRelationsOf(
	link: string,
	readAnchor: PiAnchorReader,
	knownKinds: ReadonlyMap<string, "main" | "sub">,
): { readonly parentSessionId?: string; readonly mainSessionId?: string; readonly unavailable: readonly string[] } {
	let anchor = readAnchor(link);
	if (anchor === undefined) return { unavailable: ["direct parent session"] };
	const parentSessionId = anchor.id;
	const visited = new Set<string>();
	while (anchor !== undefined && !visited.has(anchor.id)) {
		const kind = knownKinds.get(anchor.id);
		if (kind === "main" || anchor.parentSession === undefined) {
			return { parentSessionId, mainSessionId: anchor.id, unavailable: [] };
		}
		if (kind !== "sub") break;
		visited.add(anchor.id);
		anchor = readAnchor(anchor.parentSession);
	}
	return { parentSessionId, unavailable: [] };
}

