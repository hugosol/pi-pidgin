import { connectBotPi } from "./pi-assembly";
import { MANUAL_STARTUP_POLICY } from "./startup-modes";

export function manualConnectBotPi(entrypoint: string) {
	return connectBotPi(MANUAL_STARTUP_POLICY, entrypoint);
}

export default manualConnectBotPi(import.meta.url);
