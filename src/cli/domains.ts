import type { Command } from "commander";
import type { CommandErrorPayload } from "../infra/command-error.js";
import type { CommandParameter, CommandRuntime } from "../types/index.js";
import { effectiveParameterType } from "../types/index.js";
import type { ResolvedCommand } from "./engine/contract.js";
import type { ExecutionFailure, ExecutionSuccess } from "./engine/execution/orchestrator.js";
import { executeCommand } from "./engine/execution/orchestrator.js";
import type { CommandRegistry } from "./engine/registry.js";
import { listScopedCommands } from "./engine/scope.js";
import { formatSecretDeclarationLines, printJson } from "./output/formatters.js";
import { renderOutput } from "./output/index.js";
import { RUNTIME_SYSTEM_PREREQUISITES } from "./runtime/index.js";

/** Groups resolved commands by their manifest domain. */
function groupCommandsByDomain(commands: ResolvedCommand[]): Map<string, ResolvedCommand[]> {
	const map = new Map<string, ResolvedCommand[]>();
	for (const c of commands) {
		const list = map.get(c.manifest.domain) ?? [];
		list.push(c);
		map.set(c.manifest.domain, list);
	}
	return map;
}

/** Determines which help section the domain belongs to. If any command is user-defined, the whole domain is shown under User Domains. */
function resolveHelpSection(commands: ResolvedCommand[]): "user" | "builtin" {
	return commands.some((c) => c.source === "user") ? "user" : "builtin";
}

/** Deduplicates actions within a domain; user commands take precedence over built-ins. */
function deduplicateActions(commands: ResolvedCommand[]): Map<string, ResolvedCommand> {
	const actionMap = new Map<string, ResolvedCommand>();
	for (const c of commands) {
		if (!actionMap.has(c.manifest.action) || c.source === "user") {
			actionMap.set(c.manifest.action, c);
		}
	}
	return actionMap;
}

/**
 * Collects the manifest-declared options into string arguments.
 *
 * Only values present on the Commander options object are copied; declared
 * defaults were already registered on the option. The only value filled in at
 * request build time is the implicit `"false"` of an omitted boolean flag.
 */
function collectArgs(
	options: Record<string, string | boolean | undefined>,
	parameters: CommandParameter[] | undefined,
): Record<string, string> {
	const args: Record<string, string> = {};
	for (const param of parameters || []) {
		const value = options[param.name];
		if (value !== undefined) {
			args[param.name] = String(value);
		}
	}
	return args;
}

/** Registers one manifest parameter as the corresponding CLI option. */
function registerParameter(actionCmd: Command, param: CommandParameter): void {
	const isBoolean = effectiveParameterType(param) === "boolean";
	const option = isBoolean
		? actionCmd.createOption(`--${param.name}`, param.description)
		: actionCmd.createOption(`--${param.name} <value>`, param.description);
	if (param.required) {
		option.makeOptionMandatory();
	}
	if (param.default !== undefined) {
		// Cached manifests may store a boolean default as a string, so compare
		// stringified values to keep the same effective value as request building.
		option.default(isBoolean ? String(param.default) === "true" : String(param.default));
	}
	actionCmd.addOption(option);
}

/** Prints a failed domain command with any safe structured fields. */
function renderCommandFailure(error: CommandErrorPayload): void {
	console.error(`${error.code}: ${error.message}`);
	if (error.reason !== undefined) {
		console.error(`Reason: ${error.reason}`);
	}
	if (error.loginUrl !== undefined) {
		console.error(`Login URL: ${error.loginUrl}`);
	}
}

/** Resolves the effective output format. Domain commands default to JSON unless the user explicitly passes --format. */
function resolveEffectiveFormat(program: Command): "human" | "json" {
	const format = program.opts().format as "human" | "json";
	const formatSource = program.getOptionValueSource("format");
	return formatSource !== "default" ? format : "json";
}

/** Builds the extra help text for a command (prerequisites, browser and login requirements, credential dependencies). */
function buildHelpText(command: ResolvedCommand): string {
	const systemPrereqs = RUNTIME_SYSTEM_PREREQUISITES[command.runtime as CommandRuntime];
	const manifestPrereqs = command.manifest.prerequisites;

	const allPrereqs = new Set<string>();
	if (systemPrereqs) {
		for (const p of systemPrereqs) {
			allPrereqs.add(p);
		}
	}
	if (manifestPrereqs) {
		for (const p of manifestPrereqs) {
			allPrereqs.add(p);
		}
	}

	const lines: string[] = [];
	if (allPrereqs.size > 0) {
		lines.push("Prerequisites:", ...[...allPrereqs].map((p) => `  ${p}`));
	}
	lines.push(`Browser: ${command.manifest.requiresBrowser ? "yes" : "no"}`);
	if (command.manifest.authRequired !== undefined) {
		lines.push(`Login: ${command.manifest.authRequired}`);
	}
	if (command.manifest.secrets) {
		lines.push("Secrets:", ...formatSecretDeclarationLines(command.manifest.secrets));
	}
	return `\n${lines.join("\n")}`;
}

/**
 * Loads all domain commands from the registry, mounts them onto the Commander
 * program, maps manifest parameters to CLI options, and wires action execution
 * through the executor.
 *
 * @param program - Root CLI program receiving the domain commands
 * @param registry - Command registry supplying the resolved commands
 */
export function registerDomainCommands(program: Command, registry: CommandRegistry): void {
	const commands = listScopedCommands(registry, process.cwd());
	const domainMap = groupCommandsByDomain(commands);

	for (const [domain, domainCommands] of domainMap) {
		const source = resolveHelpSection(domainCommands);
		const domainCmd = program.command(domain).description(`${domain} commands`);
		// Attach metadata for the custom help formatter to categorize domains correctly.
		domainCmd._domainSource = source;

		const actionMap = deduplicateActions(domainCommands);

		for (const command of actionMap.values()) {
			const { action, description, parameters } = command.manifest;
			const actionCmd = domainCmd.command(action).description(description);

			for (const param of parameters || []) {
				registerParameter(actionCmd, param);
			}

			actionCmd.action(async (options: Record<string, string | boolean | undefined>) => {
				const args = collectArgs(options, parameters);
				const result = await executeCommand(command, args);
				const effectiveFormat = resolveEffectiveFormat(program);

				renderOutput<ExecutionSuccess, ExecutionFailure>(result, effectiveFormat, printJson, (failure) =>
					renderCommandFailure(failure.error),
				);
				if (!result.success && result.error.code === "MANUAL_LOGIN_REQUIRED" && result.error.reason === "aborted") {
					// 128 + SIGINT: conventional exit status for an interrupted wait.
					process.exitCode = 130;
				}
			});

			actionCmd.addHelpText("after", buildHelpText(command));
		}
	}
}
