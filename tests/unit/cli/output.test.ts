import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandImportResult } from "../../../src/cli/output/types.js";
import type { CaptureNewResult } from "../../../src/cli/output.js";
import { renderOutput } from "../../../src/cli/output.js";

describe("renderOutput", () => {
	beforeEach(() => {
		process.exitCode = undefined;
	});
	it("prints pretty-printed JSON for a create success in json mode", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		renderOutput({ success: true, command: "notes/save", path: "/tmp/notes/save" }, "json");
		expect(logSpy).toHaveBeenCalledWith(
			JSON.stringify({ success: true, command: "notes/save", path: "/tmp/notes/save" }, null, 2),
		);
		logSpy.mockRestore();
	});

	it("prints a human confirmation for a create success", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		renderOutput({ success: true, command: "notes/save", path: "/tmp/notes/save" }, "human");
		expect(logSpy).toHaveBeenCalledWith("Created command notes/save at /tmp/notes/save");
		logSpy.mockRestore();
	});

	it("prints a human confirmation for a remove success", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		renderOutput({ success: true, command: "notes/delete" }, "human");
		expect(logSpy).toHaveBeenCalledWith("Removed command notes/delete");
		logSpy.mockRestore();
	});

	it("prints a human message for config init success", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		renderOutput({ success: true, message: "WebSculpt initialized." }, "human");
		expect(logSpy).toHaveBeenCalledWith("WebSculpt initialized.");
		logSpy.mockRestore();
	});

	it("prints a concise list in human mode when commands exist", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		renderOutput(
			{
				success: true,
				commands: [
					{
						domain: "example",
						action: "hello",
						type: "builtin",
						id: "example-hello",
						description: "Say hello",
						requiresBrowser: false,
						authRequired: "unknown",
					},
				],
			},
			"human",
		);
		expect(logSpy).toHaveBeenCalledTimes(2);
		expect(logSpy).toHaveBeenNthCalledWith(1, "Command                  Source   Browser  Login  Description");
		expect(logSpy).toHaveBeenNthCalledWith(2, "websculpt example hello  builtin  no              Say hello");
		logSpy.mockRestore();
	});

	it("prints 'No commands available.' in human mode for an empty list", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		renderOutput({ success: true, commands: [] }, "human");
		expect(logSpy).toHaveBeenCalledWith("No commands available.");
		logSpy.mockRestore();
	});

	it("prints an error in human mode as CODE: message", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		renderOutput({ success: false, error: { code: "RESERVED_DOMAIN", message: "Domain is reserved" } }, "human");
		expect(logSpy).toHaveBeenCalledWith("RESERVED_DOMAIN: Domain is reserved");
		logSpy.mockRestore();
	});

	it("prints an error as JSON in json mode", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		renderOutput({ success: false, error: { code: "NOT_FOUND", message: "Missing" } }, "json");
		expect(logSpy).toHaveBeenCalledWith(
			JSON.stringify({ success: false, error: { code: "NOT_FOUND", message: "Missing" } }, null, 2),
		);
		logSpy.mockRestore();
	});

	it("sets process.exitCode to 1 for an error result in human mode", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		renderOutput({ success: false, error: { code: "ERR", message: "fail" } }, "human");
		expect(process.exitCode).toBe(1);
		logSpy.mockRestore();
	});

	it("sets process.exitCode to 1 for an error result in json mode", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		renderOutput({ success: false, error: { code: "ERR", message: "fail" } }, "json");
		expect(process.exitCode).toBe(1);
		logSpy.mockRestore();
	});

	it("does not set process.exitCode for a success result", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		renderOutput({ success: true, command: "notes/save", path: "/tmp/notes/save" }, "human");
		expect(process.exitCode).toBeUndefined();
		logSpy.mockRestore();
	});

	it("prints a human-readable contract card for command show", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		renderOutput(
			{
				success: true,
				command: {
					id: "example-hello",
					domain: "example",
					action: "hello",
					description: "Say hello",
					runtime: "node",
					source: "builtin",
					path: "/tmp/example/hello",
					entryFile: "command.js",
					parameters: [],
					prerequisites: [],
					assets: { manifest: true, readme: true, context: true, entryFile: true },
					requiresBrowser: false,
				},
			},
			"human",
		);
		expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("example-hello"));
		logSpy.mockRestore();
	});

	it("appends README content after the contract card in human mode when readmeContent is present", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		renderOutput(
			{
				success: true,
				command: {
					id: "example-hello",
					domain: "example",
					action: "hello",
					description: "Say hello",
					runtime: "node",
					source: "builtin",
					path: "/tmp/example/hello",
					entryFile: "command.js",
					parameters: [],
					prerequisites: [],
					assets: { manifest: true, readme: true, context: true, entryFile: true },
					requiresBrowser: false,
				},
				readmeContent: "# Usage\nRun with --name",
			},
			"human",
		);
		expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("example-hello"));
		expect(logSpy).toHaveBeenCalledWith("--- README ---");
		expect(logSpy).toHaveBeenCalledWith("# Usage\nRun with --name");
		logSpy.mockRestore();
	});

	it("renders required before optional credential groups in command show", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		renderOutput(
			{
				success: true,
				command: {
					id: "example-login",
					domain: "example",
					action: "login",
					description: "Log in",
					runtime: "browser",
					source: "builtin",
					path: "/tmp/example/login",
					entryFile: "command.js",
					parameters: [],
					prerequisites: [],
					assets: { manifest: true, readme: true, context: true, entryFile: true },
					requiresBrowser: true,
					secrets: { required: ["username", "password"], optional: ["totp"] },
				},
			},
			"human",
		);
		const output = logSpy.mock.calls.map((call) => call[0]).join("\n");
		expect(output).toContain("secrets:");
		expect(output).toContain("required: username, password");
		expect(output).toContain("optional: totp");
		expect(output.indexOf("required:")).toBeLessThan(output.indexOf("optional:"));
		logSpy.mockRestore();
	});

	it("renders an empty credential group as a dash", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		renderOutput(
			{
				success: true,
				command: {
					id: "example-login",
					domain: "example",
					action: "login",
					description: "Log in",
					runtime: "browser",
					source: "builtin",
					path: "/tmp/example/login",
					entryFile: "command.js",
					parameters: [],
					prerequisites: [],
					assets: { manifest: true, readme: true, context: true, entryFile: true },
					requiresBrowser: true,
					secrets: { required: [], optional: ["totp"] },
				},
			},
			"human",
		);
		const output = logSpy.mock.calls.map((call) => call[0]).join("\n");
		expect(output).toContain("required: -");
		expect(output).toContain("optional: totp");
		logSpy.mockRestore();
	});

	it("omits the credential section when the command declares no secrets", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		renderOutput(
			{
				success: true,
				command: {
					id: "example-hello",
					domain: "example",
					action: "hello",
					description: "Say hello",
					runtime: "node",
					source: "builtin",
					path: "/tmp/example/hello",
					entryFile: "command.js",
					parameters: [],
					prerequisites: [],
					assets: { manifest: true, readme: true, context: true, entryFile: true },
					requiresBrowser: false,
				},
			},
			"human",
		);
		const output = logSpy.mock.calls.map((call) => call[0]).join("\n");
		expect(output).not.toContain("secrets:");
		logSpy.mockRestore();
	});

	it("shows boolean and string effective parameter types in command show", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		renderOutput(
			{
				success: true,
				command: {
					id: "example-login",
					domain: "example",
					action: "login",
					description: "Log in",
					runtime: "browser",
					source: "builtin",
					path: "/tmp/example/login",
					entryFile: "command.js",
					parameters: [
						{ name: "wait", type: "boolean", description: "Wait" },
						{ name: "mode", description: "Mode" },
					],
					prerequisites: [],
					assets: { manifest: true, readme: true, context: true, entryFile: true },
					requiresBrowser: true,
				},
			},
			"human",
		);
		const output = logSpy.mock.calls.map((call) => call[0]).join("\n");
		expect(output).toMatch(/wait\s+optional\s+boolean/);
		expect(output).toMatch(/mode\s+optional\s+string/);
		logSpy.mockRestore();
	});

	it("prints a capture new result as JSON", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const result = createCaptureNewResult();

		renderOutput(result, "json");

		expect(logSpy).toHaveBeenCalledWith(JSON.stringify(result, null, 2));
		logSpy.mockRestore();
	});

	it("prints a human-readable capture new summary", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		renderOutput(createCaptureNewResult(), "human");

		expect(logSpy).toHaveBeenCalledWith("Capture workspace created at /tmp/.websculpt/captures/github-trending");
		expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("github/get-trending"));
		expect(logSpy).toHaveBeenCalledWith("Next: websculpt capture status github-trending");
		logSpy.mockRestore();
	});

	it("renders a partial import failure with every status and the preserved version", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		renderOutput(
			{
				success: false,
				error: { code: "IMPORT_ERROR", message: 'Failed to install "notes/save": disk full' },
				results: [
					{ command: "notes/list", status: "installed" },
					{
						command: "notes/save",
						status: "failed",
						error: { code: "INSTALL_ERROR", message: "Unable to commit the staged command: disk full" },
						recoveryPath: "/tmp/.websculpt/import-abc/backup",
					},
					{ command: "notes/delete", status: "not_attempted" },
				],
			},
			"human",
		);

		expect(logSpy).toHaveBeenCalledWith("Installed 1 command(s):");
		expect(logSpy).toHaveBeenCalledWith("  notes/list");
		expect(logSpy).toHaveBeenCalledWith("Failed 1 command(s):");
		expect(logSpy).toHaveBeenCalledWith("  notes/save");
		expect(logSpy).toHaveBeenCalledWith("    INSTALL_ERROR: Unable to commit the staged command: disk full");
		expect(logSpy).toHaveBeenCalledWith("    Previous version kept at /tmp/.websculpt/import-abc/backup");
		expect(logSpy).toHaveBeenCalledWith("Not attempted 1 command(s):");
		expect(logSpy).toHaveBeenCalledWith("  notes/delete");
		expect(logSpy).toHaveBeenCalledWith('IMPORT_ERROR: Failed to install "notes/save": disk full');
		expect(process.exitCode).toBe(1);
		logSpy.mockRestore();
	});

	it("prints a partial import failure with its results as JSON in json mode", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const result: CommandImportResult = {
			success: false,
			error: { code: "IMPORT_ERROR", message: "import stopped" },
			results: [
				{ command: "notes/list", status: "installed" },
				{ command: "notes/save", status: "failed", error: { code: "INSTALL_ERROR", message: "disk full" } },
				{ command: "notes/delete", status: "not_attempted" },
			],
		};

		renderOutput(result, "json");

		expect(logSpy).toHaveBeenCalledWith(JSON.stringify(result, null, 2));
		expect(process.exitCode).toBe(1);
		logSpy.mockRestore();
	});

	it("groups a completed import by installed, overwritten and skipped status", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		renderOutput(
			{
				success: true,
				results: [
					{ command: "notes/list", status: "installed" },
					{ command: "notes/save", status: "overwritten" },
					{ command: "notes/delete", status: "skipped" },
				],
			},
			"human",
		);

		expect(logSpy).toHaveBeenCalledWith("Installed 1 command(s):");
		expect(logSpy).toHaveBeenCalledWith("Overwritten 1 command(s):");
		expect(logSpy).toHaveBeenCalledWith("Skipped 1 command(s):");
		logSpy.mockRestore();
	});

	it("prints credential-check warnings after a completed import", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		renderOutput(
			{
				success: true,
				results: [{ command: "demo/login", status: "installed" }],
				warnings: [
					{
						code: "SECRETS_CHECK_RECOMMENDED",
						message: 'Run "websculpt secret check" to verify the configured vault.',
						level: "warning",
					},
				],
			},
			"human",
		);

		expect(logSpy).toHaveBeenCalledWith("Installed 1 command(s):");
		expect(logSpy).toHaveBeenCalledWith("Warnings:");
		expect(logSpy).toHaveBeenCalledWith(
			'  [WARNING] SECRETS_CHECK_RECOMMENDED: Run "websculpt secret check" to verify the configured vault.',
		);
		logSpy.mockRestore();
	});

	it("renders a secret list without field values", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		renderOutput(
			{
				success: true,
				backend: "keepassxc",
				entries: [{ domain: "github", fields: ["username", "password", "totp"] }],
			},
			"human",
		);

		expect(logSpy).toHaveBeenCalledWith("github: username, password, totp");
		logSpy.mockRestore();
	});

	it("renders a secret check failure with per-domain results and exit code 1", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		renderOutput(
			{
				success: false,
				backend: "keepassxc",
				error: { code: "SECRET_NOT_FOUND", message: "Missing required credentials for 1 domain: reddit" },
				results: [
					{ domain: "github", status: "ok" },
					{ domain: "reddit", status: "missing", code: "SECRET_NOT_FOUND", missing: ["password"] },
				],
			},
			"human",
		);

		expect(logSpy).toHaveBeenNthCalledWith(1, "SECRET_NOT_FOUND: Missing required credentials for 1 domain: reddit");
		expect(logSpy).toHaveBeenNthCalledWith(2, "  github: ok");
		expect(logSpy).toHaveBeenNthCalledWith(3, "  reddit: missing (password)");
		expect(process.exitCode).toBe(1);
		logSpy.mockRestore();
	});

	it("renders a detected executable and saved secret configuration", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		renderOutput(
			{
				success: true,
				config: {
					backend: "keepassxc",
					unlock: "keyfile",
					database: "/vault/db.kdbx",
					keyfile: "/vault/db.keyx",
				},
				verified: true,
				detectedExecutable: "/detected/keepassxc-cli",
			},
			"human",
		);

		expect(logSpy).toHaveBeenNthCalledWith(1, "secrets: saved (verified)");
		expect(logSpy).toHaveBeenNthCalledWith(2, "detected executable: /detected/keepassxc-cli");
		expect(logSpy).toHaveBeenNthCalledWith(3, "backend: keepassxc");
		logSpy.mockRestore();
	});
});

function createCaptureNewResult(): CaptureNewResult {
	return {
		success: true,
		capture: {
			name: "github-trending",
			path: "/tmp/.websculpt/captures/github-trending",
			domain: "github",
			action: "get-trending",
			runtime: "browser",
		},
		commandLibrarySnapshot: {
			totalCommands: 2,
			sameDomainCommands: ["github/get-trending"],
			nameConflict: true,
			conflictSource: "builtin",
		},
		summary: {
			domain: "github",
			action: "get-trending",
			duplicateWarning: "Builtin command exists",
			estimatedSteps: 5,
		},
		next: "websculpt capture status github-trending",
		warnings: [
			{
				code: "BUILTIN_OVERRIDE",
				message: "Builtin command already exists",
				level: "warning",
			},
		],
	};
}
