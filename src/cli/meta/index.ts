import type { Command } from "commander";
import type { CommandRegistry } from "../engine/registry.js";
import { registerCaptureMeta } from "./capture/index.js";
import { registerCommandMeta } from "./command/index.js";
import { registerConfigMeta } from "./config.js";
import { registerDaemonMeta } from "./daemon.js";
import { registerExploreMeta } from "./explore/index.js";
import { registerScopeMeta } from "./scope/index.js";
import { registerSecretMeta } from "./secret/index.js";
import { registerSkillMeta } from "./skill/index.js";

/** Set of all meta command names registered by this module. */
export const META_COMMAND_NAMES = new Set([
	"command",
	"config",
	"daemon",
	"skill",
	"capture",
	"scope",
	"explore",
	"secret",
]);

/**
 * Registers all meta commands (command, config, daemon, skill, capture, scope, explore, secret) on the given program.
 *
 * @param program - Root CLI program receiving the meta commands
 * @param registry - Command registry shared with commands that inspect the command library
 */
export function registerMetaCommands(program: Command, registry: CommandRegistry): void {
	registerCommandMeta(program, registry);
	registerConfigMeta(program);
	registerDaemonMeta(program);
	registerSkillMeta(program);
	registerCaptureMeta(program);
	registerScopeMeta(program, registry);
	registerExploreMeta(program);
	registerSecretMeta(program, registry);
}
