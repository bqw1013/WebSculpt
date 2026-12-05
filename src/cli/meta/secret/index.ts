import type { Command } from "commander";
import { getFormat } from "../shared.js";
import { registerSecretCheck } from "./check.js";
import { registerSecretList } from "./list.js";

/** Creates the `secret` sub-command group and registers its read-only sub-commands. */
export function registerSecretMeta(program: Command): void {
	const format = () => getFormat(program);
	const group = program.command("secret").description("List and check KeePassXC credential entries");

	registerSecretList(group, format);
	registerSecretCheck(group, format);
}
