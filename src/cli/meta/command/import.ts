import { access, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Command } from "commander";
import { USER_COMMANDS_DIR } from "../../../infra/paths.js";
import { hasDeclaredSecretFields, normalizeSecretsDeclaration } from "../../../infra/secrets/declaration.js";
import type { CommandManifest, ValidationDetail } from "../../../types/index.js";
import { rebuildIndex } from "../../engine/command-discovery/index-persistence.js";
import { RESERVED_DOMAINS } from "../../engine/contract.js";
import type { CommandImportResult, ImportEntry, ImportFailureEntry } from "../../output/types.js";
import type { MetaCommandResult } from "../../output.js";
import { renderOutput } from "../../output.js";
import { CommandInstallationError, installCommand, planCommandInstallation } from "../lib/command-installation.js";
import { isLoadError, loadCommandSource } from "../lib/command-source-loader.js";
import { validateCommandSource } from "../lib/command-validation.js";

/** Shape of the optional index.json in an export package. */
interface ExportIndex {
	commands: string[];
}

/**
 * Discovers commands in a package directory by scanning `<dir>/commands/`.
 *
 * Returns a sorted array of `<domain>/<action>` identifiers.
 */
async function discoverCommandsFromDir(commandsDir: string): Promise<string[]> {
	const result: string[] = [];
	try {
		const domainDirs = await readdir(commandsDir, { withFileTypes: true });
		for (const domainDir of domainDirs) {
			if (!domainDir.isDirectory()) continue;
			const domainPath = join(commandsDir, domainDir.name);
			const actionDirs = await readdir(domainPath, { withFileTypes: true });
			for (const actionDir of actionDirs) {
				if (!actionDir.isDirectory()) continue;
				// Verify this directory has a manifest.json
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
 * Returns null if the identifier does not contain exactly one slash.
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

		// Check reserved domains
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
function resolveImportTargets(commandsDir: string, commands: ValidatedImportCommand[]): ImportTarget[] {
	return commands.map(({ id, manifest }) => {
		const parts = splitCommandId(id);
		if (!parts) {
			// discoverCommandsFromDir only yields "<domain>/<action>" identifiers, so a parse failure means an invariant was violated.
			throw new Error(`Unresolved command identifier: ${id}`);
		}
		return {
			id,
			sourceDir: join(commandsDir, parts.domain, parts.action),
			targetDir: join(USER_COMMANDS_DIR, parts.domain, parts.action),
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

/**
 * Imports commands from an export package into the local user command library.
 *
 * Flow:
 * 1. Validate the package structure (commands dir must exist, index.json consistency).
 * 2. Validate every command (L1–L3). Abort if any fail.
 * 3. Dry-run plans each install; otherwise install sequentially and stop at the first write failure.
 */
export async function handleCommandImport(options: {
	from: string;
	force?: boolean;
	dryRun?: boolean;
}): Promise<MetaCommandResult> {
	try {
		const fromDir = options.from;
		const commandsDir = join(fromDir, "commands");

		// Check that commands/ directory exists
		let hasCommandsDir = false;
		try {
			await access(commandsDir);
			hasCommandsDir = true;
		} catch {
			// Missing
		}

		if (!hasCommandsDir) {
			return {
				success: false,
				error: {
					code: "MISSING_COMMANDS_DIR",
					message: `Directory "${commandsDir}" does not exist. Expected a "commands/" directory inside the export package.`,
				},
			};
		}

		// Discover commands
		const discovered = await discoverCommandsFromDir(commandsDir);

		// Check index.json consistency if present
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
					success: false,
					error: {
						code: "INDEX_MISMATCH",
						message: "The index.json commands list does not match the on-disk command directories.",
					},
				};
			}
		}

		if (discovered.length === 0) {
			return {
				success: false,
				error: {
					code: "NO_COMMANDS_FOUND",
					message: `No valid command directories found under "${commandsDir}".`,
				},
			};
		}

		// Validate all commands before any writes
		const { valid, errors } = await validateImportPackage(fromDir);

		if (errors.size > 0) {
			const perCommandDetails: Record<string, ValidationDetail[]> = {};
			for (const [cmdId, details] of errors) {
				perCommandDetails[cmdId] = details;
			}
			const result: MetaCommandResult = {
				success: false,
				error: {
					code: "VALIDATION_ERROR",
					message: `Validation failed for ${errors.size} command(s)`,
					details: [...errors.values()].flat(),
				},
			};
			// Attach per-command grouping for JSON consumers.
			(result as unknown as Record<string, unknown>).perCommandDetails = perCommandDetails;
			return result;
		}

		const targets = resolveImportTargets(commandsDir, valid);
		const force = options.force ?? false;

		if (options.dryRun) {
			const results: ImportEntry[] = [];
			for (const target of targets) {
				results.push({ command: target.id, status: await planCommandInstallation(target.targetDir, { force }) });
			}
			return { success: true, results };
		}

		const results: ImportEntry[] = [];

		for (const [index, target] of targets.entries()) {
			try {
				results.push({
					command: target.id,
					status: await installCommand(target.sourceDir, target.targetDir, { force }),
				});
			} catch (err) {
				// Only normalized install failures map to partial results; anything else is a bug.
				if (!(err instanceof CommandInstallationError)) throw err;

				results.push(toFailureEntry(target.id, err));
				for (const remaining of targets.slice(index + 1)) {
					results.push({ command: remaining.id, status: "not_attempted" });
				}

				if (hasCommittedWrite(results)) {
					await rebuildIndexBestEffort();
				}

				const result: CommandImportResult = {
					success: false,
					error: {
						code: "IMPORT_ERROR",
						message: `Failed to install "${target.id}": ${err.message}`,
					},
					results,
				};
				return result;
			}
		}

		await rebuildIndexBestEffort();

		const warnings = buildImportWarnings(targets, results);
		const result: CommandImportResult = {
			success: true,
			results,
			...(warnings.length > 0 ? { warnings } : {}),
		};

		return result;
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			success: false,
			error: { code: "IMPORT_ERROR", message },
		};
	}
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
			renderOutput(await handleCommandImport(options), format());
		});
}
