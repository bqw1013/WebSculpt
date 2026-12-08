import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createIsolatedHome, parseJsonOutput, readJsonFile, removeTempDir, runCli, websculptPath } from "./helpers/cli";
import {
	browserLoginPackage,
	type CommandPackageBody,
	notesSavePackage,
	type RegistryIndex,
	writeInstalledUserCommand,
} from "./helpers/commands";

interface CommandImportResult {
	success: boolean;
	results?: Array<{ command: string; status: string }>;
	error?: { code: string; message: string };
	warnings?: Array<{ code: string; message: string; level: string }>;
}

const replacementPackage: CommandPackageBody = {
	code: 'export default async function() { return { version: "replacement" }; }\n',
	manifest: notesSavePackage.manifest,
};

async function pathExists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

/** Writes an export package directly; package structure is not what these import cases verify. */
async function writeExportPackage(
	packageDir: string,
	packageBodies: CommandPackageBody[],
	indexCommands?: string[],
): Promise<void> {
	for (const packageBody of packageBodies) {
		const { domain, action } = packageBody.manifest;
		const commandDir = join(packageDir, "commands", domain, action);
		await mkdir(commandDir, { recursive: true });
		await writeFile(join(commandDir, "manifest.json"), JSON.stringify(packageBody.manifest, null, 2), "utf8");
		await writeFile(join(commandDir, "command.js"), packageBody.code, "utf8");
	}
	if (indexCommands !== undefined) {
		await writeFile(join(packageDir, "index.json"), JSON.stringify({ commands: indexCommands }, null, 2), "utf8");
	}
}

async function importPackage(homeDir: string, packageDir: string, extraArgs: string[] = []) {
	const result = await runCli(["command", "import", "--from", packageDir, ...extraArgs, "--format", "json"], homeDir);
	return { payload: parseJsonOutput<CommandImportResult>(result.stdout), result };
}

describe("command import", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		await Promise.all(tempDirs.splice(0).map(async (dirPath) => await removeTempDir(dirPath)));
	});

	it("imports an exported package into a fresh home", async () => {
		const sourceHome = await createIsolatedHome();
		tempDirs.push(sourceHome);
		await writeInstalledUserCommand(sourceHome, notesSavePackage);
		const exportDir = join(sourceHome, "export-pkg");
		const exportResult = await runCli(
			["command", "export", "notes", "--to", exportDir, "--format", "json"],
			sourceHome,
		);
		expect(exportResult.exitCode).toBe(0);

		const targetHome = await createIsolatedHome();
		tempDirs.push(targetHome);
		const { payload, result } = await importPackage(targetHome, exportDir);

		expect(result.exitCode).toBe(0);
		expect(payload.success).toBe(true);
		expect(payload.results).toEqual([{ command: "notes/save", status: "installed" }]);
		expect(
			await readJsonFile<{ id: string; domain: string; action: string }>(
				websculptPath(targetHome, "commands", "notes", "save", "manifest.json"),
			),
		).toMatchObject({ id: "notes-save", domain: "notes", action: "save" });
		const installedCode = await readFile(
			websculptPath(targetHome, "commands", "notes", "save", "command.js"),
			"utf8",
		);
		expect(installedCode).toBe(notesSavePackage.code);

		const index = await readJsonFile<RegistryIndex>(websculptPath(targetHome, "registry-index.json"));
		expect(index.commands).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					source: "user",
					manifest: expect.objectContaining({ domain: "notes", action: "save" }),
				}),
			]),
		);
	});

	it("skips existing commands by default and overwrites them with --force", async () => {
		const homeDir = await createIsolatedHome();
		tempDirs.push(homeDir);
		await writeInstalledUserCommand(homeDir, notesSavePackage);
		const packageDir = join(homeDir, "package");
		await writeExportPackage(packageDir, [replacementPackage]);

		const skipped = await importPackage(homeDir, packageDir);
		expect(skipped.result.exitCode).toBe(0);
		expect(skipped.payload.results).toEqual([{ command: "notes/save", status: "skipped" }]);
		expect(await readFile(websculptPath(homeDir, "commands", "notes", "save", "command.js"), "utf8")).toBe(
			notesSavePackage.code,
		);

		const overwritten = await importPackage(homeDir, packageDir, ["--force"]);
		expect(overwritten.result.exitCode).toBe(0);
		expect(overwritten.payload.results).toEqual([{ command: "notes/save", status: "overwritten" }]);
		expect(await readFile(websculptPath(homeDir, "commands", "notes", "save", "command.js"), "utf8")).toBe(
			replacementPackage.code,
		);
	});

	it("reports a planned overwrite without writing with --dry-run", async () => {
		const homeDir = await createIsolatedHome();
		tempDirs.push(homeDir);
		await writeInstalledUserCommand(homeDir, notesSavePackage);
		const packageDir = join(homeDir, "package");
		await writeExportPackage(packageDir, [replacementPackage]);

		const preview = await importPackage(homeDir, packageDir, ["--force", "--dry-run"]);

		expect(preview.result.exitCode).toBe(0);
		expect(preview.payload.success).toBe(true);
		expect(preview.payload.results).toEqual([{ command: "notes/save", status: "overwritten" }]);
		expect(await readFile(websculptPath(homeDir, "commands", "notes", "save", "command.js"), "utf8")).toBe(
			notesSavePackage.code,
		);
	});

	it("returns INDEX_MISMATCH when index.json does not match the on-disk commands", async () => {
		const homeDir = await createIsolatedHome();
		tempDirs.push(homeDir);
		const packageDir = join(homeDir, "package");
		await writeExportPackage(packageDir, [notesSavePackage], ["notes/save", "nonexistent/fake"]);

		const { payload, result } = await importPackage(homeDir, packageDir);

		expect(result.exitCode).toBe(1);
		expect(payload.success).toBe(false);
		expect(payload.error?.code).toBe("INDEX_MISMATCH");
		expect(await pathExists(websculptPath(homeDir, "commands", "notes", "save"))).toBe(false);
	});

	it("recommends secret check after importing a command with declared credentials", async () => {
		const packageHome = await createIsolatedHome();
		tempDirs.push(packageHome);
		const packageDir = join(packageHome, "secret-pkg");
		await writeExportPackage(packageDir, [browserLoginPackage], ["demo/login"]);

		const jsonHome = await createIsolatedHome();
		tempDirs.push(jsonHome);
		const jsonImport = await importPackage(jsonHome, packageDir);
		expect(jsonImport.result.exitCode).toBe(0);
		expect(jsonImport.payload.warnings).toEqual([
			expect.objectContaining({
				code: "SECRETS_CHECK_RECOMMENDED",
				message: expect.stringContaining("websculpt secret check"),
			}),
		]);

		const humanHome = await createIsolatedHome();
		tempDirs.push(humanHome);
		const humanResult = await runCli(["command", "import", "--from", packageDir], humanHome);
		expect(humanResult.exitCode).toBe(0);
		expect(humanResult.stdout).toContain("SECRETS_CHECK_RECOMMENDED");
		expect(humanResult.stdout).toContain("websculpt secret check");
	});
});
