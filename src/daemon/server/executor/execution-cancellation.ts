import { commandCancelledError, createCommandError } from "../../../infra/command-error.js";
import { type BrowserCommandRequest, isManualLoginWait } from "../../shared/protocol.js";

/** Channel that requested cancellation. */
export type CancellationKind = "cooperative" | "disconnect";

/** Lifecycle stage in which cancellation was first observed. */
export type ExecutionStage = "queued" | "preparing" | "handler" | "cleanup" | "settled";

/** First cancellation observed for one run. */
export interface ExecutionCancelled {
	kind: CancellationKind;
	stage: ExecutionStage;
}

/** Why a run was interrupted internally. */
export type InterruptionCause = { kind: "cancelled"; cancellation: ExecutionCancelled } | { kind: "timeout" };

/** Internal interruption; never sent to a client directly. */
export class ExecutionInterrupted extends Error {
	constructor(readonly interruption: InterruptionCause) {
		super(interruption.kind === "timeout" ? "Command execution timed out" : "Command execution was cancelled");
		this.name = "ExecutionInterrupted";
	}
}

/**
 * Per-run cancellation state.
 *
 * `cooperative` is driven by an explicit client cancel; `disconnect` is driven
 * by socket close or transport loss. They stay independent so a disconnect also
 * stops a run that was never cooperatively cancelled, while `cause()` keeps the
 * first observed reason.
 */
export interface ExecutionCancellation {
	readonly cooperative: AbortSignal;
	readonly disconnect: AbortSignal;
	/** Aborts on either channel; for callers that only need to stop working. */
	readonly combined: AbortSignal;
	/** First cancellation, or null while the run is still live. */
	cause(): ExecutionCancelled | null;
	markStage(stage: ExecutionStage): void;
	cancel(kind: CancellationKind): void;
	/** Subscribes to the first cancellation; fires immediately if already cancelled. */
	onCancel(listener: (cancellation: ExecutionCancelled) => void): () => void;
	/** Detaches the external disconnect listener once the run has settled. */
	dispose(): void;
}

/** Creates the two-channel cancellation handle for one run request. */
export function createExecutionCancellation(options: { onDisconnect?: AbortSignal } = {}): ExecutionCancellation {
	const cooperative = new AbortController();
	const disconnect = new AbortController();
	let stage: ExecutionStage = "queued";
	let recorded: ExecutionCancelled | null = null;
	const listeners = new Set<(cancellation: ExecutionCancelled) => void>();

	const record = (kind: CancellationKind): void => {
		if (recorded) return;
		recorded = { kind, stage };
		for (const listener of listeners) {
			listener(recorded);
		}
		listeners.clear();
	};

	cooperative.signal.addEventListener("abort", () => record("cooperative"), { once: true });
	disconnect.signal.addEventListener("abort", () => record("disconnect"), { once: true });
	const onExternalDisconnect = (): void => disconnect.abort();
	options.onDisconnect?.addEventListener("abort", onExternalDisconnect, { once: true });
	if (options.onDisconnect?.aborted) {
		disconnect.abort();
	}

	return {
		cooperative: cooperative.signal,
		disconnect: disconnect.signal,
		combined: AbortSignal.any([cooperative.signal, disconnect.signal]),
		cause: () => recorded,
		markStage(next) {
			if (recorded === null) stage = next;
		},
		cancel(kind) {
			if (kind === "cooperative") {
				cooperative.abort();
			} else {
				disconnect.abort();
			}
		},
		onCancel(listener) {
			if (recorded) {
				listener(recorded);
				return () => {};
			}
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		dispose() {
			options.onDisconnect?.removeEventListener("abort", onExternalDisconnect);
		},
	};
}

/** Maps a cancellation to the user-facing error for this request. */
export function cancellationError(cancellation: ExecutionCancelled, request: BrowserCommandRequest): Error {
	if (cancellation.kind === "disconnect") {
		return clientDisconnectedError();
	}
	if (isManualLoginWait(request.command.action, request.params)) {
		return createCommandError("MANUAL_LOGIN_REQUIRED", "Manual login was cancelled before completion", {
			reason: "aborted",
		});
	}
	return commandCancelledError();
}

/** Maps an internal interruption to the user-facing error for this request. */
export function interruptionError(error: ExecutionInterrupted, request: BrowserCommandRequest): Error {
	const { interruption } = error;
	if (interruption.kind === "timeout") {
		return createCommandError("COMMAND_TIMEOUT", "Command execution timed out");
	}
	return cancellationError(interruption.cancellation, request);
}

/** Error returned when the connection owning a run goes away. */
export function clientDisconnectedError(): Error {
	return createCommandError("CLIENT_DISCONNECTED", "Client disconnected before command completed");
}
