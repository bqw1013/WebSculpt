import { access, constants } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createIsolatedHome, parseJsonOutput, removeTempDir, runCli } from "./helpers/cli";

interface CaptureNewPayload {
	capture?: {
		name: string;
		path: string;
		domain: string;
		action: string;
		runtime: string;
	};
	commandLibrarySnapshot?: {
		nameConflict: boolean;
		sameDomainCommands: string[];
		conflictSource?: "user" | "builtin";
	};
	summary?: { duplicateWarning?: string };
	error?: { code: string; message: string };
	next?: string;
	success: boolean;
	warnings?: Array<{ code: string; level: string }>;
}

describe("capture new", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		await Promise.all(tempDirs.splice(0).map(async (dirPath) => await removeTempDir(dirPath)));
	});

	it("creates a capture workspace and returns its snapshot through the CLI", async () => {
		const { homeDir, workDir } = await createCaptureTestDirs(tempDirs);

		const result = await runCaptureNew(homeDir, workDir, [
			"my-capture",
			"--domain",
			"example",
			"--action",
			"collect",
			"--runtime",
			"node",
		]);
		const payload = parseJsonOutput<CaptureNewPayload>(result.stdout);
		const workspacePath = join(workDir, ".websculpt/captures", "my-capture");

		expect(result.exitCode).toBe(0);
		expect(payload.success).toBe(true);
		expect(payload.capture).toEqual({
			name: "my-capture",
			path: workspacePath,
			domain: "example",
			action: "collect",
			runtime: "node",
		});
		expect(payload.commandLibrarySnapshot?.nameConflict).toBe(false);
		expect(payload.commandLibrarySnapshot?.sameDomainCommands).toEqual([]);
		expect(payload.next).toBe("websculpt capture status my-capture");
		for (const relativePath of [
			"capture.yaml",
			"evidence.md",
			"draft/manifest.json",
			"draft/command.js",
			"draft/README.md",
			"draft/context.md",
		]) {
			await expect(access(join(workspacePath, relativePath), constants.F_OK)).resolves.toBeUndefined();
		}
	});

	it("warns about a builtin conflict while still succeeding", async () => {
		const { homeDir, workDir } = await createCaptureTestDirs(tempDirs);

		const result = await runCaptureNew(homeDir, workDir, [
			"github-trending",
			"--domain",
			"github",
			"--action",
			"get-trending",
			"--runtime",
			"browser",
		]);
		const payload = parseJsonOutput<CaptureNewPayload>(result.stdout);

		expect(result.exitCode).toBe(0);
		expect(payload.success).toBe(true);
		expect(payload.commandLibrarySnapshot?.conflictSource).toBe("builtin");
		expect(payload.warnings).toContainEqual(expect.objectContaining({ code: "BUILTIN_OVERRIDE", level: "warning" }));
		expect(payload.summary?.duplicateWarning).toContain("github/get-trending");
	});

	it("translates an invalid name into an exit-1 error", async () => {
		const { homeDir, workDir } = await createCaptureTestDirs(tempDirs);

		const result = await runCaptureNew(homeDir, workDir, [
			"my capture",
			"--domain",
			"example",
			"--action",
			"collect",
			"--runtime",
			"node",
		]);
		const payload = parseJsonOutput<CaptureNewPayload>(result.stdout);

		expect(result.exitCode).toBe(1);
		expect(payload.success).toBe(false);
		expect(payload.error?.code).toBe("INVALID_CAPTURE_NAME");
	});

	it("translates a reserved domain into an exit-1 error", async () => {
		const { homeDir, workDir } = await createCaptureTestDirs(tempDirs);

		const result = await runCaptureNew(homeDir, workDir, [
			"capture-domain",
			"--domain",
			"capture",
			"--action",
			"sync",
			"--runtime",
			"node",
		]);
		const payload = parseJsonOutput<CaptureNewPayload>(result.stdout);

		expect(result.exitCode).toBe(1);
		expect(payload.success).toBe(false);
		expect(payload.error?.code).toBe("RESERVED_DOMAIN");
	});
});

async function createCaptureTestDirs(tempDirs: string[]): Promise<{ homeDir: string; workDir: string }> {
	const homeDir = await createIsolatedHome();
	const workDir = await createIsolatedHome();
	tempDirs.push(homeDir, workDir);
	return { homeDir, workDir };
}

async function runCaptureNew(homeDir: string, workDir: string, args: string[]) {
	return await runCli(["capture", "new", ...args, "--format", "json"], homeDir, { cwd: workDir });
}
