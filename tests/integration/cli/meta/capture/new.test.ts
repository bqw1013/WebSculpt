import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateEvidenceTemplate } from "../../../../../src/cli/meta/capture/lib/capture-draft.js";
import { readCaptureYaml } from "../../../../../src/cli/meta/capture/lib/capture-io.js";
import { handleCaptureNew } from "../../../../../src/cli/meta/capture/new.js";
import { writeInstalledCommand } from "../../../../helpers/command-packages.js";

const WEBSCULPT_HOME = join(homedir(), ".websculpt");
const USER_COMMANDS_DIR = join(WEBSCULPT_HOME, "commands");

let baseDir: string;

beforeEach(async () => {
	await rm(WEBSCULPT_HOME, { recursive: true, force: true });
	await mkdir(WEBSCULPT_HOME, { recursive: true });
	baseDir = await mkdtemp(join(tmpdir(), "websculpt-capture-new-base-"));
});

afterEach(async () => {
	await rm(baseDir, { recursive: true, force: true });
});

describe("handleCaptureNew", () => {
	it("writes capture metadata, the evidence template, and the node draft skeleton", async () => {
		const result = await handleCaptureNew(
			"my-capture",
			{ domain: "example", action: "collect", runtime: "node" },
			baseDir,
		);

		expect(result.success).toBe(true);
		if (!result.success) return;

		const workspacePath = join(baseDir, ".websculpt", "captures", "my-capture");
		const draftPath = join(workspacePath, "draft");
		expect(result.capture).toEqual({
			name: "my-capture",
			path: workspacePath,
			domain: "example",
			action: "collect",
			runtime: "node",
		});
		expect(result.next).toBe("websculpt capture status my-capture");
		expect(result.summary.duplicateWarning).toBeUndefined();
		expect(result.warnings).toBeUndefined();

		const metadata = await readCaptureYaml(join(workspacePath, "capture.yaml"));
		expect(metadata).toEqual({
			name: "my-capture",
			domain: "example",
			action: "collect",
			runtime: "node",
			createdAt: expect.any(String),
			schema: "command-capture",
			commandLibrarySnapshot: {
				totalCommands: expect.any(Number),
				sameDomainCommands: [],
				nameConflict: false,
			},
			repairOf: null,
			sourceCommand: null,
			supersedes: null,
		});
		expect(Number.isNaN(Date.parse(metadata.createdAt))).toBe(false);
		expect(metadata.commandLibrarySnapshot.totalCommands).toBeGreaterThan(0);

		await expect(readFile(join(workspacePath, "evidence.md"), "utf8")).resolves.toBe(
			generateEvidenceTemplate(metadata),
		);

		const manifest = JSON.parse(await readFile(join(draftPath, "manifest.json"), "utf8")) as unknown;
		expect(manifest).toEqual({
			id: "example-collect",
			domain: "example",
			action: "collect",
			runtime: "node",
			description: "",
			parameters: [],
			requiresBrowser: false,
			authRequired: "unknown",
		});
		const command = await readFile(join(draftPath, "command.js"), "utf8");
		expect(command).toContain("export default async function(params)");
		expect(command).toContain("TODO: implement command logic");
		expect(await readFile(join(draftPath, "README.md"), "utf8")).toContain("# example/collect");
		expect(await readFile(join(draftPath, "context.md"), "utf8")).toContain("# Context");
	});

	it("writes browser templates with the browser handler signature", async () => {
		const result = await handleCaptureNew(
			"browser-capture",
			{ domain: "example", action: "browse", runtime: "browser" },
			baseDir,
		);

		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.capture.runtime).toBe("browser");

		const draftPath = join(baseDir, ".websculpt", "captures", "browser-capture", "draft");
		const command = await readFile(join(draftPath, "command.js"), "utf8");
		expect(command).toContain("export default async (page, params, cwd, ctx)");
		expect(command).toContain("TODO: implement command logic using page");
		const manifest = JSON.parse(await readFile(join(draftPath, "manifest.json"), "utf8")) as {
			requiresBrowser: boolean;
		};
		expect(manifest.requiresBrowser).toBe(true);
		expect(await readFile(join(draftPath, "README.md"), "utf8")).not.toContain("EMPTY_RESULT");
	});

	it("warns instead of failing when a builtin command has the same identity", async () => {
		const result = await handleCaptureNew(
			"github-trending",
			{ domain: "github", action: "get-trending", runtime: "browser" },
			baseDir,
		);

		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.commandLibrarySnapshot.nameConflict).toBe(true);
		expect(result.commandLibrarySnapshot.conflictSource).toBe("builtin");
		expect(result.commandLibrarySnapshot.sameDomainCommands).toContain("github/get-trending");
		expect(result.warnings).toContainEqual(expect.objectContaining({ code: "BUILTIN_OVERRIDE", level: "warning" }));
		expect(result.summary.duplicateWarning).toContain("github/get-trending");
	});

	it("rejects names that do not match the capture slug rule", async () => {
		for (const name of ["my capture", "MyCapture"]) {
			const result = await handleCaptureNew(
				name,
				{ domain: "example", action: "collect", runtime: "node" },
				baseDir,
			);

			expect(result.success).toBe(false);
			if (result.success) continue;
			expect(result.error.code).toBe("INVALID_CAPTURE_NAME");
		}
	});

	it("rejects domains reserved for meta commands", async () => {
		for (const domain of ["capture", "secret"]) {
			const result = await handleCaptureNew(
				`${domain}-domain`,
				{ domain, action: "sync", runtime: "node" },
				baseDir,
			);

			expect(result.success).toBe(false);
			if (result.success) continue;
			expect(result.error.code).toBe("RESERVED_DOMAIN");
		}
	});

	it("requires both a domain and an action", async () => {
		const result = await handleCaptureNew("missing-options", { runtime: "node" }, baseDir);

		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error.code).toBe("MISSING_REQUIRED_OPTION");
	});

	it("rejects an existing workspace unless force is set, and force replaces its files", async () => {
		const options = { domain: "example", action: "collect", runtime: "node" };
		expect((await handleCaptureNew("repeat-capture", options, baseDir)).success).toBe(true);

		const duplicate = await handleCaptureNew("repeat-capture", options, baseDir);
		expect(duplicate.success).toBe(false);
		if (!duplicate.success) {
			expect(duplicate.error.code).toBe("CAPTURE_ALREADY_EXISTS");
		}

		const workspacePath = join(baseDir, ".websculpt", "captures", "repeat-capture");
		await writeFile(join(workspacePath, "obsolete.txt"), "obsolete", "utf8");

		const forced = await handleCaptureNew("repeat-capture", { ...options, force: true }, baseDir);
		expect(forced.success).toBe(true);
		await expect(readFile(join(workspacePath, "obsolete.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
		await expect(readFile(join(workspacePath, "capture.yaml"), "utf8")).resolves.toContain("repeat-capture");
	});

	it("rejects an existing user command unless force is set", async () => {
		await writeInstalledCommand(USER_COMMANDS_DIR, { domain: "notes", action: "save" });

		const result = await handleCaptureNew(
			"notes-save",
			{ domain: "notes", action: "save", runtime: "node" },
			baseDir,
		);
		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error.code).toBe("COMMAND_ALREADY_EXISTS");

		const forced = await handleCaptureNew(
			"notes-save",
			{ domain: "notes", action: "save", runtime: "node", force: true },
			baseDir,
		);
		expect(forced.success).toBe(true);
		if (!forced.success) return;
		expect(forced.commandLibrarySnapshot.conflictSource).toBe("user");
	});

	it("lists every same-domain command in sorted order", async () => {
		await writeInstalledCommand(USER_COMMANDS_DIR, { domain: "demo", action: "beta" });
		await writeInstalledCommand(USER_COMMANDS_DIR, { domain: "demo", action: "alpha" });

		const result = await handleCaptureNew("demo-gamma", { domain: "demo", action: "gamma" }, baseDir);

		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.commandLibrarySnapshot.sameDomainCommands).toEqual(["demo/alpha", "demo/beta"]);
		expect(result.commandLibrarySnapshot.nameConflict).toBe(false);
	});

	it("normalizes an unsupported runtime name to node without a warning", async () => {
		const result = await handleCaptureNew(
			"unknown-runtime",
			{ domain: "example", action: "collect", runtime: "ruby" },
			baseDir,
		);

		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.capture.runtime).toBe("node");
		expect(result.warnings).toBeUndefined();
	});

	it("warns when the requested runtime cannot be executed yet", async () => {
		const result = await handleCaptureNew(
			"shell-capture",
			{ domain: "example", action: "collect", runtime: "shell" },
			baseDir,
		);

		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.capture.runtime).toBe("shell");
		expect(result.warnings).toContainEqual(
			expect.objectContaining({ code: "RUNTIME_NOT_EXECUTABLE", level: "warning" }),
		);
		await expect(
			readFile(join(baseDir, ".websculpt", "captures", "shell-capture", "draft", "command.sh"), "utf8"),
		).resolves.toContain("#!/bin/sh");
	});
});
