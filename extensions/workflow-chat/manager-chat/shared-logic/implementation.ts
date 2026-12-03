import { defineImplementation } from "../../../../framework/interface";
import { WorkflowRequests } from "../../common/requests";
import { ManagerActions } from "./actions";
import { MANAGER_TOOLS } from "./tools";

interface ManagerState {
	readonly requests: WorkflowRequests;
	readonly operations: ManagerActions;
}

export const MANAGER_IMPLEMENTATION = defineImplementation<ManagerState>({
	create: context => {
		const requests = new WorkflowRequests(context);
		return { requests, operations: new ManagerActions(requests) };
	},
	initialize: (state, delivery) => state.requests.enter(delivery.session.sessionId, delivery.signal),
	tools: MANAGER_TOOLS,
});
