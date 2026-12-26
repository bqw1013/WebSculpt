import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	handleSkillInstall: vi.fn(),
	handleSkillUninstall: vi.fn(),
	handleSkillStatus: vi.fn(),
}));

vi.mock("../../../../src/cli/meta/skill/service.js", () => ({
	handleSkillInstall: mocks.handleSkillInstall,
	handleSkillUninstall: mocks.handleSkillUninstall,
	handleSkillStatus: mocks.handleSkillStatus,
}));

import { registerSkillMeta } from "../../../../src/cli/meta/skill/index.js";

function buildProgram(): Command {
	const program = new Command();
	program.option("-f, --format <format>", "Output format", "human");
	registerSkillMeta(program);
	return program;
}

describe("registerSkillMeta", () => {
	let previousExitCode: typeof process.exitCode;

	beforeEach(() => {
		previousExitCode = process.exitCode;
		process.exitCode = undefined;
		vi.resetAllMocks();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		process.exitCode = previousExitCode;
	});

	describe("skill uninstall exit status", () => {
		it("renders grouped not-found results and sets exit code 1 when nothing was removed", async () => {
			mocks.handleSkillUninstall.mockReturnValue({
				success: true,
				results: [{ agent: "claude", skill: "demo", status: "not_found" }],
			});
			const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

			await buildProgram().parseAsync(["node", "websculpt", "skill", "uninstall"]);

			expect(logSpy.mock.calls.map((call) => call[0])).toEqual(["claude:", "  demo: not_found"]);
			expect(mocks.handleSkillUninstall).toHaveBeenCalledTimes(1);
			expect(process.exitCode).toBe(1);
		});

		it("leaves exit code unset when at least one skill was removed", async () => {
			mocks.handleSkillUninstall.mockReturnValue({
				success: true,
				results: [
					{ agent: "claude", skill: "demo", status: "removed" },
					{ agent: "codex", skill: "legacy", status: "not_found" },
				],
			});
			const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

			await buildProgram().parseAsync(["node", "websculpt", "skill", "uninstall"]);

			expect(logSpy.mock.calls.map((call) => call[0])).toEqual([
				"claude:",
				"  demo: removed",
				"codex:",
				"  legacy: not_found",
			]);
			expect(process.exitCode).toBeUndefined();
		});
	});

	describe("skill command rendering", () => {
		it("binds install results to the grouped skill renderer", async () => {
			mocks.handleSkillInstall.mockReturnValue({
				success: true,
				results: [{ agent: "claude", skill: "websculpt-demo", status: "installed" }],
			});
			const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

			await buildProgram().parseAsync([
				"node",
				"websculpt",
				"skill",
				"install",
				"demo",
				"--global",
				"--agents",
				"claude",
			]);

			expect(mocks.handleSkillInstall).toHaveBeenCalledWith(
				expect.objectContaining({ name: "demo", global: true, agents: "claude" }),
			);
			expect(logSpy.mock.calls.map((call) => call[0])).toEqual(["claude:", "  websculpt-demo: installed"]);
			expect(process.exitCode).toBeUndefined();
		});

		it("binds status lines to the status renderer", async () => {
			const lines = ["claude:", "  websculpt-demo      installed  local"];
			mocks.handleSkillStatus.mockReturnValue({ success: true, lines });
			const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

			await buildProgram().parseAsync(["node", "websculpt", "skill", "status"]);

			expect(logSpy.mock.calls.map((call) => call[0])).toEqual(lines);
			expect(process.exitCode).toBeUndefined();
		});
	});
});
