import { copyFile, mkdir, mkdtemp, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import { dirname, join } from "node:path";
import { WEBSCULPT_DIR } from "../../../infra/paths.js";

/** Planned or actual outcome of installing a command into the user command library. */
export type CommandInstallStatus = "installed" | "overwritten" | "skipped";

/** Phase in which a command installation failed. */
export type CommandInstallationStage = "check" | "staging" | "backup" | "commit" | "rollback";

/** Options controlling a command installation. */
export interface CommandInstallOptions {
	/** Replace an existing command at the target path. */
	force?: boolean;
	/**
	 * Root directory for staging work directories. Defaults to `~/.websculpt`,
	 * which keeps them on the same filesystem as the target and outside the
	 * command discovery tree.
	 */
	workRoot?: string;
}

interface InstallationFailure {
	cause: unknown;
	recoveryPath?: string;
	recoveryCause?: unknown;
}

/** Error raised when a command cannot be installed in a failure-safe way. */
export class CommandInstallationError extends Error {
	readonly stage: CommandInstallationStage;
	/** Location of the preserved previous version when restoring it failed. */
	readonly recoveryPath?: string;

	constructor(stage: CommandInstallationStage, failure: InstallationFailure) {
		super(describeFailure(stage, failure), { cause: failure.cause });
		this.name = "CommandInstallationError";
		this.stage = stage;
		this.recoveryPath = failure.recoveryPath;
	}
}

function describeError(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function describeFailure(stage: CommandInstallationStage, failure: InstallationFailure): string {
	const reason = describeError(failure.cause);
	switch (stage) {
		case "check":
			return `Unable to inspect the target directory: ${reason}`;
		case "staging":
			return `Unable to copy command files: ${reason}`;
		case "backup":
			return `Unable to move the existing command: ${reason}`;
		case "commit":
			return `Unable to commit the new command version: ${reason}`;
		case "rollback":
			return `Unable to commit the new command version: ${reason}; restoring the previous version also failed: ${describeError(failure.recoveryCause)}`;
	}
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
	return err instanceof Error && "code" in err;
}

/**
 * Computes the install outcome for a target without touching the filesystem beyond an existence probe.
 *
 * Only `ENOENT` counts as "target missing"; any other probe error aborts the command instead of
 * silently treating it as a fresh install.
 *
 * @throws {CommandInstallationError} with stage `check` when the probe fails for another reason.
 */
export async function planCommandInstallation(
	targetDir: string,
	options: CommandInstallOptions = {},
): Promise<CommandInstallStatus> {
	let exists: boolean;
	try {
		await stat(targetDir);
		exists = true;
	} catch (err) {
		if (!isErrnoException(err) || err.code !== "ENOENT") {
			throw new CommandInstallationError("check", { cause: err });
		}
		exists = false;
	}

	if (!exists) return "installed";
	return options.force ? "overwritten" : "skipped";
}

/**
 * Installs a command directory into the user command library with failure-safe staging.
 *
 * The new version is copied into a unique work directory first and committed with a directory
 * rename. Overwrites move the existing command into a backup directory before the commit and
 * restore it when the commit fails; if that restore also fails, the backup is preserved and its
 * location is reported on the thrown error.
 *
 * @throws {CommandInstallationError} describing the failing stage and, on failed restoration,
 * the kept previous version.
 */
export async function installCommand(
	sourceDir: string,
	targetDir: string,
	options: CommandInstallOptions = {},
): Promise<CommandInstallStatus> {
	const status = await planCommandInstallation(targetDir, options);
	if (status === "skipped") return status;

	const workDir = await createWorkDir(options.workRoot ?? WEBSCULPT_DIR);
	try {
		const stagedDir = join(workDir, "staged");
		await stageCommand(sourceDir, stagedDir);
		await prepareTargetParent(targetDir);

		const backupDir = status === "overwritten" ? join(workDir, "backup") : undefined;
		if (backupDir !== undefined) {
			await moveAside(targetDir, backupDir);
		}

		await commitStaged(stagedDir, targetDir, backupDir);
	} catch (err) {
		// A failed rollback keeps the previous version inside the work directory for manual recovery.
		if (!isPreservedBackup(err)) {
			await removeWorkDir(workDir);
		}
		throw err;
	}

	await removeWorkDir(workDir);
	return status;
}

function isPreservedBackup(err: unknown): boolean {
	return err instanceof CommandInstallationError && err.recoveryPath !== undefined;
}

async function commitStaged(stagedDir: string, targetDir: string, backupDir?: string): Promise<void> {
	try {
		await rename(stagedDir, targetDir);
	} catch (commitError) {
		if (backupDir === undefined) {
			throw new CommandInstallationError("commit", { cause: commitError });
		}
		try {
			await rename(backupDir, targetDir);
		} catch (recoveryError) {
			throw new CommandInstallationError("rollback", {
				cause: commitError,
				recoveryPath: backupDir,
				recoveryCause: recoveryError,
			});
		}
		throw new CommandInstallationError("commit", { cause: commitError });
	}
}

async function removeWorkDir(workDir: string): Promise<void> {
	await rm(workDir, { recursive: true, force: true }).catch(() => {
		// Cleanup is best-effort: a committed command must not be reported as failed.
	});
}

async function createWorkDir(workRoot: string): Promise<string> {
	try {
		await mkdir(workRoot, { recursive: true });
		return await mkdtemp(join(workRoot, "import-"));
	} catch (err) {
		throw new CommandInstallationError("staging", { cause: err });
	}
}

async function stageCommand(sourceDir: string, stagedDir: string): Promise<void> {
	try {
		await mkdir(stagedDir, { recursive: true });
		const entries = await readdir(sourceDir, { withFileTypes: true });
		const now = new Date();
		for (const entry of entries) {
			// Packages are flat: nested directories are not part of the command format and are not copied.
			if (!entry.isFile()) continue;
			const dest = join(stagedDir, entry.name);
			await copyFile(join(sourceDir, entry.name), dest);
			// Freshen mtime so the daemon module-loader cache detects the change on Windows.
			await utimes(dest, now, now);
		}
	} catch (err) {
		throw new CommandInstallationError("staging", { cause: err });
	}
}

async function prepareTargetParent(targetDir: string): Promise<void> {
	try {
		await mkdir(dirname(targetDir), { recursive: true });
	} catch (err) {
		throw new CommandInstallationError("commit", { cause: err });
	}
}

async function moveAside(targetDir: string, backupDir: string): Promise<void> {
	try {
		await rename(targetDir, backupDir);
	} catch (err) {
		throw new CommandInstallationError("backup", { cause: err });
	}
}
