import type { Command } from "commander";
import type { ResolvedCommand } from "../../engine/contract.js";
import type { CommandRegistry } from "../../engine/registry.js";
import { listScopedCommands } from "../../engine/scope.js";
import { renderOutput } from "../../output/index.js";
import { type CommandDomainsResult, renderDomainsResult } from "./render.js";

/**
 * Derives the sorted unique domains from visible commands.
 *
 * @param commands - Commands already selected by scope or `--all`
 */
export function buildCommandDomainsResult(commands: ResolvedCommand[]): CommandDomainsResult {
	const domains = [...new Set(commands.map((c) => c.manifest.domain))].sort();
	return { success: true, domains };
}

/**
 * Lists the unique domains of the currently visible commands, deduplicated and
 * sorted alphabetically. Unless `all` is true, the nearest active scope filters
 * the command set first.
 *
 * @param registry - Command registry to read commands from
 * @param all - Whether to bypass scope filtering
 * @param cwd - Directory whose ancestors are searched for the nearest scope
 */
export function handleCommandDomains(
	registry: CommandRegistry,
	all = false,
	cwd = process.cwd(),
): CommandDomainsResult {
	return buildCommandDomainsResult(all ? registry.listAll() : listScopedCommands(registry, cwd));
}

/** Registers the `domains` sub-command on the given command group. */
export function registerDomains(group: Command, format: () => "human" | "json", registry: CommandRegistry): void {
	group
		.command("domains")
		.description("List available command domains (scoped by default)")
		.option("--all", "Show all domains, bypassing scope filtering")
		.action(async (options: { all?: boolean }) => {
			renderOutput(handleCommandDomains(registry, options.all ?? false), format(), renderDomainsResult);
		});
}
