import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	type CommandSourceInstallation,
	installCommandFromSource,
} from "../../../../../src/cli/meta/command/create.js";
import {
	COMPLETE_CONTEXT,
	COMPLETE_README,
	commandManifest,
	NODE_COMMAND_CODE,
	readJsonFile,
	writeCommandFiles,
} from "./fixtures.js";

const RESERVED_DOMAINS = ["command", "config", "skill", "daemon", "capture", "scope", "explore", "secret"];

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
	const dirPath = await mkdtemp(join(tmpdir(), "websculpt-command-create-"));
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

describe("installCommandFromSource with a real command library", () => {
	it("installs a valid package with its files and declared metadata", async () => {
		const baseDir = await createTempDir();
		const commandsDir = join(baseDir, "library", "commands");
		const manifest = commandManifest("notes", "save", {
			parameters: [{ name: "title", description: "Note title" }],
			authRequired: "not-required",
		});
		const sourceDir = await writeCommandFiles(baseDir, "source", {
			manifest,
			code: NODE_COMMAND_CODE,
			readme: COMPLETE_README,
			context: COMPLETE_CONTEXT,
		});

		const installation = await installCommandFromSource("notes", "save", sourceDir, { commandsDir });

		expect(installation.overwrite).toBe(false);
		expect(installation.result.success).toBe(true);
		if (!installation.result.success) return;
		expect(installation.result.command).toBe("notes/save");
		expect(installation.result.path).toBe(join(commandsDir, "notes", "save"));
		expect(installation.result.warnings).toBeUndefined();

		const installedDir = join(commandsDir, "notes", "save");
		expect(await readJsonFile(join(installedDir, "manifest.json"))).toEqual(manifest);
		expect(await readFile(join(installedDir, "command.js"), "utf8")).toBe(NODE_COMMAND_CODE);
		expect(await readFile(join(installedDir, "README.md"), "utf8")).toBe(COMPLETE_README);
		expect(await readFile(join(installedDir, "context.md"), "utf8")).toBe(COMPLETE_CONTEXT);
	});

	it("injects identity fields and the default runtime into an incomplete manifest", async () => {
		const baseDir = await createTempDir();
		const commandsDir = join(baseDir, "library", "commands");
		const sourceDir = await writeCommandFiles(baseDir, "minimal", {
			manifest: { description: "Minimal command", parameters: [], requiresBrowser: false },
			code: NODE_COMMAND_CODE,
		});

		const installation = await installCommandFromSource("minimal", "cmd", sourceDir, { commandsDir });

		expect(installation.result.success).toBe(true);
		expect(await readJsonFile(join(commandsDir, "minimal", "cmd", "manifest.json"))).toEqual({
			description: "Minimal command",
			parameters: [],
			requiresBrowser: false,
			id: "minimal-cmd",
			domain: "minimal",
			action: "cmd",
			runtime: "node",
		});
	});

	it("rejects every reserved domain before loading the source", async () => {
		const baseDir = await createTempDir();
		const commandsDir = join(baseDir, "library", "commands");
		const missingSource = join(baseDir, "missing-source");

		for (const domain of RESERVED_DOMAINS) {
			const installation = await installCommandFromSource(domain, "action", missingSource, { commandsDir });

			expect(installation.result.success).toBe(false);
			expect(installation.overwrite).toBe(false);
			if (!installation.result.success) {
				expect(installation.result.error.code).toBe("RESERVED_DOMAIN");
			}
			expect(await pathExists(join(commandsDir, domain, "action"))).toBe(false);
		}
	});

	it("returns INVALID_PACKAGE for unreadable, malformed, or incomplete sources", async () => {
		const baseDir = await createTempDir();
		const commandsDir = join(baseDir, "library", "commands");

		const emptyDir = await writeCommandFiles(baseDir, "empty", { manifest: {}, code: "" });
		await rm(join(emptyDir, "manifest.json"));
		const malformedDir = await writeCommandFiles(baseDir, "malformed", {
			manifest: {},
			code: NODE_COMMAND_CODE,
		});
		await writeFile(join(malformedDir, "manifest.json"), "{ not json", "utf8");
		const noEntryDir = await writeCommandFiles(baseDir, "no-entry", {
			manifest: commandManifest("test", "noentry"),
			code: NODE_COMMAND_CODE,
		});
		await rm(join(noEntryDir, "command.js"));

		for (const [action, sourceDir] of [
			["missing", emptyDir],
			["badjson", malformedDir],
			["noentry", noEntryDir],
		] as const) {
			const installation = await installCommandFromSource("test", action, sourceDir, { commandsDir });

			expect(installation.result.success).toBe(false);
			if (!installation.result.success) {
				expect(installation.result.error.code).toBe("INVALID_PACKAGE");
			}
		}
		expect(await pathExists(commandsDir)).toBe(false);
	});

	it("rejects a package that fails layered validation without writing it", async () => {
		const baseDir = await createTempDir();
		const commandsDir = join(baseDir, "library", "commands");
		const sourceDir = await writeCommandFiles(baseDir, "invalid", {
			manifest: commandManifest("test", "invalid", { description: "" }),
			code: NODE_COMMAND_CODE,
		});

		const installation = await installCommandFromSource("test", "invalid", sourceDir, { commandsDir });

		expect(installation.result.success).toBe(false);
		if (!installation.result.success) {
			expect(installation.result.error.code).toBe("VALIDATION_ERROR");
			expect(installation.result.error).toMatchObject({
				details: [expect.objectContaining({ code: "MISSING_DESCRIPTION", level: "error" })],
			});
		}
		expect(await pathExists(join(commandsDir, "test", "invalid"))).toBe(false);
	});

	it("succeeds with completeness warnings when assets are missing", async () => {
		const baseDir = await createTempDir();
		const commandsDir = join(baseDir, "library", "commands");
		const sourceDir = await writeCommandFiles(baseDir, "no-assets", {
			manifest: commandManifest("test", "bare"),
			code: NODE_COMMAND_CODE,
		});

		const installation = await installCommandFromSource("test", "bare", sourceDir, { commandsDir });

		expect(installation.result.success).toBe(true);
		if (!installation.result.success) return;
		expect(installation.result.warnings?.map((warning) => warning.code)).toEqual([
			"MISSING_README",
			"MISSING_CONTEXT",
		]);
		expect(await pathExists(join(commandsDir, "test", "bare", "command.js"))).toBe(true);
	});

	it("refuses an existing command without force and leaves it untouched", async () => {
		const baseDir = await createTempDir();
		const commandsDir = join(baseDir, "library", "commands");
		const oldCode = 'export default async function() { return { version: "old" }; }\n';
		await writeCommandFiles(commandsDir, join("notes", "save"), {
			manifest: commandManifest("notes", "save"),
			code: oldCode,
		});
		const sourceDir = await writeCommandFiles(baseDir, "source", {
			manifest: commandManifest("notes", "save"),
			code: NODE_COMMAND_CODE,
		});

		const installation = await installCommandFromSource("notes", "save", sourceDir, { commandsDir });

		expect(installation.overwrite).toBe(false);
		expect(installation.result.success).toBe(false);
		if (!installation.result.success) {
			expect(installation.result.error.code).toBe("ALREADY_EXISTS");
		}
		expect(await readFile(join(commandsDir, "notes", "save", "command.js"), "utf8")).toBe(oldCode);
	});

	it("replaces an existing command with force and drops stale files", async () => {
		const baseDir = await createTempDir();
		const commandsDir = join(baseDir, "library", "commands");
		await writeCommandFiles(commandsDir, join("notes", "save"), {
			manifest: commandManifest("notes", "save"),
			code: 'export default async function() { return { version: "old" }; }\n',
		});
		const stalePath = join(commandsDir, "notes", "save", "obsolete.txt");
		await writeFile(stalePath, "obsolete", "utf8");
		const sourceDir = await writeCommandFiles(baseDir, "source", {
			manifest: commandManifest("notes", "save"),
			code: NODE_COMMAND_CODE,
		});

		const installation: CommandSourceInstallation = await installCommandFromSource("notes", "save", sourceDir, {
			commandsDir,
			force: true,
		});

		expect(installation.overwrite).toBe(true);
		expect(installation.result.success).toBe(true);
		expect(await readFile(join(commandsDir, "notes", "save", "command.js"), "utf8")).toBe(NODE_COMMAND_CODE);
		expect(await pathExists(stalePath)).toBe(false);
	});
});
