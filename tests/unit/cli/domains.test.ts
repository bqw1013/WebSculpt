import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandParameter, SecretsDeclaration } from "../../../src/types/index.js";

vi.mock("../../../src/cli/engine/scope.js", () => ({
	listScopedCommands: vi.fn(),
}));

vi.mock("../../../src/cli/engine/execution/orchestrator.js", () => ({
	executeCommand: vi.fn(),
}));

vi.mock("../../../src/cli/output/formatters.js", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return { ...actual, printJson: vi.fn() };
});

import { registerDomainCommands } from "../../../src/cli/domains.js";
import type { ResolvedCommand } from "../../../src/cli/engine/contract.js";
import { executeCommand } from "../../../src/cli/engine/execution/orchestrator.js";
import type { CommandRegistry } from "../../../src/cli/engine/registry.js";
import { listScopedCommands } from "../../../src/cli/engine/scope.js";
import { printJson } from "../../../src/cli/output/formatters.js";

function resolved(parameters: CommandParameter[], secrets?: SecretsDeclaration): ResolvedCommand {
	return {
		manifest: {
			id: "demo-login",
			domain: "demo",
			action: "login",
			description: "Demo login",
			runtime: "browser",
			parameters,
			requiresBrowser: true,
			secrets,
		},
		commandPath: "/tmp/demo.js",
		source: "user",
		runtime: "browser",
	};
}

function failure(error: Record<string, unknown>) {
	return {
		success: false as const,
		command: "demo/login",
		error: { code: "COMMAND_EXECUTION_ERROR", message: "failed", ...error },
		meta: { duration: 1, finishedAt: "2026-01-01T00:00:00.000Z" },
	};
}

function registryWith(command: ResolvedCommand): CommandRegistry {
	return {
		listAll: () => [command],
		find: (domain, action) =>
			command.manifest.domain === domain && command.manifest.action === action ? command : null,
	};
}

function buildProgram(parameters: CommandParameter[], secrets?: SecretsDeclaration): Command {
	const command = resolved(parameters, secrets);
	const registry = registryWith(command);
	vi.mocked(listScopedCommands).mockImplementation((receivedRegistry) => receivedRegistry.listAll());
	const program = new Command();
	program.option("-f, --format <format>", "Output format", "human");
	registerDomainCommands(program, registry);
	return program;
}

/** Renders the registered action command's help output through Commander's write path. */
function renderHelp(program: Command): string {
	const actionCmd = program.commands[0]?.commands[0];
	if (!actionCmd) throw new Error("Action command was not registered");
	const writeSpy = vi.spyOn(process.stdout, "write").mockReturnValue(true);
	actionCmd.outputHelp();
	const output = writeSpy.mock.calls.map((call) => String(call[0])).join("");
	writeSpy.mockRestore();
	return output;
}

describe("registerDomainCommands boolean parameters", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(executeCommand).mockResolvedValue({
			success: true,
			command: "demo/login",
			data: { loggedIn: true },
			meta: { duration: 1, finishedAt: "2026-01-01T00:00:00.000Z" },
		} as never);
	});

	afterEach(() => {
		process.exitCode = undefined;
	});

	it('accepts a boolean flag without a value and passes "true"', async () => {
		const program = buildProgram([{ name: "wait", type: "boolean" }]);

		await program.parseAsync(["node", "websculpt", "demo", "login", "--wait"]);

		expect(executeCommand).toHaveBeenCalledWith(expect.anything(), { wait: "true" });
	});

	it("leaves an omitted boolean without a default for request building", async () => {
		const program = buildProgram([{ name: "wait", type: "boolean" }]);

		await program.parseAsync(["node", "websculpt", "demo", "login"]);

		expect(executeCommand).toHaveBeenCalledWith(expect.anything(), {});
	});

	it("honors a boolean default when the flag is omitted", async () => {
		const program = buildProgram([{ name: "wait", type: "boolean", default: true }]);

		await program.parseAsync(["node", "websculpt", "demo", "login"]);

		expect(executeCommand).toHaveBeenCalledWith(expect.anything(), { wait: "true" });
	});

	it("does not coerce a legacy string boolean default to true", async () => {
		const program = buildProgram([{ name: "wait", type: "boolean", default: "false" }]);

		await program.parseAsync(["node", "websculpt", "demo", "login"]);

		expect(executeCommand).toHaveBeenCalledWith(expect.anything(), { wait: "false" });
	});

	it("keeps undeclared types as value options with defaults", async () => {
		const program = buildProgram([{ name: "mode", default: true }]);

		await program.parseAsync(["node", "websculpt", "demo", "login", "--mode", "false"]);

		expect(executeCommand).toHaveBeenCalledWith(expect.anything(), { mode: "false" });
	});

	it("passes string parameters only when present", async () => {
		const program = buildProgram([{ name: "title" }, { name: "wait", type: "boolean" }]);

		await program.parseAsync(["node", "websculpt", "demo", "login", "--title", "Draft"]);

		expect(executeCommand).toHaveBeenCalledWith(expect.anything(), { title: "Draft" });
	});
});

