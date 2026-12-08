import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { completeCaptureWorkspace, writeCaptureWorkspace } from "../helpers/capture-workspace";
import { createIsolatedHome, parseJsonOutput, removeTempDir, runCli } from "./helpers/cli";

interface CaptureStatusPayload {
	success: boolean;
	capture?: { name: string; path: string };
	artifacts?: {
		evidence: { status: string; reason?: string };
		command: { status: string; reason?: string };
		manifest: { status: string; reason?: string };
		readme: { status: string; reason?: string };
		context: { status: string; reason?: string };
		validation: { status: string; reason?: string };
	};
	readyToFinalize?: boolean;
	next?: { action: string; target?: string };
	error?: { code: string; message: string };
}

describe("capture status", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		await Promise.all(tempDirs.splice(0).map(async (dirPath) => await removeTempDir(dirPath)));
	});

	it("reports the JSON artifact map and next action for a fresh workspace", async () => {
		const { homeDir, workDir } = await createCaptureTestDirs(tempDirs);
		await writeCaptureWorkspace(workDir, { name: "fresh-cap", domain: "example", action: "collect" });

		const result = await runCaptureStatus(homeDir, workDir, ["fresh-cap"]);
		const payload = parseJsonOutput<CaptureStatusPayload>(result.stdout);

		expect(result.exitCode).toBe(0);
		expect(payload.success).toBe(true);
		expect(payload.capture?.name).toBe("fresh-cap");
		expect(payload.artifacts?.evidence.status).toBe("blocked");
		expect(payload.artifacts?.command.status).toBe("blocked");
		expect(payload.artifacts?.manifest.status).toBe("blocked");
		expect(payload.artifacts?.readme.status).toBe("blocked");
		expect(payload.artifacts?.context.status).toBe("blocked");
		expect(payload.artifacts?.validation.status).toBe("blocked");
		expect(payload.readyToFinalize).toBe(false);
		expect(payload.next).toEqual({ action: "fill-evidence", target: "evidence.md" });
	});

	it("returns NOT_FOUND with exit 1 for a workspace that does not exist", async () => {
		const { homeDir, workDir } = await createCaptureTestDirs(tempDirs);

		const result = await runCaptureStatus(homeDir, workDir, ["no-such-cap"]);
		const payload = parseJsonOutput<CaptureStatusPayload>(result.stdout);

		expect(result.exitCode).toBe(1);
		expect(payload.success).toBe(false);
		expect(payload.error?.code).toBe("NOT_FOUND");
	});

	it("reports stale validation after the draft changes following a successful validate run", async () => {
		const { homeDir, workDir } = await createCaptureTestDirs(tempDirs);
		await writeCaptureWorkspace(workDir, { name: "stale-validation", domain: "example", action: "collect" });
		await completeCaptureWorkspace(workDir, { name: "stale-validation", domain: "example", action: "collect" });
		const validateResult = await runCaptureValidate(homeDir, workDir, ["stale-validation"]);
		expect(parseJsonOutput<CaptureStatusPayload>(validateResult.stdout).success).toBe(true);
		await writeFile(
			join(workDir, ".websculpt/captures/stale-validation/draft/command.js"),
			"export default async function(params) { return { ok: true, changed: true }; }\n",
			"utf8",
		);

		const result = await runCaptureStatus(homeDir, workDir, ["stale-validation"]);
		const payload = parseJsonOutput<CaptureStatusPayload>(result.stdout);

		expect(result.exitCode).toBe(0);
		expect(payload.artifacts?.command.status).toBe("done");
		expect(payload.artifacts?.validation.status).toBe("blocked");
		expect(payload.artifacts?.validation.reason).toContain("changed after last validation");
		expect(payload.readyToFinalize).toBe(false);
		expect(payload.next?.action).toBe("validate");
	});

	it("matches the workspace files produced by capture new", async () => {
		const { homeDir, workDir } = await createCaptureTestDirs(tempDirs);
		const fixtureWorkDir = await createIsolatedHome();
		tempDirs.push(fixtureWorkDir);

		const created = await runCli(
			[
				"capture",
				"new",
				"eq-cap",
				"--domain",
				"example",
				"--action",
				"collect",
				"--runtime",
				"node",
				"--format",
				"json",
			],
			homeDir,
			{ cwd: workDir },
		);
		expect(created.exitCode).toBe(0);
		await writeCaptureWorkspace(fixtureWorkDir, { name: "eq-cap", domain: "example", action: "collect" });

		const cliWorkspace = join(workDir, ".websculpt/captures/eq-cap");
		const fixtureWorkspace = join(fixtureWorkDir, ".websculpt/captures/eq-cap");

		expect(await listFiles(fixtureWorkspace)).toEqual(await listFiles(cliWorkspace));

		for (const relativePath of [
			"evidence.md",
			"draft/manifest.json",
			"draft/command.js",
			"draft/README.md",
			"draft/context.md",
		]) {
			expect(await readFile(join(fixtureWorkspace, relativePath), "utf8")).toBe(
				await readFile(join(cliWorkspace, relativePath), "utf8"),
			);
		}

		const cliMetadata = normalizeMetadata(
			parseYaml(await readFile(join(cliWorkspace, "capture.yaml"), "utf8")) as Record<string, unknown>,
		);
		const fixtureMetadata = normalizeMetadata(
			parseYaml(await readFile(join(fixtureWorkspace, "capture.yaml"), "utf8")) as Record<string, unknown>,
		);
		expect(fixtureMetadata).toEqual(cliMetadata);
	});
});

async function createCaptureTestDirs(tempDirs: string[]): Promise<{ homeDir: string; workDir: string }> {
	const homeDir = await createIsolatedHome();
	const workDir = await createIsolatedHome();
	tempDirs.push(homeDir, workDir);
	return { homeDir, workDir };
}

async function runCaptureStatus(homeDir: string, workDir: string, args: string[]) {
	return await runCli(["capture", "status", ...args, "--format", "json"], homeDir, { cwd: workDir });
}

async function runCaptureValidate(homeDir: string, workDir: string, args: string[]) {
	return await runCli(["capture", "validate", ...args, "--format", "json"], homeDir, { cwd: workDir });
}

async function listFiles(root: string, prefix = ""): Promise<string[]> {
	const entries = await readdir(join(root, prefix), { withFileTypes: true });
	const files = await Promise.all(
		entries.map(async (entry) => {
			const relativePath = join(prefix, entry.name);
			return entry.isDirectory() ? await listFiles(root, relativePath) : [relativePath];
		}),
	);
	return files.flat().sort();
}

function normalizeMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
	const normalized = { ...metadata };
	delete normalized.createdAt;
	delete normalized.commandLibrarySnapshot;
	return normalized;
}
