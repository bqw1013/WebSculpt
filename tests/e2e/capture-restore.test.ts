import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeInstalledCommand } from "../helpers/command-packages";
import { createIsolatedHome, parseJsonOutput, removeTempDir, runCli, websculptPath } from "./helpers/cli";

interface CaptureImportPayload {
	success: boolean;
	capture?: { name: string; path: string };
	error?: { code: string; message: string };
}

interface CaptureRestorePayload {
	success: boolean;
	command?: string;
	path?: string;
	sourceType?: string;
	next?: string;
	error?: { code: string; message: string };
}

describe("capture restore", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		await Promise.all(tempDirs.splice(0).map(async (dirPath) => await removeTempDir(dirPath)));
	});

	it("rolls an imported, re-validated, and finalized user command back to its backup", async () => {
		const { homeDir, workDir } = await createCaptureTestDirs(tempDirs);
		await writeInstalledCommand(websculptPath(homeDir, "commands"), {
			domain: "demo",
			action: "collect",
			code: "export default async function() { return { user: true, version: 1 }; }\n",
		});

		const importResult = await runCli(["capture", "import", "demo", "collect", "--format", "json"], homeDir, {
			cwd: workDir,
		});
		const importPayload = parseJsonOutput<CaptureImportPayload>(importResult.stdout);
		expect(importResult.exitCode).toBe(0);
		expect(importPayload.success).toBe(true);
		const workspaceName = importPayload.capture?.name ?? "";
		const workspacePath = importPayload.capture?.path ?? "";

		await writeFile(
			join(workspacePath, "draft", "command.js"),
			"export default async function() { return { user: true, version: 2 }; }\n",
			"utf8",
		);
		const validateResult = await runCli(["capture", "validate", workspaceName, "--format", "json"], homeDir, {
			cwd: workDir,
		});
		expect(validateResult.exitCode).toBe(0);
		const finalizeResult = await runCli(
			["capture", "finalize", workspaceName, "--force", "--format", "json"],
			homeDir,
			{ cwd: workDir },
		);
		expect(finalizeResult.exitCode).toBe(0);

		const restoreResult = await runCli(["capture", "restore", workspaceName, "--format", "json"], homeDir, {
			cwd: workDir,
		});
		const restorePayload = parseJsonOutput<CaptureRestorePayload>(restoreResult.stdout);

		expect(restoreResult.exitCode).toBe(0);
		expect(restorePayload.success).toBe(true);
		expect(restorePayload.command).toBe("demo/collect");
		expect(restorePayload.sourceType).toBe("user");
		expect(restorePayload.next).toContain("websculpt demo collect");

		const installed = await readFile(websculptPath(homeDir, "commands", "demo", "collect", "command.js"), "utf8");
		expect(installed).toContain("version: 1");
		expect(installed).not.toContain("version: 2");
	});

	it("returns NOT_FOUND with exit code 1 for a missing workspace", async () => {
		const { homeDir, workDir } = await createCaptureTestDirs(tempDirs);

		const result = await runCli(["capture", "restore", "nonexistent-workspace", "--format", "json"], homeDir, {
			cwd: workDir,
		});
		const payload = parseJsonOutput<CaptureRestorePayload>(result.stdout);

		expect(result.exitCode).toBe(1);
		expect(payload.success).toBe(false);
		expect(payload.error?.code).toBe("NOT_FOUND");
	});
});

async function createCaptureTestDirs(tempDirs: string[]): Promise<{ homeDir: string; workDir: string }> {
	const homeDir = await createIsolatedHome();
	const workDir = await createIsolatedHome();
	tempDirs.push(homeDir, workDir);
	return { homeDir, workDir };
}