describe("registerDomainCommands output", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	afterEach(() => {
		process.exitCode = undefined;
	});

	it("sets exit code 1 for a failed command in json mode", async () => {
		vi.mocked(executeCommand).mockResolvedValue(failure({ code: "NOT_FOUND", message: "missing" }) as never);
		const program = buildProgram([]);

		await program.parseAsync(["node", "websculpt", "demo", "login"]);

		expect(printJson).toHaveBeenCalled();
		expect(process.exitCode).toBe(1);
	});

	it("leaves exit code unset for a successful command", async () => {
		vi.mocked(executeCommand).mockResolvedValue({
			success: true,
			command: "demo/login",
			data: { loggedIn: true },
			meta: { duration: 1, finishedAt: "2026-01-01T00:00:00.000Z" },
		} as never);
		const program = buildProgram([]);

		await program.parseAsync(["node", "websculpt", "demo", "login"]);

		expect(printJson).toHaveBeenCalled();
		expect(process.exitCode).toBeUndefined();
	});

	it("sets exit code 130 for an aborted manual login", async () => {
		vi.mocked(executeCommand).mockResolvedValue(
			failure({ code: "MANUAL_LOGIN_REQUIRED", message: "pending", reason: "aborted" }) as never,
		);
		const program = buildProgram([{ name: "wait", type: "boolean" }]);

		await program.parseAsync(["node", "websculpt", "demo", "login", "--wait"]);

		expect(printJson).toHaveBeenCalled();
		expect(process.exitCode).toBe(130);
	});

	it("prints reason and loginUrl in human mode", async () => {
		vi.mocked(executeCommand).mockResolvedValue(
			failure({
				code: "MANUAL_LOGIN_REQUIRED",
				message: "pending",
				reason: "timeout",
				loginUrl: "https://example.com/login",
			}) as never,
		);
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		const program = buildProgram([{ name: "wait", type: "boolean" }]);

		await program.parseAsync(["node", "websculpt", "-f", "human", "demo", "login"]);

		expect(consoleError).toHaveBeenCalledWith("MANUAL_LOGIN_REQUIRED: pending");
		expect(consoleError).toHaveBeenCalledWith("Reason: timeout");
		expect(consoleError).toHaveBeenCalledWith("Login URL: https://example.com/login");
		expect(process.exitCode).toBe(1);
		consoleError.mockRestore();
	});
});

describe("registerDomainCommands help", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("appends required before optional secrets to the trailing help text", () => {
		const program = buildProgram([], { required: ["username", "password"], optional: ["totp"] });

		const output = renderHelp(program);

		expect(output).toContain("Secrets:");
		expect(output).toContain("required: username, password");
		expect(output).toContain("optional: totp");
		expect(output.indexOf("required:")).toBeLessThan(output.indexOf("optional:"));
	});

	it("renders an empty declared credential group as a dash", () => {
		const program = buildProgram([], { required: [], optional: ["totp"] });

		const output = renderHelp(program);

		expect(output).toContain("required: -");
		expect(output).toContain("optional: totp");
	});

	it("omits the secrets section when the manifest declares none", () => {
		const program = buildProgram([]);

		const output = renderHelp(program);

		expect(output).not.toContain("Secrets:");
	});
});
