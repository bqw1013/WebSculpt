import { readdir, rm, rmdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { Command } from "commander";
import { rebuildIndex } from "../../engine/command-discovery/index-persistence.js";
import type { CommandRegistry } from "../../engine/registry.js";
import { renderOutput } from "../../output/index.js";
import type { MetaCommandError } from "../../output/types.js";
import { type CommandRemoveResult, renderRemoveResult } from "./render.js";

/**
 * Removes a user-defined command and returns a normalized result.
 *
 * @param registry - Command registry used to resolve the command
 * @param domain - Manifest domain of the command
 * @param action - Manifest action of the command
 */
export async function handleCommandRemove(
	registry: CommandRegistry,
	domain: string,
	action: string,
): Promise<CommandRemoveResult | MetaCommandError> {
	try {
		const resolved = registry.find(domain, action);
		if (!resolved) {
			return {
				success: false,
				error: {
					code: "NOT_FOUND",
					message: `Command "${domain}/${action}" does not exist.`,
				},
			};
		}

		if (resolved.source === "builtin") {
			return {
				success: false,
				error: {
					code: "CANNOT_REMOVE_BUILTIN",
					message: `Built-in command "${domain}/${action}" cannot be removed.`,
				},
			};
		}

		const actionDir = dirname(resolved.commandPath);
		const domainDir = dirname(actionDir);

		await rm(actionDir, { recursive: true, force: true });

		// Best-effort cleanup of empty parent domain directory.
		try {
			const remaining = await readdir(domainDir);
			if (remaining.length === 0) {
				await rmdir(domainDir);
			}
		} catch {
			// Swallow cleanup errors; the command itself was successfully removed.
		}

		await rebuildIndex();

		return {
			success: true,
			command: `${domain}/${action}`,
		};
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			success: false,
			error: { code: "REMOVE_ERROR", message },
		};
	}
}

/** Registers the `remove` sub-command on the given command group. */
export function registerRemove(group: Command, format: () => "human" | "json", registry: CommandRegistry): void {
	group
		.command("remove <domain> <action>")
		.description("Remove a user command")
		.action(async (domain: string, action: string) => {
			renderOutput(await handleCommandRemove(registry, domain, action), format(), renderRemoveResult);
		});
}
