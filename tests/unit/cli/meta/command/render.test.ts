import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type CommandImportFailureResult,
	type CommandImportSuccessResult,
	type CommandListResult,
	type CommandShowResult,
	renderCreateResult,
	renderImportFailureResult,
	renderImportSuccessResult,
	renderListResult,
	renderRemoveResult,
	renderShowResult,
} from "../../../../../src/cli/meta/command/render.js";

function captureLogLines(render: () => void): string[] {
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	render();
	return log.mock.calls.map((call) => String(call[0]));
}

function createShowResult(overrides: Partial<CommandShowResult["command"]> = {}): CommandShowResult {
	return {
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
			...overrides,
		},
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("renderShowResult", () => {
	it("renders the command contract and assets", () => {
		const lines = captureLogLines(() => renderShowResult(createShowResult()));

		expect(lines).toEqual([
			"id:         example-hello",
			"domain:     example",
			"action:     hello",
			"description:Say hello",
			"runtime:    node",
			"source:     builtin",
			"path:       /tmp/example/hello",
			"entryFile:  command.js",
			"requiresBrowser:no",
			"",
			"assets:",
			"  manifest   yes",
			"  readme     yes",
			"  context    yes",
			"  entryFile  yes",
		]);
	});

	it("appends README content after the contract card", () => {
		const result = createShowResult();
		result.readmeContent = "# Usage\nRun with --name";

		const lines = captureLogLines(() => renderShowResult(result));

		expect(lines.slice(-3)).toEqual(["", "--- README ---", "# Usage\nRun with --name"]);
	});

	it("renders required credential groups before optional groups", () => {
		const result = createShowResult({
			runtime: "browser",
			requiresBrowser: true,
			secrets: { required: ["username", "password"], optional: ["totp"] },
		});

		const output = captureLogLines(() => renderShowResult(result)).join("\n");

		expect(output).toContain("secrets:\n  required: username, password\n  optional: totp");
	});

	it("renders an empty credential group as a dash", () => {
		const result = createShowResult({ secrets: { required: [], optional: ["totp"] } });

		const output = captureLogLines(() => renderShowResult(result)).join("\n");

		expect(output).toContain("secrets:\n  required: -\n  optional: totp");
	});

	it("omits the credential section when the command declares no secrets", () => {
		const lines = captureLogLines(() => renderShowResult(createShowResult()));

		expect(lines).not.toContain("secrets:");
	});

	it("renders effective boolean and string parameter types", () => {
		const result = createShowResult({
			parameters: [
				{ name: "wait", type: "boolean", description: "Wait" },
				{ name: "mode", description: "Mode" },
			],
		});

		const output = captureLogLines(() => renderShowResult(result)).join("\n");

		expect(output).toMatch(/wait\s+optional\s+boolean/);
		expect(output).toMatch(/mode\s+optional\s+string/);
	});
});

describe("renderListResult", () => {
	it("renders an aligned command list", () => {
		const result: CommandListResult = {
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
		};

		expect(captureLogLines(() => renderListResult(result))).toEqual([
			"Command                  Source   Browser  Login  Description",
			"websculpt example hello  builtin  no              Say hello",
		]);
	});

	it("reports an empty command list", () => {
		const result: CommandListResult = { success: true, commands: [] };

		expect(captureLogLines(() => renderListResult(result))).toEqual(["No commands available."]);
	});
});

describe("renderCreateResult", () => {
	it("renders the created command and its path", () => {
		const lines = captureLogLines(() =>
			renderCreateResult({ success: true, command: "notes/save", path: "/tmp/notes/save" }),
		);

		expect(lines).toEqual(["Created command notes/save at /tmp/notes/save"]);
	});
});

describe("renderRemoveResult", () => {
	it("renders the removed command", () => {
		const lines = captureLogLines(() => renderRemoveResult({ success: true, command: "notes/delete" }));

		expect(lines).toEqual(["Removed command notes/delete"]);
	});
});

describe("renderImportSuccessResult", () => {
	it("groups completed imports into installed, overwritten, and skipped sections", () => {
		const result: CommandImportSuccessResult = {
			success: true,
			results: [
				{ command: "notes/list", status: "installed" },
				{ command: "notes/save", status: "overwritten" },
				{ command: "notes/delete", status: "skipped" },
			],
		};

		expect(captureLogLines(() => renderImportSuccessResult(result))).toEqual([
			"Installed 1 command(s):",
			"  notes/list",
			"",
			"Overwritten 1 command(s):",
			"  notes/save",
			"",
			"Skipped 1 command(s):",
			"  notes/delete",
		]);
	});

	it("prints credential-check warnings after a completed import", () => {
		const result: CommandImportSuccessResult = {
			success: true,
			results: [{ command: "demo/login", status: "installed" }],
			warnings: [
				{
					code: "SECRETS_CHECK_RECOMMENDED",
					message: 'Run "websculpt secret check" to verify the configured vault.',
					level: "warning",
				},
			],
		};

		expect(captureLogLines(() => renderImportSuccessResult(result))).toEqual([
			"Installed 1 command(s):",
			"  demo/login",
			"",
			"Warnings:",
			'  [WARNING] SECRETS_CHECK_RECOMMENDED: Run "websculpt secret check" to verify the configured vault.',
		]);
	});
});

describe("renderImportFailureResult", () => {
	it("renders partial import failures with preserved versions and the terminal error", () => {
		const result: CommandImportFailureResult = {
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
		};

		expect(captureLogLines(() => renderImportFailureResult(result))).toEqual([
			"Installed 1 command(s):",
			"  notes/list",
			"",
			"Failed 1 command(s):",
			"  notes/save",
			"    INSTALL_ERROR: Unable to commit the staged command: disk full",
			"    Previous version kept at /tmp/.websculpt/import-abc/backup",
			"",
			"Not attempted 1 command(s):",
			"  notes/delete",
			"",
			'IMPORT_ERROR: Failed to install "notes/save": disk full',
		]);
	});

	it("delegates generic failures without import results to the shared error renderer", () => {
		const lines = captureLogLines(() =>
			renderImportFailureResult({
				success: false,
				error: { code: "NOT_FOUND", message: "No matching commands" },
			}),
		);

		expect(lines).toEqual(["NOT_FOUND: No matching commands"]);
	});
});
