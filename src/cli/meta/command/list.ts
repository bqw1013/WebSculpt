import type { Command } from "commander";
import type { ResolvedCommand } from "../../engine/contract.js";
import type { CommandRegistry } from "../../engine/registry.js";
import { listScopedCommands } from "../../engine/scope.js";
import { renderOutput } from "../../output/index.js";
import { type CommandListResult, renderListResult } from "./render.js";

/**
 * Normalizes visible commands into the `command list` result, applying an exact
 * domain filter when `domain` is given.
 *
 * @param commands - Commands already selected by scope or `--all`
 * @param domain - Optional exact domain name to keep
 */
export function buildCommandListResult(commands: ResolvedCommand[], domain?: string): CommandListResult {
	const filtered = domain === undefined ? commands : commands.filter((c) => c.manifest.domain === domain);
	return {
		success: true,
		commands: filtered.map((c) => ({
			domain: c.manifest.domain,
			action: c.manifest.action,
			type: c.source,
			id: c.manifest.id,
			description: c.manifest.description,
			requiresBrowser: c.manifest.requiresBrowser,
			authRequired: c.manifest.authRequired,
		})),
	};
}

/**
 * Lists registered commands as a normalized result. Unless `all` is true, the
 * nearest active scope filters the command set first; an exact `domain` filter
 * is applied after scope selection.
 *
 * @param registry - Command registry to read commands from
 * @param all - Whether to bypass scope filtering
 * @param cwd - Directory whose ancestors are searched for the nearest scope
 * @param domain - Optional exact domain name to keep
 */
export function handleCommandList(
	registry: CommandRegistry,
	all = false,
	cwd = process.cwd(),
	domain?: string,
): CommandListResult {
	return buildCommandListResult(all ? registry.listAll() : listScopedCommands(registry, cwd), domain);
}

/** Registers the `list` sub-command on the given command group. */
export function registerList(group: Command, format: () => "human" | "json", registry: CommandRegistry): void {
	group
		.command("list [domain]")
		.description("List extension commands (scoped by default)")
		.option("--all", "Show all commands, bypassing scope filtering")
		.action(async (domain: string | undefined, options: { all?: boolean }) => {
			renderOutput(
				handleCommandList(registry, options.all ?? false, process.cwd(), domain),
				format(),
				renderListResult,
			);
		});
}
