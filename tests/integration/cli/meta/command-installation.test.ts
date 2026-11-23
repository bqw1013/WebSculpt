import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installCommand } from "../../../../src/cli/meta/lib/command-installation.js";

const MANIFEST = JSON.stringify({ id: "notes-save", domain: "notes", action: "save", runtime: "node" }, null, 2);
const NEW_CODE = 'export default async function() { return { version: "new" }; }\n';
const OLD_CODE = 'export default async function() { return { version: "old" }; }\n';

describe("installCommand", () => {
	let homeDir: string;
	let websculptDir: string;
	let commandsDir: string;

	beforeEach(async () => {
		homeDir = await mkdtemp(join(tmpdir(), "websculpt-install-"));
		websculptDir = join(homeDir, ".websculpt");
		commandsDir = join(websculptDir, "commands");
	});

	afterEach(async () => {
		await rm(homeDir, { recursive: true, force: true });
	});

	async function writeSourcePackage(): Promise<string> {
		const sourceDir = join(homeDir, "package", "notes", "save");
		await mkdir(join(sourceDir, "nested"), { recursive: true });
		await writeFile(join(sourceDir, "manifest.json"), MANIFEST, "utf8");
		await writeFile(join(sourceDir, "command.js"), NEW_CODE, "utf8");
		await writeFile(join(sourceDir, "README.md"), "# Notes save\n", "utf8");
		await writeFile(join(sourceDir, "nested", "ignored.txt"), "ignored", "utf8");
		return sourceDir;
	}

	it("installs a new command with complete file contents outside the discovery tree", async () => {
		const sourceDir = await writeSourcePackage();
		const targetDir = join(commandsDir, "notes", "save");

		await expect(installCommand(sourceDir, targetDir, { workRoot: websculptDir })).resolves.toBe("installed");

		await expect(readFile(join(targetDir, "manifest.json"), "utf8")).resolves.toBe(MANIFEST);
		await expect(readFile(join(targetDir, "command.js"), "utf8")).resolves.toBe(NEW_CODE);
		await expect(readFile(join(targetDir, "README.md"), "utf8")).resolves.toBe("# Notes save\n");
		await expect(access(join(targetDir, "nested"))).rejects.toThrow();

		await expect(readdir(join(commandsDir, "notes"))).resolves.toEqual(["save"]);
		const leftovers = (await readdir(websculptDir)).filter((name) => name.startsWith("import-"));
		expect(leftovers).toEqual([]);
	});

	it("overwrites an existing command and drops files from the previous version", async () => {
		const sourceDir = await writeSourcePackage();
		const targetDir = join(commandsDir, "notes", "save");
		await mkdir(targetDir, { recursive: true });
		await writeFile(join(targetDir, "manifest.json"), '{"stale":true}', "utf8");
		await writeFile(join(targetDir, "command.js"), OLD_CODE, "utf8");
		await writeFile(join(targetDir, "obsolete.txt"), "obsolete", "utf8");

		await expect(installCommand(sourceDir, targetDir, { force: true, workRoot: websculptDir })).resolves.toBe(
			"overwritten",
		);

		await expect(readFile(join(targetDir, "manifest.json"), "utf8")).resolves.toBe(MANIFEST);
		await expect(readFile(join(targetDir, "command.js"), "utf8")).resolves.toBe(NEW_CODE);
		await expect(access(join(targetDir, "obsolete.txt"))).rejects.toThrow();
		expect((await readdir(websculptDir)).filter((name) => name.startsWith("import-"))).toEqual([]);
	});

	it("skips an existing command without force and leaves its files unchanged", async () => {
		const sourceDir = await writeSourcePackage();
		const targetDir = join(commandsDir, "notes", "save");
		await mkdir(targetDir, { recursive: true });
		await writeFile(join(targetDir, "manifest.json"), '{"stale":true}', "utf8");
		await writeFile(join(targetDir, "command.js"), OLD_CODE, "utf8");

		await expect(installCommand(sourceDir, targetDir, { workRoot: websculptDir })).resolves.toBe("skipped");

		await expect(readFile(join(targetDir, "manifest.json"), "utf8")).resolves.toBe('{"stale":true}');
		await expect(readFile(join(targetDir, "command.js"), "utf8")).resolves.toBe(OLD_CODE);
		expect((await readdir(websculptDir)).filter((name) => name.startsWith("import-"))).toEqual([]);
	});
});
