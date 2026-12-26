import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { scanCommands } from "../../../../src/cli/engine/command-discovery/scanner.js";
import type { ResolvedCommand } from "../../../../src/cli/engine/contract.js";
import { getBuiltinCommandsDir } from "../../../../src/cli/engine/paths.js";
import type { CommandRegistry } from "../../../../src/cli/engine/registry.js";
import { filterCommandsByScope, findScope, readScope, writeScope } from "../../../../src/cli/engine/scope.js";
import { buildCommandDomainsResult } from "../../../../src/cli/meta/command/domains.js";
import { buildCommandListResult } from "../../../../src/cli/meta/command/list.js";
import { handleScopeAdd } from "../../../../src/cli/meta/scope/add.js";
import { handleScopeDestroy } from "../../../../src/cli/meta/scope/destroy.js";
import { handleScopeInit } from "../../../../src/cli/meta/scope/init.js";
import { handleScopeRemove } from "../../../../src/cli/meta/scope/remove.js";
import { handleScopeShow } from "../../../../src/cli/meta/scope/show.js";
import type { CommandManifest } from "../../../../src/types/index.js";

const tempDirs: string[] = [];
let builtinCommands: ResolvedCommand[] = [];

const USER_COMMANDS: UserCommandSpec[] = [
	{ domain: "notes", action: "save" },
	{ domain: "notes", action: "delete" },
	{ domain: "shop", action: "checkout" },
];

beforeAll(async () => {
	builtinCommands = await scanCommands(getBuiltinCommandsDir(), "builtin");
});

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(async (dirPath) => await rm(dirPath, { recursive: true, force: true })));
});

interface UserCommandSpec {
	domain: string;
	action: string;
}

interface ScannedProject {
	commands: ResolvedCommand[];
	root: string;
}

async function createTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function scopePathOf(root: string): string {
	return join(root, ".websculpt", "scope.json");
}

async function writeScopeConfig(root: string, commands: string[]): Promise<string> {
	const scopePath = scopePathOf(root);
	await mkdir(join(root, ".websculpt"), { recursive: true });
	await writeFile(scopePath, JSON.stringify({ commands }), "utf8");
	return scopePath;
}

async function readScopeConfig(root: string): Promise<{ commands: string[] }> {
	return JSON.parse(await readFile(scopePathOf(root), "utf8")) as { commands: string[] };
}

