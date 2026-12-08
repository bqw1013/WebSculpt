import { afterEach, describe, expect, it } from "vitest";
import { installUserCommandPackage } from "../helpers/command-packages";
import { createIsolatedHome, parseJsonOutput, removeTempDir, runCli } from "./helpers/cli";
import { notesDeletePackage, notesSavePackage } from "./helpers/commands";

describe("command registry", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		await Promise.all(tempDirs.splice(0).map(async (dirPath) => await removeTempDir(dirPath)));
	});

	describe("command list", () => {
		it("shows builtin commands in a fresh environment", async () => {
			const homeDir = await createIsolatedHome();
			tempDirs.push(homeDir);

			const result = await runCli(["command", "list"], homeDir);

			expect(result.exitCode).toBe(0);
			expect(result.stderr).toBe("");
			expect(result.stdout).toContain("builtin");
		});

		it("shows installed user commands alongside builtins", async () => {
			const homeDir = await createIsolatedHome();
			tempDirs.push(homeDir);

			await installUserCommandPackage(homeDir, notesSavePackage);

			const listResult = await runCli(["command", "list"], homeDir);

			expect(listResult.exitCode).toBe(0);
			expect(listResult.stdout).toContain("builtin");
			expect(listResult.stdout).toContain("user");
			expect(listResult.stdout).toContain("notes");
			expect(listResult.stdout).toContain("save");
		});

		it("returns commands sorted by domain then action alphabetically", async () => {
			const homeDir = await createIsolatedHome();
			tempDirs.push(homeDir);

			const alphaPackage = {
				code: "export default async function() { return { ok: true }; }\n",
				manifest: {
					action: "alpha",
					description: "Alpha command",
					domain: "aaa",
					id: "aaa-alpha",
					parameters: [],
					runtime: "node",
					requiresBrowser: false,
				},
			};
			const zuluPackage = {
				code: "export default async function() { return { ok: true }; }\n",
				manifest: {
					action: "zulu",
					description: "Zulu command",
					domain: "zzz",
					id: "zzz-zulu",
					parameters: [],
					runtime: "node",
					requiresBrowser: false,
				},
			};

			await installUserCommandPackage(homeDir, alphaPackage);
			await installUserCommandPackage(homeDir, zuluPackage);

			const listResult = await runCli(["command", "list", "--format", "json"], homeDir);
			const payload = parseJsonOutput<{
				success: boolean;
				commands: Array<{ domain: string; action: string }>;
			}>(listResult.stdout);

			expect(listResult.exitCode).toBe(0);
			expect(payload.success).toBe(true);

			const keys = payload.commands.map((c) => `${c.domain}/${c.action}`);
			const sortedKeys = [...keys].sort((a, b) => {
				const da = a.split("/")[0];
				const aa = a.split("/")[1];
				const db = b.split("/")[0];
				const ab = b.split("/")[1];
				const domainOrder = da.localeCompare(db);
				return domainOrder !== 0 ? domainOrder : aa.localeCompare(ab);
			});
			expect(keys).toEqual(sortedKeys);
			expect(keys[0]).toMatch(/^aaa\//);
			expect(keys[keys.length - 1]).toMatch(/^zzz\//);
		});
	});

	describe("command list <domain>", () => {
		it("filters commands by exact domain match, preserving the standard fields", async () => {
			const homeDir = await createIsolatedHome();
			tempDirs.push(homeDir);

			await installUserCommandPackage(homeDir, notesSavePackage);
			await installUserCommandPackage(homeDir, notesDeletePackage);

			const result = await runCli(["command", "list", "notes", "--format", "json"], homeDir);
			const payload = parseJsonOutput<{
				success: boolean;
				commands: Array<{
					domain: string;
					action: string;
					type: string;
					id: string;
					description: string;
					requiresBrowser: boolean;
				}>;
			}>(result.stdout);

			expect(result.exitCode).toBe(0);
			expect(payload.success).toBe(true);
			expect(payload.commands.map((c) => `${c.domain}/${c.action}`)).toEqual(["notes/delete", "notes/save"]);
			expect(payload.commands[0]).toEqual(
				expect.objectContaining({
					type: "user",
					id: "notes-delete",
					description: "Delete a note",
					requiresBrowser: false,
				}),
			);
		});

		it("returns an empty list with exit 0 for an unknown domain", async () => {
			const homeDir = await createIsolatedHome();
			tempDirs.push(homeDir);

			const result = await runCli(["command", "list", "unknown-domain", "--format", "json"], homeDir);
			const payload = parseJsonOutput<{ success: boolean; commands: Array<unknown> }>(result.stdout);

			expect(result.exitCode).toBe(0);
			expect(payload.success).toBe(true);
			expect(payload.commands).toHaveLength(0);
		});
	});

	describe("command domains", () => {
		it("lists unique domains sorted alphabetically", async () => {
			const homeDir = await createIsolatedHome();
			tempDirs.push(homeDir);

			await installUserCommandPackage(homeDir, notesSavePackage);
			await installUserCommandPackage(homeDir, notesDeletePackage);

			const result = await runCli(["command", "domains", "--format", "json"], homeDir);
			const payload = parseJsonOutput<{ success: boolean; domains: string[] }>(result.stdout);

			expect(result.exitCode).toBe(0);
			expect(payload.success).toBe(true);
			expect(payload.domains).toEqual([...payload.domains].sort());
			expect(new Set(payload.domains).size).toBe(payload.domains.length);
			expect(payload.domains).toContain("notes");
		});

		it("prints a count header in human mode", async () => {
			const homeDir = await createIsolatedHome();
			tempDirs.push(homeDir);

			const result = await runCli(["command", "domains"], homeDir);

			expect(result.exitCode).toBe(0);
			expect(result.stdout).toMatch(/^Domains \(\d+\):/m);
			expect(result.stdout).toContain("bilibili");
		});
	});
});
