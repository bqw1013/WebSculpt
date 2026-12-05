import { unlink } from "node:fs/promises";
import type { BrowserCommandRequest } from "../shared/protocol.js";
import { killDaemonProcess } from "./kill-process.js";
import { DAEMON_JSON, type DaemonState, readDaemonState } from "./state.js";
import { sendRequest } from "./transport.js";

/**
 * Client for communicating with the websculpt-daemon process over a local socket.
 */
export interface DaemonClient {
	/**
	 * Sends a run request carrying the command module path and its non-sensitive
	 * execution metadata to the daemon.
	 *
	 * Aborting `options.signal` requests a cooperative cancel on the same
	 * connection. An explicitly cancelled run is never retried.
	 */
	run(request: BrowserCommandRequest, options?: RunOptions): Promise<unknown>;
}

/** Optional cancellation for {@link DaemonClient.run}. */
export interface RunOptions {
	signal?: AbortSignal;
}

/**
 * Creates a DaemonClient backed by the given socket path.
 */
export function createClient(
	state: DaemonState,
	ensureClient: () => Promise<DaemonClient>,
	invalidateCache?: () => void,
): DaemonClient {
	const { socketPath, pid: recordedPid } = state;
	return {
		async run(request: BrowserCommandRequest, options: RunOptions = {}): Promise<unknown> {
			try {
				const result = await sendRequest(socketPath, "run", request, { signal: options.signal });
				// The daemon wraps successful results as { success: true, data: ... }
				if (result && typeof result === "object" && "success" in result) {
					return (result as { success: boolean; data: unknown }).data;
				}
				return result;
			} catch (err) {
				const message = (err as Error).message ?? "";
				const code = (err as Error & { code?: string }).code;

				if (options.signal?.aborted) {
					throw err;
				}
				// Detect unreachable daemon (connection refused, stale pipe, etc.)
				const unreachable =
					code === "DAEMON_UNREACHABLE" ||
					message.includes("ECONNREFUSED") ||
					message.includes("ENOENT") ||
					message.includes("EADDRINUSE");

				const shouldRetry = unreachable || code === "DAEMON_RESTARTING";

				if (shouldRetry) {
					invalidateCache?.();

					// For unreachable daemons, kill stale process and clear state
					// only if PID still matches. For DAEMON_RESTARTING the daemon
					// is already shutting down gracefully, so skip kill.
					if (unreachable) {
						const currentState = await readDaemonState();
						if (currentState) {
							if (currentState.pid === recordedPid) {
								await killDaemonProcess(currentState.pid);
								await unlink(DAEMON_JSON).catch(() => {});
							}
							// If PID does not match, another process restarted the daemon.
							// Do not kill the healthy daemon and do not clear daemon.json.
						}
					}

					// Retry once with a fresh daemon
					const freshClient = await ensureClient();
					return await freshClient.run(request, options);
				}

				throw err;
			}
		},
	};
}
