import { access, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ResolvedCommand } from "../../../../../src/cli/engine/contract.js";
import { exportCommandPackage } from "../../../../../src/cli/meta/command/export.js";
import type { CommandManifest } from "../../../../../src/types/index.js";
import {
	COMPLETE_CONTEXT,
	COMPLETE_README,
	commandManifest,
	NODE_COMMAND_CODE,
	readJsonFile,
	writeCommandFiles,
} from "./fixtures.js";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
	const dirPath = await mkdtemp(join(tmpdir(), "websculpt-command-export-"));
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

interface InstalledFixtureOptions {
	source?: "user" | "builtin";
	readme?: string;
	context?: string;
	evidence?: string;
}

/** Writes an installed command and returns the resolved entry the export receives from the registry. */
async function installFixtureCommand(
	commandsDir: string,
	domain: string,
	action: string,
	options: InstalledFixtureOptions = {},
): Promise<ResolvedCommand> {
	const manifest = commandManifest(domain, action);
	const dirPath = await writeCommandFiles(commandsDir, join(domain, action), {
		manifest,
		code: NODE_COMMAND_CODE,
		readme: options.readme,
		context: options.context,
		evidence: options.evidence,
	});
	return {
		manifest: manifest as unknown as CommandManifest,
		commandPath: join(dirPath, "command.js"),
		source: options.source ?? "user",
		runtime: "node",
	};
}

describe("exportCommandPackage with real command directories", () => {
	it("exports every supplied command with a sorted index and only present assets", async () => {
		const baseDir = await createTempDir();
		// Registry resolution supplies commands sorted by domain then action.
		const commands = [
			await installFixtureCommand(join(baseDir, "library"), "notes", "delete"),
			await installFixtureCommand(join(baseDir, "library"), "notes", "save", {
				readme: COMPLETE_README,
				context: COMPLETE_CONTEXT,
			}),
			await installFixtureCommand(join(baseDir, "library"), "tasks", "list", { source: "builtin" }),
		];
		const targetDir = join(baseDir, "export");

		const result = await exportCommandPackage([], { to: targetDir }, commands);

		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.exported).toEqual(["notes/delete", "notes/save", "tasks/list"]);
		expect(result.to).toBe(targetDir);
		expect(result.warnings).toBeUndefined();
		expect(await readJsonFile(join(targetDir, "index.json"))).toEqual({
			commands: ["notes/delete", "notes/save", "tasks/list"],
		});

		expect((await readdir(join(targetDir, "commands", "notes", "save"))).sort()).toEqual([
			"README.md",
			"command.js",
			"context.md",
			"manifest.json",
		]);
		expect((await readdir(join(targetDir, "commands", "tasks", "list"))).sort()).toEqual([
			"command.js",
			"manifest.json",
		]);
		expect(await readJsonFile(join(targetDir, "commands", "tasks", "list", "manifest.json"))).toEqual(
			commandManifest("tasks", "list"),
		);
	});

	it("resolves domain, exact, and mixed identifiers as a de-duplicated union", async () => {
		const baseDir = await createTempDir();
		const commandsDir = join(baseDir, "library");
		const commands = [
			await installFixtureCommand(commandsDir, "notes", "save"),
			await installFixtureCommand(commandsDir, "notes", "delete"),
			await installFixtureCommand(commandsDir, "tasks", "list"),
			await installFixtureCommand(commandsDir, "tasks", "complete"),
		];
		const cases: Array<{ identifiers: string[]; expected: string[] }> = [
			{ identifiers: ["notes"], expected: ["notes/delete", "notes/save"] },
			{ identifiers: ["notes/save"], expected: ["notes/save"] },
			{
				identifiers: ["notes/save", "tasks"],
				expected: ["notes/save", "tasks/complete", "tasks/list"],
			},
			{ identifiers: ["notes", "notes/save"], expected: ["notes/delete", "notes/save"] },
		];

		for (const [index, testCase] of cases.entries()) {
			const result = await exportCommandPackage(
				testCase.identifiers,
				{ to: join(baseDir, `export-${index}`) },
				commands,
			);

			expect(result.success).toBe(true);
			if (!result.success) continue;
			expect(result.exported).toEqual(testCase.expected);
		}
	});

	it("returns NO_COMMANDS_MATCHED for unknown identifiers without creating a target", async () => {
		const baseDir = await createTempDir();
		const command = await installFixtureCommand(join(baseDir, "library"), "notes", "save");
		const targetDir = join(baseDir, "export");

		const result = await exportCommandPackage(["nonexistent/action"], { to: targetDir }, [command]);

		expect(result.success).toBe(false);
		if (!result.success) {
			expect(result.error.code).toBe("NO_COMMANDS_MATCHED");
		}
		expect(await pathExists(targetDir)).toBe(false);
	});

	it("refuses a non-empty target without force and replaces its contents with force", async () => {
		const baseDir = await createTempDir();
		const command = await installFixtureCommand(join(baseDir, "library"), "notes", "save");
		const targetDir = join(baseDir, "export");
		await mkdir(targetDir, { recursive: true });
		const stalePath = join(targetDir, "stale.txt");
		await writeFile(stalePath, "stale", "utf8");

		const withoutForce = await exportCommandPackage([], { to: targetDir }, [command]);
		expect(withoutForce.success).toBe(false);
		if (!withoutForce.success) {
			expect(withoutForce.error.code).toBe("DIRECTORY_NOT_EMPTY");
		}
		await expect(access(stalePath)).resolves.toBeUndefined();

		const forced = await exportCommandPackage([], { to: targetDir, force: true }, [command]);
		expect(forced.success).toBe(true);
		expect(await pathExists(stalePath)).toBe(false);
		expect(await pathExists(join(targetDir, "commands", "notes", "save", "manifest.json"))).toBe(true);
	});

	it("warns and copies evidence when an exported command contains it", async () => {
		const baseDir = await createTempDir();
		const command = await installFixtureCommand(join(baseDir, "library"), "notes", "save", {
			evidence: "Verified against the live endpoint.",
		});

		const result = await exportCommandPackage([], { to: join(baseDir, "export") }, [command]);

		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.warnings).toEqual([
			{
				code: "EVIDENCE_INCLUDED",
				message:
					"One or more exported commands contain evidence.md. Review its contents before sharing the package.",
				level: "warning",
			},
		]);
		expect(await pathExists(join(baseDir, "export", "commands", "notes", "save", "evidence.md"))).toBe(true);
	});
});
