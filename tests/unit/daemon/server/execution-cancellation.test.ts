import { describe, expect, it, vi } from "vitest";
import {
	cancellationError,
	clientDisconnectedError,
	createExecutionCancellation,
	ExecutionInterrupted,
	interruptionError,
} from "../../../../src/daemon/server/executor/execution-cancellation.js";
import type { BrowserCommandRequest } from "../../../../src/daemon/shared/protocol.js";

function request(action: string, params: Record<string, string> = {}): BrowserCommandRequest {
	return { commandPath: "/tmp/cmd.js", params, command: { domain: "example.com", action } };
}

describe("createExecutionCancellation", () => {
	it("keeps cooperative and disconnect channels independent", () => {
		const cancellation = createExecutionCancellation();
		const onCooperative = vi.fn();
		const onDisconnect = vi.fn();
		cancellation.cooperative.addEventListener("abort", onCooperative);
		cancellation.disconnect.addEventListener("abort", onDisconnect);

		cancellation.cancel("cooperative");

		expect(cancellation.cooperative.aborted).toBe(true);
		expect(cancellation.disconnect.aborted).toBe(false);
		expect(cancellation.combined.aborted).toBe(true);
		expect(onCooperative).toHaveBeenCalledTimes(1);
		expect(onDisconnect).not.toHaveBeenCalled();
	});

	it("records the first cancellation with the stage observed at that moment", () => {
		const cancellation = createExecutionCancellation();
		cancellation.markStage("queued");
		cancellation.markStage("preparing");
		cancellation.cancel("cooperative");
		cancellation.markStage("handler");

		expect(cancellation.cause()).toEqual({ kind: "cooperative", stage: "preparing" });
	});

	it("does not let a later disconnect overwrite the first cause", () => {
		const cancellation = createExecutionCancellation();
		cancellation.cancel("cooperative");
		cancellation.cancel("disconnect");

		expect(cancellation.cause()).toEqual({ kind: "cooperative", stage: "queued" });
		expect(cancellation.disconnect.aborted).toBe(true);
	});

	it("notifies late subscribers immediately", () => {
		const cancellation = createExecutionCancellation();
		cancellation.cancel("disconnect");
		const listener = vi.fn();

		cancellation.onCancel(listener);

		expect(listener).toHaveBeenCalledWith({ kind: "disconnect", stage: "queued" });
	});

	it("stops notifying after unsubscribe", () => {
		const cancellation = createExecutionCancellation();
		const listener = vi.fn();
		const unsubscribe = cancellation.onCancel(listener);
		unsubscribe();
		cancellation.cancel("cooperative");

		expect(listener).not.toHaveBeenCalled();
	});

	it("escalates an external disconnect signal", () => {
		const socketClose = new AbortController();
		const cancellation = createExecutionCancellation({ onDisconnect: socketClose.signal });

		socketClose.abort();

		expect(cancellation.cause()).toEqual({ kind: "disconnect", stage: "queued" });
	});

	it("detaches the external disconnect listener on dispose", () => {
		const socketClose = new AbortController();
		const cancellation = createExecutionCancellation({ onDisconnect: socketClose.signal });

		cancellation.dispose();
		socketClose.abort();

		expect(cancellation.cause()).toBeNull();
	});

	it("records an external disconnect signal that was already aborted", () => {
		const socketClose = new AbortController();
		socketClose.abort();

		const cancellation = createExecutionCancellation({ onDisconnect: socketClose.signal });

		expect(cancellation.cause()).toEqual({ kind: "disconnect", stage: "queued" });
	});
});

describe("cancellationError", () => {
	it("maps disconnect to CLIENT_DISCONNECTED regardless of the command", () => {
		expect(
			cancellationError({ kind: "disconnect", stage: "handler" }, request("login", { wait: "true" })),
		).toMatchObject({ code: "CLIENT_DISCONNECTED" });
	});

	it("maps a cooperative cancel of login --wait to aborted", () => {
		const error = cancellationError({ kind: "cooperative", stage: "queued" }, request("login", { wait: "true" }));

		expect(error).toMatchObject({ code: "MANUAL_LOGIN_REQUIRED", reason: "aborted" });
	});

	it("maps other cooperative cancellations to COMMAND_CANCELLED", () => {
		expect(cancellationError({ kind: "cooperative", stage: "queued" }, request("logout"))).toMatchObject({
			code: "COMMAND_CANCELLED",
		});
		expect(
			cancellationError({ kind: "cooperative", stage: "queued" }, request("login", { wait: "false" })),
		).toMatchObject({ code: "COMMAND_CANCELLED" });
		expect(cancellationError({ kind: "cooperative", stage: "queued" }, request("login"))).toMatchObject({
			code: "COMMAND_CANCELLED",
		});
	});
});

describe("clientDisconnectedError", () => {
	it("carries the stable code", () => {
		expect(clientDisconnectedError()).toMatchObject({ code: "CLIENT_DISCONNECTED" });
	});
});

describe("interruptionError", () => {
	it("maps a cancellation interruption through the request contract", () => {
		const error = new ExecutionInterrupted({
			kind: "cancelled",
			cancellation: { kind: "cooperative", stage: "handler" },
		});

		expect(interruptionError(error, request("login", { wait: "true" }))).toMatchObject({
			code: "MANUAL_LOGIN_REQUIRED",
			reason: "aborted",
		});
	});

	it("maps a deadline interruption to COMMAND_TIMEOUT", () => {
		const error = new ExecutionInterrupted({ kind: "timeout" });

		expect(interruptionError(error, request("logout"))).toMatchObject({ code: "COMMAND_TIMEOUT" });
	});
});
