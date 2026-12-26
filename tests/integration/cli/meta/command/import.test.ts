import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverCommandsFromDir, importCommandPackage } from "../../../../../src/cli/meta/command/import-service.js";
import type { ImportEntry } from "../../../../../src/cli/meta/command/render.js";
import {
	COMPLETE_CONTEXT,
	COMPLETE_README,
	commandManifest,
	NODE_COMMAND_CODE,
	readJsonFile,
	writeCommandFiles,
} from "./fixtures.js";

const RESERVED_DOMAINS = ["command", "config", "skill", "daemon", "capture", "scope", "explore", "secret"];
const REPLACEMENT_CODE = 'export default async function() { return { version: "replacement" }; }\n';

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
	const dirPath = await mkdtemp(join(tmpdir(), "websculpt-command-import-"));
	tempDirs.push(dirPath);
	return dirPath;
}

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(async (dirPath) => await rm(dirPath, { recursive: true, force: true })));
});

async function pathExists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

interface Library {
	commandsDir: string;
	workRoot: string;
}

async function createLibrary(baseDir: string): Promise<Library> {
	const workRoot = join(baseDir, "library");
	return { commandsDir: join(workRoot, "commands"), workRoot };
}

async function listWorkDirs(workRoot: string): Promise<string[]> {
	try {
		return (await readdir(workRoot)).filter((name) => name.startsWith("import-"));
	} catch {
		return [];
	}
}

async function writeIndex(packageDir: string, commands: string[]): Promise<void> {
	await writeFile(join(packageDir, "index.json"), JSON.stringify({ commands }, null, 2), "utf8");
}

interface ImportFailureResult {
	success: false;
	error: { code: string; message: string; details?: Array<{ code: string; level: string }> };
	results?: ImportEntry[];
}

