const SLOT: unique symbol = Symbol.for("pi-pidgin.herdr-chat-connection");

/** Transport-only credentials issued for one admission. */
export interface ChatCredentials {
	readonly chatId: string;
	headers(): Record<string, string>;
	redact(text: string): string;
}

export interface ChatConnection extends ChatCredentials {
	readonly sessionId: string;
	readonly signal: AbortSignal;
	/** Managed launch expects the roles loaded by the launcher; later entries discover current roles. */
	readonly roleReadiness: "required" | "discover" | "transport-only";
}

export function chatCredentials(chatId: string, token: string): ChatCredentials {
	return {
		chatId,
		headers: () => ({ "x-herdr-chat-id": chatId, authorization: `Bearer ${token}` }),
		redact: text => text.includes(token) ? text.split(token).join("[redacted]") : text,
	};
}

type ProcessScope = typeof globalThis & { [SLOT]?: ChatConnection };
const scope = globalThis as ProcessScope;

export function currentChatConnection(): ChatConnection | undefined {
	return scope[SLOT];
}

export interface ChatConnectionLease {
	readonly connection: ChatConnection;
	close(): void;
}

export function openChatConnection(sessionId: string, credentials: ChatCredentials, roleReadiness: ChatConnection["roleReadiness"]): ChatConnectionLease {
	if (scope[SLOT] !== undefined) throw new Error("Chat connection is already active");
	const lifetime = new AbortController();
	const connection: ChatConnection = { ...credentials, sessionId, signal: lifetime.signal, roleReadiness };
	scope[SLOT] = connection;
	return {
		connection,
		close() {
			if (scope[SLOT] === connection) delete scope[SLOT];
			lifetime.abort();
		},
	};
}
