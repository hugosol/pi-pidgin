import type { SessionForkSource } from "../../../../framework/interface/session";
import type { OmpExtensionApi, OmpSdkSurface, OmpSessionContext } from "../extensibility/extensions/types";

/** The fork fields on OMP's session header, before interpreting its stored parent reference. */
export interface OmpSessionHeader {
	readonly type: "session";
	readonly id: string;
	readonly parentSession?: unknown;
	readonly continuationOf?: unknown;
}

function isSessionHeader(value: unknown, sessionId: string): value is OmpSessionHeader {
	return typeof value === "object" && value !== null && "type" in value && value.type === "session"
		&& "id" in value && value.id === sessionId;
}

function liveHeader(
	manager: Pick<OmpSessionContext["sessionManager"], "getSessionId" | "getHeader"> | undefined,
	sessionId: string,
): OmpSessionHeader | undefined {
	if (manager?.getSessionId() !== sessionId) return undefined;
	const header = manager.getHeader?.();
	return isSessionHeader(header, sessionId) ? header : undefined;
}

async function historicalHeader(
	sdk: OmpSdkSurface | undefined,
	sessionDir: string | undefined,
	registeredFiles: Set<string>,
	sessionId: string,
): Promise<OmpSessionHeader | null | undefined> {
	if (!sdk?.visitEntriesFromFileStream) return undefined;
	const visitEntries = sdk.visitEntriesFromFileStream;
	const readCandidates = async (files: Iterable<string>): Promise<OmpSessionHeader | null | undefined> => {
		let matched: OmpSessionHeader | undefined;
		for (const file of files) {
			let header: OmpSessionHeader | undefined;
			try {
				await visitEntries(file, entry => {
					if (isSessionHeader(entry, sessionId)) header = entry;
				}, { maxRecords: 1, maxBytes: 1024 * 1024 });
			} catch {
				continue;
			}
			if (!header) continue;
			if (matched && (matched.parentSession !== header.parentSession || matched.continuationOf !== header.continuationOf)) {
				return null;
			}
			matched = header;
		}
		return matched;
	};

	// The host's filename lookup is prefix-based. Only the exact persisted header counts.
	const globalFiles = await sdk.findSessionFiles?.(sessionId).catch(() => []) ?? [];
	for (const file of globalFiles) registeredFiles.add(file);
	const matched = await readCandidates(registeredFiles);
	if (matched !== undefined || sessionDir === undefined || !sdk.FileSessionStorage) return matched;

	// Custom session directories and renamed local transcripts need not use a generated name.
	let files: readonly string[];
	try {
		files = new sdk.FileSessionStorage().listFilesSync(sessionDir, "*.jsonl");
	} catch {
		return undefined;
	}
	return readCandidates(files);
}

/** Reads the requested Session's own header without opening or switching the active session. */
export async function forkSourceOf(
	pi: OmpExtensionApi,
	manager: OmpSessionContext["sessionManager"] | undefined,
	sessionId: string,
): Promise<SessionForkSource> {
	if (!sessionId) return { kind: "unknown", reason: "No native session ID was supplied." };
	const sdk = pi.pi;
	let header = liveHeader(manager, sessionId);
	if (header === undefined) {
		const registeredFiles = new Set<string>();
		for (const agent of sdk?.AgentRegistry?.global().list?.() ?? []) {
			header = liveHeader(agent.session?.sessionManager, sessionId);
			if (header !== undefined) break;
			if (agent.sessionFile) registeredFiles.add(agent.sessionFile);
		}
		if (header === undefined) {
			const historical = await historicalHeader(sdk, manager?.getSessionDir?.(), registeredFiles, sessionId);
			if (historical === null) return { kind: "unknown", reason: "Native session headers disagree about the fork source." };
			header = historical;
		}
	}
	if (!header) return { kind: "unknown", reason: "No readable native header for the requested session." };
	// OMP also records a parent for same-conversation file rollovers. That is not a fork.
	if (header.continuationOf !== undefined) return { kind: "unknown", reason: "The native header records a continuation, not a fork." };
	const parent = header.parentSession;
	if (parent === undefined) return { kind: "root" };
	if (typeof parent === "string") {
		// Full forks record an ID; partial and legacy forks can record the source file instead.
		const sourceId = /^[\w-]+$/.test(parent)
			? parent
			: parent.endsWith(".jsonl") ? await sdk?.readSessionHeaderId?.(parent).catch(() => undefined) : undefined;
		if (sourceId && sourceId !== sessionId) return { kind: "fork", sessionId: sourceId };
	}
	return { kind: "unknown", reason: "The native fork parent could not be resolved to a session ID." };
}
