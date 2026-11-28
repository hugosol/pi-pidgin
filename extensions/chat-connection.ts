const SLOT: unique symbol = Symbol.for("my-agent-toolkit.herdr-chat-connection");

/** Transport-only authority for one admission. Native session transfer does not replace it. */
export interface ChatCredentials {
	readonly chatId: string;
	headers(): Record<string, string>;
}

export interface ChatConnection extends ChatCredentials {
	readonly signal: AbortSignal;
}

export function chatCredentials(chatId: string, token: string): ChatCredentials {
	return { chatId, headers: () => ({ "x-herdr-chat-id": chatId, authorization: `Bearer ${token}` }) };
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

export function openChatConnection(credentials: ChatCredentials): ChatConnectionLease {
	if (scope[SLOT] !== undefined) throw new Error("Chat connection is already active");
	const lifetime = new AbortController();
	const connection: ChatConnection = { ...credentials, signal: lifetime.signal };
	scope[SLOT] = connection;
	return {
		connection,
		close() {
			if (scope[SLOT] === connection) delete scope[SLOT];
			lifetime.abort();
		},
	};
}
