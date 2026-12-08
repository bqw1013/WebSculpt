import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeCaptureDraftFingerprint } from "../../../../../src/cli/meta/capture/lib/capture-draft.js";
import {
	type CaptureYaml,
	readCaptureYaml,
	readValidationRecord,
} from "../../../../../src/cli/meta/capture/lib/capture-io.js";
import { handleCaptureValidate } from "../../../../../src/cli/meta/capture/validate.js";
import {
	type CaptureWorkspaceOptions,
	completeCaptureWorkspace,
	writeCaptureWorkspace,
} from "../../../../helpers/capture-workspace.js";

const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(async (dirPath) => await rm(dirPath, { recursive: true, force: true })));
});

interface Fixture {
	baseDir: string;
	options: CaptureWorkspaceOptions;
	workspacePath: string;
	draftPath: string;
}

async function createCompleteWorkspace(overrides: Partial<CaptureWorkspaceOptions> = {}): Promise<Fixture> {
	const baseDir = await mkdtemp(join(tmpdir(), "websculpt-capture-validate-"));
	tempDirs.push(baseDir);
	const options: CaptureWorkspaceOptions = {
		name: "fixture-cap",
		domain: "example",
		action: "collect",
		runtime: "node",
		...overrides,
	};
	const { workspacePath, draftPath } = await writeCaptureWorkspace(baseDir, options);
	await completeCaptureWorkspace(baseDir, options);
	return { baseDir, options, workspacePath, draftPath };
}

async function readMetadata(fixture: Fixture): Promise<CaptureYaml> {
	return await readCaptureYaml(join(fixture.workspacePath, "capture.yaml"));
}

describe("handleCaptureValidate", () => {
	it("persists a success record with the fingerprint of the validated draft", async () => {
		const fixture = await createCompleteWorkspace();

		const result = await handleCaptureValidate(fixture.options.name, fixture.baseDir);

		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.message).toBe("Next: capture finalize");

		const record = await readValidationRecord(fixture.workspacePath);
		expect(record).toBeDefined();
		if (record === undefined) return;
		expect(record.success).toBe(true);
		expect(record.draftFingerprint).toBe(
			await computeCaptureDraftFingerprint(fixture.options.name, await readMetadata(fixture), fixture.baseDir),
		);
		expect(Number.isNaN(Date.parse(record.timestamp))).toBe(false);
		// The fixture README lacks "## Description", so validation reports the missing section.
		expect(record.warnings).toContainEqual(expect.objectContaining({ code: "MISSING_README_SECTION" }));
	});

	it("persists failure details when command validation fails", async () => {
		const fixture = await createCompleteWorkspace();
		await writeFile(join(fixture.draftPath, "command.js"), "// broken - no export\n", "utf8");

		const result = await handleCaptureValidate(fixture.options.name, fixture.baseDir);

		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error.code).toBe("VALIDATION_ERROR");
		expect(result.error.details).toContainEqual(
			expect.objectContaining({ code: "MISSING_EXPORT_DEFAULT", level: "error" }),
		);

		const record = await readValidationRecord(fixture.workspacePath);
		expect(record).toBeDefined();
		if (record === undefined) return;
		expect(record.success).toBe(false);
		expect(record.errors).toContainEqual(expect.objectContaining({ code: "MISSING_EXPORT_DEFAULT" }));
		expect(record.draftFingerprint).toEqual(expect.any(String));
	});

	it("overwrites a previous success record after a later validation failure", async () => {
		const fixture = await createCompleteWorkspace();
		expect((await handleCaptureValidate(fixture.options.name, fixture.baseDir)).success).toBe(true);

		await writeFile(join(fixture.draftPath, "command.js"), "// broken - no export\n", "utf8");
		expect((await handleCaptureValidate(fixture.options.name, fixture.baseDir)).success).toBe(false);

		const record = await readValidationRecord(fixture.workspacePath);
		expect(record?.success).toBe(false);
	});

	it("fails with MANIFEST_MISMATCH when the draft manifest identity differs from the capture", async () => {
		const fixture = await createCompleteWorkspace({ runtime: "browser" });
		await writeFile(
			join(fixture.draftPath, "manifest.json"),
			JSON.stringify({
				domain: "example",
				action: "collect",
				runtime: "node",
				description: "Collect example data",
				parameters: [],
				requiresBrowser: false,
				authRequired: "not-required",
			}),
			"utf8",
		);

		const result = await handleCaptureValidate(fixture.options.name, fixture.baseDir);

		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error.details).toContainEqual(
			expect.objectContaining({ code: "MANIFEST_MISMATCH", level: "error" }),
		);

		const record = await readValidationRecord(fixture.workspacePath);
		expect(record?.errors).toContainEqual(expect.objectContaining({ code: "MANIFEST_MISMATCH" }));
	});

	it("fails when the draft reads an undeclared credential field", async () => {
		const fixture = await createCompleteWorkspace({ runtime: "browser" });
		await writeFile(
			join(fixture.draftPath, "command.js"),
			'export default async (page, params, cwd, ctx) => { return ctx.secrets.get("password"); };\n',
			"utf8",
		);
		await writeFile(
			join(fixture.draftPath, "manifest.json"),
			JSON.stringify({
				domain: "example",
				action: "collect",
				runtime: "browser",
				description: "Reads credentials",
				parameters: [],
				requiresBrowser: true,
				authRequired: "required",
			}),
			"utf8",
		);

		const result = await handleCaptureValidate(fixture.options.name, fixture.baseDir);

		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error.code).toBe("VALIDATION_ERROR");
		expect(result.error.details).toContainEqual(
			expect.objectContaining({ code: "UNDECLARED_SECRET", level: "error" }),
		);
	});

	it("reports NOT_FOUND and writes nothing for a missing workspace", async () => {
		const baseDir = await mkdtemp(join(tmpdir(), "websculpt-capture-validate-missing-"));
		tempDirs.push(baseDir);

		const result = await handleCaptureValidate("no-such-cap", baseDir);

		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error.code).toBe("NOT_FOUND");
		await expect(
			readFile(join(baseDir, ".websculpt", "captures", "no-such-cap", "validation.json")),
		).rejects.toMatchObject({ code: "ENOENT" });
	});
});
