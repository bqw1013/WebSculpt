import { access, constants } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	type CaptureWorkspaceOptions,
	completeCaptureWorkspace,
	writeCaptureWorkspace,
} from "../helpers/capture-workspace";
import { createIsolatedHome, parseJsonOutput, removeTempDir, runCli, websculptPath } from "./helpers/cli";

interface CaptureFinalizePayload {
	success: boolean;
	command?: string;
	path?: string;
	error?: { code: string; message: string };
}

describe("capture finalize", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		await Promise.all(tempDirs.splice(0).map(async (dirPath) => await removeTempDir(dirPath)));
	});

	it("installs the command after a fresh validation through the CLI", async () => {
		const { homeDir, workDir } = await createCaptureTestDirs(tempDirs);
		await completeFixture(workDir, { name: "finalize-ok", domain: "example", action: "collect" });
		const validateResult = await runCli(["capture", "validate", "finalize-ok", "--format", "json"], homeDir, {
			cwd: workDir,
		});
		expect(validateResult.exitCode).toBe(0);

		const result = await runCaptureFinalize(homeDir, workDir, ["finalize-ok"]);
		const payload = parseJsonOutput<CaptureFinalizePayload>(result.stdout);
		const installedPath = websculptPath(homeDir, "commands", "example", "collect");

		expect(result.exitCode).toBe(0);
		expect(payload.success).toBe(true);
		expect(payload.command).toBe("example/collect");
		expect(payload.path).toBe(installedPath);
		for (const file of ["command.js", "manifest.json", "evidence.md"]) {
			await expect(access(join(installedPath, file), constants.F_OK)).resolves.toBeUndefined();
		}
	});

	it("returns VALIDATION_NOT_FOUND with exit code 1 when validation has not run", async () => {
		const { homeDir, workDir } = await createCaptureTestDirs(tempDirs);
		await completeFixture(workDir, { name: "no-val", domain: "example", action: "collect" });

		const result = await runCaptureFinalize(homeDir, workDir, ["no-val"]);
		const payload = parseJsonOutput<CaptureFinalizePayload>(result.stdout);

		expect(result.exitCode).toBe(1);
		expect(payload.success).toBe(false);
		expect(payload.error?.code).toBe("VALIDATION_NOT_FOUND");
	});
});

async function completeFixture(
	workDir: string,
	options: Pick<CaptureWorkspaceOptions, "name" | "domain" | "action">,
): Promise<void> {
	const fixtureOptions: CaptureWorkspaceOptions = { ...options, runtime: "node" };
	await writeCaptureWorkspace(workDir, fixtureOptions);
	await completeCaptureWorkspace(workDir, fixtureOptions);
}

async function createCaptureTestDirs(tempDirs: string[]): Promise<{ homeDir: string; workDir: string }> {
	const homeDir = await createIsolatedHome();
	const workDir = await createIsolatedHome();
	tempDirs.push(homeDir, workDir);
	return { homeDir, workDir };
}

async function runCaptureFinalize(homeDir: string, workDir: string, args: string[]) {
	return await runCli(["capture", "finalize", ...args, "--format", "json"], homeDir, { cwd: workDir });
}
