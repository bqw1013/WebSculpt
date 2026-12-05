import { createCommandError, normalizeCommandError } from "../../../infra/command-error.js";
import {
	type BrowserCommandRequest,
	parseBrowserCommandRequest,
	type SocketRequest,
	type SocketResponse,
} from "../../shared/protocol.js";
import { DAEMON_LIMITS } from "../config/limits.js";
import { logEvent } from "../observability/logger.js";
import { recordExecutionEnd, recordExecutionStart } from "../observability/metrics.js";
import { getOpenPageCount } from "./browser-manager.js";
import { type ExecutionCancellation, ExecutionInterrupted, interruptionError } from "./execution-cancellation.js";
import { resolveBrowserExecutionPolicy } from "./execution-policy.js";
import { executeCommand } from "./executor.js";
import { createKeyedQueue } from "./keyed-queue.js";

let activeSessions = 0;
let executionCount = 0;

/**
 * Returns the number of accepted run sessions, including requests queued for
 * same-domain serialization.
 */
export function getActiveSessions(): number {
	return activeSessions;
}

/**
 * Returns the total number of accepted run requests since daemon startup.
 */
export function getExecutionCount(): number {
	return executionCount;
}

/** Per-server marker so a restart drain only triggers once. */
export interface RunDrainState {
	initiated: boolean;
}

export function createDrainState(): RunDrainState {
	return { initiated: false };
}

/** Callbacks and restart state used while handling a run request. */
export interface RunRequestHandlerOptions {
	isRestartPending?: () => boolean;
	/** Invoked once when a restart is pending and all active sessions have drained. */
	onRestartDrain?: () => void;
}

// Shared across connections so the per-domain auth-write lock spans the whole daemon.
const executionQueue = createKeyedQueue({ checkCapacity: assertPageCapacity });

function pageCapacityReached(): boolean {
	return getOpenPageCount() >= DAEMON_LIMITS.maxTotalPages;
}

function assertPageCapacity(): void {
	if (pageCapacityReached()) {
		throw createCommandError("DAEMON_PAGE_LIMIT", "Daemon page limit reached");
	}
}

function scheduleDrain(options: RunRequestHandlerOptions, drainState: RunDrainState): void {
	if (drainState.initiated) return;
	drainState.initiated = true;
	setImmediate(() => {
		options.onRestartDrain?.();
	});
}

function errorResponse(requestId: number, code: string, message: string): SocketResponse {
	return { id: requestId, error: { code, message } };
}

/**
 * Handles a single `run` request: validates metadata, enforces capacity and
 * restart rules, then executes the command under the keyed scheduling queue.
 *
 * The queue key comes from the execution policy, so only same-domain
 * authentication writes serialize. Capacity is re-checked after dequeue,
 * before any page is acquired. Cancellation that lands while queued is mapped
 * here; the executor maps cancellation after dequeue.
 */
export async function handleRunRequest(
	req: SocketRequest,
	options: RunRequestHandlerOptions,
	drainState: RunDrainState,
	requestId: number,
	cancellation: ExecutionCancellation,
): Promise<SocketResponse> {
	let request: BrowserCommandRequest;
	try {
		request = parseBrowserCommandRequest(req.params);
	} catch (error) {
		return { id: requestId, error: normalizeCommandError(error) };
	}

	if (options.isRestartPending?.()) {
		if (activeSessions === 0) {
			scheduleDrain(options, drainState);
		}
		return errorResponse(requestId, "DAEMON_RESTARTING", "Daemon is restarting");
	}

	if (pageCapacityReached()) {
		return errorResponse(requestId, "DAEMON_PAGE_LIMIT", "Daemon page limit reached");
	}

	if (activeSessions >= DAEMON_LIMITS.maxConcurrentSessions) {
		return errorResponse(requestId, "DAEMON_BUSY", "Daemon is at capacity");
	}

	const startTime = Date.now();
	logEvent("INFO", "req_start", { method: "run", commandPath: request.commandPath });
	executionCount++;
	activeSessions++;
	recordExecutionStart(activeSessions);
	let executionSuccess = false;
	try {
		const policy = resolveBrowserExecutionPolicy(request.command);
		const data = await executionQueue.run(policy.serializationKey, cancellation, () =>
			executeCommand(request, cancellation),
		);
		executionSuccess = true;
		logEvent("INFO", "req_end", { method: "run", duration_ms: Date.now() - startTime, success: true });
		return { id: requestId, result: { success: true, data } };
	} catch (error) {
		// The executor redacts secrets before throwing, so the normalized payload
		// is safe to log and send. Interruptions raised before the executor owns
		// the run, such as while queued, are converted here.
		const mapped = error instanceof ExecutionInterrupted ? interruptionError(error, request) : error;
		const payload = normalizeCommandError(mapped);
		logEvent("ERROR", "req_error", { method: "run", error_code: payload.code, error_message: payload.message });
		logEvent("INFO", "req_end", { method: "run", duration_ms: Date.now() - startTime, success: false });
		return { id: requestId, error: payload };
	} finally {
		activeSessions--;
		recordExecutionEnd(executionSuccess);
		if (options.isRestartPending?.() && activeSessions === 0) {
			scheduleDrain(options, drainState);
		}
	}
}
