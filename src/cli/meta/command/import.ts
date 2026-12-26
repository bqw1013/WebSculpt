import { access, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Command } from "commander";
import { USER_COMMANDS_DIR } from "../../../infra/paths.js";
import { hasDeclaredSecretFields, normalizeSecretsDeclaration } from "../../../infra/secrets/declaration.js";
import type { CommandManifest, ValidationDetail } from "../../../types/index.js";
import { rebuildIndex } from "../../engine/command-discovery/index-persistence.js";
import { RESERVED_DOMAINS } from "../../engine/contract.js";
import { renderOutput } from "../../output/index.js";
import type { MetaCommandError } from "../../output/types.js";
import { CommandInstallationError, installCommand, planCommandInstallation } from "../lib/command-installation.js";
import { isLoadError, loadCommandSource } from "../lib/command-source-loader.js";
import { validateCommandSource } from "../lib/command-validation.js";
import {
	type CommandImportResult,
	type CommandImportSuccessResult,
	type CommandImportValidationFailureResult,
	type ImportEntry,
	type ImportFailureEntry,
	renderImportFailureResult,
	renderImportSuccessResult,
} from "./render.js";

/** Shape of the optional index.json in an export package. */
interface ExportIndex {
	commands: string[];
}

/**
 * Discovers `<domain>/<action>` directories under `commandsDir` that contain a
 * manifest and returns their sorted identifiers. An unreadable directory yields
 * an empty list.
 */
export async function discoverCommandsFromDir(commandsDir: string): Promise<string[]> {
	const result: string[] = [];
	try {
		const domainDirs = await readdir(commandsDir, { withFileTypes: true });
		for (const domainDir of domainDirs) {
			if (!domainDir.isDirectory()) continue;
			const domainPath = join(commandsDir, domainDir.name);
			const actionDirs = await readdir(domainPath, { withFileTypes: true });
			for (const actionDir of actionDirs) {
				if (!actionDir.isDirectory()) continue;
				try {
					await access(join(domainPath, actionDir.name, "manifest.json"));
					result.push(`${domainDir.name}/${actionDir.name}`);
				} catch {
					// Skip directories without manifest.json
				}
			}
		}
	} catch {
		// Commands directory may not exist or may not be readable
	}
	result.sort();
	return result;
}

/**
 * Loads the export index from `<dir>/index.json` if it exists.
 * Returns null if the file is missing or invalid.
 */
async function readExportIndex(fromDir: string): Promise<ExportIndex | null> {
	try {
		const raw = await readFile(join(fromDir, "index.json"), "utf-8");
		const parsed = JSON.parse(raw) as unknown;
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			"commands" in parsed &&
			Array.isArray((parsed as ExportIndex).commands)
		) {
			return parsed as ExportIndex;
		}
		return null;
	} catch {
		return null;
	}
}

/**
 * Splits a `<domain>/<action>` identifier into its parts.
 * Returns null unless both parts are non-empty; a second slash belongs to the action.
 */
function splitCommandId(cmdId: string): { domain: string; action: string } | null {
	const slashIdx = cmdId.indexOf("/");
	if (slashIdx <= 0 || slashIdx === cmdId.length - 1) {
		return null;
	}
	return {
		domain: cmdId.slice(0, slashIdx),
		action: cmdId.slice(slashIdx + 1),
	};
}

/**
 * Validates all commands in the package before any writes.
 *
 * Each command is loaded from its directory under `<fromDir>/commands/<domain>/<action>/`,
 * then run through the shared L1–L3 validation layer using its own manifest's domain/action
 * as the expected identity.
 *
 * Returns the validated commands together with the validation details for commands
 * that have errors. Warning-only commands are returned as valid.
 */
async function validateImportPackage(fromDir: string): Promise<{
	valid: ValidatedImportCommand[];
	errors: Map<string, ValidationDetail[]>;
}> {
	const commandsDir = join(fromDir, "commands");
	const discovered = await discoverCommandsFromDir(commandsDir);

	const valid: ValidatedImportCommand[] = [];
	const errors = new Map<string, ValidationDetail[]>();

	for (const cmdId of discovered) {
		const parts = splitCommandId(cmdId);
		if (!parts) continue;
		const { domain, action } = parts;
		const cmdDir = join(commandsDir, domain, action);

		if (RESERVED_DOMAINS.has(domain)) {
			errors.set(cmdId, [
				{
					code: "RESERVED_DOMAIN",
					message: `Domain "${domain}" is reserved for meta commands`,
					level: "error",
				},
			]);
			continue;
		}

		const loaded = await loadCommandSource(cmdDir);
		if (isLoadError(loaded)) {
			errors.set(cmdId, [
				{
					code: loaded.error.code,
					message: loaded.error.message,
					level: "error",
				},
			]);
			continue;
		}

		const manifest = loaded.manifest as CommandManifest;
		const details = validateCommandSource({
			manifest,
			code: loaded.code,
			hasReadme: loaded.hasReadme,
			hasContext: loaded.hasContext,
			readmeContent: loaded.readmeContent,
			contextContent: loaded.contextContent,
			expectedDomain: domain,
			expectedAction: action,
		});

		const errorDetails = details.filter((d) => d.level === "error");
		if (errorDetails.length > 0) {
			errors.set(cmdId, errorDetails);
		} else {
			valid.push({ id: cmdId, manifest });
		}
	}

	return { valid, errors };
}

