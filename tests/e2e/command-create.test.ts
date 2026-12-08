import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createIsolatedHome, parseJsonOutput, readJsonFile, removeTempDir, runCli, websculptPath } from "./helpers/cli";
import {
	type CommandCreateResult,
	type CommandPackageBody,
	notesSavePackage,
	type RegistryIndex,
	registerUserCommand,
	writeCommandDir,
} from "./helpers/commands";

const replacementPackage: CommandPackageBody = {
	code: 'export default async function() { return { version: "replacement" }; }\n',
	manifest: notesSavePackage.manifest,
};

describe("command create", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		await Promise.all(tempDirs.splice(0).map(async (dirPath) => await removeTempDir(dirPath)));
	});

	it("installs a command into the isolated home and rebuilds the registry index", async () => {
		const homeDir = await createIsolatedHome();
		tempDirs.push(homeDir);

		const { createPayload, createResult } = await registerUserCommand(homeDir, "note-save-package", notesSavePackage);

		expect(createResult.exitCode).toBe(0);
		expect(createPayload.success).toBe(true);
		expect(createPayload.command).toBe("notes/save");
		expect(createPayload.path).toBe(websculptPath(homeDir, "commands", "notes", "save"));

		const installedManifest = await readJsonFile<{ id: string; domain: string; action: string; runtime: string }>(
			websculptPath(homeDir, "commands", "notes", "save", "manifest.json"),
		);
		expect(installedManifest).toMatchObject({
			id: "notes-save",
			domain: "notes",
			action: "save",
			runtime: "node",
		});
		expect(await readFile(websculptPath(homeDir, "commands", "notes", "save", "command.js"), "utf8")).toBe(
			notesSavePackage.code,
		);

		const index = await readJsonFile<RegistryIndex>(websculptPath(homeDir, "registry-index.json"));
		expect(index.commands).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					source: "user",
					manifest: expect.objectContaining({ domain: "notes", action: "save" }),
				}),
			]),
		);
	});

	it("reports ALREADY_EXISTS without --force and overwrites the command with --force", async () => {
		const homeDir = await createIsolatedHome();
		tempDirs.push(homeDir);

		const firstDir = await writeCommandDir(homeDir, "note-save-package", notesSavePackage);
		const first = await runCli(
			["command", "create", "notes", "save", "--from-dir", firstDir, "--format", "json"],
			homeDir,
		);
		expect(first.exitCode).toBe(0);

		const secondDir = await writeCommandDir(homeDir, "note-save-package-v2", replacementPackage);
		const second = await runCli(
			["command", "create", "notes", "save", "--from-dir", secondDir, "--format", "json"],
			homeDir,
		);
		const secondPayload = parseJsonOutput<CommandCreateResult>(second.stdout);
		expect(second.exitCode).toBe(1);
		expect(secondPayload.success).toBe(false);
		expect(secondPayload.error?.code).toBe("ALREADY_EXISTS");

		const third = await runCli(
			["command", "create", "notes", "save", "--from-dir", secondDir, "--force", "--format", "json"],
			homeDir,
		);
		const thirdPayload = parseJsonOutput<CommandCreateResult>(third.stdout);
		expect(third.exitCode).toBe(0);
		expect(thirdPayload.success).toBe(true);
		expect(await readFile(websculptPath(homeDir, "commands", "notes", "save", "command.js"), "utf8")).toBe(
			replacementPackage.code,
		);
	});

	it("returns INVALID_PACKAGE for an unusable source directory", async () => {
		const homeDir = await createIsolatedHome();
		tempDirs.push(homeDir);
		const emptyDir = join(homeDir, "empty-dir");
		await mkdir(emptyDir, { recursive: true });

		const result = await runCli(
			["command", "create", "test", "missing", "--from-dir", emptyDir, "--format", "json"],
			homeDir,
		);
		const payload = parseJsonOutput<CommandCreateResult>(result.stdout);

		expect(result.exitCode).toBe(1);
		expect(payload.success).toBe(false);
		expect(payload.error?.code).toBe("INVALID_PACKAGE");
	});
});
