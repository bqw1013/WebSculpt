import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeCaptureDraftFingerprint } from "../../../../../src/cli/meta/capture/lib/capture-draft.js";
import {
	type CaptureYaml,
	readCaptureYaml,
	writeValidationRecord,
} from "../../../../../src/cli/meta/capture/lib/capture-io.js";
import { computeCaptureStatus } from "../../../../../src/cli/meta/capture/lib/capture-state.js";
import {
	type CaptureWorkspaceOptions,
	completeCaptureWorkspace,
	writeCaptureWorkspace,
} from "../../../../helpers/capture-workspace.js";

const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(async (dirPath) => await rm(dirPath, { recursive: true, force: true })));
});

interface WorkspaceFixture {
	baseDir: string;
	options: CaptureWorkspaceOptions;
	workspacePath: string;
	draftPath: string;
}

async function createWorkspace(overrides: Partial<CaptureWorkspaceOptions> = {}): Promise<WorkspaceFixture> {
	const baseDir = await mkdtemp(join(tmpdir(), "websculpt-capture-status-"));
	tempDirs.push(baseDir);
	const options: CaptureWorkspaceOptions = {
		name: "fixture-cap",
		domain: "example",
		action: "collect",
		runtime: "node",
		...overrides,
	};
	const { workspacePath, draftPath } = await writeCaptureWorkspace(baseDir, options);
	return { baseDir, options, workspacePath, draftPath };
}

async function completeWorkspace(fixture: WorkspaceFixture, readmeAppendix?: string): Promise<void> {
	await completeCaptureWorkspace(fixture.baseDir, { ...fixture.options, readmeAppendix });
}

async function readCaptureMetadata(fixture: WorkspaceFixture): Promise<CaptureYaml> {
	return await readCaptureYaml(join(fixture.workspacePath, "capture.yaml"));
}

async function writePassingValidation(fixture: WorkspaceFixture): Promise<void> {
	const metadata = await readCaptureMetadata(fixture);
	const draftFingerprint = await computeCaptureDraftFingerprint(fixture.options.name, metadata, fixture.baseDir);
	await writeValidationRecord(fixture.workspacePath, {
		success: true,
		draftFingerprint,
		timestamp: new Date().toISOString(),
	});
}

function statusOf(fixture: WorkspaceFixture) {
	return computeCaptureStatus(fixture.options.name, fixture.baseDir);
}

