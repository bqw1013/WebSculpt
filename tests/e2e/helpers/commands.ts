import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { installUserCommandPackage } from "../../helpers/command-packages";
import type { CliRunResult } from "./cli";
import { parseJsonOutput, runCli } from "./cli";

export interface CommandParameter {
	name: string;
	description?: string;
	required?: boolean;
	default?: string | number | boolean;
	type?: "string" | "boolean";
}

export interface CommandManifest {
	action: string;
	description: string;
	domain: string;
	id: string;
	parameters?: CommandParameter[];
	runtime?: "node" | "browser";
	requiresBrowser: boolean;
	authRequired?: "required" | "not-required" | "unknown";
	secrets?: { required?: string[]; optional?: string[] };
}

/** A command package written to disk for `command create` or direct installation. */
export interface CommandPackageBody {
	code: string;
	manifest: CommandManifest;
}

export interface CommandCreateResult {
	command?: string;
	error?: {
		code: string;
		message: string;
		details?: Array<{ code: string; message: string; level: string }>;
	};
	path?: string;
	success: boolean;
	warnings?: Array<{ code: string; message: string; level: string }>;
}

export interface CommandRemoveResult {
	command?: string;
	error?: {
		code: string;
		message: string;
	};
	success: boolean;
}

export interface RegistryIndex {
	formatVersion: number;
	appVersion: string;
	generatedAt: string;
	commands: Array<{
		manifest: CommandManifest;
		source: "user" | "builtin";
		runtime: string;
	}>;
}

/** Result of running `command create` for a fixture package. */
export interface RegisteredUserCommand {
	createPayload: CommandCreateResult;
	createResult: CliRunResult;
}

export const notesSavePackage: CommandPackageBody = {
	code: 'export default async function(params) { return { saved: true, title: params.title ?? "untitled" }; }\n',
	manifest: {
		action: "save",
		description: "Save a note",
		domain: "notes",
		id: "notes-save",
		parameters: [{ name: "title", description: "Note title" }],
		runtime: "node",
		requiresBrowser: false,
	},
};

export const notesDeletePackage: CommandPackageBody = {
	code: "export default async function() { return { deleted: true }; }\n",
	manifest: {
		action: "delete",
		description: "Delete a note",
		domain: "notes",
		id: "notes-delete",
		parameters: [],
		runtime: "node",
		requiresBrowser: false,
	},
};

/** Browser command declaring credential dependencies and mixed parameter types. */
export const browserLoginPackage: CommandPackageBody = {
	code: "export default async (page, params, cwd, ctx) => { return { ok: true }; }\n",
	manifest: {
		action: "login",
		description: "Browser login",
		domain: "demo",
		id: "demo-login",
		parameters: [
			{ name: "wait", description: "Wait", type: "boolean" },
			{ name: "mode", description: "Mode" },
		],
		runtime: "browser",
		requiresBrowser: true,
		secrets: { required: ["username", "password"], optional: ["totp"] },
	},
};

export const reservedSyncPackage: CommandPackageBody = {
	code: "export default async function() { return { ok: true }; }\n",
	manifest: {
		action: "sync",
		description: "Should not be created",
		domain: "command",
		id: "command-sync",
		parameters: [],
		runtime: "node",
		requiresBrowser: false,
	},
};

/**
 * Writes a command package (manifest + entry file) into a temporary directory.
 */
export async function writeCommandDir(
	homeDir: string,
	dirName: string,
	packageBody: CommandPackageBody,
): Promise<string> {
	const commandDirPath = join(homeDir, dirName);
	await mkdir(commandDirPath, { recursive: true });
	await writeFile(join(commandDirPath, "manifest.json"), JSON.stringify(packageBody.manifest, null, 2), "utf8");
	await writeFile(join(commandDirPath, "command.js"), packageBody.code, "utf8");
	return commandDirPath;
}

/**
 * Writes an installed user command directly into an isolated home and drops the
 * cached registry index so the next CLI invocation rescans.
 *
 * Use it when an installed command is setup rather than the behavior under
 * test; installation and validation rules stay covered by the `command create`
 * and `command import` tests.
 */
export async function writeInstalledUserCommand(homeDir: string, packageBody: CommandPackageBody): Promise<string> {
	return await installUserCommandPackage(homeDir, {
		manifest: packageBody.manifest,
		code: packageBody.code,
	});
}

/**
 * Registers a user command by writing its package and running `command create`.
 */
export async function registerUserCommand(
	homeDir: string,
	dirName: string,
	packageBody: CommandPackageBody,
): Promise<RegisteredUserCommand> {
	const commandDirPath = await writeCommandDir(homeDir, dirName, packageBody);
	const createResult = await runCli(
		[
			"command",
			"create",
			packageBody.manifest.domain,
			packageBody.manifest.action,
			"--from-dir",
			commandDirPath,
			"--format",
			"json",
		],
		homeDir,
	);

	return {
		createPayload: parseJsonOutput<CommandCreateResult>(createResult.stdout),
		createResult,
	};
}
