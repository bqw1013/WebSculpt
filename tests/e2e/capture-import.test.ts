import { access, constants, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createIsolatedHome, parseJsonOutput, removeTempDir, runCli } from "./helpers/cli";

interface CaptureImportPayload {
	success: boolean;
	capture?: {
		name: string;
		path: string;
		domain: string;
		action: string;
		runtime: string;
	};
	importedFrom?: string;
	next?: string;
	error?: { code: string; message: string };
}

interface CaptureStatusPayload {
	success: boolean;
	artifacts?: Record<string, { status: string }>;
	readyToFinalize?: boolean;
	next?: { action: string };
	error?: { code: string; message: string };
}

describe("capture import", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		await Promise.all(tempDirs.splice(0).map(async (dirPath) => await removeTempDir(dirPath)));
	});

	it("imports a builtin command under a custom name and reports it as ready to finalize", async () => {
		const { homeDir, workDir } = await createCaptureTestDirs(tempDirs);

		const importResult = await runCli(
			["capture", "import", "zhihu", "get-hot", "--name", "imported-hot", "--format", "json"],
			homeDir,
			{ cwd: workDir },
		);
		const payload = parseJsonOutput<CaptureImportPayload>(importResult.stdout);
		const workspacePath = payload.capture?.path ?? "";

		expect(importResult.exitCode).toBe(0);
		expect(payload.success).toBe(true);
		expect(payload.capture).toEqual({
			name: "imported-hot",
			path: join(workDir, ".websculpt/captures", "imported-hot"),
			domain: "zhihu",
			action: "get-hot",
			runtime: "browser",
		});
		expect(payload.importedFrom).toBe("zhihu/get-hot");
		expect(payload.next).toContain("capture status");
		const metadata = parse(await readFile(join(workspacePath, "capture.yaml"), "utf8")) as { sourceType?: string };
		expect(metadata.sourceType).toBe("builtin");
		await expect(access(join(workspacePath, "backup", "command.js"), constants.F_OK)).resolves.toBeUndefined();

		const statusResult = await runCli(["capture", "status", "imported-hot", "--format", "json"], homeDir, {
			cwd: workDir,
		});
		const status = parseJsonOutput<CaptureStatusPayload>(statusResult.stdout);
		expect(statusResult.exitCode).toBe(0);
		expect(status.success).toBe(true);
		expect(status.readyToFinalize).toBe(true);
		expect(status.next?.action).toBe("finalize");
		expect(status.artifacts).toMatchObject({
			evidence: { status: "done" },
			command: { status: "done" },
			manifest: { status: "done" },
			readme: { status: "done" },
			context: { status: "done" },
			validation: { status: "done" },
		});
	});

	it("returns NOT_FOUND with exit code 1 for an uninstalled command", async () => {
		const { homeDir, workDir } = await createCaptureTestDirs(tempDirs);

		const result = await runCli(["capture", "import", "nonexistent", "domain", "--format", "json"], homeDir, {
			cwd: workDir,
		});
		const payload = parseJsonOutput<CaptureImportPayload>(result.stdout);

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
