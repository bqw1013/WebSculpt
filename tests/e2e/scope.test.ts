import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { installUserCommandPackage } from "../helpers/command-packages.js";
import { createIsolatedHome, parseJsonOutput, removeTempDir, runCli } from "./helpers/cli";
import { notesDeletePackage, notesSavePackage } from "./helpers/commands";

describe("scope", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		await Promise.all(tempDirs.splice(0).map(async (dirPath) => await removeTempDir(dirPath)));
	});

	async function createProject(): Promise<{ homeDir: string; workDir: string }> {
		const homeDir = await createIsolatedHome();
		const workDir = await createIsolatedHome();
		tempDirs.push(homeDir, workDir);
		return { homeDir, workDir };
	}

	it("manages the scope file through init, add, show, remove, and destroy", async () => {
		const { homeDir, workDir } = await createProject();
		const scopePath = join(workDir, ".websculpt", "scope.json");

		expect((await runCli(["scope", "init"], homeDir, { cwd: workDir })).exitCode).toBe(0);
		expect(JSON.parse(await readFile(scopePath, "utf8"))).toEqual({ commands: [] });

		expect((await runCli(["scope", "add", "bilibili/get-hot"], homeDir, { cwd: workDir })).exitCode).toBe(0);
		expect((await runCli(["scope", "add", "bilibili/get-hot"], homeDir, { cwd: workDir })).exitCode).toBe(0);
		expect((await runCli(["scope", "add", "notes/missing"], homeDir, { cwd: workDir })).exitCode).toBe(0);

		const showResult = await runCli(["scope", "show", "--format", "json"], homeDir, { cwd: workDir });
		expect(showResult.exitCode).toBe(0);
		expect(parseJsonOutput(showResult.stdout)).toEqual({
			success: true,
			scopeCommands: [
				{ command: "bilibili/get-hot", valid: true },
				{ command: "notes/missing", valid: false },
			],
		});

		expect((await runCli(["scope", "remove", "bilibili"], homeDir, { cwd: workDir })).exitCode).toBe(0);
		expect(JSON.parse(await readFile(scopePath, "utf8"))).toEqual({ commands: ["notes/missing"] });

		expect((await runCli(["scope", "destroy"], homeDir, { cwd: workDir })).exitCode).toBe(0);
		await expect(readFile(scopePath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("reports structured errors for missing and duplicated scopes", async () => {
		const { homeDir, workDir } = await createProject();

		const missingDestroy = await runCli(["scope", "destroy", "--format", "json"], homeDir, { cwd: workDir });
		const missingAdd = await runCli(["scope", "add", "notes/save", "--format", "json"], homeDir, { cwd: workDir });
		await runCli(["scope", "init"], homeDir, { cwd: workDir });
		const duplicateInit = await runCli(["scope", "init", "--format", "json"], homeDir, { cwd: workDir });

		for (const result of [missingDestroy, missingAdd]) {
			expect(result.exitCode).toBe(1);
			expect(parseJsonOutput<{ error?: { code: string } }>(result.stdout).error?.code).toBe("NO_SCOPE_FOUND");
		}
		expect(duplicateInit.exitCode).toBe(1);
		expect(parseJsonOutput<{ error?: { code: string } }>(duplicateInit.stdout).error?.code).toBe(
			"SCOPE_ALREADY_EXISTS",
		);
	});

	it("snapshots every command in a domain when adding a domain", async () => {
		const { homeDir, workDir } = await createProject();
		await installUserCommandPackage(homeDir, notesSavePackage);
		await installUserCommandPackage(homeDir, notesDeletePackage);
		const scopePath = join(workDir, ".websculpt", "scope.json");
		await mkdir(join(workDir, ".websculpt"), { recursive: true });
		await writeFile(scopePath, JSON.stringify({ commands: [] }), "utf8");

		const result = await runCli(["scope", "add", "notes", "--format", "json"], homeDir, { cwd: workDir });

		expect(result.exitCode).toBe(0);
		expect(parseJsonOutput(result.stdout)).toEqual({ success: true, message: "Added 2 command(s) to scope." });
		const scope = JSON.parse(await readFile(scopePath, "utf8")) as { commands: string[] };
		expect(scope.commands.sort()).toEqual(["notes/delete", "notes/save"]);
	});
});
