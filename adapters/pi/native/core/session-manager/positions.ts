/** Pi session-manager identity, native lineage decisions and Owner references. */
import type { SessionForkSource, SessionStartReason } from "../../../../../framework/interface/session";
import type { OwnerReference } from "../../../../../framework/interface/state";
import type { PiExtensionContext, PiSessionHeader } from "../extensions/types";
import { piSpawnedRelationsOf, type PiAnchorReader } from "./ancestry";
import type { PiForkSources } from "./fork-source";

/**
 * The State cell key of a session that owns its own State.
 *
 * The key is the session's own identity, never a process-level label: two sessions in one process
 * share a process but not a key, and a main session is the only kind that ever holds State.
 */
export function piOwnerKey(sessionId: string): string {
	return `main:${sessionId}`;
}

/** Where one actual session sits among the sessions this harness runs. */
export interface PiSessionPosition {
	/** Whether this session was spawned by another session or is a top-level session of its own. */
	readonly kind: "main" | "sub";
	/** The session that directly spawned this one, when this host could resolve it. */
	readonly parentSessionId?: string;
	/** The owner this session's State belongs to: the nearest top-level session above it. */
	readonly owner: OwnerReference;
	/** Every fact of this position this host could not obtain, named as it is named to consumers. */
	readonly unavailable: readonly string[];
}

/** Where the sessions one binding's deliveries are about sit among the sessions this harness runs. */
export interface PiSessionPositions {
	/**
	 * The position of one delivery's session.
	 *
	 * `reason` is the start reason when the delivery *is* the session's own start, and absent on every
	 * other delivery: the start is where this adapter decides whether the session was spawned, and
	 * every later delivery reports the decision that start made.
	 */
	positionOf(ctx: PiExtensionContext): PiSessionPosition;
	startPosition(ctx: PiExtensionContext, reason: SessionStartReason): PiSessionPosition | Promise<PiSessionPosition>;
	forkSource(sessionId: string): Promise<SessionForkSource>;
}

/** The header pi states for one context's session, when this surface states one. */
function headerOf(ctx: PiExtensionContext): PiSessionHeader | undefined {
	const header = ctx.sessionManager.getHeader?.();
	return header === null || header === undefined ? undefined : header;
}

/** The lineage link pi's own header carries for one session, when it carries one. */
function lineageOf(ctx: PiExtensionContext): string | undefined {
	const link = headerOf(ctx)?.parentSession;
	return typeof link === "string" && link.length > 0 ? link : undefined;
}

/**
 * Native linkage alone does not say whether the linked session spawned this one.
 */
export function piSessionPositions(
	readAnchor: PiAnchorReader,
	isSpawned: (link: string) => boolean,
	files: PiForkSources,
): PiSessionPositions {
	const known = new Map<string, "main" | "sub">();

	const positionOf = (ctx: PiExtensionContext): PiSessionPosition => {
		const sessionId = ctx.sessionManager.getSessionId();
		const link = lineageOf(ctx);
		const kind = known.get(sessionId);
		if (kind !== "sub" || link === undefined) {
			const ambiguous = link !== undefined && kind === undefined;
			return {
				kind: "main",
				owner: sessionId.length > 0 && !ambiguous ? { kind: "owner", key: piOwnerKey(sessionId) } : { kind: "unresolved" },
				unavailable: ambiguous ? ["direct parent session"] : [],
			};
		}
		const { mainSessionId, ...relations } = piSpawnedRelationsOf(link, readAnchor, known);
		return {
			kind: "sub",
			...relations,
			owner: mainSessionId === undefined ? { kind: "unresolved" } : { kind: "inherited", key: piOwnerKey(mainSessionId) },
		};
	};

	return {
		positionOf,
		startPosition(ctx, reason) {
			const manager = ctx.sessionManager;
			files.observe(manager);
			const sessionId = manager.getSessionId();
			const link = lineageOf(ctx);
			if (reason === "fork" || reason === "new" || link === undefined) {
				known.set(sessionId, "main");
			} else if (!known.has(sessionId)) {
				// The detached provider's launch identity describes startups, not sessions later entered by Pi.
				if (reason === "initial" && isSpawned(link)) known.set(sessionId, "sub");
				else return files.forkSource(sessionId).then(source => {
					if (source.kind === "fork") known.set(sessionId, "main");
					return positionOf(ctx);
				});
			}
			return positionOf(ctx);
		},
		forkSource: files.forkSource,
	};
}

