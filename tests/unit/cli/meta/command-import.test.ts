import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	CommandImportFailureResult,
	CommandImportResult,
	CommandImportSuccessResult,
	CommandImportValidationFailureResult,
} from "../../../../src/cli/meta/command/render.js";
import type { ValidationDetail } from "../../../../src/types/index.js";

vi.mock("../../../../src/cli/meta/lib/command-source-loader.js", () => ({
	isLoadError: vi.fn(),
	loadCommandSource: vi.fn(),
}));

vi.mock("../../../../src/cli/meta/lib/validation/index.js", () => ({
	validateCommandSource: vi.fn(),
}));

vi.mock("../../../../src/cli/engine/command-discovery/index-persistence.js", () => ({
	rebuildIndex: vi.fn(),
}));

vi.mock("../../../../src/cli/meta/lib/command-installation.js", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return { ...actual, installCommand: vi.fn(), planCommandInstallation: vi.fn() };
});

import { rebuildIndex } from "../../../../src/cli/engine/command-discovery/index-persistence.js";
import { handleCommandImport } from "../../../../src/cli/meta/command/import-service.js";
import {
	CommandInstallationError,
	installCommand,
	planCommandInstallation,
} from "../../../../src/cli/meta/lib/command-installation.js";
import { isLoadError, loadCommandSource } from "../../../../src/cli/meta/lib/command-source-loader.js";
import { validateCommandSource } from "../../../../src/cli/meta/lib/validation/index.js";
import { USER_COMMANDS_DIR } from "../../../../src/infra/paths.js";

const packageDirs: string[] = [];

function splitId(id: string): [string, string] {
	const [domain, action] = id.split("/");
	if (!domain || !action) throw new Error(`Invalid command id: ${id}`);
	return [domain, action];
}

/** Creates a package directory whose `commands/<domain>/<action>/manifest.json` files drive discovery. */
async function createPackage(commandIds: string[]): Promise<string> {
	const pkgDir = await mkdtemp(join(tmpdir(), "websculpt-import-unit-"));
	packageDirs.push(pkgDir);
	for (const id of commandIds) {
		const [domain, action] = splitId(id);
		const cmdDir = join(pkgDir, "commands", domain, action);
		await mkdir(cmdDir, { recursive: true });
		await writeFile(join(cmdDir, "manifest.json"), "{}", "utf8");
	}
	return pkgDir;
}

type ImportHandlerResult = Awaited<ReturnType<typeof handleCommandImport>>;

function hasImportResults(result: ImportHandlerResult): result is CommandImportResult {
	return "results" in result;
}

/** Narrows a handler result to the completed import response. */
function importSuccess(result: ImportHandlerResult): CommandImportSuccessResult {
	if (!hasImportResults(result) || !result.success) {
		throw new Error("Expected a completed import with results");
	}
	return result;
}

/** Narrows a handler result to the partial-failure import response. */
function importFailure(result: ImportHandlerResult): CommandImportFailureResult {
	if (!hasImportResults(result) || result.success) {
		throw new Error("Expected a partial import failure with results");
	}
	return result;
}

/** Narrows a handler result to a package validation failure with per-command details. */
function importValidationFailure(result: ImportHandlerResult): CommandImportValidationFailureResult {
	if (result.success || !("perCommandDetails" in result)) {
		throw new Error("Expected a package validation failure with per-command details");
	}
	return result;
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(isLoadError).mockReturnValue(false);
	vi.mocked(loadCommandSource).mockResolvedValue({
		manifest: {},
		code: "",
		hasReadme: true,
		hasContext: true,
	});
	vi.mocked(validateCommandSource).mockReturnValue([]);
	vi.mocked(rebuildIndex).mockResolvedValue(undefined);
});

afterEach(async () => {
	await Promise.all(packageDirs.splice(0).map(async (dir) => await rm(dir, { recursive: true, force: true })));
});

