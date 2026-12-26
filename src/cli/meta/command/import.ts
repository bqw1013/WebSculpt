import type { Command } from "commander";
import { renderOutput } from "../../output/index.js";
import { handleCommandImport } from "./import-service.js";
import { renderImportFailureResult, renderImportSuccessResult } from "./render.js";

/** Registers the `import` sub-command on the given command group. */
export function registerImport(group: Command, format: () => "human" | "json"): void {
	group
		.command("import")
		.description("Import commands from a portable directory package")
		.requiredOption("--from <dir>", "Path to the export package directory")
		.option("--force", "Overwrite existing user commands")
		.option("--dry-run", "Validate and report without writing any files")
		.action(async (options: { from: string; force?: boolean; dryRun?: boolean }) => {
			renderOutput(
				await handleCommandImport(options),
				format(),
				renderImportSuccessResult,
				renderImportFailureResult,
			);
		});
}
