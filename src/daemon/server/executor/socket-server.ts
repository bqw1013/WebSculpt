import { createServer, type Server, type Socket } from "node:net";
import { normalizeCommandError } from "../../../infra/command-error.js";
import {
	parseCancelRequestParams,
	type SocketRequest,
	type SocketResponse,
	splitLines,
} from "../../shared/protocol.js";
import { DAEMON_LIMITS } from "../config/limits.js";
import type { BrowserManager } from "./browser-manager.js";
import { createExecutionCancellation, type ExecutionCancellation } from "./execution-cancellation.js";
import {
	createDrainState,
	createRunRequestHandler,
	getActiveSessions,
	getExecutionCount,
} from "./run-request-handler.js";

export { getActiveSessions, getExecutionCount } from "./run-request-handler.js";

/** Options for creating a daemon socket server. */
export interface SocketServerOptions {
	/** Browser manager used for capacity checks, health, and command execution. */
	browserManager: BrowserManager;
	onStop?: () => void;
	onActivity?: () => void;
	isRestartPending?: () => boolean;
	isDegraded?: () => boolean;
}

let startupTime = Date.now();

async function handleHealthRequest(requestId: number, options: SocketServerOptions): Promise<SocketResponse> {
	// Use isConnected to avoid triggering a lazy connection on health checks.
	const connected = options.browserManager.isConnected();
	const lazy = options.browserManager.isLazy();
	let pages = 0;
	if (connected) {
		try {
			pages = options.browserManager.getOpenPageCount();
		} catch {
			pages = 0;
		}
	}
	const mem = process.memoryUsage();
	const uptime = Math.floor((Date.now() - startupTime) / 1000);

	return {
		id: requestId,
		result: {
			pid: process.pid,
			uptime,
			healthy: true,
			degraded: options.isDegraded?.() ?? false,
			browser: { connected, lazy, pages },
			sessions: {
				active: getActiveSessions(),
				max: DAEMON_LIMITS.maxConcurrentSessions,
				total: getExecutionCount(),
			},
			resources: {
				rssMB: Math.round(mem.rss / 1024 / 1024),
				heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
				heapTotalMB: Math.round(mem.heapTotal / 1024 / 1024),
			},
			limits: { ...DAEMON_LIMITS },
		},
	};
}

function requestIdOf(req: SocketRequest): number {
	return typeof req.id === "number" ? req.id : -1;
}

/**
 * Creates a net.Server that listens on the given local socket path
 * and communicates via newline-delimited JSON (NDJSON).
 *
 * Owns connection framing, request IDs, per-connection cancellation, and the
 * health/stop handlers. Run requests are indexed by request ID so a `cancel`
 * can target exactly one run on the same connection; socket close escalates
 * every active run through the disconnect channel. Health and stop requests
 * never enter that index.
 */
export function createSocketServer(socketPath: string, options: SocketServerOptions): Server {
	startupTime = Date.now();
	const drainState = createDrainState();
	const runHandler = createRunRequestHandler(
		{
			browserManager: options.browserManager,
			isRestartPending: options.isRestartPending,
			onRestartDrain: () => options.onStop?.(),
		},
		drainState,
	);

	const server = createServer((socket: Socket) => {
		let buffer = "";
		const connectionAbort = new AbortController();
		const activeRuns = new Map<number, ExecutionCancellation>();

		const writeResponse = (response: SocketResponse): void => {
			if (!socket.destroyed) {
				socket.write(`${JSON.stringify(response)}\n`);
			}
		};

		const dispatchRun = (req: SocketRequest): void => {
			const requestId = req.id;
			if (activeRuns.has(requestId)) {
				writeResponse({
					id: requestId,
					error: { code: "DUPLICATE_REQUEST_ID", message: `Run request ${requestId} is already active` },
				});
				return;
			}
			const cancellation = createExecutionCancellation({ onDisconnect: connectionAbort.signal });
			activeRuns.set(requestId, cancellation);
			runHandler(req, requestId, cancellation)
				.then(writeResponse)
				.catch((err: Error) => {
					writeResponse({ id: requestId, error: { message: err.message, code: "INTERNAL_ERROR" } });
				})
				.finally(() => {
					activeRuns.delete(requestId);
					cancellation.dispose();
				});
		};

		const dispatchCancel = (req: SocketRequest): void => {
			let target: number;
			try {
				target = parseCancelRequestParams(req.params);
			} catch (error) {
				writeResponse({ id: requestIdOf(req), error: normalizeCommandError(error) });
				return;
			}
			const cancellation = activeRuns.get(target);
			if (cancellation) {
				cancellation.cancel("cooperative");
			}
			writeResponse({ id: requestIdOf(req), result: { cancelled: cancellation !== undefined } });
		};

		const dispatchRequest = (req: SocketRequest): void => {
			options.onActivity?.();

			switch (req.method) {
				case "run":
					if (typeof req.id !== "number") {
						writeResponse({
							id: -1,
							error: { code: "INVALID_REQUEST_ID", message: "Run requests require a numeric id" },
						});
						return;
					}
					dispatchRun(req);
					return;

				case "cancel":
					dispatchCancel(req);
					return;

				case "health":
					handleHealthRequest(requestIdOf(req), options)
						.then(writeResponse)
						.catch((error: Error) => {
							writeResponse({
								id: requestIdOf(req),
								error: { message: error.message, code: "INTERNAL_ERROR" },
							});
						});
					return;

				case "stop":
					// Schedule shutdown after returning the response so the client receives it.
					setImmediate(() => {
						options.onStop?.();
					});
					writeResponse({ id: requestIdOf(req), result: { shuttingDown: true } });
					return;

				default:
					writeResponse({
						id: requestIdOf(req),
						error: { message: `Unknown method: ${req.method}`, code: "UNKNOWN_METHOD" },
					});
			}
		};

		socket.setEncoding("utf-8");

		socket.on("data", (data: string) => {
			buffer += data;
			let lines: string[];
			[lines, buffer] = splitLines(buffer);

			for (const line of lines) {
				if (!line.trim()) continue;

				let req: SocketRequest;
				try {
					req = JSON.parse(line) as SocketRequest;
				} catch {
					writeResponse({ id: -1, error: { message: "Invalid JSON", code: "PARSE_ERROR" } });
					continue;
				}

				// Dispatch asynchronously to keep the socket responsive to further data.
				dispatchRequest(req);
			}
		});

		socket.on("end", () => {
			// Process any remaining data that did not end with a newline.
			if (buffer.trim()) {
				try {
					const req = JSON.parse(buffer) as SocketRequest;
					dispatchRequest(req);
				} catch {
					// Ignore trailing incomplete JSON.
				}
			}
			buffer = "";
		});

		socket.on("close", () => {
			// A closed connection can no longer cancel or receive results; every
			// active run is escalated through its disconnect channel.
			connectionAbort.abort();
		});

		socket.on("error", (err) => {
			// Socket errors are logged but not fatal to the daemon.
			console.error("Socket error:", err.message);
		});
	});

	server.listen(socketPath, () => {
		console.error(`Daemon listening on ${socketPath}`);
	});

	return server;
}
