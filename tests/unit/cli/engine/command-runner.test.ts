import { describe, expect, it, vi } from "vitest";
import { installWaitCancellation, runCommand } from "../../../../src/cli/engine/execution/dispatcher.js";

vi.mock("../../../../src/daemon/client/index.js", () => ({
	ensureDaemonClient: vi.fn(),
}));

import { ensureDaemonClient } from "../../../../src/daemon/client/index.js";

const mockManifest = (runtime: string) => ({
	id: "test-command",
	domain: "test",
	action: "cmd",
	description: "Test command",
	runtime,
	parameters: [],
});

describe("runCommand browser request metadata", () => {
	it("sends command path, params, cwd, and command identity to the daemon client", async () => {
		const mockRun = vi.fn().mockResolvedValue("ok");
		vi.mocked(ensureDaemonClient).mockResolvedValue({ run: mockRun });

		await runCommand(mockManifest("browser") as never, "/tmp/cmd.js", {});

		expect(mockRun).toHaveBeenCalledWith({
			commandPath: "/tmp/cmd.js",
			params: {},
			cwd: process.cwd(),
			command: { domain: "test", action: "cmd" },
		});
	});

	it("forwards the secrets declaration when the manifest declares one", async () => {
		const mockRun = vi.fn().mockResolvedValue("ok");
		vi.mocked(ensureDaemonClient).mockResolvedValue({ run: mockRun });

		const manifest = { ...mockManifest("browser"), secrets: { required: ["username", "password"] } };
		await runCommand(manifest as never, "/tmp/cmd.js", {});

		expect(mockRun).toHaveBeenCalledWith({
			commandPath: "/tmp/cmd.js",
			params: {},
			cwd: process.cwd(),
			command: { domain: "test", action: "cmd", secrets: { required: ["username", "password"] } },
		});
	});

	it("omits the secrets key for commands without a declaration", async () => {
		const mockRun = vi.fn().mockResolvedValue("ok");
		vi.mocked(ensureDaemonClient).mockResolvedValue({ run: mockRun });

		await runCommand(mockManifest("browser") as never, "/tmp/cmd.js", {});

		const request = mockRun.mock.calls[0]?.[0] as { command: Record<string, unknown> };
		expect(request.command).not.toHaveProperty("secrets");
	});
});

describe("runCommand browser timeout classification", () => {
	it("classifies SOCKET_TIMEOUT as TIMEOUT", async () => {
		const timeoutError = new Error("Socket request timed out");
		(timeoutError as Error & { code: string }).code = "SOCKET_TIMEOUT";

		vi.mocked(ensureDaemonClient).mockResolvedValue({
			run: vi.fn().mockRejectedValue(timeoutError),
		});

		await expect(runCommand(mockManifest("browser") as never, "/tmp/cmd.js", {})).rejects.toSatisfy(
			(err: Error & { code?: string }) => err.code === "TIMEOUT",
		);
	});

	it("does not misclassify business errors containing timeout as TIMEOUT", async () => {
		const businessError = new Error("Connection timeout to third-party API");
		(businessError as Error & { code: string }).code = "AUTH_REQUIRED";

		vi.mocked(ensureDaemonClient).mockResolvedValue({
			run: vi.fn().mockRejectedValue(businessError),
		});

		await expect(runCommand(mockManifest("browser") as never, "/tmp/cmd.js", {})).rejects.toSatisfy(
			(err: Error & { code?: string }) => err.code === "AUTH_REQUIRED",
		);
	});

	it("does not misclassify generic errors containing timeout as TIMEOUT", async () => {
		const genericError = new Error("Request timeout from upstream service");

		vi.mocked(ensureDaemonClient).mockResolvedValue({
			run: vi.fn().mockRejectedValue(genericError),
		});

		await expect(runCommand(mockManifest("browser") as never, "/tmp/cmd.js", {})).rejects.toSatisfy(
			(err: Error & { code?: string }) => err.code === "COMMAND_EXECUTION_ERROR",
		);
	});

	it("does not infer business codes from message text when err.code is absent", async () => {
		const inferredError = new Error("NOT_FOUND in module foo");

		vi.mocked(ensureDaemonClient).mockResolvedValue({
			run: vi.fn().mockRejectedValue(inferredError),
		});

		await expect(runCommand(mockManifest("browser") as never, "/tmp/cmd.js", {})).rejects.toSatisfy(
			(err: Error & { code?: string }) =>
				err.code === "COMMAND_EXECUTION_ERROR" && err.message === "NOT_FOUND in module foo",
		);
	});

	it("preserves business error codes directly from err.code", async () => {
		const businessError = new Error("Please log in to Zhihu");
		(businessError as Error & { code: string }).code = "AUTH_REQUIRED";

		vi.mocked(ensureDaemonClient).mockResolvedValue({
			run: vi.fn().mockRejectedValue(businessError),
		});

		await expect(runCommand(mockManifest("browser") as never, "/tmp/cmd.js", {})).rejects.toSatisfy(
			(err: Error & { code?: string }) => err.code === "AUTH_REQUIRED" && err.message === "Please log in to Zhihu",
		);
	});
});

describe("runCommand wait cancellation", () => {
	const loginManifest = (withWait: boolean) => ({
		...mockManifest("browser"),
		action: "login",
		parameters: withWait ? [{ name: "wait", type: "boolean" }] : [],
	});

	it("passes a cancellation signal for login --wait", async () => {
		const mockRun = vi.fn().mockResolvedValue("ok");
		vi.mocked(ensureDaemonClient).mockResolvedValue({ run: mockRun });

		await runCommand(loginManifest(true) as never, "/tmp/cmd.js", { wait: "true" });

		expect(mockRun).toHaveBeenCalledWith(expect.objectContaining({ params: { wait: "true" } }), {
			signal: expect.any(AbortSignal),
		});
	});

	it("does not pass a cancellation signal when --wait is not enabled", async () => {
		const mockRun = vi.fn().mockResolvedValue("ok");
		vi.mocked(ensureDaemonClient).mockResolvedValue({ run: mockRun });

		await runCommand(loginManifest(true) as never, "/tmp/cmd.js", { wait: "false" });

		expect(mockRun).toHaveBeenCalledWith(expect.objectContaining({ params: { wait: "false" } }));
	});

	it('injects "false" for an omitted boolean parameter without a default', async () => {
		const mockRun = vi.fn().mockResolvedValue("ok");
		vi.mocked(ensureDaemonClient).mockResolvedValue({ run: mockRun });

		await runCommand(loginManifest(true) as never, "/tmp/cmd.js", {});

		expect(mockRun).toHaveBeenCalledWith(expect.objectContaining({ params: { wait: "false" } }));
	});

	it("does not pass a cancellation signal for non-login commands", async () => {
		const mockRun = vi.fn().mockResolvedValue("ok");
		vi.mocked(ensureDaemonClient).mockResolvedValue({ run: mockRun });

		await runCommand(mockManifest("browser") as never, "/tmp/cmd.js", {});

		expect(mockRun).toHaveBeenCalledWith(expect.any(Object));
	});

	it("aborts on the first SIGINT and removes its listener when disposed", () => {
		const before = process.listenerCount("SIGINT");
		const wait = installWaitCancellation();
		expect(process.listenerCount("SIGINT")).toBe(before + 1);

		process.emit("SIGINT");
		expect(wait.signal.aborted).toBe(true);

		wait.dispose();
		expect(process.listenerCount("SIGINT")).toBe(before);
	});
});
