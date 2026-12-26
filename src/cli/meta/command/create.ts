import { access, copyFile, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Command } from "commander";
import { USER_COMMANDS_DIR } from "../../../infra/paths.js";
import { appendAuditLog } from "../../../infra/store.js";
import type { CommandManifest } from "../../../types/index.js";
import { rebuildIndex } from "../../engine/command-discovery/index-persistence.js";
import { RESERVED_DOMAINS } from "../../engine/contract.js";
import { renderOutput } from "../../output/index.js";
import type { MetaCommandError, ValidationErrorResult } from "../../output/types.js";
import { normalizeRuntime, resolveEntryFile } from "../../runtime/index.js";
import { isLoadError, loadCommandSource } from "../lib/command-source-loader.js";
import { validateCommandSource } from "../lib/validation/index.js";
import { type CommandCreateResult, renderCreateResult } from "./render.js";

/** Options for installing a command source into the command library. */
export interface InstallCommandSourceOptions {
	/** Target command library root; defaults to `USER_COMMANDS_DIR`. */
	commandsDir?: string;
	/** Replace an existing command at the target path. */
	force?: boolean;
}

/** Outcome of a command source installation, including whether an existing command was replaced. */
export interface CommandSourceInstallation {
	result: CommandCreateResult | ValidationErrorResult | MetaCommandError;
	/** True when the target command directory already existed and was replaced. */
	overwrite: boolean;
}

/**
 * Validates a command source and installs it into the command library.
 *
 * This is the filesystem core of `command create`: reserved-domain rejection,
 * source loading, L1-L3 validation, identity injection, and file copying. It
 * does not append the audit log or rebuild the registry index.
 */
export async function installCommandFromSource(
	domain: string,
	action: string,
	sourceDir: string,
	options: InstallCommandSourceOptions = {},
): Promise<CommandSourceInstallation> {
	try {
		if (RESERVED_DOMAINS.has(domain)) {
			return {
				result: {
					success: false,
					error: {
						code: "RESERVED_DOMAIN",
						message: `Domain "${domain}" is reserved for meta commands`,
					},
				},
				overwrite: false,
			};
		}

		const loaded = await loadCommandSource(sourceDir);
		if (isLoadError(loaded)) {
			return { result: loaded, overwrite: false };
		}
		const { manifest: rawManifest, code, hasReadme, hasContext, readmeContent, contextContent } = loaded;
		const manifest = rawManifest as CommandManifest;

		const normalizedRuntime = normalizeRuntime(manifest.runtime);
		const entryFile = resolveEntryFile(normalizedRuntime);

		const details = validateCommandSource({
			manifest,
			code,
			hasReadme,
			hasContext,
			readmeContent,
			contextContent,
			expectedDomain: domain,
			expectedAction: action,
		});

		const errors = details.filter((d) => d.level === "error");
		const warnings = details.filter((d) => d.level === "warning");

		if (errors.length > 0) {
			return {
				result: {
					success: false,
					error: {
						code: "VALIDATION_ERROR",
						message: `Validation failed with ${errors.length} error(s)`,
						details: errors,
					},
				},
				overwrite: false,
			};
		}

		const commandDir = join(options.commandsDir ?? USER_COMMANDS_DIR, domain, action);

		let isOverwrite = false;
		try {
			await access(commandDir);
			if (!options.force) {
				return {
					result: {
						success: false,
						error: {
							code: "ALREADY_EXISTS",
							message: `Command "${domain}/${action}" already exists. Use --force to overwrite.`,
						},
					},
					overwrite: false,
				};
			}
			isOverwrite = true;
			await rm(commandDir, { recursive: true, force: true });
		} catch {
			// Directory does not exist, proceed.
		}

		await mkdir(commandDir, { recursive: true });

		const normalizedManifest: CommandManifest = {
			...manifest,
			id: `${domain}-${action}`,
			domain,
			action,
			runtime: normalizedRuntime,
		};
		await writeFile(join(commandDir, "manifest.json"), JSON.stringify(normalizedManifest, null, 2));

		// Copy entry file and freshen its mtime so daemon module-loader
		// cache reliably detects the change on Windows (copyFile preserves
		// source timestamps by default on Windows).
		const now = new Date();
		const entryDest = join(commandDir, entryFile);
		await copyFile(join(sourceDir, entryFile), entryDest);
		await utimes(entryDest, now, now);

		if (hasReadme) {
			const readmeDest = join(commandDir, "README.md");
			await copyFile(join(sourceDir, "README.md"), readmeDest);
			await utimes(readmeDest, now, now);
		}

		if (hasContext && contextContent !== undefined) {
			await writeFile(join(commandDir, "context.md"), contextContent);
		}

		const result: CommandCreateResult = {
			success: true,
			command: `${domain}/${action}`,
			path: commandDir,
		};

		if (warnings.length > 0) {
			result.warnings = warnings;
		}

		return { result, overwrite: isOverwrite };
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			result: {
				success: false,
				error: { code: "CREATE_ERROR", message },
			},
			overwrite: false,
		};
	}
}

/**
 * Creates a user command by installing the source via `installCommandFromSource`,
 * then appending the audit log and rebuilding the registry index.
 */
export async function handleCommandCreate(
	domain: string,
	action: string,
	options: { fromDir: string; force?: boolean },
): Promise<CommandCreateResult | ValidationErrorResult | MetaCommandError> {
	const { result, overwrite } = await installCommandFromSource(domain, action, options.fromDir, {
		force: options.force,
	});
	if (!result.success) {
		return result;
	}

	try {
		await appendAuditLog({
			timestamp: new Date().toISOString(),
			event: overwrite ? "overwrite" : "install",
			domain,
			action,
			sourcePath: options.fromDir,
		});
	} catch {
		// Silent failure: audit log is best-effort.
	}

	try {
		await rebuildIndex();
	} catch {
		// Silent failure: the index may remain stale until a later rebuild.
	}

	return result;
}

/** Registers the `create` sub-command on the given command group. */
export function registerCreate(group: Command, format: () => "human" | "json"): void {
	group
		.command("create <domain> <action>")
		.description("Create a user command from a directory")
		.requiredOption(
			"--from-dir <path>",
			"Path to the command source directory. Must contain manifest.json and the runtime-specific entry file.",
		)
		.option("--force", "Overwrite an existing command")
		.action(async (domain: string, action: string, options: { fromDir: string; force?: boolean }) => {
			renderOutput(await handleCommandCreate(domain, action, options), format(), renderCreateResult);
		});
}