async function writeUserCommand(baseDir: string, spec: UserCommandSpec): Promise<void> {
	const actionDir = join(baseDir, spec.domain, spec.action);
	await mkdir(actionDir, { recursive: true });
	const manifest: CommandManifest = {
		id: `${spec.domain}-${spec.action}`,
		domain: spec.domain,
		action: spec.action,
		description: `${spec.domain} ${spec.action}`,
		runtime: "node",
		requiresBrowser: false,
		authRequired: "not-required",
	};
	await writeFile(join(actionDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
	await writeFile(join(actionDir, "command.js"), "export default async function() { return {}; }\n", "utf8");
}

/**
 * Builds a real scanned command list from a temporary user-commands tree and
 * the packaged builtins. Fixture domains do not collide with builtin domains,
 * so the two scans can be concatenated without the registry's user-over-builtin
 * merge.
 */
async function createProject(userCommands: UserCommandSpec[], whitelist?: string[]): Promise<ScannedProject> {
	const root = await createTempDir("websculpt-scope-project-");
	const homeDir = await createTempDir("websculpt-scope-home-");
	const userCommandsDir = join(homeDir, "commands");
	for (const spec of userCommands) {
		await writeUserCommand(userCommandsDir, spec);
	}
	if (whitelist !== undefined) {
		await writeScopeConfig(root, whitelist);
	}
	const scannedUsers = await scanCommands(userCommandsDir, "user");
	return { root, commands: [...builtinCommands, ...scannedUsers] };
}

function identifiers(commands: ResolvedCommand[]): string[] {
	return commands.map((command) => `${command.manifest.domain}/${command.manifest.action}`);
}

function sortedIdentifiers(commands: ResolvedCommand[]): string[] {
	return identifiers(commands).sort();
}

function fakeRegistry(commands: readonly ResolvedCommand[] = []): CommandRegistry {
	return {
		listAll: () => [...commands],
		find: (domain, action) =>
			commands.find((command) => command.manifest.domain === domain && command.manifest.action === action) ?? null,
	};
}

function resolvedCommand(domain: string, action: string): ResolvedCommand {
	return {
		manifest: {
			id: `${domain}-${action}`,
			domain,
			action,
			description: `${domain} ${action}`,
			runtime: "node",
			requiresBrowser: false,
			authRequired: "not-required",
		},
		commandPath: `/tmp/${domain}/${action}/command.js`,
		source: "user",
		runtime: "node",
	};
}

type ErrorCodeResult = { success: true } | { success: false; error: { code: string } };

function errorCodeOf(result: ErrorCodeResult): string | undefined {
	return result.success ? undefined : result.error.code;
}

describe("findScope", () => {
	it("finds the nearest scope while walking up from a nested directory", async () => {
		const project = await createProject([], []);
		const nested = join(project.root, "packages", "app", "src");
		await mkdir(nested, { recursive: true });

		expect(findScope(nested)).toBe(scopePathOf(project.root));
	});

	it("prefers the closest scope when ancestors define nested scopes", async () => {
		const project = await createProject([], []);
		const nestedRoot = join(project.root, "packages");
		await mkdir(nestedRoot, { recursive: true });
		const nestedScopePath = await writeScopeConfig(nestedRoot, []);
		const deep = join(nestedRoot, "app", "src");
		await mkdir(deep, { recursive: true });

		expect(findScope(deep)).toBe(nestedScopePath);
	});

	it("returns null when no ancestor defines a scope", async () => {
		const project = await createProject([]);
		const nested = join(project.root, "src");
		await mkdir(nested, { recursive: true });

		expect(findScope(nested)).toBeNull();
	});
});

describe("filterCommandsByScope with real scanned commands", () => {
	it("returns every command when no scope is configured", async () => {
		const project = await createProject(USER_COMMANDS);

		const filtered = filterCommandsByScope(project.commands, project.root);

		expect(filtered).toHaveLength(project.commands.length);
		expect(sortedIdentifiers(filtered)).toEqual(sortedIdentifiers(project.commands));
	});

	it("keeps only whitelisted commands and omits stale entries", async () => {
		const project = await createProject(USER_COMMANDS, ["notes/save", "notes/missing"]);

		const filtered = filterCommandsByScope(project.commands, project.root);

		expect(identifiers(filtered)).toEqual(["notes/save"]);
	});

	it("returns no commands for an empty whitelist", async () => {
		const project = await createProject(USER_COMMANDS, []);

		expect(filterCommandsByScope(project.commands, project.root)).toEqual([]);
	});

	it("includes whitelisted builtin commands", async () => {
		const project = await createProject([], ["bilibili/get-hot"]);

		const filtered = filterCommandsByScope(project.commands, project.root);

		expect(identifiers(filtered)).toEqual(["bilibili/get-hot"]);
		expect(filtered[0]?.source).toBe("builtin");
	});

	it("falls back to every command when the scope file shape is invalid", async () => {
		const project = await createProject([]);
		await mkdir(join(project.root, ".websculpt"), { recursive: true });
		await writeFile(scopePathOf(project.root), JSON.stringify({ commands: "notes/save" }), "utf8");

		const filtered = filterCommandsByScope(project.commands, project.root);

		expect(filtered).toHaveLength(project.commands.length);
	});

	it("surfaces unparsable scope JSON instead of treating it as absent", async () => {
		const project = await createProject([]);
		await mkdir(join(project.root, ".websculpt"), { recursive: true });
		await writeFile(scopePathOf(project.root), "{ not json", "utf8");

		expect(() => filterCommandsByScope(project.commands, project.root)).toThrow(SyntaxError);
	});

	it("applies an ancestor scope when called from a nested directory", async () => {
		const project = await createProject(USER_COMMANDS, ["notes/save"]);
		const nested = join(project.root, "packages", "app");
		await mkdir(nested, { recursive: true });

		expect(identifiers(filterCommandsByScope(project.commands, nested))).toEqual(["notes/save"]);
	});

	it("applies the closest scope when nested directories define different whitelists", async () => {
		const project = await createProject(USER_COMMANDS, ["notes/save"]);
		const nestedRoot = join(project.root, "packages");
		await mkdir(nestedRoot, { recursive: true });
		await writeScopeConfig(nestedRoot, ["shop/checkout"]);
		const deep = join(nestedRoot, "app");
		await mkdir(deep, { recursive: true });

		expect(identifiers(filterCommandsByScope(project.commands, deep))).toEqual(["shop/checkout"]);
	});
});

describe("command list result over a scoped command set", () => {
	it("returns the full normalized command shape when no domain is given", async () => {
		const project = await createProject(USER_COMMANDS, ["notes/save", "notes/delete", "shop/checkout"]);
		const scoped = filterCommandsByScope(project.commands, project.root);

		const result = buildCommandListResult(scoped);
		const listed = [...result.commands].sort((a, b) =>
			`${a.domain}/${a.action}`.localeCompare(`${b.domain}/${b.action}`),
		);

		expect(result.success).toBe(true);
		expect(listed).toEqual([
			{
				domain: "notes",
				action: "delete",
				type: "user",
				id: "notes-delete",
				description: "notes delete",
				requiresBrowser: false,
				authRequired: "not-required",
			},
			{
				domain: "notes",
				action: "save",
				type: "user",
				id: "notes-save",
				description: "notes save",
				requiresBrowser: false,
				authRequired: "not-required",
			},
			{
				domain: "shop",
				action: "checkout",
				type: "user",
				id: "shop-checkout",
				description: "shop checkout",
				requiresBrowser: false,
				authRequired: "not-required",
			},
		]);
	});

	it("keeps only the requested domain after the scope selection", async () => {
		const project = await createProject(USER_COMMANDS, ["notes/save", "notes/delete", "shop/checkout"]);
		const scoped = filterCommandsByScope(project.commands, project.root);

		const result = buildCommandListResult(scoped, "notes");

		expect(sortedIdentifiersOfList(result)).toEqual(["notes/delete", "notes/save"]);
	});

	it("treats the domain filter as an exact match", async () => {
		const project = await createProject(USER_COMMANDS, ["notes/save"]);
		const scoped = filterCommandsByScope(project.commands, project.root);

		expect(buildCommandListResult(scoped, "note").commands).toEqual([]);
	});
});

describe("command domains result over a scoped command set", () => {
	it("lists sorted unique domains from the scoped commands", async () => {
		const project = await createProject(USER_COMMANDS, [
			"notes/save",
			"notes/delete",
			"shop/checkout",
			"bilibili/get-hot",
		]);
		const scoped = filterCommandsByScope(project.commands, project.root);

		expect(buildCommandDomainsResult(scoped)).toEqual({
			success: true,
			domains: ["bilibili", "notes", "shop"],
		});
	});

	it("omits domains whose whitelist entries have no installed command", async () => {
		const project = await createProject(USER_COMMANDS, ["notes/missing", "shop/checkout"]);
		const scoped = filterCommandsByScope(project.commands, project.root);

		expect(buildCommandDomainsResult(scoped).domains).toEqual(["shop"]);
	});

	it("returns no domains for an empty whitelist", async () => {
		const project = await createProject(USER_COMMANDS, []);
		const scoped = filterCommandsByScope(project.commands, project.root);

		expect(buildCommandDomainsResult(scoped).domains).toEqual([]);
	});
});

describe("scope config persistence", () => {
	it("round-trips a config through writeScope and readScope", async () => {
		const root = await createTempDir("websculpt-scope-persist-");
		const scopePath = join(root, ".websculpt", "nested", "scope.json");

		await writeScope(scopePath, { commands: ["notes/save"] });

		expect(await readFile(scopePath, "utf8")).toBe('{\n  "commands": [\n    "notes/save"\n  ]\n}\n');
		await expect(readScope(scopePath)).resolves.toEqual({
			path: scopePath,
			config: { commands: ["notes/save"] },
		});
	});

	it("rejects a scope file whose shape is invalid", async () => {
		const root = await createTempDir("websculpt-scope-persist-");
		const scopePath = scopePathOf(root);
		await mkdir(join(root, ".websculpt"), { recursive: true });
		await writeFile(scopePath, JSON.stringify({ commands: [1] }), "utf8");

		await expect(readScope(scopePath)).rejects.toThrow(`Invalid scope config at ${scopePath}`);
	});
});

describe("scope show", () => {
	it("reports full visibility when no scope exists", async () => {
		const root = await createTempDir("websculpt-scope-show-");
		const registry = fakeRegistry();

		await expect(handleScopeShow(registry, root)).resolves.toEqual({
			success: true,
			message: "No scope configured in this directory. All commands are visible.",
		});
	});

	it("marks each scoped command using the injected registry", async () => {
		const root = await createTempDir("websculpt-scope-show-");
		await writeScopeConfig(root, ["notes/save", "notes/missing", "shop/checkout"]);
		const registry = fakeRegistry([resolvedCommand("notes", "save"), resolvedCommand("shop", "checkout")]);
		const listAll = vi.spyOn(registry, "listAll");

		await expect(handleScopeShow(registry, root)).resolves.toEqual({
			success: true,
			scopeCommands: [
				{ command: "notes/save", valid: true },
				{ command: "notes/missing", valid: false },
				{ command: "shop/checkout", valid: true },
			],
		});
		expect(listAll).toHaveBeenCalledTimes(1);
	});
});

describe("scope mutation handlers", () => {
	it("creates an empty whitelist and rejects a duplicate init", async () => {
		const root = await createTempDir("websculpt-scope-handler-");

		await expect(handleScopeInit(root)).resolves.toEqual({
			success: true,
			message: `Scope initialized at ${scopePathOf(root)}`,
		});
		expect(await readScopeConfig(root)).toEqual({ commands: [] });

		const duplicate = await handleScopeInit(root);

		expect(duplicate.success).toBe(false);
		expect(errorCodeOf(duplicate)).toBe("SCOPE_ALREADY_EXISTS");
	});

	it("adds and removes identifiers in the nearest scope idempotently", async () => {
		const root = await createTempDir("websculpt-scope-handler-");
		await writeScopeConfig(root, []);
		const nested = join(root, "src");
		await mkdir(nested, { recursive: true });
		const registry = fakeRegistry();

		await expect(handleScopeAdd(registry, nested, "notes/save")).resolves.toEqual({
			success: true,
			message: "Added 1 command(s) to scope.",
		});
		await expect(handleScopeAdd(registry, root, "notes/save")).resolves.toEqual({
			success: true,
			message: "Added 0 command(s) to scope.",
		});
		await handleScopeAdd(registry, root, "notes/delete");
		await handleScopeAdd(registry, root, "shop/checkout");
		expect(await readScopeConfig(root)).toEqual({ commands: ["notes/save", "notes/delete", "shop/checkout"] });

		await expect(handleScopeRemove(root, "notes")).resolves.toEqual({
			success: true,
			message: "Removed 2 command(s) from scope.",
		});
		expect(await readScopeConfig(root)).toEqual({ commands: ["shop/checkout"] });
		await expect(handleScopeRemove(root, "notes/save")).resolves.toEqual({
			success: true,
			message: "Removed 0 command(s) from scope.",
		});
	});

	it("expands a domain from the injected registry in registry order", async () => {
		const root = await createTempDir("websculpt-scope-handler-");
		await writeScopeConfig(root, []);
		const registry = fakeRegistry([
			resolvedCommand("shop", "checkout"),
			resolvedCommand("notes", "delete"),
			resolvedCommand("notes", "save"),
		]);
		const listAll = vi.spyOn(registry, "listAll");

		await expect(handleScopeAdd(registry, root, "notes")).resolves.toEqual({
			success: true,
			message: "Added 2 command(s) to scope.",
		});
		expect(await readScopeConfig(root)).toEqual({ commands: ["notes/delete", "notes/save"] });
		expect(listAll).toHaveBeenCalledTimes(1);
	});

	it("reports NO_SCOPE_FOUND when mutating outside a scope", async () => {
		const root = await createTempDir("websculpt-scope-handler-");
		const registry = fakeRegistry();

		const addResult = await handleScopeAdd(registry, root, "notes/save");
		const removeResult = await handleScopeRemove(root, "notes");

		expect(addResult.success).toBe(false);
		expect(errorCodeOf(addResult)).toBe("NO_SCOPE_FOUND");
		expect(removeResult.success).toBe(false);
		expect(errorCodeOf(removeResult)).toBe("NO_SCOPE_FOUND");
	});

	it("removes the empty .websculpt directory with the scope", async () => {
		const root = await createTempDir("websculpt-scope-handler-");
		await writeScopeConfig(root, ["notes/save"]);

		await handleScopeDestroy(root);

		expect(existsSync(join(root, ".websculpt"))).toBe(false);
	});

	it("reports NO_SCOPE_FOUND when destroying without a scope", async () => {
		const root = await createTempDir("websculpt-scope-handler-");

		const result = await handleScopeDestroy(root);

		expect(result.success).toBe(false);
		expect(errorCodeOf(result)).toBe("NO_SCOPE_FOUND");
	});
});

function sortedIdentifiersOfList(result: ReturnType<typeof buildCommandListResult>): string[] {
	return result.commands.map((command) => `${command.domain}/${command.action}`).sort();
}
