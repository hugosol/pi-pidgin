import { defineExtension } from "../../../framework/interface";
import { chatCredentials, openChatConnection } from "../../../extensions/chat-connection";
import { WorkflowRequests } from "../../../extensions/workflow-chat/common/requests";
import { ManagerActions } from "../../../extensions/workflow-chat/manager-chat/shared-logic/actions";
import { NodeReports } from "../../../extensions/workflow-chat/node-chat/shared-logic/report";
import { portDouble } from "../../framework/support/harness-port-double";

let fixtureId = 0;

/** Real framework configuration and Session observations, without any native tool schema. */
export function businessRoles(endpoint: string, native?: { readonly scope: object; readonly sessionId: string }) {
	const port = portDouble();
	let requests: WorkflowRequests | undefined;
	const binding = port.bind(defineExtension({
		id: `workflow-business-${++fixtureId}`,
		displayName: "Workflow business behavior",
		config: { fields: { endpoint: "non-empty-string", requestTimeoutMs: "milliseconds", collectTimeoutMs: "milliseconds", reportConfirmationTimeoutMs: "milliseconds", approveConfirmationTimeoutMs: "milliseconds" } },
	}), {
		config: { reader: () => `endpoint: ${JSON.stringify(endpoint)}\nrequestTimeoutMs: 2000\nreportConfirmationTimeoutMs: 20000\napproveConfirmationTimeoutMs: 45000\ncollectTimeoutMs: 3000\n` },
		factory: context => {
			requests = new WorkflowRequests(context);
			return {};
		},
	});
	if (!binding.bound || !requests) throw new Error(`Business fixture binding failed: ${port.diagnostics.join("; ")}`);
	const sessionId = native?.sessionId ?? "business-native-session";
	const nativeScope = native?.scope ?? {};
	port.deliverSession({ kind: "owner", key: "main:workflow-business" }, {
		session: { sessionId, kind: "main", unavailable: [] },
	});
	const lifetime = new AbortController();
	requests.enter(nativeScope, sessionId, lifetime.signal);
	const chatId = "business-chat";
	const authority = native ? undefined : openChatConnection(nativeScope, sessionId, chatCredentials(chatId, "business-test-token"), { business: true, roleReadiness: "transport-only" });
	return {
		sessionId, chatId,
		manager: new ManagerActions(requests),
		node: new NodeReports(requests),
		close() { authority?.close(); lifetime.abort(); },
	};
}
