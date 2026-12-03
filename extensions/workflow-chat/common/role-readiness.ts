import { setTimeout as delay } from "node:timers/promises";
import type { InputReadinessDelivery, InputReadinessResult } from "../../../framework/interface";
import { currentChatConnection } from "../../chat-connection";
import type { WorkflowRequests } from "./requests";

type Role = "chief" | "manager" | "node" | "delegated";

const NO_ASSOCIATION = { chief: "chief-not-current", manager: "manager-unassociated", node: "node-unassociated" } as const;
const object = (value: unknown): Record<string, unknown> | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** Publish only the small set of role identifiers that are useful in a later turn. Never replay launch input. */
function contextFor(role: Role, value: unknown, chatId: string): string | undefined {
	const body = object(value);
	if (!body) return undefined;
	const id = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
	switch (role) {
		case "chief": {
			const current = object(body.current);
			return current?.chatId === chatId && current.phase === "registered" && id(current.claimId)
				? `当前会话的已确认角色：chief（Chat ${JSON.stringify(chatId)}）。` : undefined;
		}
		case "manager": {
			const runId = object(body.snapshot)?.id;
			return id(runId) ? `当前会话的已确认角色：Run ${JSON.stringify(runId)} 的管理者。用 run status 读取当前工作现场。` : undefined;
		}
		case "node":
			return id(body.runId) && id(body.nodeId) && id(body.executionId)
				? `当前会话的已确认角色：Run ${JSON.stringify(body.runId)} 的节点执行者，节点 ${JSON.stringify(body.nodeId)}，执行 ${JSON.stringify(body.executionId)}。` : undefined;
		case "delegated": {
			if (!Array.isArray(body.delegations)) return undefined;
			const records = body.delegations.map(object).filter(record => record?.chatId === chatId && id(record.id));
			return records.length === 1 ? `当前会话的已确认角色：chief 委派 ${JSON.stringify(records[0]?.id)} 的报告发送者。` : undefined;
		}
	}
}

const ROLE_ROUTES = { chief: "/api/chief/qualify", manager: "/api/workflow/manager/status", node: "/api/workflow/node/context" } as const;

export async function waitForRole(requests: WorkflowRequests, role: Role, delivery: InputReadinessDelivery): Promise<InputReadinessResult> {
	const sessionId = delivery.session.sessionId;
	const connection = currentChatConnection();
	if (connection?.sessionId !== sessionId || connection.roleReadiness === "transport-only") return true;
	const signal = AbortSignal.any([delivery.signal, connection.signal]);
	while (!signal.aborted) {
		const result = role === "delegated"
			? await requests.get(sessionId, `/api/chief/delegations?chatId=${encodeURIComponent(connection.chatId)}`, signal)
			: await requests.post(sessionId, ROLE_ROUTES[role], {}, signal);
		if (signal.aborted) return false;
		if (!result.isError) {
			const context = contextFor(role, result.body, connection.chatId);
			if (context !== undefined) return { validWhile: connection.signal, systemContext: connection.redact(context) };
		}
		const body = object(result.body);
		const unassociated = role === "delegated" ? !result.isError && Array.isArray(body?.delegations) && body.delegations.length === 0
			: result.isError && (body?.code ?? object(body?.error)?.kind) === NO_ASSOCIATION[role];
		if (unassociated && connection.roleReadiness === "discover") return { validWhile: connection.signal };
		if (!unassociated && body?.code !== "chat-offline") return false;
		// Read-only polling: publication of registration can precede the authoritative role write.
		try { await delay(100, undefined, { signal }); } catch { return false; }
	}
	return false;
}
