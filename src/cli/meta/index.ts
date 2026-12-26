import type { Command } from "commander";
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

/** Registers all meta commands (command, config, daemon, skill, capture, scope, explore, secret) on the given program. */
export function registerMetaCommands(program: Command): void {
	registerCommandMeta(program);
	registerConfigMeta(program);
	registerDaemonMeta(program);
	registerSkillMeta(program);
	registerCaptureMeta(program);
	registerScopeMeta(program);
	registerExploreMeta(program);
	registerSecretMeta(program);
}