describe("importCommandPackage with a real package and command library", () => {
	it("installs every command with complete files and no staging leftovers", async () => {
		const baseDir = await createTempDir();
		const library = await createLibrary(baseDir);
		const packageDir = join(baseDir, "package");
		await writeCommandFiles(join(packageDir, "commands"), join("notes", "save"), {
			manifest: commandManifest("notes", "save"),
			code: NODE_COMMAND_CODE,
			readme: COMPLETE_README,
			context: COMPLETE_CONTEXT,
		});
		await writeCommandFiles(join(packageDir, "commands"), join("notes", "delete"), {
			manifest: commandManifest("notes", "delete"),
			code: NODE_COMMAND_CODE,
		});
		await writeIndex(packageDir, ["notes/save", "notes/delete"]);

		const outcome = await importCommandPackage({ from: packageDir, ...library });

		expect(outcome.rebuildIndex).toBe(true);
		expect(outcome.result.success).toBe(true);
		if (!outcome.result.success) return;
		expect(outcome.result.results).toEqual([
			{ command: "notes/delete", status: "installed" },
			{ command: "notes/save", status: "installed" },
		]);
		const installedDir = join(library.commandsDir, "notes", "save");
		expect(await readJsonFile(join(installedDir, "manifest.json"))).toEqual(commandManifest("notes", "save"));
		expect(await readFile(join(installedDir, "command.js"), "utf8")).toBe(NODE_COMMAND_CODE);
		expect(await readFile(join(installedDir, "README.md"), "utf8")).toBe(COMPLETE_README);
		expect(await readFile(join(installedDir, "context.md"), "utf8")).toBe(COMPLETE_CONTEXT);
		expect(await listWorkDirs(library.workRoot)).toEqual([]);
	});

	it("skips an existing command, then overwrites it with force", async () => {
		const baseDir = await createTempDir();
		const library = await createLibrary(baseDir);
		const oldCode = 'export default async function() { return { version: "old" }; }\n';
		await writeCommandFiles(library.commandsDir, join("notes", "save"), {
			manifest: commandManifest("notes", "save"),
			code: oldCode,
		});
		const packageDir = join(baseDir, "package");
		await writeCommandFiles(join(packageDir, "commands"), join("notes", "save"), {
			manifest: commandManifest("notes", "save"),
			code: REPLACEMENT_CODE,
		});

		const skipped = await importCommandPackage({ from: packageDir, ...library });
		expect(skipped.result.success).toBe(true);
		if (!skipped.result.success) return;
		expect(skipped.result.results).toEqual([{ command: "notes/save", status: "skipped" }]);
		expect(await readFile(join(library.commandsDir, "notes", "save", "command.js"), "utf8")).toBe(oldCode);

		const overwritten = await importCommandPackage({ from: packageDir, force: true, ...library });
		expect(overwritten.rebuildIndex).toBe(true);
		expect(overwritten.result.success).toBe(true);
		if (!overwritten.result.success) return;
		expect(overwritten.result.results).toEqual([{ command: "notes/save", status: "overwritten" }]);
		expect(await readFile(join(library.commandsDir, "notes", "save", "command.js"), "utf8")).toBe(REPLACEMENT_CODE);
		expect(await listWorkDirs(library.workRoot)).toEqual([]);
	});

	it("plans dry-run outcomes without writing or staging", async () => {
		const baseDir = await createTempDir();
		const library = await createLibrary(baseDir);
		const oldCode = 'export default async function() { return { version: "old" }; }\n';
		await writeCommandFiles(library.commandsDir, join("notes", "save"), {
			manifest: commandManifest("notes", "save"),
			code: oldCode,
		});
		const packageDir = join(baseDir, "package");
		await writeCommandFiles(join(packageDir, "commands"), join("notes", "save"), {
			manifest: commandManifest("notes", "save"),
			code: REPLACEMENT_CODE,
		});
		await writeCommandFiles(join(packageDir, "commands"), join("notes", "delete"), {
			manifest: commandManifest("notes", "delete"),
			code: NODE_COMMAND_CODE,
		});

		const outcome = await importCommandPackage({ from: packageDir, force: true, dryRun: true, ...library });

		expect(outcome.rebuildIndex).toBe(false);
		expect(outcome.result.success).toBe(true);
		if (!outcome.result.success) return;
		expect(outcome.result.results).toEqual([
			{ command: "notes/delete", status: "installed" },
			{ command: "notes/save", status: "overwritten" },
		]);
		expect(await readFile(join(library.commandsDir, "notes", "save", "command.js"), "utf8")).toBe(oldCode);
		expect(await pathExists(join(library.commandsDir, "notes", "delete"))).toBe(false);
		expect(await listWorkDirs(library.workRoot)).toEqual([]);
	});

	it("rejects a package without a commands directory", async () => {
		const baseDir = await createTempDir();
		const library = await createLibrary(baseDir);

		const outcome = await importCommandPackage({ from: baseDir, ...library });

		expect(outcome.rebuildIndex).toBe(false);
		expect(outcome.result.success).toBe(false);
		if (!outcome.result.success) {
			expect(outcome.result.error.code).toBe("MISSING_COMMANDS_DIR");
		}
		expect(await pathExists(library.workRoot)).toBe(false);
	});

	it("rejects an index whose command list disagrees with the package in either direction", async () => {
		const packageDir = join(await createTempDir(), "package");
		await writeCommandFiles(join(packageDir, "commands"), join("notes", "save"), {
			manifest: commandManifest("notes", "save"),
			code: NODE_COMMAND_CODE,
		});

		for (const commands of [["notes/save", "ghost/command"], []]) {
			const baseDir = await createTempDir();
			const library = await createLibrary(baseDir);
			await writeIndex(packageDir, commands);

			const outcome = await importCommandPackage({ from: packageDir, ...library });

			expect(outcome.result.success).toBe(false);
			if (!outcome.result.success) {
				expect(outcome.result.error.code).toBe("INDEX_MISMATCH");
			}
			expect(await pathExists(library.workRoot)).toBe(false);
		}
	});

	it("discovers commands by scanning the package when index.json is absent", async () => {
		const baseDir = await createTempDir();
		const library = await createLibrary(baseDir);
		const packageDir = join(baseDir, "package");
		await writeCommandFiles(join(packageDir, "commands"), join("notes", "save"), {
			manifest: commandManifest("notes", "save"),
			code: NODE_COMMAND_CODE,
		});

		const outcome = await importCommandPackage({ from: packageDir, ...library });

		expect(outcome.result.success).toBe(true);
		if (!outcome.result.success) return;
		expect(outcome.result.results).toEqual([{ command: "notes/save", status: "installed" }]);
		expect(await pathExists(join(library.commandsDir, "notes", "save", "command.js"))).toBe(true);
	});

	it("aborts before writing any command when one package command fails validation", async () => {
		const baseDir = await createTempDir();
		const library = await createLibrary(baseDir);
		const packageDir = join(baseDir, "package");
		await writeCommandFiles(join(packageDir, "commands"), join("good", "command"), {
			manifest: commandManifest("good", "command"),
			code: NODE_COMMAND_CODE,
		});
		await writeCommandFiles(join(packageDir, "commands"), join("bad", "action"), {
			manifest: commandManifest("bad", "action"),
			code: "this is not valid javascript {",
		});

		const outcome = await importCommandPackage({ from: packageDir, ...library });

		expect(outcome.rebuildIndex).toBe(false);
		expect(outcome.result.success).toBe(false);
		const failure = outcome.result as ImportFailureResult;
		expect(failure.error.code).toBe("VALIDATION_ERROR");
		expect(failure.error.details?.map((detail) => detail.code)).toContain("INVALID_JS_SYNTAX");
		expect(await pathExists(library.workRoot)).toBe(false);
	});

	it("stops at the first write failure and marks the remaining commands not attempted", async () => {
		const baseDir = await createTempDir();
		const library = await createLibrary(baseDir);
		const packageDir = join(baseDir, "package");
		for (const [domain, action] of [
			["a", "x"],
			["b", "y"],
			["c", "z"],
		]) {
			await writeCommandFiles(join(packageDir, "commands"), join(domain, action), {
				manifest: commandManifest(domain, action),
				code: NODE_COMMAND_CODE,
			});
		}
		// A file where the second command's domain directory must be makes that install fail.
		await mkdir(library.commandsDir, { recursive: true });
		await writeFile(join(library.commandsDir, "b"), "not a directory", "utf8");

		const outcome = await importCommandPackage({ from: packageDir, ...library });

		expect(outcome.rebuildIndex).toBe(true);
		expect(outcome.result.success).toBe(false);
		const failure = outcome.result as ImportFailureResult;
		expect(failure.error.code).toBe("IMPORT_ERROR");
		expect(failure.results?.map((entry) => [entry.command, entry.status])).toEqual([
			["a/x", "installed"],
			["b/y", "failed"],
			["c/z", "not_attempted"],
		]);
		const failed = failure.results?.[1];
		expect(failed).toMatchObject({ error: { code: "INSTALL_ERROR" } });
		expect(await readFile(join(library.commandsDir, "a", "x", "command.js"), "utf8")).toBe(NODE_COMMAND_CODE);
		expect(await pathExists(join(library.commandsDir, "c", "z"))).toBe(false);
		expect(await listWorkDirs(library.workRoot)).toEqual([]);
	});

	it("recommends secret check only when a credential-declaring command is installed", async () => {
		const baseDir = await createTempDir();
		const library = await createLibrary(baseDir);
		const packageDir = join(baseDir, "package");
		await writeCommandFiles(join(packageDir, "commands"), join("demo", "login"), {
			manifest: commandManifest("demo", "login", {
				runtime: "browser",
				requiresBrowser: true,
				secrets: { required: ["username", "password"], optional: ["totp"] },
			}),
			code: "export default async (page, params, cwd, ctx) => { return { ok: true }; }\n",
			readme: COMPLETE_README,
			context: COMPLETE_CONTEXT,
		});

		const installed = await importCommandPackage({ from: packageDir, ...library });
		expect(installed.result.success).toBe(true);
		if (!installed.result.success) return;
		expect(installed.result.warnings).toEqual([
			{
				code: "SECRETS_CHECK_RECOMMENDED",
				message:
					'Imported commands declare credential dependencies. Run "websculpt secret check" to verify the vault configuration and credentials.',
				level: "warning",
			},
		]);

		const skipped = await importCommandPackage({ from: packageDir, ...library });
		expect(skipped.result.success).toBe(true);
		if (!skipped.result.success) return;
		expect(skipped.result.results).toEqual([{ command: "demo/login", status: "skipped" }]);
		expect(skipped.result.warnings).toBeUndefined();
	});

	it("rejects every reserved domain with a validation error and writes nothing", async () => {
		const baseDir = await createTempDir();

		for (const domain of RESERVED_DOMAINS) {
			const packageDir = join(baseDir, `package-${domain}`);
			await writeCommandFiles(join(packageDir, "commands"), join(domain, "action"), {
				manifest: commandManifest(domain, "action"),
				code: NODE_COMMAND_CODE,
			});
			const library = await createLibrary(join(baseDir, `target-${domain}`));

			const outcome = await importCommandPackage({ from: packageDir, ...library });

			expect(outcome.result.success).toBe(false);
			const failure = outcome.result as ImportFailureResult;
			expect(failure.error.code).toBe("VALIDATION_ERROR");
			expect(failure.error.details?.map((detail) => detail.code)).toContain("RESERVED_DOMAIN");
			expect(await pathExists(library.workRoot)).toBe(false);
		}
	});
});

describe("discoverCommandsFromDir", () => {
	it("returns sorted identifiers for directories that contain a manifest", async () => {
		const baseDir = await createTempDir();
		const commandsDir = join(baseDir, "commands");
		await writeCommandFiles(commandsDir, join("b", "y"), {
			manifest: commandManifest("b", "y"),
			code: NODE_COMMAND_CODE,
		});
		await writeCommandFiles(commandsDir, join("a", "z"), {
			manifest: commandManifest("a", "z"),
			code: NODE_COMMAND_CODE,
		});
		await mkdir(join(commandsDir, "a", "no-manifest"), { recursive: true });
		await writeFile(join(commandsDir, "stray.txt"), "stray", "utf8");

		await expect(discoverCommandsFromDir(commandsDir)).resolves.toEqual(["a/z", "b/y"]);
	});
});
