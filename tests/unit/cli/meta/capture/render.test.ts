import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type CaptureNewResult,
	type CaptureRestoreResult,
	renderCaptureNewResult,
	renderCaptureRestoreResult,
} from "../../../../../src/cli/meta/capture/render.js";

function captureLogLines(render: () => void): string[] {
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	render();
	return log.mock.calls.map((call) => String(call[0]));
}

function buildCaptureNewResult(overrides: Partial<CaptureNewResult> = {}): CaptureNewResult {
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
		...overrides,
	};
}

function buildRestoreResult(overrides: Partial<CaptureRestoreResult> = {}): CaptureRestoreResult {
	return {
		success: true,
		command: "test/collect",
		path: "/home/user/.websculpt/commands/test/collect",
		sourceType: "user",
		next: "Restore complete. Verify the command with: websculpt test collect",
		...overrides,
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("renderCaptureNewResult", () => {
	it("renders the new capture workspace, library snapshot, warnings, and next step", () => {
		const lines = captureLogLines(() => renderCaptureNewResult(buildCaptureNewResult()));

		expect(lines).toEqual([
			"Capture workspace created at /tmp/.websculpt/captures/github-trending",
			"",
			"name:       github-trending",
			"domain:     github",
			"action:     get-trending",
			"runtime:    browser",
			"",
			"Command library snapshot:",
			"  total:    2",
			"  same domain:github/get-trending",
			"  name conflict:yes",
			"  conflict source:builtin",
			"",
			"Warnings:",
			"  [WARNING] BUILTIN_OVERRIDE: Builtin command already exists",
			"",
			"Next: websculpt capture status github-trending",
		]);
	});

	it("omits conflict metadata and warnings when none apply", () => {
		const result = buildCaptureNewResult({
			commandLibrarySnapshot: {
				totalCommands: 0,
				sameDomainCommands: [],
				nameConflict: false,
			},
			summary: {
				domain: "github",
				action: "get-trending",
				estimatedSteps: 0,
			},
			warnings: undefined,
		});

		const output = captureLogLines(() => renderCaptureNewResult(result)).join("\n");

		expect(output).toContain("  same domain:none");
		expect(output).toContain("  name conflict:no");
		expect(output).not.toContain("conflict source:");
		expect(output).not.toContain("Warnings:");
	});
});

describe("renderCaptureRestoreResult", () => {
	it("renders the restored command, location, source, and next step", () => {
		const lines = captureLogLines(() => renderCaptureRestoreResult(buildRestoreResult()));

		expect(lines).toEqual([
			"Command restored: test/collect",
			"",
			"path:       /home/user/.websculpt/commands/test/collect",
			"source type:user",
			"",
			"Next: Restore complete. Verify the command with: websculpt test collect",
		]);
	});

	it("renders a builtin restore source", () => {
		const lines = captureLogLines(() => renderCaptureRestoreResult(buildRestoreResult({ sourceType: "builtin" })));

		expect(lines).toContain("source type:builtin");
	});
});
