const SLOT: unique symbol = Symbol.for("pi-pidgin.herdr-chat-connection");

/** Transport-only credentials issued for one admission. */
export interface ChatCredentials {
	readonly chatId: string;
	headers(): Record<string, string>;
	redact(text: string): string;
}

export type ChatScope = { readonly business: false } | {
	readonly business: true;
	/** Managed launch expects the roles loaded by the launcher; later entries discover current roles. */
	readonly roleReadiness: "required" | "discover" | "transport-only";
};

export type ChatConnection = ChatCredentials & ChatScope & {
	readonly sessionId: string;
	readonly signal: AbortSignal;
};

export function chatCredentials(chatId: string, token: string): ChatCredentials {
	return {
		chatId,
		headers: () => ({ "x-herdr-chat-id": chatId, authorization: `Bearer ${token}` }),
		redact: text => text.includes(token) ? text.split(token).join("[redacted]") : text,
	};
}

type ProcessScope = typeof globalThis & { [SLOT]?: WeakMap<object, Map<string, ChatConnection>> };
const connections = ((globalThis as ProcessScope)[SLOT] ??= new WeakMap());

export function currentChatConnection(nativeScope: object, sessionId: string): ChatConnection | undefined {
	const connection = connections.get(nativeScope)?.get(sessionId);
	return connection?.signal.aborted ? undefined : connection;
}

export interface ChatConnectionLease {
	readonly connection: ChatConnection;
	close(): void;
}

export function openChatConnection(nativeScope: object, sessionId: string, credentials: ChatCredentials, scope: ChatScope, scopeChanged?: AbortSignal): ChatConnectionLease {
	const sessions = connections.get(nativeScope) ?? new Map<string, ChatConnection>();
	if (sessions.has(sessionId)) throw new Error("Chat connection is already active for this native session");
	connections.set(nativeScope, sessions);
	const lifetime = new AbortController();
	const signal = scopeChanged ? AbortSignal.any([lifetime.signal, scopeChanged]) : lifetime.signal;
	const connection: ChatConnection = { ...credentials, ...scope, sessionId, signal };
	sessions.set(sessionId, connection);
	return {
		connection,
		close() {
			if (sessions.get(sessionId) === connection) sessions.delete(sessionId);
			lifetime.abort();
		},
	};
}
