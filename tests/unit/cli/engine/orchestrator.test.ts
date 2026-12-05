import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedCommand } from "../../../../src/cli/engine/contract.js";

vi.mock("../../../../src/cli/engine/execution/dispatcher.js", () => ({
	runCommand: vi.fn(),
}));

vi.mock("../../../../src/infra/store.js", () => ({
	appendLog: vi.fn().mockResolvedValue(undefined),
}));

import { runCommand } from "../../../../src/cli/engine/execution/dispatcher.js";
import { executeCommand } from "../../../../src/cli/engine/execution/orchestrator.js";
import { appendLog } from "../../../../src/infra/store.js";

const resolved: ResolvedCommand = {
	manifest: {
		id: "test/cmd",
		domain: "test",
		action: "cmd",
		description: "Test command",
		requiresBrowser: false,
	},
	commandPath: "/tmp/cmd.js",
	source: "user",
	runtime: "node",
};

function codedError(code: string, message: string, extra: Record<string, unknown> = {}): Error {
	const error = new Error(message) as Error & Record<string, unknown>;
	error.code = code;
	Object.assign(error, extra);
	return error;
}

describe("executeCommand", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("returns a successful result and logs it", async () => {
		vi.mocked(runCommand).mockResolvedValue({ items: [1, 2] });

		const result = await executeCommand(resolved, { query: "x" });

		expect(result).toMatchObject({ success: true, command: "test/cmd", data: { items: [1, 2] } });
		expect(appendLog).toHaveBeenCalledWith({
			time: expect.any(String),
			domain: "test",
			action: "cmd",
			result,
		});
	});

	it("normalizes a generic error to COMMAND_EXECUTION_ERROR", async () => {
		vi.mocked(runCommand).mockRejectedValue(new Error("boom"));

		const result = await executeCommand(resolved, {});

		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error).toEqual({ code: "COMMAND_EXECUTION_ERROR", message: "boom" });
	});

	it("preserves code and message for coded errors", async () => {
		vi.mocked(runCommand).mockRejectedValue(codedError("AUTH_REQUIRED", "Please log in"));

		const result = await executeCommand(resolved, {});

		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error).toEqual({ code: "AUTH_REQUIRED", message: "Please log in" });
	});

	it("keeps allowlisted domain and field for SECRET_NOT_FOUND", async () => {
		vi.mocked(runCommand).mockRejectedValue(
			codedError("SECRET_NOT_FOUND", "Missing password", { domain: "example.com", field: "password" }),
		);

		const result = await executeCommand(resolved, {});

		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error).toEqual({
			code: "SECRET_NOT_FOUND",
			message: "Missing password",
			domain: "example.com",
			field: "password",
		});
	});

	it("drops custom properties outside the allowlist", async () => {
		vi.mocked(runCommand).mockRejectedValue(
			codedError("SECRETS_UNAVAILABLE", "Vault locked", { stderr: "raw output", domain: "example.com" }),
		);

		const result = await executeCommand(resolved, {});

		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error).toEqual({ code: "SECRETS_UNAVAILABLE", message: "Vault locked" });
	});

	it("logs the normalized error rather than the raw throw", async () => {
		vi.mocked(runCommand).mockRejectedValue(
			codedError("SECRET_NOT_FOUND", "Missing username", { domain: "example.com", field: "username", secret: "x" }),
		);

		await executeCommand(resolved, {});

		const logged = vi.mocked(appendLog).mock.calls[0]?.[0];
		expect(logged?.result).toMatchObject({
			success: false,
			error: { code: "SECRET_NOT_FOUND", message: "Missing username", domain: "example.com", field: "username" },
		});
		expect(JSON.stringify(logged)).not.toContain('"secret"');
	});

	it("normalizes non-Error throws", async () => {
		vi.mocked(runCommand).mockRejectedValue("plain failure");

		const result = await executeCommand(resolved, {});

		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error).toEqual({ code: "COMMAND_EXECUTION_ERROR", message: "plain failure" });
	});
});

describe("executeCommand manual login errors", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("keeps allowlisted loginUrl and reason for MANUAL_LOGIN_REQUIRED", async () => {
		vi.mocked(runCommand).mockRejectedValue(
			codedError("MANUAL_LOGIN_REQUIRED", "scan to sign in", {
				loginUrl: "https://example.com/login",
				reason: "timeout",
				secret: "leak",
			}),
		);

		const result = await executeCommand(resolved, {});

		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error).toEqual({
			code: "MANUAL_LOGIN_REQUIRED",
			message: "scan to sign in",
			loginUrl: "https://example.com/login",
			reason: "timeout",
		});
	});
});
