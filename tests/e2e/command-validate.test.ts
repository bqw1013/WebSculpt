import { afterEach, describe, expect, it } from "vitest";
import { createIsolatedHome, parseJsonOutput, removeTempDir, runCli } from "./helpers/cli";
import { type CommandPackageBody, notesSavePackage, writeCommandDir } from "./helpers/commands";

interface ValidatePayload {
	success: boolean;
	warnings?: Array<{ code: string; level: string }>;
	error?: { code: string; details?: Array<{ code: string; level: string }> };
}

const multiLayerErrorPackage: CommandPackageBody = {
	code: "async function() { return e1; }",
	manifest: {
		action: "bad",
		description: "Bad command",
		domain: "bad-domain",
		id: "bad-domain-wrong-id",
		parameters: [],
		runtime: "node",
		requiresBrowser: false,
	},
};

describe("command validate", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		await Promise.all(tempDirs.splice(0).map(async (dirPath) => await removeTempDir(dirPath)));
	});

	it("validates a command directory and reports completeness warnings in JSON", async () => {
		const homeDir = await createIsolatedHome();
		tempDirs.push(homeDir);
		const commandDirPath = await writeCommandDir(homeDir, "no-assets-dir", notesSavePackage);

		const result = await runCli(["command", "validate", "--from-dir", commandDirPath, "--format", "json"], homeDir);
		const payload = parseJsonOutput<ValidatePayload>(result.stdout);

		expect(result.exitCode).toBe(0);
		expect(payload.success).toBe(true);
		expect(payload.warnings).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: "MISSING_README", level: "warning" }),
				expect.objectContaining({ code: "MISSING_CONTEXT", level: "warning" }),
			]),
		);
	});

	it("reports aggregated validation errors with exit 1 during installation simulation", async () => {
		const homeDir = await createIsolatedHome();
		tempDirs.push(homeDir);
		const commandDirPath = await writeCommandDir(homeDir, "multi-error-dir", multiLayerErrorPackage);

		const result = await runCli(
			["command", "validate", "--from-dir", commandDirPath, "bad-domain", "bad", "--format", "json"],
			homeDir,
		);
		const payload = parseJsonOutput<ValidatePayload>(result.stdout);

		expect(result.exitCode).toBe(1);
		expect(payload.success).toBe(false);
		expect(payload.error?.code).toBe("VALIDATION_ERROR");
		const codes = (payload.error?.details ?? []).map((detail) => detail.code);
		expect(codes).toEqual(["ID_MISMATCH", "TEMP_REF_FOUND", "MISSING_EXPORT_DEFAULT"]);
	});
});
