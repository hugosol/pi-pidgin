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
const DEFAULT_INPUT_READINESS_MS = 15_000;
let loaded: InitializationPolicy | undefined;
let inputTimeoutMs: number | undefined;
let configured: Readonly<Record<string, unknown>> | null | undefined;

function sharedDocument(): Readonly<Record<string, unknown>> | null {
	return configured === undefined ? (configured = readConfigDocument(CONFIG_PATH) ?? null) : configured;
}

/** Stay below OMP's native input-handler deadline; Pi awaits the hook directly. */
export function inputReadinessTimeoutMs(): number {
	if (inputTimeoutMs !== undefined) return inputTimeoutMs;
	const value = sharedDocument()?.inputReadinessTimeoutMs ?? DEFAULT_INPUT_READINESS_MS;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 25_000) {
		throw new ConfigLoadError("framework inputReadinessTimeoutMs must be an integer from 1 to 25000");
	}
	return (inputTimeoutMs = value);
}

/** Read the shared file with the framework's normal configuration reader, once per process. */
export function initializationPolicy(): InitializationPolicy {
	if (loaded !== undefined) return loaded;
	const fields = sharedDocument()?.initialization;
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
