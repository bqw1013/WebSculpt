import { rm, writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { installUserCommandPackage } from "../helpers/command-packages";
import { createIsolatedHome, parseJsonOutput, readJsonFile, removeTempDir, runCli, websculptPath } from "./helpers/cli";
import { type CommandRemoveResult, notesDeletePackage, type RegistryIndex } from "./helpers/commands";

describe("command registry", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		await Promise.all(tempDirs.splice(0).map(async (dirPath) => await removeTempDir(dirPath)));
	});

	// Process-level wiring only: index generation, startup reuse, handler rebuild,
	// and startup recovery. Lifecycle rules (drift, shadowing, staleness, eviction)
	// are covered by tests/integration/cli/engine/registry-index.test.ts.
	describe("registry index", () => {
		it("generates the index on first CLI invocation", async () => {
			const homeDir = await createIsolatedHome();
			tempDirs.push(homeDir);

			const result = await runCli(["command", "list"], homeDir);
			expect(result.exitCode).toBe(0);

			const index = await readJsonFile<RegistryIndex>(websculptPath(homeDir, "registry-index.json"));
			expect(index.formatVersion).toBe(1);
			expect(index.appVersion).toMatch(/^\d+\.\d+\.\d+/);
			expect(index.generatedAt).toBeTruthy();
			expect(index.commands.length).toBeGreaterThan(0);
			expect(index.commands.some((c) => c.source === "builtin")).toBe(true);
		});

		it("reuses an existing valid index on subsequent invocations", async () => {
			const homeDir = await createIsolatedHome();
			tempDirs.push(homeDir);

			await runCli(["command", "list"], homeDir);
			const firstIndex = await readJsonFile<RegistryIndex>(websculptPath(homeDir, "registry-index.json"));

			await runCli(["command", "list"], homeDir);
			const secondIndex = await readJsonFile<RegistryIndex>(websculptPath(homeDir, "registry-index.json"));

			expect(secondIndex.generatedAt).toBe(firstIndex.generatedAt);
			expect(secondIndex.commands.length).toBe(firstIndex.commands.length);
		});

		it("rebuilds the index after command remove", async () => {
			const homeDir = await createIsolatedHome();
			tempDirs.push(homeDir);

			await installUserCommandPackage(homeDir, notesDeletePackage);

			await runCli(["command", "list"], homeDir);
			const beforeIndex = await readJsonFile<RegistryIndex>(websculptPath(homeDir, "registry-index.json"));
			expect(beforeIndex.commands.some((c) => c.manifest.domain === "notes" && c.manifest.action === "delete")).toBe(
				true,
			);

			await runCli(["command", "remove", "notes", "delete"], homeDir);
			const afterIndex = await readJsonFile<RegistryIndex>(websculptPath(homeDir, "registry-index.json"));
			expect(afterIndex.generatedAt).not.toBe(beforeIndex.generatedAt);
			expect(afterIndex.commands.some((c) => c.manifest.domain === "notes" && c.manifest.action === "delete")).toBe(
				false,
			);
		});

		it("recovers a corrupted index by full rescan", async () => {
			const homeDir = await createIsolatedHome();
			tempDirs.push(homeDir);

			await runCli(["command", "list"], homeDir);
			const indexPath = websculptPath(homeDir, "registry-index.json");
			await writeFile(indexPath, "not-json-at-all", "utf8");

			const result = await runCli(["command", "list"], homeDir);
			expect(result.exitCode).toBe(0);

			const index = await readJsonFile<RegistryIndex>(indexPath);
			expect(index.formatVersion).toBe(1);
			expect(index.commands.length).toBeGreaterThan(0);
		});

		it("returns NOT_FOUND when removing a manually deleted user command", async () => {
			const homeDir = await createIsolatedHome();
			tempDirs.push(homeDir);

			await installUserCommandPackage(homeDir, notesDeletePackage);

			// Create the index file first so the removal below exercises lazy eviction.
			await runCli(["command", "list"], homeDir);

			// Manually delete the command directory.
			const actionDir = websculptPath(homeDir, "commands", "notes", "delete");
			await rm(actionDir, { recursive: true, force: true });

			const removeResult = await runCli(["command", "remove", "notes", "delete", "--format", "json"], homeDir);
			const removePayload = parseJsonOutput<CommandRemoveResult>(removeResult.stdout);

			expect(removeResult.exitCode).toBe(1);
			expect(removePayload.success).toBe(false);
			expect(removePayload.error).toEqual(
				expect.objectContaining({
					code: "NOT_FOUND",
				}),
			);
		});
	});
});
