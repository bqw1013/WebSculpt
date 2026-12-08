import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeCaptureDraftFingerprint } from "../../src/cli/meta/capture/lib/capture-draft.js";
import {
	getCaptureWorkspacePath,
	readCaptureYaml,
	writeValidationRecord,
} from "../../src/cli/meta/capture/lib/capture-io.js";
import { completeCaptureWorkspace, writeCaptureWorkspace } from "../helpers/capture-workspace.js";
import { installUserCommandPackage } from "../helpers/command-packages.js";
import { createIsolatedHome, parseJsonOutput, removeTempDir, runCli } from "./helpers/cli";
import { notesDeletePackage, notesSavePackage } from "./helpers/commands";

describe("scope", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		await Promise.all(tempDirs.splice(0).map(async (dirPath) => await removeTempDir(dirPath)));
	});

	async function createProject(): Promise<{ homeDir: string; workDir: string }> {
		const homeDir = await createIsolatedHome();
		const workDir = await createIsolatedHome();
		tempDirs.push(homeDir, workDir);
		return { homeDir, workDir };
	}

	function listedIdentifiers(stdout: string): string[] {
		return parseJsonOutput<{ commands: Array<{ domain: string; action: string }> }>(stdout).commands.map(
			(command) => `${command.domain}/${command.action}`,
		);
	}

	it("filters commands and domains by the nearest scope while --all and the domain option still apply", async () => {
		const { homeDir, workDir } = await createProject();
		await installUserCommandPackage(homeDir, notesSavePackage);
		await installUserCommandPackage(homeDir, notesDeletePackage);
		const scopePath = join(workDir, ".websculpt", "scope.json");
		await mkdir(join(workDir, ".websculpt"), { recursive: true });
		await writeFile(scopePath, JSON.stringify({ commands: ["notes/save"] }), "utf8");
		const subDir = join(workDir, "src");
		await mkdir(subDir, { recursive: true });

		// The nearest ancestor scope applies from a nested directory and hides builtins.
		const scoped = await runCli(["command", "list", "--format", "json"], homeDir, { cwd: subDir });
		expect(scoped.exitCode).toBe(0);
		expect(listedIdentifiers(scoped.stdout)).toEqual(["notes/save"]);

		// --all bypasses the scope while the positional domain still filters.
		const allNotes = await runCli(["command", "list", "notes", "--all", "--format", "json"], homeDir, {
			cwd: workDir,
		});
		expect(allNotes.exitCode).toBe(0);
		expect(listedIdentifiers(allNotes.stdout)).toEqual(["notes/delete", "notes/save"]);

		const domains = await runCli(["command", "domains", "--format", "json"], homeDir, { cwd: workDir });
		expect(domains.exitCode).toBe(0);
		expect(parseJsonOutput(domains.stdout)).toEqual({ success: true, domains: ["notes"] });
	});

	it("auto-appends the finalized capture command to the active scope", async () => {
		const { homeDir, workDir } = await createProject();
		await runCli(["scope", "init"], homeDir, { cwd: workDir });

		// Build a validated workspace directly; capture authoring has its own e2e
		// coverage and is only setup for the scope behavior under test here.
		const captureName = "scope-auto-add";
		const captureOptions = {
			name: captureName,
			domain: "example",
			action: "auto" as const,
			runtime: "node" as const,
		};
		await writeCaptureWorkspace(workDir, captureOptions);
		await completeCaptureWorkspace(workDir, captureOptions);
		const workspacePath = getCaptureWorkspacePath(captureName, workDir);
		const metadata = await readCaptureYaml(join(workspacePath, "capture.yaml"));
		await writeValidationRecord(workspacePath, {
			success: true,
			draftFingerprint: await computeCaptureDraftFingerprint(captureName, metadata, workDir),
			timestamp: new Date().toISOString(),
		});

		const finalizeResult = await runCli(["capture", "finalize", captureName, "--format", "json"], homeDir, {
			cwd: workDir,
		});

		expect(finalizeResult.exitCode).toBe(0);
		expect(parseJsonOutput<{ success: boolean }>(finalizeResult.stdout).success).toBe(true);
		const scope = JSON.parse(await readFile(join(workDir, ".websculpt", "scope.json"), "utf8")) as {
			commands: string[];
		};
		expect(scope.commands).toContain("example/auto");
	});
});