/** A command that passed package validation, retaining its manifest for downstream metadata. */
interface ValidatedImportCommand {
	id: string;
	manifest: CommandManifest;
}

/** A validated command resolved to its package source and installation target. */
interface ImportTarget {
	id: string;
	sourceDir: string;
	targetDir: string;
	/** Whether the validated manifest declares at least one credential field. */
	hasSecretDependencies: boolean;
}

function manifestHasSecretDependencies(manifest: CommandManifest): boolean {
	return hasDeclaredSecretFields(normalizeSecretsDeclaration(manifest.secrets));
}

/** Resolves validated commands to their package and installation paths. */
function resolveImportTargets(
	packageCommandsDir: string,
	targetCommandsDir: string,
	commands: ValidatedImportCommand[],
): ImportTarget[] {
	return commands.map(({ id, manifest }) => {
		const parts = splitCommandId(id);
		if (!parts) {
			// discoverCommandsFromDir only yields "<domain>/<action>" identifiers, so a parse failure means an invariant was violated.
			throw new Error(`Unresolved command identifier: ${id}`);
		}
		return {
			id,
			sourceDir: join(packageCommandsDir, parts.domain, parts.action),
			targetDir: join(targetCommandsDir, parts.domain, parts.action),
			hasSecretDependencies: manifestHasSecretDependencies(manifest),
		};
	});
}

/**
 * Builds the advisory warnings returned by a completed import.
 *
 * Only commands that were actually installed or overwritten and declare secret
 * fields trigger the `SECRETS_CHECK_RECOMMENDED` recommendation.
 */
function buildImportWarnings(targets: ImportTarget[], results: ImportEntry[]): ValidationDetail[] {
	const targetsById = new Map(targets.map((target) => [target.id, target]));
	const needsCheck = results.some(
		(entry) =>
			(entry.status === "installed" || entry.status === "overwritten") &&
			targetsById.get(entry.command)?.hasSecretDependencies === true,
	);
	if (!needsCheck) {
		return [];
	}
	return [
		{
			code: "SECRETS_CHECK_RECOMMENDED",
			message:
				'Imported commands declare credential dependencies. Run "websculpt secret check" to verify the vault configuration and credentials.',
			level: "warning",
		},
	];
}

function toFailureEntry(command: string, error: CommandInstallationError): ImportFailureEntry {
	return {
		command,
		status: "failed",
		error: { code: "INSTALL_ERROR", message: error.message },
		recoveryPath: error.recoveryPath,
	};
}

function hasCommittedWrite(results: ImportEntry[]): boolean {
	return results.some((entry) => entry.status === "installed" || entry.status === "overwritten");
}

async function rebuildIndexBestEffort(): Promise<void> {
	try {
		await rebuildIndex();
	} catch {
		// Silent failure: next startup will rebuild the index.
	}
}

/** Options for validating and installing an export package into a command library. */
export interface ImportCommandPackageOptions {
	/** Package directory produced by `command export`. */
	from: string;
	/** Replace existing commands at the target paths. */
	force?: boolean;
	/** Report planned statuses without writing any files. */
	dryRun?: boolean;
	/** Target command library root; defaults to `USER_COMMANDS_DIR`. */
	commandsDir?: string;
	/** Staging root for installs; defaults to the shared installation root. */
	workRoot?: string;
}

/** Outcome of an import attempt before the registry index is refreshed. */
export interface ImportCommandPackageOutcome {
	result: CommandImportResult | CommandImportValidationFailureResult | MetaCommandError;
	/** Whether the caller must rebuild the registry index. */
	rebuildIndex: boolean;
}

/**
 * Validates and installs (or plans) an export package without refreshing the
 * registry index.
 *
 * Flow:
 * 1. Validate the package structure (commands dir must exist, index.json consistency).
 * 2. Validate every command (L1–L3). Abort if any fail.
 * 3. Dry-run plans each install; otherwise install sequentially and stop at the first write failure.
 */
