import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { installUserCommandPackage } from "../helpers/command-packages";
import { createIsolatedHome, parseJsonOutput, removeTempDir, runCli, websculptPath } from "./helpers/cli";
import { type CommandRemoveResult, notesDeletePackage, notesSavePackage, writeCommandDir } from "./helpers/commands";

describe("command registry", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		await Promise.all(tempDirs.splice(0).map(async (dirPath) => await removeTempDir(dirPath)));
	});

	describe("user command execution", () => {
		it("executes an installed user command with passed parameters", async () => {
			const homeDir = await createIsolatedHome();
			tempDirs.push(homeDir);

			await installUserCommandPackage(homeDir, notesSavePackage);

			const runResult = await runCli(["notes", "save", "--title", "Draft"], homeDir);
			const runPayload = parseJsonOutput<{
				command: string;
				data: { saved: boolean; title: string };
				success: boolean;
			}>(runResult.stdout);

			expect(runResult.exitCode).toBe(0);
			expect(runPayload).toEqual(
				expect.objectContaining({
					command: "notes/save",
					success: true,
				}),
			);
			expect(runPayload.data).toEqual({
				saved: true,
				title: "Draft",
			});

			const logLines = (await readFile(websculptPath(homeDir, "log.jsonl"), "utf8")).trim().split("\n");
			const lastEntry = JSON.parse(logLines.at(-1) ?? "{}") as Record<string, unknown>;
			expect(lastEntry).toMatchObject({
				domain: "notes",
				action: "save",
				result: { success: true, command: "notes/save", data: { saved: true, title: "Draft" } },
			});
		});

		it("uses the default value when an optional parameter is omitted", async () => {
			const homeDir = await createIsolatedHome();
			tempDirs.push(homeDir);

			const packageWithDefault = {
				code: "export default async function(params) { return { value: params.mode }; }\n",
				manifest: {
					action: "defaulttest",
					description: "Test default parameter",
					domain: "test",
					id: "test-defaulttest",
					parameters: [{ name: "mode", description: "Mode", default: "auto" }],
					runtime: "node",
					requiresBrowser: false,
				},
			};
			await installUserCommandPackage(homeDir, packageWithDefault);

			const runResult = await runCli(["test", "defaulttest"], homeDir);
			const runPayload = parseJsonOutput<{
				command: string;
				data: { value: string };
				success: boolean;
			}>(runResult.stdout);

			expect(runResult.exitCode).toBe(0);
			expect(runPayload.success).toBe(true);
			expect(runPayload.data.value).toBe("auto");
		});

		it("returns exit code 1 when an installed user command fails", async () => {
			const homeDir = await createIsolatedHome();
			tempDirs.push(homeDir);

			await installUserCommandPackage(homeDir, {
				code: 'export default async function() {\n  const error = new Error("missing target");\n  error.code = "NOT_FOUND";\n  throw error;\n}\n',
				manifest: {
					action: "fail",
					description: "Fail with a domain error",
					domain: "test",
					id: "test-fail",
					parameters: [],
					runtime: "node",
					requiresBrowser: false,
				},
			});

			const runResult = await runCli(["test", "fail"], homeDir);
			const runPayload = parseJsonOutput<{
				success: boolean;
				error?: { code: string; message: string };
			}>(runResult.stdout);

			expect(runResult.exitCode).toBe(1);
			expect(runPayload).toMatchObject({
				success: false,
				error: { code: "NOT_FOUND", message: "missing target" },
			});
		});

		it("passes boolean flags as true and omitted flags as false", async () => {
			const homeDir = await createIsolatedHome();
			tempDirs.push(homeDir);

			const booleanPackage = {
				code: "export default async function(params) { return { wait: params.wait }; }\n",
				manifest: {
					action: "waittest",
					description: "Test boolean parameter",
					domain: "test",
					id: "test-waittest",
					parameters: [{ name: "wait", description: "Wait", type: "boolean" as const }],
					runtime: "node" as const,
					requiresBrowser: false,
				},
			};
			await installUserCommandPackage(homeDir, booleanPackage);

			const withFlag = await runCli(["test", "waittest", "--wait"], homeDir);
			expect(parseJsonOutput<{ data: { wait: string } }>(withFlag.stdout).data.wait).toBe("true");

			const withoutFlag = await runCli(["test", "waittest"], homeDir);
			expect(parseJsonOutput<{ data: { wait: string } }>(withoutFlag.stdout).data.wait).toBe("false");
		});
	});

	describe("installed command fixture", () => {
		it("installs the same files as `command create` and stays discoverable after index removal", async () => {
			const packageBody = {
				code: "export default async function(params) { return { ok: true, title: params.title ?? null }; }\n",
				manifest: {
					action: "collect",
					description: "Collect example data",
					domain: "example",
					id: "example-collect",
					parameters: [{ name: "title", description: "Title" }],
					requiresBrowser: false,
					runtime: "node" as const,
				},
			};

			const createdHome = await createIsolatedHome();
			const fixtureHome = await createIsolatedHome();
			tempDirs.push(createdHome, fixtureHome);

			const sourceDir = await writeCommandDir(createdHome, "equivalence-package", packageBody);
			const created = await runCli(
				["command", "create", "example", "collect", "--from-dir", sourceDir, "--format", "json"],
				createdHome,
			);
			expect(created.exitCode).toBe(0);

			await installUserCommandPackage(fixtureHome, packageBody);

			const createdDir = websculptPath(createdHome, "commands", "example", "collect");
			const fixtureDir = websculptPath(fixtureHome, "commands", "example", "collect");
			expect(await listFileNames(fixtureDir)).toEqual(await listFileNames(createdDir));
			for (const fileName of ["manifest.json", "command.js"]) {
				expect(await readFile(join(fixtureDir, fileName), "utf8")).toBe(
					await readFile(join(createdDir, fileName), "utf8"),
				);
			}

			const listResult = await runCli(["command", "list", "example", "--format", "json"], fixtureHome);
			const payload = parseJsonOutput<{ commands?: Array<{ domain: string; action: string }> }>(listResult.stdout);
			expect(payload.commands).toEqual([expect.objectContaining({ domain: "example", action: "collect" })]);
		});
	});

	describe("command remove", () => {
		it("deletes a user command and it disappears from the list", async () => {
			const homeDir = await createIsolatedHome();
			tempDirs.push(homeDir);

			await installUserCommandPackage(homeDir, notesDeletePackage);

			const removeResult = await runCli(["command", "remove", "notes", "delete", "--format", "json"], homeDir);
			const removePayload = parseJsonOutput<CommandRemoveResult>(removeResult.stdout);

			expect(removeResult.exitCode).toBe(0);
			expect(removePayload).toEqual(
				expect.objectContaining({
					command: "notes/delete",
					success: true,
				}),
			);

			const listResult = await runCli(["command", "list"], homeDir);

			expect(listResult.exitCode).toBe(0);
			expect(listResult.stdout).not.toContain("websculpt notes delete");
		});
	});
});

async function listFileNames(dirPath: string): Promise<string[]> {
	return (await readdir(dirPath)).sort();
}
