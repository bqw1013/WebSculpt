import type { Command } from "commander";
import type { CommandRegistry } from "../../engine/registry.js";
import { findScope, readScope } from "../../engine/scope.js";
import { renderOutput } from "../../output/index.js";
import type { ScopeShowResult, ScopeShowSuccess } from "./render.js";
import { renderScopeShowResult } from "./render.js";

/**
 * Handles the `scope show` command.
 *
 * @param registry - Command registry used to validate configured identifiers
 * @param cwd - Directory whose ancestors are searched for the nearest scope
 */
export async function handleScopeShow(registry: CommandRegistry, cwd: string): Promise<ScopeShowSuccess> {
	const scopePath = findScope(cwd);
	if (!scopePath) {
		return {
			success: true,
			message: "No scope configured in this directory. All commands are visible.",
		};
	}
	const scope = await readScope(scopePath);
	const allCommands = registry.listAll();
	const available = new Set(allCommands.map((c) => `${c.manifest.domain}/${c.manifest.action}`));

	const result: ScopeShowResult = {
		success: true,
		scopeCommands: scope.config.commands.map((cmd) => ({
			command: cmd,
			valid: available.has(cmd),
		})),
	};
	return result;
}

/** Registers the `scope show` sub-command. */
export function registerScopeShow(group: Command, format: () => "human" | "json", registry: CommandRegistry): void {
	group
		.command("show")
		.description("Display the current scope configuration")
		.action(async () => {
			renderOutput(await handleScopeShow(registry, process.cwd()), format(), renderScopeShowResult);
		});
}