describe("handleCommandImport package validation", () => {
	it("rejects import when --from/commands/ directory is missing", async () => {
		const result = await handleCommandImport({ from: "/nonexistent/path" });

		expect(result.success).toBe(false);
		if (!result.success) {
			expect(result.error.code).toBe("MISSING_COMMANDS_DIR");
		}
	});

	it("still validates package structure in dry-run mode", async () => {
		const result = await handleCommandImport({ from: "/nonexistent/path", dryRun: true });

		expect(result.success).toBe(false);
		if (!result.success) {
			expect(result.error.code).toBe("MISSING_COMMANDS_DIR");
		}
	});

	it("aborts with VALIDATION_ERROR before planning or writing", async () => {
		const pkgDir = await createPackage(["notes/save"]);
		const error: ValidationDetail = { code: "INVALID_PACKAGE", message: "broken", level: "error" };
		vi.mocked(validateCommandSource).mockReturnValue([error]);

		const result = await handleCommandImport({ from: pkgDir });
		const failure = importValidationFailure(result);
		const expectedPayload = {
			success: false,
			error: {
				code: "VALIDATION_ERROR",
				message: "Validation failed for 1 command(s)",
				details: [error],
			},
			perCommandDetails: { "notes/save": [error] },
		};

		expect(failure).toEqual(expectedPayload);
		expect(JSON.parse(JSON.stringify(failure)) as unknown).toEqual(expectedPayload);
		expect(planCommandInstallation).not.toHaveBeenCalled();
		expect(installCommand).not.toHaveBeenCalled();
		expect(rebuildIndex).not.toHaveBeenCalled();
	});
});

describe("handleCommandImport dry-run", () => {
	it("reports planned statuses through the shared plan without staging or writing", async () => {
		const pkgDir = await createPackage(["notes/save", "notes/delete"]);
		vi.mocked(planCommandInstallation).mockResolvedValueOnce("installed").mockResolvedValueOnce("overwritten");

		const result = importSuccess(await handleCommandImport({ from: pkgDir, force: true, dryRun: true }));

		// Discovery returns sorted identifiers.
		expect(result.results).toEqual([
			{ command: "notes/delete", status: "installed" },
			{ command: "notes/save", status: "overwritten" },
		]);
		expect(planCommandInstallation).toHaveBeenNthCalledWith(1, join(USER_COMMANDS_DIR, "notes", "delete"), {
			force: true,
		});
		expect(installCommand).not.toHaveBeenCalled();
		expect(rebuildIndex).not.toHaveBeenCalled();
	});
});

describe("handleCommandImport credential recommendation", () => {
	function mockLoadedManifest(manifest: Record<string, unknown>): void {
		vi.mocked(loadCommandSource).mockResolvedValue({
			manifest,
			code: "",
			hasReadme: true,
			hasContext: true,
		});
	}

	it("recommends secret check after installing a command with required credentials", async () => {
		const pkgDir = await createPackage(["notes/save"]);
		mockLoadedManifest({ secrets: { required: ["username", "password"] } });
		vi.mocked(installCommand).mockResolvedValue("installed");

		const result = importSuccess(await handleCommandImport({ from: pkgDir }));

		expect(result.warnings).toEqual([
			expect.objectContaining({
				code: "SECRETS_CHECK_RECOMMENDED",
				level: "warning",
				message: expect.stringContaining("websculpt secret check"),
			}),
		]);
	});

	it("recommends secret check after overwriting a command with optional credentials", async () => {
		const pkgDir = await createPackage(["notes/save"]);
		mockLoadedManifest({ secrets: { optional: ["totp"] } });
		vi.mocked(installCommand).mockResolvedValue("overwritten");

		const result = importSuccess(await handleCommandImport({ from: pkgDir, force: true }));

		expect(result.warnings).toEqual([expect.objectContaining({ code: "SECRETS_CHECK_RECOMMENDED" })]);
	});

	it("does not recommend when the imported command declares no secrets", async () => {
		const pkgDir = await createPackage(["notes/save"]);
		mockLoadedManifest({});
		vi.mocked(installCommand).mockResolvedValue("installed");

		const result = importSuccess(await handleCommandImport({ from: pkgDir }));

		expect(result.warnings).toBeUndefined();
	});

	it("does not recommend for an empty secrets declaration", async () => {
		const pkgDir = await createPackage(["notes/save"]);
		mockLoadedManifest({ secrets: { required: [], optional: [] } });
		vi.mocked(installCommand).mockResolvedValue("installed");

		const result = importSuccess(await handleCommandImport({ from: pkgDir }));

		expect(result.warnings).toBeUndefined();
	});

	it("does not recommend when the secret-aware command is skipped", async () => {
		const pkgDir = await createPackage(["notes/save"]);
		mockLoadedManifest({ secrets: { required: ["password"] } });
		vi.mocked(installCommand).mockResolvedValue("skipped");

		const result = importSuccess(await handleCommandImport({ from: pkgDir }));

		expect(result.warnings).toBeUndefined();
	});

	it("does not recommend during a dry-run", async () => {
		const pkgDir = await createPackage(["notes/save"]);
		mockLoadedManifest({ secrets: { required: ["password"] } });
		vi.mocked(planCommandInstallation).mockResolvedValue("installed");

		const result = importSuccess(await handleCommandImport({ from: pkgDir, dryRun: true }));

		expect(result.warnings).toBeUndefined();
		expect(installCommand).not.toHaveBeenCalled();
	});

	it("does not attach a recommendation to a failed import", async () => {
		const pkgDir = await createPackage(["notes/save"]);
		mockLoadedManifest({ secrets: { required: ["password"] } });
		vi.mocked(installCommand).mockRejectedValue(
			new CommandInstallationError("staging", { cause: new Error("no space") }),
		);

		const failure = importFailure(await handleCommandImport({ from: pkgDir }));

		expect(failure).not.toHaveProperty("warnings");
	});
});

