import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RegistryIndex } from "../../../../../src/cli/engine/contract.js";
import { handleCaptureRestore } from "../../../../../src/cli/meta/capture/restore.js";
import { type CaptureWorkspaceOptions, writeCaptureWorkspace } from "../../../../helpers/capture-workspace.js";
import { writeInstalledCommand } from "../../../../helpers/command-packages.js";

const WEBSCULPT_HOME = join(homedir(), ".websculpt");
const USER_COMMANDS_DIR = join(WEBSCULPT_HOME, "commands");
const INDEX_PATH = join(WEBSCULPT_HOME, "registry-index.json");

let baseDir: string;

beforeEach(async () => {
	await rm(WEBSCULPT_HOME, { recursive: true, force: true });
	await mkdir(WEBSCULPT_HOME, { recursive: true });
	baseDir = await mkdtemp(join(tmpdir(), "websculpt-capture-restore-base-"));
});

afterEach(async () => {
	await rm(baseDir, { recursive: true, force: true });
});

async function createWorkspace(overrides: Partial<CaptureWorkspaceOptions> = {}): Promise<string> {
	const options: CaptureWorkspaceOptions = {
		name: "restore-cap",
		domain: "test",
		action: "collect",
		runtime: "node",
		...overrides,
	};
	return (await writeCaptureWorkspace(baseDir, options)).workspacePath;
}

async function writeBackup(workspacePath: string, files: Record<string, string>): Promise<void> {
	const backupDir = join(workspacePath, "backup");
	await mkdir(backupDir, { recursive: true });
	for (const [fileName, content] of Object.entries(files)) {
		await writeFile(join(backupDir, fileName), content, "utf8");
	}
}

describe("handleCaptureRestore", () => {
	it("restores a user command by replacing the installed contents with the backup", async () => {
		const workspacePath = await createWorkspace({ domain: "test", action: "collect", sourceType: "user" });
		await writeBackup(workspacePath, {
			"command.js": "export default function() { return 'backup-version'; }\n",
			"manifest.json": JSON.stringify({ domain: "test", action: "collect" }),
		});
		await writeInstalledCommand(USER_COMMANDS_DIR, {
			domain: "test",
			action: "collect",
			code: "export default function() { return 'modified-version'; }\n",
		});

		const result = await handleCaptureRestore("restore-cap", baseDir);

		expect(result.success).toBe(true);
		if (!result.success) return;
		const targetDir = join(USER_COMMANDS_DIR, "test", "collect");
		expect(result.command).toBe("test/collect");
		expect(result.path).toBe(targetDir);
		expect(result.sourceType).toBe("user");
		expect(result.next).toContain("websculpt test collect");
		const restored = await readFile(join(targetDir, "command.js"), "utf8");
		expect(restored).toContain("backup-version");
		expect(restored).not.toContain("modified-version");
		// The target is rebuilt from the backup, so files the backup lacks are gone.
		await expect(access(join(targetDir, "README.md"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("creates the target directory from the backup when the user command is absent", async () => {
		const workspacePath = await createWorkspace({ domain: "test", action: "create", sourceType: "user" });
		await writeBackup(workspacePath, { "command.js": "export default function() { return 'fresh-backup'; }\n" });

		const result = await handleCaptureRestore("restore-cap", baseDir);

		expect(result.success).toBe(true);
		if (!result.success) return;
		await expect(readFile(join(USER_COMMANDS_DIR, "test", "create", "command.js"), "utf8")).resolves.toContain(
			"fresh-backup",
		);
	});

	it("removes a user override for a builtin command, rebuilds the index, and is idempotent", async () => {
		const workspacePath = await createWorkspace({ domain: "zhihu", action: "get-hot", sourceType: "builtin" });
		await writeBackup(workspacePath, { "command.js": "// builtin backup\n" });
		await writeInstalledCommand(USER_COMMANDS_DIR, {
			domain: "zhihu",
			action: "get-hot",
			code: "// user override\n",
		});
		const targetDir = join(USER_COMMANDS_DIR, "zhihu", "get-hot");

		const first = await handleCaptureRestore("restore-cap", baseDir);

		expect(first.success).toBe(true);
		if (!first.success) return;
		expect(first.sourceType).toBe("builtin");
		await expect(access(targetDir)).rejects.toMatchObject({ code: "ENOENT" });
		const index = JSON.parse(await readFile(INDEX_PATH, "utf8")) as RegistryIndex;
		expect(index.commands).toContainEqual(
			expect.objectContaining({
				source: "builtin",
				manifest: expect.objectContaining({ domain: "zhihu", action: "get-hot" }),
			}),
		);

		const second = await handleCaptureRestore("restore-cap", baseDir);
		expect(second.success).toBe(true);
		await expect(access(targetDir)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("reports NOT_FOUND for a missing workspace", async () => {
		const result = await handleCaptureRestore("nonexistent", baseDir);

		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error.code).toBe("NOT_FOUND");
	});

	it("reports WORKSPACE_NOT_RESTORABLE when the workspace has no recorded source type", async () => {
		await createWorkspace();

		const result = await handleCaptureRestore("restore-cap", baseDir);

		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error.code).toBe("WORKSPACE_NOT_RESTORABLE");
	});

	it("reports BACKUP_NOT_FOUND when the workspace has no backup directory", async () => {
		await createWorkspace({ sourceType: "builtin" });

		const result = await handleCaptureRestore("restore-cap", baseDir);

		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error.code).toBe("BACKUP_NOT_FOUND");
	});
});
