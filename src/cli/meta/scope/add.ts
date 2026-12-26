import type { Command } from "commander";
import type { CommandRegistry } from "../../engine/registry.js";
import { findScope, readScope, writeScope } from "../../engine/scope.js";
import { renderOutput } from "../../output/index.js";
import type { MetaCommandError } from "../../output/types.js";
import type { ScopeAddResult } from "./render.js";
import { renderScopeMessage } from "./render.js";

/**
 * Handles the `scope add <identifier>` command.
 *
 * @param registry - Command registry used to expand domain identifiers
 * @param cwd - Directory whose ancestors are searched for the nearest scope
 * @param identifier - Domain or explicit domain/action identifier to add
 */
export async function handleScopeAdd(
	registry: CommandRegistry,
	cwd: string,
	identifier: string,
): Promise<ScopeAddResult | MetaCommandError> {
	const scopePath = findScope(cwd);
	if (!scopePath) {
		return {
			success: false,
			error: {
				code: "NO_SCOPE_FOUND",
				message: "No scope found in the current directory or its ancestors.",
			},
		};
	}
	const scope = await readScope(scopePath);
	const commandsToAdd: string[] = [];

	if (identifier.includes("/")) {
		commandsToAdd.push(identifier);
	} else {
		const domain = identifier;
		const allCommands = registry.listAll();
		for (const c of allCommands) {
			if (c.manifest.domain === domain) {
				commandsToAdd.push(`${c.manifest.domain}/${c.manifest.action}`);
			}
		}
	}

	const existing = new Set(scope.config.commands);
	let added = 0;
	for (const cmd of commandsToAdd) {
		if (!existing.has(cmd)) {
			existing.add(cmd);
			added++;
		}
	}

	scope.config.commands = [...existing];
	await writeScope(scopePath, scope.config);

	return {
		success: true,
		message: `Added ${added} command(s) to scope.`,
	};
}

/** Registers the `scope add` sub-command. */
export function registerScopeAdd(group: Command, format: () => "human" | "json", registry: CommandRegistry): void {
	group
		.command("add <identifier>")
		.description("Add a command or domain to the current scope")
		.action(async (identifier: string) => {
			renderOutput(await handleScopeAdd(registry, process.cwd(), identifier), format(), renderScopeMessage);
		});
}
