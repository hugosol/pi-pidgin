import { fileURLToPath } from "node:url";
import { ConfigLoadError, readConfigDocument } from "./config";
import { isPlainMapping } from "./assembly";

export interface InitializationPolicy {
	readonly maxRetries: number;
	readonly timeoutMs: number;
	readonly retryDelayMs: number;
}

const DEFAULT_POLICY: InitializationPolicy = { maxRetries: 2, timeoutMs: 15_000, retryDelayMs: 250 };
const CONFIG_PATH = fileURLToPath(new URL("../config.yaml", import.meta.url));
let loaded: InitializationPolicy | undefined;

/** Read the shared file with the framework's normal configuration reader, once per process. */
export function initializationPolicy(): InitializationPolicy {
	if (loaded !== undefined) return loaded;
	const fields = readConfigDocument(CONFIG_PATH)?.initialization;
	if (fields === undefined) return (loaded = DEFAULT_POLICY);
	if (!isPlainMapping(fields)) throw new ConfigLoadError("framework initialization must be a mapping");
	const integer = (field: keyof InitializationPolicy, min: number, max: number): number => {
		const value = field in fields ? fields[field] : DEFAULT_POLICY[field];
		if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
			throw new ConfigLoadError(`framework initialization.${field} must be an integer from ${min} to ${max}`);
		}
		return value;
	};
	return (loaded = {
		maxRetries: integer("maxRetries", 0, 100),
		timeoutMs: integer("timeoutMs", 1, 2_147_483_647),
		retryDelayMs: integer("retryDelayMs", 1, 2_147_483_647),
	});
}
