import { connectBotPi } from "./pi-assembly";
import { AUTOMATIC_STARTUP_POLICY } from "./startup-modes";

export function automaticConnectBotPi(entrypoint: string) {
	return connectBotPi(AUTOMATIC_STARTUP_POLICY, entrypoint);
}
