import { access, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createIsolatedHome, parseJsonOutput, readJsonFile, removeTempDir, runCli } from "./helpers/cli";
import { notesDeletePackage, notesSavePackage, writeInstalledUserCommand } from "./helpers/commands";

interface CommandExportResult {
	success: boolean;
	exported?: string[];
	to?: string;
	warnings?: Array<{ code: string; level: string; message: string }>;
	error?: { code: string; message: string };
}

describe("command export", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		await Promise.all(tempDirs.splice(0).map(async (dirPath) => await removeTempDir(dirPath)));
	});

	it("exports the resolved command library into a package", async () => {
		const homeDir = await createIsolatedHome();
		tempDirs.push(homeDir);
		await writeInstalledUserCommand(homeDir, notesSavePackage);
		await writeInstalledUserCommand(homeDir, notesDeletePackage);
		const exportDir = join(homeDir, "export-out");

		const result = await runCli(["command", "export", "--to", exportDir, "--format", "json"], homeDir);
		const payload = parseJsonOutput<CommandExportResult>(result.stdout);

		expect(result.exitCode).toBe(0);
		expect(payload.success).toBe(true);
		expect(payload.exported).toEqual(expect.arrayContaining(["notes/save", "notes/delete"]));
		const index = await readJsonFile<{ commands: string[] }>(join(exportDir, "index.json"));
		expect(index.commands).toEqual(expect.arrayContaining(["notes/save", "notes/delete"]));
		await readJsonFile(join(exportDir, "commands", "notes", "save", "manifest.json"));
		await readJsonFile(join(exportDir, "commands", "notes", "delete", "manifest.json"));
	});

	it("exports a domain identifier and refuses a non-empty target without --force", async () => {
		const homeDir = await createIsolatedHome();
		tempDirs.push(homeDir);
		await writeInstalledUserCommand(homeDir, notesSavePackage);
		await writeInstalledUserCommand(homeDir, notesDeletePackage);
		const exportDir = join(homeDir, "export-out");
		await mkdir(exportDir, { recursive: true });
		const stalePath = join(exportDir, "existing-file.txt");
		await writeFile(stalePath, "content", "utf8");

		const withoutForce = await runCli(["command", "export", "notes", "--to", exportDir, "--format", "json"], homeDir);
		const withoutForcePayload = parseJsonOutput<CommandExportResult>(withoutForce.stdout);
		expect(withoutForce.exitCode).toBe(1);
		expect(withoutForcePayload.success).toBe(false);
		expect(withoutForcePayload.error?.code).toBe("DIRECTORY_NOT_EMPTY");

		const forced = await runCli(
			["command", "export", "notes", "--to", exportDir, "--force", "--format", "json"],
			homeDir,
		);
		const forcedPayload = parseJsonOutput<CommandExportResult>(forced.stdout);
		expect(forced.exitCode).toBe(0);
		expect(forcedPayload.success).toBe(true);
		expect(forcedPayload.exported).toEqual(["notes/delete", "notes/save"]);
		await expect(access(stalePath)).rejects.toThrow();
	});

	it("returns NO_COMMANDS_MATCHED when no commands match the identifiers", async () => {
		const homeDir = await createIsolatedHome();
		tempDirs.push(homeDir);
		await writeInstalledUserCommand(homeDir, notesSavePackage);
		const exportDir = join(homeDir, "export-out");

		const result = await runCli(
			["command", "export", "nonexistent/action", "--to", exportDir, "--format", "json"],
			homeDir,
		);
		const payload = parseJsonOutput<CommandExportResult>(result.stdout);

		expect(result.exitCode).toBe(1);
		expect(payload.success).toBe(false);
		expect(payload.error?.code).toBe("NO_COMMANDS_MATCHED");
	});

	it("warns when a command contains evidence.md", async () => {
		const homeDir = await createIsolatedHome();
		tempDirs.push(homeDir);
		const commandDir = await writeInstalledUserCommand(homeDir, notesSavePackage);
		await writeFile(join(commandDir, "evidence.md"), "Evidence content for testing", "utf8");
		const exportDir = join(homeDir, "export-out");

		const result = await runCli(["command", "export", "--to", exportDir, "--format", "json"], homeDir);
		const payload = parseJsonOutput<CommandExportResult>(result.stdout);

		expect(result.exitCode).toBe(0);
		expect(payload.success).toBe(true);
		expect(payload.warnings).toEqual(
			expect.arrayContaining([expect.objectContaining({ code: "EVIDENCE_INCLUDED", level: "warning" })]),
		);
	});
});