export async function importCommandPackage(options: ImportCommandPackageOptions): Promise<ImportCommandPackageOutcome> {
	try {
		const fromDir = options.from;
		const packageCommandsDir = join(fromDir, "commands");

		let hasCommandsDir = false;
		try {
			await access(packageCommandsDir);
			hasCommandsDir = true;
		} catch {
			// Missing
		}

		if (!hasCommandsDir) {
			return {
				result: {
					success: false,
					error: {
						code: "MISSING_COMMANDS_DIR",
						message: `Directory "${packageCommandsDir}" does not exist. Expected a "commands/" directory inside the export package.`,
					},
				},
				rebuildIndex: false,
			};
		}

		const discovered = await discoverCommandsFromDir(packageCommandsDir);

		// index.json is optional; when present it must match the disk.
		const index = await readExportIndex(fromDir);
		if (index) {
			const indexSet = new Set(index.commands);
			const diskSet = new Set(discovered);
			const mismatch =
				indexSet.size !== diskSet.size ||
				[...indexSet].some((c) => !diskSet.has(c)) ||
				[...diskSet].some((c) => !indexSet.has(c));
			if (mismatch) {
				return {
					result: {
						success: false,
						error: {
							code: "INDEX_MISMATCH",
							message: "The index.json commands list does not match the on-disk command directories.",
						},
					},
					rebuildIndex: false,
				};
			}
		}

		if (discovered.length === 0) {
			return {
				result: {
					success: false,
					error: {
						code: "NO_COMMANDS_FOUND",
						message: `No valid command directories found under "${packageCommandsDir}".`,
					},
				},
				rebuildIndex: false,
			};
		}

		// Validate every command before writing so a failure leaves the command library untouched.
		const { valid, errors } = await validateImportPackage(fromDir);

		if (errors.size > 0) {
			const perCommandDetails: Record<string, ValidationDetail[]> = {};
			for (const [cmdId, details] of errors) {
				perCommandDetails[cmdId] = details;
			}
			const result: CommandImportValidationFailureResult = {
				success: false,
				error: {
					code: "VALIDATION_ERROR",
					message: `Validation failed for ${errors.size} command(s)`,
					details: [...errors.values()].flat(),
				},
				perCommandDetails,
			};
			return { result, rebuildIndex: false };
		}

		const targets = resolveImportTargets(packageCommandsDir, options.commandsDir ?? USER_COMMANDS_DIR, valid);
		const force = options.force ?? false;

		if (options.dryRun) {
			const results: ImportEntry[] = [];
			for (const target of targets) {
				results.push({ command: target.id, status: await planCommandInstallation(target.targetDir, { force }) });
			}
			return { result: { success: true, results }, rebuildIndex: false };
		}

		const results: ImportEntry[] = [];

		for (const [index, target] of targets.entries()) {
			try {
				results.push({
					command: target.id,
					status: await installCommand(target.sourceDir, target.targetDir, {
						force,
						workRoot: options.workRoot,
					}),
				});
			} catch (err) {
				// Only normalized install failures map to partial results; anything else is a bug.
				if (!(err instanceof CommandInstallationError)) throw err;

				results.push(toFailureEntry(target.id, err));
				for (const remaining of targets.slice(index + 1)) {
					results.push({ command: remaining.id, status: "not_attempted" });
				}

				const result: CommandImportResult = {
					success: false,
					error: {
						code: "IMPORT_ERROR",
						message: `Failed to install "${target.id}": ${err.message}`,
					},
					results,
				};
				return { result, rebuildIndex: hasCommittedWrite(results) };
			}
		}

		const warnings = buildImportWarnings(targets, results);
		const result: CommandImportSuccessResult = {
			success: true,
			results,
			...(warnings.length > 0 ? { warnings } : {}),
		};

		return { result, rebuildIndex: true };
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			result: {
				success: false,
				error: { code: "IMPORT_ERROR", message },
			},
			rebuildIndex: false,
		};
	}
}

/**
 * Imports commands from an export package into the local user command library
 * and refreshes the registry index when the library changed.
 */
export async function handleCommandImport(options: {
	from: string;
	force?: boolean;
	dryRun?: boolean;
}): Promise<CommandImportResult | CommandImportValidationFailureResult | MetaCommandError> {
	const { result, rebuildIndex: shouldRebuild } = await importCommandPackage(options);
	if (shouldRebuild) {
		await rebuildIndexBestEffort();
	}
	return result;
}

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
