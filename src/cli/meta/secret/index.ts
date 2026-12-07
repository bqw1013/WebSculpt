import type { Command } from "commander";
import { getFormat } from "../shared.js";
import { registerSecretCheck } from "./check.js";
import { registerSecretConfig } from "./config.js";
import { registerSecretList } from "./list.js";

/** Creates the `secret` sub-command group and registers its sub-commands. */
export function registerSecretMeta(program: Command): void {
	const format = () => getFormat(program);
	const group = program
		.command("secret")
		.description("Inspect and check KeePassXC credentials and manage the connection config");

	registerSecretList(group, format);
	registerSecretCheck(group, format);
	registerSecretConfig(group, format);
}
