import { createConnection } from "node:net";
import { commandErrorFromPayload } from "../../infra/command-error.js";
import { type SocketResponse, splitLines } from "./protocol.js";

// Communication fallback, not the command budget. The daemon deadline starts
// after dequeue and includes bounded cleanup, so this timer must be longer than
// that budget to let the structured COMMAND_TIMEOUT return first. Queue wait on
// same-domain auth writes is outside both budgets and can still outlast it.
const REQUEST_TIMEOUT_MS = 25 * 60 * 1000; // 25 minutes

const RUN_REQUEST_ID = 1;
const CANCEL_REQUEST_ID = 2;

/** Optional cooperative cancellation for a request. */
export interface SendRequestOptions {
	/** Requests a same-connection cancel when aborted; the run result is still awaited. */
	signal?: AbortSignal;
}

/**
 * Sends a single JSON-RPC-style request to the daemon over its local socket.
 *
 * For run requests, aborting `options.signal` sends a `cancel` targeting the
 * run on the same connection. The acknowledgement uses a distinct request ID
 * and is never treated as the run result. Only the response matching the run
 * request ID settles this promise.
 */
export function sendRequest(
	socketPath: string,
	method: string,
	params: unknown,
	options: SendRequestOptions = {},
): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(socketPath);
		const { signal } = options;
		let buffer = "";
		let settled = false;
		let cancelSent = false;
		let connected = false;

		const timeout = setTimeout(() => {
			if (settled) return;
			settled = true;
			cleanup();
			socket.destroy();
			const error = new Error("Socket request timed out");
			(error as Error & { code: string }).code = "SOCKET_TIMEOUT";
			reject(error);
		}, REQUEST_TIMEOUT_MS);

		const cleanup = (): void => {
			clearTimeout(timeout);
			signal?.removeEventListener("abort", onAbort);
		};

		const settle = (fn: () => void): void => {
			if (settled) return;
			settled = true;
			cleanup();
			socket.destroy();
			fn();
		};

		const sendCancel = (): void => {
			// The run request must be written first; an abort before connect is
			// re-checked by the connect handler after the run write.
			if (settled || cancelSent || !connected) return;
			cancelSent = true;
			socket.write(
				`${JSON.stringify({ id: CANCEL_REQUEST_ID, method: "cancel", params: { requestId: RUN_REQUEST_ID } })}\n`,
			);
		};

		const onAbort = (): void => sendCancel();
		signal?.addEventListener("abort", onAbort, { once: true });

		socket.setEncoding("utf-8");

		socket.on("connect", () => {
			connected = true;
			socket.write(`${JSON.stringify({ id: RUN_REQUEST_ID, method, params })}\n`);
			if (signal?.aborted) {
				sendCancel();
			}
		});

		socket.on("data", (data: string) => {
			buffer += data;
			let lines: string[];
			[lines, buffer] = splitLines(buffer);

			for (const line of lines) {
				if (!line.trim() || settled) continue;
				let response: SocketResponse;
				try {
					response = JSON.parse(line) as SocketResponse;
				} catch {
					// Ignore non-JSON lines.
					continue;
				}

				if (response.id === CANCEL_REQUEST_ID || response.id !== RUN_REQUEST_ID) {
					continue;
				}

				settle(() => {
					if (response.error) {
						reject(commandErrorFromPayload(response.error));
					} else {
						resolve(response.result);
					}
				});
				return;
			}
		});

		socket.on("error", (err) => {
			settle(() => reject(err));
		});

		socket.on("close", () => {
			settle(() => reject(new Error("Socket closed before response received")));
		});
	});
}
