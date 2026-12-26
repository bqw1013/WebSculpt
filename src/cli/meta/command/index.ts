import type { Command } from "commander";
import type { CommandRegistry } from "../../engine/registry.js";
import { getFormat } from "../shared.js";
import { registerCreate } from "./create.js";
import { registerDomains } from "./domains.js";
import { registerDraft } from "./draft.js";
import { registerExport } from "./export.js";
import { registerImport } from "./import.js";
import { registerList } from "./list.js";
import { registerRemove } from "./remove.js";
import { registerShow } from "./show.js";
import { registerValidate } from "./validate.js";

/** Creates the `command` sub-command group and registers all its sub-commands. */
export function registerCommandMeta(program: Command, registry: CommandRegistry): void {
	const format = (): "human" | "json" => getFormat(program);
	const group = program.command("command").description("Manage extension command registry");

	registerList(group, format, registry);
	registerDomains(group, format, registry);
	registerShow(group, format, registry);
	registerRemove(group, format, registry);
	registerCreate(group, format);
	registerValidate(group, format);
	registerDraft(group, format);
	registerExport(group, format, registry);
	registerImport(group, format);
}
