import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readScope, writeScope } from "../../../../../src/cli/engine/scope.js";
import { handleCaptureFinalize } from "../../../../../src/cli/meta/capture/finalize.js";
import { writeValidationRecord } from "../../../../../src/cli/meta/capture/lib/capture-io.js";
import { handleCaptureNew } from "../../../../../src/cli/meta/capture/new.js";
import { handleCaptureValidate } from "../../../../../src/cli/meta/capture/validate.js";
import {
	type CaptureWorkspaceOptions,
	completeCaptureWorkspace,
	writeCaptureWorkspace,
} from "../../../../helpers/capture-workspace.js";
import { writeInstalledCommand } from "../../../../helpers/command-packages.js";

const WEBSCULPT_HOME = join(homedir(), ".websculpt");
const USER_COMMANDS_DIR = join(WEBSCULPT_HOME, "commands");

let baseDir: string;

beforeEach(async () => {
	await rm(WEBSCULPT_HOME, { recursive: true, force: true });
	await mkdir(WEBSCULPT_HOME, { recursive: true });
	baseDir = await mkdtemp(join(tmpdir(), "websculpt-capture-finalize-base-"));
});

afterEach(async () => {
	await rm(baseDir, { recursive: true, force: true });
});

interface Fixture {
	options: CaptureWorkspaceOptions;
	workspacePath: string;
	draftPath: string;
}

async function createValidatedWorkspace(overrides: Partial<CaptureWorkspaceOptions> = {}): Promise<Fixture> {
	const options: CaptureWorkspaceOptions = {
		name: "finalize-cap",
		domain: "example",
		action: "collect",
		runtime: "node",
		...overrides,
	};
	const { workspacePath, draftPath } = await writeCaptureWorkspace(baseDir, options);
	await completeCaptureWorkspace(baseDir, options);
	const validation = await handleCaptureValidate(options.name, baseDir);
	expect(validation.success).toBe(true);
	return { options, workspacePath, draftPath };
}

