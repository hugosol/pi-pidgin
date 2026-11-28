import { setPanelRequestForTest } from "../../../extensions/connect-bot/shared-logic/panel/client";
import { botSessions, stopLocalEffects } from "../../../extensions/connect-bot/shared-logic/session/session";
import type { HttpRequestOptions } from "../../../framework/interface/general/http";

export { EVENTS_PATH, setPanelRequestForTest, type PanelRequest } from "../../../extensions/connect-bot/shared-logic/panel/client";

export function registered(onlineCount = 1, chatId = "test-chat", token = "test-token") {
	return { outcome: "registered", onlineCount, chatId, token, historySaved: true };
}

export interface WireEnvelope {
	readonly sessionId?: string;
	readonly chatId?: string;
	readonly kind: string;
	readonly data?: unknown;
}

export function envelopeOf({ init }: { readonly init: HttpRequestOptions; readonly url?: string }): WireEnvelope {
	const event = JSON.parse(init.body ?? "") as WireEnvelope;
	const headers = new Headers(init.headers);
	if (event.kind === "register" || event.kind.startsWith("launch_")) {
		if (!event.sessionId || event.chatId || headers.has("authorization") || headers.has("x-herdr-chat-id")) {
			throw new Error("invalid bootstrap envelope");
		}
	} else if (!event.chatId || event.sessionId || headers.get("x-herdr-chat-id") !== event.chatId || !headers.get("authorization")?.startsWith("Bearer ")) {
		throw new Error("invalid authenticated Chat envelope");
	}
	return event;
}

// Each case models a separate native process even when Bun runs them in one process.
export function cleanupPanelTest(): void {
	const current = botSessions.current;
	if (current) stopLocalEffects(current.ownerKey);
	setPanelRequestForTest(null);
}
