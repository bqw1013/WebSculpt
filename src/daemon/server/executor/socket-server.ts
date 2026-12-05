import { createServer, type Server, type Socket } from "node:net";
import { type SocketRequest, type SocketResponse, splitLines } from "../../shared/protocol.js";
import { DAEMON_LIMITS } from "../config/limits.js";
import { getOpenPageCount, isBrowserConnected, isBrowserLazy } from "./browser-manager.js";
import {
	createDrainState,
	getActiveSessions,
	getExecutionCount,
	handleRunRequest,
	type RunRequestHandlerOptions,
} from "./run-request-handler.js";

export { getActiveSessions, getExecutionCount } from "./run-request-handler.js";

export interface SocketServerOptions {
	onStop?: () => void;
	onActivity?: () => void;
	isRestartPending?: () => boolean;
	isDegraded?: () => boolean;
}

let startupTime = Date.now();

async function handleHealthRequest(requestId: number, options: SocketServerOptions): Promise<SocketResponse> {
	// Use isBrowserConnected to avoid triggering a lazy connection on health checks.
	const connected = isBrowserConnected();
	const lazy = isBrowserLazy();
	let pages = 0;
	if (connected) {
		try {
			pages = getOpenPageCount();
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

async function handleRequest(
	req: SocketRequest,
	options: SocketServerOptions,
	runOptions: RunRequestHandlerOptions,
	drainState: ReturnType<typeof createDrainState>,
	signal: AbortSignal,
): Promise<SocketResponse> {
	options.onActivity?.();

	const requestId = typeof req.id === "number" ? req.id : -1;

	switch (req.method) {
		case "run":
			return handleRunRequest(req, runOptions, drainState, requestId, signal);

		case "health":
			return handleHealthRequest(requestId, options);

		case "stop":
			// Schedule shutdown after returning the response so the client receives it.
			setImmediate(() => {
				options.onStop?.();
			});
			return { id: requestId, result: { shuttingDown: true } };

		default:
			return {
				id: requestId,
				error: { message: `Unknown method: ${req.method}`, code: "UNKNOWN_METHOD" },
			};
	}
}

/**
 * Creates a net.Server that listens on the given local socket path
 * and communicates via newline-delimited JSON (NDJSON).
 *
 * Owns connection framing, request IDs, abort control, and the health/stop
 * handlers. Run requests are delegated to the run-request handler.
 */
export function createSocketServer(socketPath: string, options: SocketServerOptions = {}): Server {
	startupTime = Date.now();
	const drainState = createDrainState();
	const runOptions: RunRequestHandlerOptions = {
		isRestartPending: options.isRestartPending,
		onRestartDrain: () => options.onStop?.(),
	};

	const server = createServer((socket: Socket) => {
		let buffer = "";
		const activeRequests = new Set<AbortController>();

		const dispatchRequest = (req: SocketRequest): void => {
			const controller = new AbortController();
			activeRequests.add(controller);
			handleRequest(req, options, runOptions, drainState, controller.signal)
				.then((response) => {
					if (!socket.destroyed) {
						socket.write(`${JSON.stringify(response)}\n`);
					}
				})
				.catch((err: Error) => {
					if (!socket.destroyed) {
						const response: SocketResponse = {
							id: req.id,
							error: { message: err.message, code: "INTERNAL_ERROR" },
						};
						socket.write(`${JSON.stringify(response)}\n`);
					}
				})
				.finally(() => {
					activeRequests.delete(controller);
				});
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
					const response: SocketResponse = {
						id: -1,
						error: { message: "Invalid JSON", code: "PARSE_ERROR" },
					};
					socket.write(`${JSON.stringify(response)}\n`);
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
			for (const controller of activeRequests) {
				controller.abort();
			}
			activeRequests.clear();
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
