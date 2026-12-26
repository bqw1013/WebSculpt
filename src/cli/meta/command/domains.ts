import type { Command } from "commander";
import type { ResolvedCommand } from "../../engine/contract.js";
import { listAllCommands } from "../../engine/registry.js";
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
 */
export function handleCommandDomains(all = false, cwd = process.cwd()): CommandDomainsResult {
	return buildCommandDomainsResult(all ? listAllCommands() : listScopedCommands(cwd));
}

/** Registers the `domains` sub-command on the given command group. */
export function registerDomains(group: Command, format: () => "human" | "json"): void {
	group
		.command("domains")
		.description("List available command domains (scoped by default)")
		.option("--all", "Show all domains, bypassing scope filtering")
		.action(async (options: { all?: boolean }) => {
			renderOutput(handleCommandDomains(options.all ?? false), format(), renderDomainsResult);
		});
}
