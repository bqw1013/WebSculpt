import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { handleCommandValidate } from "../../../../../src/cli/meta/command/validate.js";
import {
	COMPLETE_CONTEXT,
	COMPLETE_README,
	commandManifest,
	NODE_COMMAND_CODE,
	writeCommandFiles,
} from "./fixtures.js";

const RESERVED_DOMAINS = ["command", "config", "skill", "daemon", "capture", "scope", "explore", "secret"];

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
	const dirPath = await mkdtemp(join(tmpdir(), "websculpt-command-validate-"));
	tempDirs.push(dirPath);
	return dirPath;
}

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(async (dirPath) => await rm(dirPath, { recursive: true, force: true })));
});

interface ValidateFailure {
	success: false;
	error: { code: string; message: string; details?: Array<{ code: string; level: string; message: string }> };
}

interface ValidateSuccess {
	success: true;
	warnings?: Array<{ code: string; level: string; message: string }>;
}

function failureCodes(result: ValidateFailure): string[] {
	return (result.error.details ?? []).map((detail) => detail.code);
}

function warningCodes(result: ValidateSuccess): string[] {
	return (result.warnings ?? []).map((warning) => warning.code);
}

describe("handleCommandValidate with a real command package", () => {
	it("accepts a complete package in preflight mode without warnings", async () => {
		const baseDir = await createTempDir();
		const packageDir = await writeCommandFiles(baseDir, "complete", {
			manifest: commandManifest("notes", "save"),
			code: NODE_COMMAND_CODE,
			readme: COMPLETE_README,
			context: COMPLETE_CONTEXT,
		});

		const result = await handleCommandValidate(packageDir);

		expect(result).toEqual({ success: true });
	});

	it("reports missing identity fields and assets as preflight warnings", async () => {
		const baseDir = await createTempDir();
		const packageDir = await writeCommandFiles(baseDir, "partial", {
			manifest: { description: "Partial manifest", parameters: [], runtime: "node", requiresBrowser: false },
			code: NODE_COMMAND_CODE,
		});

		const result = (await handleCommandValidate(packageDir)) as ValidateSuccess;

		expect(result.success).toBe(true);
		expect(warningCodes(result)).toEqual(["MISSING_IDENTITY_FIELDS", "MISSING_README", "MISSING_CONTEXT"]);
	});

	it("treats missing identity fields as warnings during installation simulation", async () => {
		const baseDir = await createTempDir();
		const packageDir = await writeCommandFiles(baseDir, "partial", {
			manifest: { description: "Partial manifest", parameters: [], runtime: "node", requiresBrowser: false },
			code: NODE_COMMAND_CODE,
		});

		const result = (await handleCommandValidate(packageDir, "testdomain", "testaction")) as ValidateSuccess;

		expect(result.success).toBe(true);
		expect(warningCodes(result)).toEqual([
			"MISSING_IDENTITY_FIELDS",
			"MISSING_IDENTITY_FIELDS",
			"MISSING_IDENTITY_FIELDS",
			"MISSING_README",
			"MISSING_CONTEXT",
		]);
	});

	it("rejects every identity mismatch during installation simulation", async () => {
		const baseDir = await createTempDir();
		const packageDir = await writeCommandFiles(baseDir, "mismatch", {
			manifest: commandManifest("wrongdomain", "wrongaction", { id: "wrongdomain-wrongid" }),
			code: NODE_COMMAND_CODE,
			readme: COMPLETE_README,
			context: COMPLETE_CONTEXT,
		});

		const result = (await handleCommandValidate(packageDir, "rightdomain", "rightaction")) as ValidateFailure;

		expect(result.success).toBe(false);
		expect(result.error.code).toBe("VALIDATION_ERROR");
		expect(failureCodes(result)).toEqual(["ID_MISMATCH", "ID_MISMATCH", "ID_MISMATCH"]);
	});

	it("rejects every reserved domain before reading the package", async () => {
		const baseDir = await createTempDir();
		const missingDir = join(baseDir, "missing");

		for (const domain of RESERVED_DOMAINS) {
			const result = (await handleCommandValidate(missingDir, domain, "action")) as ValidateFailure;

			expect(result.success).toBe(false);
			expect(result.error.code).toBe("RESERVED_DOMAIN");
		}
	});

	it("blocks browser code that reads an undeclared credential field", async () => {
		const baseDir = await createTempDir();
		const packageDir = await writeCommandFiles(baseDir, "undeclared", {
			manifest: commandManifest("demo", "login", {
				runtime: "browser",
				requiresBrowser: true,
				secrets: { required: ["username"] },
			}),
			code: 'export default async (page, params, cwd, ctx) => { return ctx.secrets.get("password"); }\n',
			readme: COMPLETE_README,
			context: COMPLETE_CONTEXT,
		});

		const result = (await handleCommandValidate(packageDir)) as ValidateFailure;

		expect(result.success).toBe(false);
		expect(result.error.code).toBe("VALIDATION_ERROR");
		expect(failureCodes(result)).toEqual(["UNDECLARED_SECRET"]);
	});

	it("accepts browser code that reads only declared credential fields", async () => {
		const baseDir = await createTempDir();
		const packageDir = await writeCommandFiles(baseDir, "declared", {
			manifest: commandManifest("demo", "login", {
				runtime: "browser",
				requiresBrowser: true,
				secrets: { required: ["password"], optional: ["totp"] },
			}),
			code: 'export default async (page, params, cwd, ctx) => { return ctx.secrets.get("password"); }\n',
			readme: COMPLETE_README,
			context: COMPLETE_CONTEXT,
		});

		const result = (await handleCommandValidate(packageDir)) as ValidateSuccess;

		expect(result.success).toBe(true);
		expect(warningCodes(result)).not.toContain("UNDECLARED_SECRET");
	});

	it("aggregates L1, L2, and L3 errors into one validation response", async () => {
		const baseDir = await createTempDir();
		const packageDir = await writeCommandFiles(baseDir, "multi-error", {
			manifest: commandManifest("bad-domain", "bad", { id: "bad-domain-wrong-id" }),
			code: "async function() { return e1; }",
			readme: COMPLETE_README,
			context: COMPLETE_CONTEXT,
		});

		const result = (await handleCommandValidate(packageDir, "bad-domain", "bad")) as ValidateFailure;

		expect(result.success).toBe(false);
		expect(result.error.code).toBe("VALIDATION_ERROR");
		expect(failureCodes(result)).toEqual(["ID_MISMATCH", "TEMP_REF_FOUND", "MISSING_EXPORT_DEFAULT"]);
	});

	it("returns INVALID_PACKAGE when the manifest cannot be read", async () => {
		const baseDir = await createTempDir();

		const result = (await handleCommandValidate(baseDir)) as ValidateFailure;

		expect(result.success).toBe(false);
		expect(result.error.code).toBe("INVALID_PACKAGE");
	});
});
