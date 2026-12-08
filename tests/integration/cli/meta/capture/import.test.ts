import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleCaptureImport } from "../../../../../src/cli/meta/capture/import.js";
import { computeCaptureDraftFingerprint } from "../../../../../src/cli/meta/capture/lib/capture-draft.js";
import { readCaptureYaml, readValidationRecord } from "../../../../../src/cli/meta/capture/lib/capture-io.js";
import { computeCaptureStatus } from "../../../../../src/cli/meta/capture/lib/capture-state.js";
import { writeCaptureWorkspace } from "../../../../helpers/capture-workspace.js";
import { writeInstalledCommand } from "../../../../helpers/command-packages.js";

const WEBSCULPT_HOME = join(homedir(), ".websculpt");
const USER_COMMANDS_DIR = join(WEBSCULPT_HOME, "commands");
const BUILTIN_COMMAND_DIR = join(
	fileURLToPath(new URL(".", import.meta.url)),
	"..",
	"..",
	"..",
	"..",
	"..",
	"src",
	"cli",
	"builtin",
	"zhihu",
	"get-hot",
);

let baseDir: string;

/** Freezes only the clock so date-derived workspace names are deterministic. */
const FIXED_NOW = new Date("2026-03-15T12:00:00.000Z");

beforeEach(async () => {
	vi.useFakeTimers({ now: FIXED_NOW, toFake: ["Date"] });
	await rm(WEBSCULPT_HOME, { recursive: true, force: true });
	await mkdir(WEBSCULPT_HOME, { recursive: true });
	baseDir = await mkdtemp(join(tmpdir(), "websculpt-capture-import-base-"));
});

afterEach(async () => {
	vi.useRealTimers();
	await rm(baseDir, { recursive: true, force: true });
});

function defaultWorkspaceName(domain: string, action: string): string {
	const now = new Date();
	const yy = String(now.getFullYear()).slice(2);
	const mm = String(now.getMonth() + 1).padStart(2, "0");
	const dd = String(now.getDate()).padStart(2, "0");
	return `${domain}-${action}-${yy}${mm}${dd}`;
}