describe("handleCommandImport write outcomes", () => {
	it("maps a middle write failure to failed and marks the remaining commands not attempted", async () => {
		const pkgDir = await createPackage(["a/x", "b/y", "c/z"]);
		vi.mocked(installCommand)
			.mockResolvedValueOnce("installed")
			.mockRejectedValueOnce(new CommandInstallationError("commit", { cause: new Error("disk full") }));

		const failure = importFailure(await handleCommandImport({ from: pkgDir }));

		expect(failure.error.code).toBe("IMPORT_ERROR");
		expect(failure.error.message).toContain("b/y");
		expect(failure.results).toEqual([
			{ command: "a/x", status: "installed" },
			{
				command: "b/y",
				status: "failed",
				error: { code: "INSTALL_ERROR", message: "Unable to commit the new command version: disk full" },
			},
			{ command: "c/z", status: "not_attempted" },
		]);
		expect(installCommand).toHaveBeenNthCalledWith(
			1,
			join(pkgDir, "commands", "a", "x"),
			join(USER_COMMANDS_DIR, "a", "x"),
			{
				force: false,
			},
		);
		expect(installCommand).toHaveBeenCalledTimes(2);
		expect(rebuildIndex).toHaveBeenCalledTimes(1);
	});

	it("keeps the recovery path on a failed entry when the previous version was preserved", async () => {
		const pkgDir = await createPackage(["notes/save"]);
		vi.mocked(installCommand).mockRejectedValue(
			new CommandInstallationError("rollback", {
				cause: new Error("commit failed"),
				recoveryPath: "/tmp/.websculpt/import-abc/backup",
				recoveryCause: new Error("restore failed"),
			}),
		);

		const failure = importFailure(await handleCommandImport({ from: pkgDir, force: true }));

		expect(failure.results[0]).toMatchObject({
			command: "notes/save",
			status: "failed",
			recoveryPath: "/tmp/.websculpt/import-abc/backup",
		});
	});

	it("does not rebuild the index when the first command fails", async () => {
		const pkgDir = await createPackage(["a/x", "b/y"]);
		vi.mocked(installCommand).mockRejectedValue(
			new CommandInstallationError("staging", { cause: new Error("no space") }),
		);

		const failure = importFailure(await handleCommandImport({ from: pkgDir }));

		expect(failure.results).toEqual([
			{
				command: "a/x",
				status: "failed",
				error: { code: "INSTALL_ERROR", message: "Unable to copy command files: no space" },
			},
			{ command: "b/y", status: "not_attempted" },
		]);
		expect(rebuildIndex).not.toHaveBeenCalled();
	});

	it("rebuilds the index even when every command is skipped", async () => {
		const pkgDir = await createPackage(["a/x", "b/y"]);
		vi.mocked(installCommand).mockResolvedValue("skipped");

		const result = importSuccess(await handleCommandImport({ from: pkgDir }));

		expect(result.results.map((entry) => entry.status)).toEqual(["skipped", "skipped"]);
		expect(rebuildIndex).toHaveBeenCalledTimes(1);
	});

	it("keeps file outcomes when index rebuild fails", async () => {
		const pkgDir = await createPackage(["a/x"]);
		vi.mocked(installCommand).mockResolvedValue("installed");
		vi.mocked(rebuildIndex).mockRejectedValue(new Error("index unavailable"));

		const result = importSuccess(await handleCommandImport({ from: pkgDir }));

		expect(result.results).toEqual([{ command: "a/x", status: "installed" }]);
	});
});