describe("computeCaptureStatus with a real workspace", () => {
	it("reports every artifact blocked for a freshly created workspace", async () => {
		const fixture = await createWorkspace();

		const status = await statusOf(fixture);

		expect(status.artifacts.evidence.status).toBe("blocked");
		expect(status.artifacts.command.status).toBe("blocked");
		expect(status.artifacts.manifest.status).toBe("blocked");
		expect(status.artifacts.readme.status).toBe("blocked");
		expect(status.artifacts.context.status).toBe("blocked");
		expect(status.artifacts.validation.status).toBe("blocked");
		expect(status.readyToFinalize).toBe(false);
		expect(status.nextAction).toBe("fill-evidence");
	});

	it("reports the command ready once evidence is complete but the command is still the template", async () => {
		const fixture = await createWorkspace();
		await writeFile(
			join(fixture.workspacePath, "evidence.md"),
			`# Evidence: example/collect

## Exploration Path

Checked the command library and found no overlap.

## Verified URLs

- https://example.com/api

## Structural Evidence

The API returns JSON with a "data" field.

## Failure Signals

Returns EMPTY_RESULT when no data is available.

## Capture Assessment

This command should be captured because it provides reusable data collection.
`,
			"utf8",
		);

		const status = await statusOf(fixture);

		expect(status.artifacts.evidence.status).toBe("done");
		expect(status.artifacts.command.status).toBe("ready");
		expect(status.nextAction).toBe("fill-command");
	});

	it("reports the manifest ready when the command is complete and the description is empty", async () => {
		const fixture = await createWorkspace();
		await completeWorkspace(fixture);
		await writeFile(
			join(fixture.draftPath, "manifest.json"),
			JSON.stringify({ domain: "example", action: "collect", runtime: "node", description: "" }),
			"utf8",
		);

		const status = await statusOf(fixture);

		expect(status.artifacts.command.status).toBe("done");
		expect(status.artifacts.manifest.status).toBe("ready");
		expect(status.nextAction).toBe("fill-manifest");
	});

	it("reports readyToFinalize after all artifacts are complete and validation passed", async () => {
		const fixture = await createWorkspace();
		await completeWorkspace(fixture);
		await writePassingValidation(fixture);

		const status = await statusOf(fixture);

		expect(status.artifacts.validation.status).toBe("done");
		expect(status.readyToFinalize).toBe(true);
		expect(status.nextAction).toBe("finalize");
	});

	it("blocks validation when the last validation failed", async () => {
		const fixture = await createWorkspace();
		await completeWorkspace(fixture);
		await writeValidationRecord(fixture.workspacePath, {
			success: false,
			timestamp: new Date().toISOString(),
		});

		const status = await statusOf(fixture);

		expect(status.artifacts.validation.status).toBe("blocked");
		expect(status.artifacts.validation.reason).toContain("failed");
		expect(status.nextAction).toBe("validate");
	});

	it("blocks validation and downstream artifacts on a manifest identity mismatch", async () => {
		const fixture = await createWorkspace();
		await completeWorkspace(fixture);
		await writeFile(
			join(fixture.draftPath, "manifest.json"),
			JSON.stringify({ domain: "wrong", action: "collect", runtime: "node", description: "ok" }),
			"utf8",
		);

		const status = await statusOf(fixture);

		expect(status.artifacts.command.status).toBe("blocked");
		expect(status.artifacts.manifest.status).toBe("blocked");
		expect(status.artifacts.readme.status).toBe("blocked");
		expect(status.artifacts.context.status).toBe("blocked");
		expect(status.artifacts.validation.status).toBe("blocked");
		expect(status.artifacts.command.reason).toContain("does not match capture domain");
		expect(status.nextAction).toBe("fill-manifest");
	});

	it("blocks the command when the manifest runtime differs from the capture runtime", async () => {
		const fixture = await createWorkspace({ runtime: "browser" });
		await completeWorkspace(fixture);
		await writeFile(
			join(fixture.draftPath, "manifest.json"),
			JSON.stringify({ domain: "example", action: "collect", runtime: "node", description: "ok" }),
			"utf8",
		);

		const status = await statusOf(fixture);

		expect(status.artifacts.command.status).toBe("blocked");
		expect(status.artifacts.command.reason).toContain("does not match capture runtime");
	});

	it("reports the manifest blocked instead of throwing when manifest JSON is invalid", async () => {
		const fixture = await createWorkspace();
		await completeWorkspace(fixture);
		await writeFile(join(fixture.draftPath, "manifest.json"), "{ invalid json", "utf8");

		const status = await statusOf(fixture);

		expect(status.artifacts.manifest.status).toBe("blocked");
		expect(status.artifacts.manifest.reason).toContain("Manifest JSON is invalid");
		expect(status.nextAction).toBe("fill-manifest");
	});

	it("keeps README ready while any TODO marker remains", async () => {
		const fixture = await createWorkspace();
		await completeWorkspace(
			fixture,
			`
## Common Error Codes

TODO: list common business error codes.
`,
		);

		const status = await statusOf(fixture);

		expect(status.artifacts.manifest.status).toBe("done");
		expect(status.artifacts.readme.status).toBe("ready");
		expect(status.nextAction).toBe("fill-readme");
	});

	it("blocks validation when draft files changed after a successful validation", async () => {
		const fixture = await createWorkspace();
		await completeWorkspace(fixture);
		await writePassingValidation(fixture);
		await writeFile(
			join(fixture.draftPath, "command.js"),
			"export default async function(params) { return { ok: true, changed: true }; }\n",
			"utf8",
		);

		const status = await statusOf(fixture);

		expect(status.artifacts.command.status).toBe("done");
		expect(status.artifacts.validation.status).toBe("blocked");
		expect(status.artifacts.validation.reason).toContain("changed after last validation");
		expect(status.readyToFinalize).toBe(false);
		expect(status.nextAction).toBe("validate");
	});

	it("reports the command ready when a completed command regresses to the template", async () => {
		const fixture = await createWorkspace();
		await completeWorkspace(fixture);
		await writePassingValidation(fixture);
		await writeFile(join(fixture.draftPath, "command.js"), "// TODO: implement command logic\n", "utf8");

		const status = await statusOf(fixture);

		expect(status.artifacts.command.status).toBe("ready");
		expect(status.nextAction).toBe("fill-command");
		expect(status.readyToFinalize).toBe(false);
	});
});
