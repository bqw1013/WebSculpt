import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { installUserCommandPackage } from "../helpers/command-packages";
import { createIsolatedHome, parseJsonOutput, removeTempDir, runCli, websculptPath } from "./helpers/cli";
import { browserLoginPackage, notesDeletePackage, notesSavePackage } from "./helpers/commands";

describe("command registry", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		await Promise.all(tempDirs.splice(0).map(async (dirPath) => await removeTempDir(dirPath)));
	});

	describe("command show", () => {
		it("returns contract card with readmeContent in json mode when --include-readme is used", async () => {
			const homeDir = await createIsolatedHome();
			tempDirs.push(homeDir);

			await installUserCommandPackage(homeDir, notesSavePackage);

			const commandDir = websculptPath(homeDir, "commands", "notes", "save");
			await writeFile(join(commandDir, "README.md"), "# Notes Save\nSave a note.", "utf8");

			const result = await runCli(
				["command", "show", "notes", "save", "--format", "json", "--include-readme"],
				homeDir,
			);
			const payload = parseJsonOutput<{ success: boolean; command: unknown; readmeContent?: string }>(result.stdout);
			expect(result.exitCode).toBe(0);
			expect(payload.success).toBe(true);
			expect(payload.readmeContent).toBe("# Notes Save\nSave a note.");
		});

		it("returns contract card without readmeContent when README is missing", async () => {
			const homeDir = await createIsolatedHome();
			tempDirs.push(homeDir);

			await installUserCommandPackage(homeDir, notesDeletePackage);

			const result = await runCli(
				["command", "show", "notes", "delete", "--format", "json", "--include-readme"],
				homeDir,
			);
			const payload = parseJsonOutput<{ success: boolean; command: unknown; readmeContent?: string }>(result.stdout);
			expect(result.exitCode).toBe(0);
			expect(payload.success).toBe(true);
			expect(payload.readmeContent).toBeUndefined();
		});

		it("appends README content in human mode when --include-readme is used", async () => {
			const homeDir = await createIsolatedHome();
			tempDirs.push(homeDir);

			await installUserCommandPackage(homeDir, notesSavePackage);

			const commandDir = websculptPath(homeDir, "commands", "notes", "save");
			await writeFile(join(commandDir, "README.md"), "# Human README\nUsage: --title <text>", "utf8");

			const result = await runCli(["command", "show", "notes", "save", "--include-readme"], homeDir);
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain("notes");
			expect(result.stdout).toContain("--- README ---");
			expect(result.stdout).toContain("# Human README");
			expect(result.stdout).toContain("Usage: --title <text>");
		});

		it("returns declared credential dependencies in json mode", async () => {
			const homeDir = await createIsolatedHome();
			tempDirs.push(homeDir);

			await installUserCommandPackage(homeDir, browserLoginPackage);

			const result = await runCli(["command", "show", "demo", "login", "--format", "json"], homeDir);
			const payload = parseJsonOutput<{
				success: boolean;
				command?: { secrets?: { required?: string[]; optional?: string[] } };
			}>(result.stdout);

			expect(result.exitCode).toBe(0);
			expect(payload.success).toBe(true);
			expect(payload.command?.secrets).toEqual({
				required: ["username", "password"],
				optional: ["totp"],
			});
		});

		it("renders declared credential groups in human mode", async () => {
			const homeDir = await createIsolatedHome();
			tempDirs.push(homeDir);

			await installUserCommandPackage(homeDir, browserLoginPackage);

			const result = await runCli(["command", "show", "demo", "login"], homeDir);

			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain("secrets:");
			expect(result.stdout).toContain("required: username, password");
			expect(result.stdout).toContain("optional: totp");
		});

		it("shows effective parameter types in human mode", async () => {
			const homeDir = await createIsolatedHome();
			tempDirs.push(homeDir);

			await installUserCommandPackage(homeDir, browserLoginPackage);

			const result = await runCli(["command", "show", "demo", "login"], homeDir);

			expect(result.exitCode).toBe(0);
			expect(result.stdout).toMatch(/wait\s+optional\s+boolean/);
			expect(result.stdout).toMatch(/mode\s+optional\s+string/);
		});
	});

	describe("domain help", () => {
		it("appends declared credential dependencies to the trailing help text", async () => {
			const homeDir = await createIsolatedHome();
			tempDirs.push(homeDir);

			await installUserCommandPackage(homeDir, browserLoginPackage);

			const result = await runCli(["demo", "login", "--help"], homeDir);

			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain("Secrets:");
			expect(result.stdout).toContain("required: username, password");
			expect(result.stdout).toContain("optional: totp");
		});
	});
});