describe("handleCaptureFinalize", () => {
	it("installs the validated draft, copies evidence, and preserves the workspace", async () => {
		const fixture = await createValidatedWorkspace();

		const result = await handleCaptureFinalize(fixture.options.name, {}, baseDir);

		expect(result.success).toBe(true);
		if (!result.success) return;
		const installedPath = join(USER_COMMANDS_DIR, "example", "collect");
		expect(result.command).toBe("example/collect");
		expect(result.path).toBe(installedPath);

		const installedManifest = JSON.parse(await readFile(join(installedPath, "manifest.json"), "utf8")) as unknown;
		expect(installedManifest).toEqual({
			id: "example-collect",
			domain: "example",
			action: "collect",
			runtime: "node",
			description: "Collect example data",
			parameters: [],
			requiresBrowser: false,
			authRequired: "not-required",
		});
		await expect(readFile(join(installedPath, "command.js"), "utf8")).resolves.toBe(
			await readFile(join(fixture.draftPath, "command.js"), "utf8"),
		);
		await expect(readFile(join(installedPath, "README.md"), "utf8")).resolves.toBe(
			await readFile(join(fixture.draftPath, "README.md"), "utf8"),
		);
		await expect(readFile(join(installedPath, "context.md"), "utf8")).resolves.toBe(
			await readFile(join(fixture.draftPath, "context.md"), "utf8"),
		);
		await expect(readFile(join(installedPath, "evidence.md"), "utf8")).resolves.toBe(
			await readFile(join(fixture.workspacePath, "evidence.md"), "utf8"),
		);

		await expect(access(join(fixture.workspacePath, "capture.yaml"))).resolves.toBeUndefined();
		await expect(access(join(fixture.draftPath, "command.js"))).resolves.toBeUndefined();
	});

	it("reports NOT_FOUND for a missing workspace", async () => {
		const result = await handleCaptureFinalize("no-such-cap", {}, baseDir);

		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error.code).toBe("NOT_FOUND");
	});

	it("refuses to install when no validation record exists", async () => {
		const options: CaptureWorkspaceOptions = {
			name: "no-val",
			domain: "example",
			action: "collect",
			runtime: "node",
		};
		await writeCaptureWorkspace(baseDir, options);
		await completeCaptureWorkspace(baseDir, options);

		const result = await handleCaptureFinalize(options.name, {}, baseDir);

		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error.code).toBe("VALIDATION_NOT_FOUND");
		await expect(access(join(USER_COMMANDS_DIR, "example", "collect"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("refuses to install when the last validation failed", async () => {
		const options: CaptureWorkspaceOptions = {
			name: "val-bad",
			domain: "example",
			action: "collect",
			runtime: "node",
		};
		const { workspacePath } = await writeCaptureWorkspace(baseDir, options);
		await completeCaptureWorkspace(baseDir, options);
		await writeValidationRecord(workspacePath, { success: false, timestamp: new Date().toISOString() });

		const result = await handleCaptureFinalize(options.name, {}, baseDir);

		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error.code).toBe("VALIDATION_FAILED");
	});

	it("refuses to install when the draft changed after validation", async () => {
		const fixture = await createValidatedWorkspace();
		await writeFile(join(fixture.draftPath, "README.md"), "# example/collect\n\nChanged after validation.\n", "utf8");

		const result = await handleCaptureFinalize(fixture.options.name, {}, baseDir);

		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error.code).toBe("VALIDATION_STALE");
		await expect(access(join(USER_COMMANDS_DIR, "example", "collect"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("refuses to install when the evidence audit fails", async () => {
		const fixture = await createValidatedWorkspace();
		await writeFile(
			join(fixture.workspacePath, "evidence.md"),
			"# Evidence: example/collect\n\n## Exploration Path\n\n## Verified URLs\n\n## Structural Evidence\n\n## Failure Signals\n\n## Capture Assessment\n",
			"utf8",
		);

		const result = await handleCaptureFinalize(fixture.options.name, {}, baseDir);

		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error.code).toBe("EVIDENCE_NOT_READY");
		expect(result.error.message).toContain("Evidence audit failed");
	});

	it("refuses to install while draft artifacts are incomplete and points at the next action", async () => {
		const options: CaptureWorkspaceOptions = {
			name: "draft-bad",
			domain: "example",
			action: "collect",
			runtime: "node",
		};
		const { draftPath } = await writeCaptureWorkspace(baseDir, options);
		await completeCaptureWorkspace(baseDir, options);
		await writeFile(join(draftPath, "command.js"), "// TODO: implement command logic\n", "utf8");

		const result = await handleCaptureFinalize(options.name, {}, baseDir);

		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error.code).toBe("DRAFT_NOT_READY");
		expect(result.error.message).toContain("fill-command");
	});

	it("overwrites an existing user command when the capture recorded a user conflict", async () => {
		await writeInstalledCommand(USER_COMMANDS_DIR, {
			domain: "example",
			action: "collect",
			code: "export default async function() { return { old: true }; }\n",
		});
		const created = await handleCaptureNew(
			"force-user-conflict",
			{ domain: "example", action: "collect", runtime: "node", force: true },
			baseDir,
		);
		expect(created.success).toBe(true);
		if (!created.success) return;
		expect(created.commandLibrarySnapshot.conflictSource).toBe("user");

		const options: CaptureWorkspaceOptions = {
			name: "force-user-conflict",
			domain: "example",
			action: "collect",
			runtime: "node",
		};
		await completeCaptureWorkspace(baseDir, options);
		expect((await handleCaptureValidate(options.name, baseDir)).success).toBe(true);

		const result = await handleCaptureFinalize(options.name, {}, baseDir);

		expect(result.success).toBe(true);
		const installed = await readFile(join(USER_COMMANDS_DIR, "example", "collect", "command.js"), "utf8");
		expect(installed).not.toContain("old: true");
		expect(installed).toContain("return { ok: true }");
	});

	it("propagates the install collision unless force is passed", async () => {
		const options: CaptureWorkspaceOptions = {
			name: "late-conflict",
			domain: "example",
			action: "collect",
			runtime: "node",
		};
		await writeCaptureWorkspace(baseDir, options);
		await completeCaptureWorkspace(baseDir, options);
		expect((await handleCaptureValidate(options.name, baseDir)).success).toBe(true);
		// The conflicting command appears after the capture was created, so the
		// recorded snapshot cannot pre-authorize an overwrite.
		await writeInstalledCommand(USER_COMMANDS_DIR, {
			domain: "example",
			action: "collect",
			code: "export default async function() { return { old: true }; }\n",
		});

		const conflict = await handleCaptureFinalize(options.name, {}, baseDir);
		expect(conflict.success).toBe(false);
		if (!conflict.success) {
			expect(conflict.error.code).toBe("ALREADY_EXISTS");
		}

		const forced = await handleCaptureFinalize(options.name, { force: true }, baseDir);
		expect(forced.success).toBe(true);
		const installed = await readFile(join(USER_COMMANDS_DIR, "example", "collect", "command.js"), "utf8");
		expect(installed).toContain("return { ok: true }");
	});

	it("appends the installed command to the nearest active scope", async () => {
		const scopePath = join(baseDir, ".websculpt", "scope.json");
		await writeScope(scopePath, { commands: [] });
		const fixture = await createValidatedWorkspace();

		const result = await handleCaptureFinalize(fixture.options.name, {}, baseDir);

		expect(result.success).toBe(true);
		const scope = await readScope(scopePath);
		expect(scope.config.commands).toContain("example/collect");
	});
});