describe("handleCaptureImport", () => {
	it("imports a builtin command with a backup snapshot and a fresh validation record", async () => {
		const result = await handleCaptureImport("zhihu", "get-hot", {}, baseDir);

		expect(result.success).toBe(true);
		if (!result.success) return;
		const name = defaultWorkspaceName("zhihu", "get-hot");
		const workspacePath = join(baseDir, ".websculpt", "captures", name);
		expect(result.capture).toEqual({
			name,
			path: workspacePath,
			domain: "zhihu",
			action: "get-hot",
			runtime: "browser",
		});
		expect(result.importedFrom).toBe("zhihu/get-hot");
		expect(result.next).toContain("capture status");

		const metadata = await readCaptureYaml(join(workspacePath, "capture.yaml"));
		expect(metadata.sourceType).toBe("builtin");
		expect(metadata.sourceCommand).toBe("zhihu/get-hot");

		for (const file of ["manifest.json", "command.js", "README.md", "context.md"]) {
			await expect(readFile(join(workspacePath, "draft", file), "utf8")).resolves.toBe(
				await readFile(join(BUILTIN_COMMAND_DIR, file), "utf8"),
			);
		}
		await expect(readFile(join(workspacePath, "evidence.md"), "utf8")).resolves.toBe(
			await readFile(join(BUILTIN_COMMAND_DIR, "evidence.md"), "utf8"),
		);
		for (const file of ["manifest.json", "command.js", "README.md", "context.md", "evidence.md"]) {
			await expect(access(join(workspacePath, "backup", file))).resolves.toBeUndefined();
		}

		const record = await readValidationRecord(workspacePath);
		expect(record?.success).toBe(true);
		expect(record?.draftFingerprint).toBe(await computeCaptureDraftFingerprint(name, metadata, baseDir));

		const status = await computeCaptureStatus(name, baseDir);
		expect(status.readyToFinalize).toBe(true);
		expect(status.nextAction).toBe("finalize");
		expect(status.artifacts.validation.status).toBe("done");
	});

	it("imports the user command instead of the builtin with the same identity", async () => {
		await writeInstalledCommand(USER_COMMANDS_DIR, {
			domain: "zhihu",
			action: "get-hot",
			code: "export default async function() { return { user: true }; }\n",
		});

		const result = await handleCaptureImport("zhihu", "get-hot", {}, baseDir);

		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.capture.name).toBe(defaultWorkspaceName("zhihu", "get-hot"));
		const workspacePath = result.capture.path;
		await expect(readFile(join(workspacePath, "draft", "command.js"), "utf8")).resolves.toContain("user: true");
		await expect(readFile(join(workspacePath, "backup", "command.js"), "utf8")).resolves.toContain("user: true");
		const metadata = await readCaptureYaml(join(workspacePath, "capture.yaml"));
		expect(metadata.sourceType).toBe("user");
	});

	it("derives incremental workspace names when the default name is taken", async () => {
		const baseName = defaultWorkspaceName("zhihu", "get-hot");
		await writeCaptureWorkspace(baseDir, { name: baseName, domain: "example", action: "one" });

		const first = await handleCaptureImport("zhihu", "get-hot", {}, baseDir);
		expect(first.success).toBe(true);
		if (!first.success) return;
		expect(first.capture.name).toBe(`${baseName}-1`);

		await writeCaptureWorkspace(baseDir, { name: `${baseName}-1`, domain: "example", action: "two" });
		const second = await handleCaptureImport("zhihu", "get-hot", {}, baseDir);
		expect(second.success).toBe(true);
		if (!second.success) return;
		expect(second.capture.name).toBe(`${baseName}-2`);
	});

	it("accepts a custom workspace name", async () => {
		const result = await handleCaptureImport("zhihu", "get-hot", { name: "my-maintain" }, baseDir);

		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.capture.name).toBe("my-maintain");
		await expect(
			access(join(baseDir, ".websculpt", "captures", "my-maintain", "capture.yaml")),
		).resolves.toBeUndefined();
	});

	it("rejects a custom name that already exists or is invalid", async () => {
		expect((await handleCaptureImport("zhihu", "get-hot", { name: "my-maintain" }, baseDir)).success).toBe(true);

		const duplicate = await handleCaptureImport("zhihu", "get-hot", { name: "my-maintain" }, baseDir);
		expect(duplicate.success).toBe(false);
		if (!duplicate.success) {
			expect(duplicate.error.code).toBe("ALREADY_EXISTS");
		}

		const invalid = await handleCaptureImport("zhihu", "get-hot", { name: "my_maintain" }, baseDir);
		expect(invalid.success).toBe(false);
		if (!invalid.success) {
			expect(invalid.error.code).toBe("INVALID_CAPTURE_NAME");
		}
	});

	it("rejects an installed command that has no evidence without creating a workspace", async () => {
		await writeInstalledCommand(USER_COMMANDS_DIR, { domain: "test", action: "no-evidence", evidence: null });

		const result = await handleCaptureImport("test", "no-evidence", {}, baseDir);

		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error.code).toBe("EVIDENCE_MISSING");
		await expect(
			access(join(baseDir, ".websculpt", "captures", defaultWorkspaceName("test", "no-evidence"))),
		).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("returns NOT_FOUND when the command is not installed", async () => {
		const result = await handleCaptureImport("nonexistent", "domain", {}, baseDir);

		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error.code).toBe("NOT_FOUND");
	});

	it("writes an empty context document when the installed command has none", async () => {
		await writeInstalledCommand(USER_COMMANDS_DIR, { domain: "test", action: "no-context", context: null });

		const result = await handleCaptureImport("test", "no-context", {}, baseDir);

		expect(result.success).toBe(true);
		if (!result.success) return;
		await expect(readFile(join(result.capture.path, "draft", "context.md"), "utf8")).resolves.toBe("");
	});

	it("copies the runtime-specific entry file", async () => {
		await writeInstalledCommand(USER_COMMANDS_DIR, { domain: "test", action: "py-command", runtime: "python" });

		const result = await handleCaptureImport("test", "py-command", {}, baseDir);

		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.capture.runtime).toBe("python");
		const draftPath = join(result.capture.path, "draft");
		await expect(access(join(draftPath, "command.py"))).resolves.toBeUndefined();
		await expect(access(join(draftPath, "command.js"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("reports the imported validation as stale after a draft edit", async () => {
		const imported = await handleCaptureImport("zhihu", "get-hot", {}, baseDir);
		expect(imported.success).toBe(true);
		if (!imported.success) return;
		await writeFile(
			join(imported.capture.path, "draft", "command.js"),
			"export default async (page, params, cwd, ctx) => { return { modified: true }; };\n",
			"utf8",
		);

		const status = await computeCaptureStatus(imported.capture.name, baseDir);

		expect(status.artifacts.validation.status).toBe("blocked");
		expect(status.artifacts.validation.reason).toContain("changed after last validation");
		expect(status.nextAction).toBe("validate");
	});

	it("keeps the restore fixture metadata equivalent to a real import", async () => {
		const imported = await handleCaptureImport("zhihu", "get-hot", { name: "imported-equivalence" }, baseDir);
		expect(imported.success).toBe(true);
		if (!imported.success) return;
		const importedMetadata = await readCaptureYaml(join(imported.capture.path, "capture.yaml"));

		const { workspacePath } = await writeCaptureWorkspace(baseDir, {
			name: "restore-fixture",
			domain: importedMetadata.domain,
			action: importedMetadata.action,
			runtime: "browser",
			sourceType: importedMetadata.sourceType,
			sourceCommand: importedMetadata.sourceCommand ?? undefined,
			commandLibrarySnapshot: importedMetadata.commandLibrarySnapshot,
		});
		const fixtureMetadata = await readCaptureYaml(join(workspacePath, "capture.yaml"));

		expect({ ...fixtureMetadata, name: importedMetadata.name, createdAt: importedMetadata.createdAt }).toEqual(
			importedMetadata,
		);
	});
});
