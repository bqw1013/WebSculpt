import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	type CaptureWorkspaceOptions,
	completeCaptureWorkspace,
	writeCaptureWorkspace,
} from "../helpers/capture-workspace";
import { createIsolatedHome, parseJsonOutput, readJsonFile, removeTempDir, runCli } from "./helpers/cli";

interface CaptureValidatePayload {
	success: boolean;
	message?: string;
	error?: { code: string; message: string; details?: Array<{ code: string; level: string }> };
}

interface ValidationJson {
	success: boolean;
	draftFingerprint?: string;
}

describe("capture validate", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		await Promise.all(tempDirs.splice(0).map(async (dirPath) => await removeTempDir(dirPath)));
	});

	it("returns a success envelope and persists the validation record", async () => {
		const { homeDir, workDir } = await createCaptureTestDirs(tempDirs);
		const fixture = await completeFixture(workDir, { name: "valid-cap", domain: "example", action: "collect" });

		const result = await runCaptureValidate(homeDir, workDir, ["valid-cap"]);
		const payload = parseJsonOutput<CaptureValidatePayload>(result.stdout);

		expect(result.exitCode).toBe(0);
		expect(payload.success).toBe(true);
		expect(payload.message).toBe("Next: capture finalize");

		const validation = await readJsonFile<ValidationJson>(join(fixture, "validation.json"));
		expect(validation.success).toBe(true);
		expect(validation.draftFingerprint).toEqual(expect.any(String));
	});

	it("returns a VALIDATION_ERROR envelope and persists the failure", async () => {
		const { homeDir, workDir } = await createCaptureTestDirs(tempDirs);
		const fixture = await completeFixture(workDir, { name: "invalid-cap", domain: "example", action: "collect" });
		await writeFile(join(fixture, "draft", "command.js"), "// broken - no export\n", "utf8");

		const result = await runCaptureValidate(homeDir, workDir, ["invalid-cap"]);
		const payload = parseJsonOutput<CaptureValidatePayload>(result.stdout);

		expect(result.exitCode).toBe(1);
		expect(payload.success).toBe(false);
		expect(payload.error?.code).toBe("VALIDATION_ERROR");
		expect(payload.error?.details).toContainEqual(
			expect.objectContaining({ code: "MISSING_EXPORT_DEFAULT", level: "error" }),
		);
		expect((await readJsonFile<ValidationJson>(join(fixture, "validation.json"))).success).toBe(false);
	});

	it("returns NOT_FOUND with exit code 1 for a missing workspace", async () => {
		const { homeDir, workDir } = await createCaptureTestDirs(tempDirs);

		const result = await runCaptureValidate(homeDir, workDir, ["no-such-cap"]);
		const payload = parseJsonOutput<CaptureValidatePayload>(result.stdout);

		expect(result.exitCode).toBe(1);
		expect(payload.success).toBe(false);
		expect(payload.error?.code).toBe("NOT_FOUND");
	});
});

async function completeFixture(
	workDir: string,
	options: Pick<CaptureWorkspaceOptions, "name" | "domain" | "action">,
): Promise<string> {
	const fixtureOptions: CaptureWorkspaceOptions = { ...options, runtime: "node" };
	const { workspacePath } = await writeCaptureWorkspace(workDir, fixtureOptions);
	await completeCaptureWorkspace(workDir, fixtureOptions);
	return workspacePath;
}

async function createCaptureTestDirs(tempDirs: string[]): Promise<{ homeDir: string; workDir: string }> {
	const homeDir = await createIsolatedHome();
	const workDir = await createIsolatedHome();
	tempDirs.push(homeDir, workDir);
	return { homeDir, workDir };
}

async function runCaptureValidate(homeDir: string, workDir: string, args: string[]) {
	return await runCli(["capture", "validate", ...args, "--format", "json"], homeDir, { cwd: workDir });
}
