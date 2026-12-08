import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getAppVersion,
	readIndex,
	rebuildIndex,
} from "../../../../src/cli/engine/command-discovery/index-persistence.js";
import type { RegistryIndex } from "../../../../src/cli/engine/contract.js";
import {
	clearRegistryCache,
	findCommand,
	type LoadRegistryOptions,
	listAllCommands,
	loadRegistry,
} from "../../../../src/cli/engine/registry.js";
import type { CommandManifest } from "../../../../src/types/index.js";

const APP_VERSION = "9.9.9";
/** A timestamp no rebuild would produce, so index reuse is observable even within one millisecond. */
const REUSE_SENTINEL = "2000-01-01T00:00:00.000Z";

const TRENDING_BUILTIN: CommandSpec = {
	domain: "github",
	action: "get-trending",
	description: "Packaged trending command",
	parameters: [{ name: "limit", default: 10 }],
};
const HOT_BUILTIN: CommandSpec = { domain: "bilibili", action: "get-hot", description: "Packaged hot command" };
const BUILTINS = [HOT_BUILTIN, TRENDING_BUILTIN];
const NOTE_SAVE: CommandSpec = { domain: "notes", action: "save", description: "Save a note" };

interface CommandSpec {
	domain: string;
	action: string;
	description?: string;
	parameters?: CommandManifest["parameters"];
}

interface RegistryFixture {
	/** Index file inside the fixture state directory. */
	indexPath: string;
	/** User command library the registry scans. */
	userCommandsDir: string;
	/** Builtin tree standing in for the packaged builtins. */
	builtinDir: string;
	/** Paths and version injected into the registry under test. */
	options: LoadRegistryOptions;
}

const tempDirs: string[] = [];

beforeEach(() => {
	clearRegistryCache();
});

afterEach(async () => {
	clearRegistryCache();
	await Promise.all(tempDirs.splice(0).map(async (dirPath) => await rm(dirPath, { recursive: true, force: true })));
});

async function createTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

/** Writes a command tree entry the scanner accepts: manifest plus runtime entry file. */
async function writeCommandTree(baseDir: string, spec: CommandSpec): Promise<void> {
	const actionDir = join(baseDir, spec.domain, spec.action);
	await mkdir(actionDir, { recursive: true });
	const manifest: CommandManifest = {
		id: `${spec.domain}-${spec.action}`,
		domain: spec.domain,
		action: spec.action,
		description: spec.description ?? `${spec.domain} ${spec.action}`,
		parameters: spec.parameters ?? [],
		runtime: "node",
		requiresBrowser: false,
	};
	await writeFile(join(actionDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
	await writeFile(join(actionDir, "command.js"), "export default async function() { return {}; }\n", "utf8");
}

async function createFixture(builtins: CommandSpec[], userCommands: CommandSpec[] = []): Promise<RegistryFixture> {
	const root = await createTempDir("websculpt-registry-");
	await mkdir(join(root, "state"), { recursive: true });
	const fixture = {
		indexPath: join(root, "state", "registry-index.json"),
		userCommandsDir: join(root, "user-commands"),
		builtinDir: join(root, "builtin"),
		options: {
			indexPath: join(root, "state", "registry-index.json"),
			userCommandsDir: join(root, "user-commands"),
			builtinDir: join(root, "builtin"),
			appVersion: APP_VERSION,
		},
	};
	for (const builtin of builtins) {
		await writeCommandTree(fixture.builtinDir, builtin);
	}
	for (const userCommand of userCommands) {
		await writeCommandTree(fixture.userCommandsDir, userCommand);
	}
	return fixture;
}

async function readWrittenIndex(fixture: RegistryFixture): Promise<RegistryIndex> {
	return JSON.parse(await readFile(fixture.indexPath, "utf8")) as RegistryIndex;
}

async function writeRawIndex(fixture: RegistryFixture, index: RegistryIndex): Promise<void> {
	await writeFile(fixture.indexPath, JSON.stringify(index, null, 2), "utf8");
}

function identifiers(entries: Array<{ manifest: { domain: string; action: string } }>): string[] {
	return entries.map((entry) => `${entry.manifest.domain}/${entry.manifest.action}`);
}

describe("registry index generation", () => {
	it("writes the index from the packaged builtin tree on first load", async () => {
		const fixture = await createFixture(BUILTINS);

		await loadRegistry(fixture.options);

		const index = await readWrittenIndex(fixture);
		expect(index.formatVersion).toBe(1);
		expect(index.appVersion).toBe(APP_VERSION);
		expect(Number.isNaN(Date.parse(index.generatedAt))).toBe(false);
		expect(identifiers(index.commands)).toEqual(["bilibili/get-hot", "github/get-trending"]);
		expect(index.commands.every((entry) => entry.source === "builtin")).toBe(true);

		const listed = listAllCommands();
		expect(identifiers(listed)).toEqual(["bilibili/get-hot", "github/get-trending"]);
		expect(listed[0]?.commandPath).toBe(join(fixture.builtinDir, "bilibili", "get-hot", "command.js"));
	});

	it("records the package.json version when no version is injected", async () => {
		const fixture = await createFixture(BUILTINS);

		await rebuildIndex({
			indexPath: fixture.indexPath,
			userCommandsDir: fixture.userCommandsDir,
			builtinDir: fixture.builtinDir,
		});

		const index = await readWrittenIndex(fixture);
		expect(index.appVersion).toBe(await getAppVersion());
	});
});

describe("registry index reuse", () => {
	it("reuses a valid index without rewriting it and keeps user commands available", async () => {
		const fixture = await createFixture(BUILTINS, [NOTE_SAVE]);
		await loadRegistry(fixture.options);
		const tagged = await readWrittenIndex(fixture);
		tagged.generatedAt = REUSE_SENTINEL;
		await writeRawIndex(fixture, tagged);

		clearRegistryCache();
		await loadRegistry(fixture.options);

		expect(await readFile(fixture.indexPath, "utf8")).toBe(JSON.stringify(tagged, null, 2));
		const userCommand = listAllCommands().find(
			(command) => command.manifest.domain === "notes" && command.manifest.action === "save",
		);
		expect(userCommand?.source).toBe("user");
		expect(userCommand?.commandPath).toBe(join(fixture.userCommandsDir, "notes", "save", "command.js"));
	});

	it("reuses the index when a user command shadows a drifted builtin", async () => {
		const shadow: CommandSpec = { domain: "github", action: "get-trending", description: "User trending command" };
		const fixture = await createFixture(BUILTINS, [shadow]);
		await loadRegistry(fixture.options);
		const tagged = await readWrittenIndex(fixture);
		expect(tagged.commands.map((entry) => `${entry.source}:${entry.manifest.action}`)).toEqual([
			"builtin:get-hot",
			"user:get-trending",
		]);
		tagged.generatedAt = REUSE_SENTINEL;
		await writeRawIndex(fixture, tagged);

		// The packaged builtin changes while a user command keeps shadowing it.
		await writeCommandTree(fixture.builtinDir, { ...TRENDING_BUILTIN, description: "Drifted packaged command" });

		clearRegistryCache();
		await loadRegistry(fixture.options);

		const reused = await readWrittenIndex(fixture);
		expect(reused.generatedAt).toBe(REUSE_SENTINEL);
		const effective = findCommand("github", "get-trending");
		expect(effective?.source).toBe("user");
		expect(effective?.manifest.description).toBe("User trending command");
		expect(effective?.commandPath).toBe(join(fixture.userCommandsDir, "github", "get-trending", "command.js"));
	});
});

describe("registry index rebuild", () => {
	it("rebuilds from the current command trees when the user library changes", async () => {
		const fixture = await createFixture(BUILTINS);
		await loadRegistry(fixture.options);

		await writeCommandTree(fixture.userCommandsDir, NOTE_SAVE);
		await rebuildIndex(fixture.options);
		const afterAdd = await readWrittenIndex(fixture);
		expect(afterAdd.commands.find((entry) => entry.manifest.domain === "notes")).toEqual(
			expect.objectContaining({ source: "user", manifest: expect.objectContaining({ action: "save" }) }),
		);

		await rm(join(fixture.userCommandsDir, "notes", "save"), { recursive: true, force: true });
		await rebuildIndex(fixture.options);
		const afterRemove = await readWrittenIndex(fixture);
		expect(identifiers(afterRemove.commands)).toEqual(["bilibili/get-hot", "github/get-trending"]);
	});

	it("rebuilds when a same-version builtin manifest drifts", async () => {
		const fixture = await createFixture(BUILTINS);
		await loadRegistry(fixture.options);

		await writeCommandTree(fixture.builtinDir, {
			...TRENDING_BUILTIN,
			description: "Drifted packaged command",
			parameters: [],
		});

		clearRegistryCache();
		await loadRegistry(fixture.options);

		const rebuilt = await readWrittenIndex(fixture);
		expect(
			rebuilt.commands.find(
				(entry) => entry.manifest.domain === "github" && entry.manifest.action === "get-trending",
			)?.manifest.description,
		).toBe("Drifted packaged command");
		expect(findCommand("github", "get-trending")?.manifest.description).toBe("Drifted packaged command");
	});

	it("rebuilds when the recorded app version is stale", async () => {
		const fixture = await createFixture(BUILTINS);
		await loadRegistry(fixture.options);
		const stale = await readWrittenIndex(fixture);
		stale.appVersion = "0.0.0-stale";
		await writeRawIndex(fixture, stale);

		clearRegistryCache();
		await loadRegistry(fixture.options);

		const rebuilt = await readWrittenIndex(fixture);
		expect(rebuilt.appVersion).toBe(APP_VERSION);
		expect(identifiers(rebuilt.commands)).toEqual(["bilibili/get-hot", "github/get-trending"]);
	});
});

describe("registry index recovery", () => {
	it("recovers from a corrupted index file by rebuilding it", async () => {
		const fixture = await createFixture(BUILTINS);
		await loadRegistry(fixture.options);
		await writeFile(fixture.indexPath, "not-json-at-all", "utf8");

		clearRegistryCache();
		await loadRegistry(fixture.options);

		const rebuilt = await readWrittenIndex(fixture);
		expect(rebuilt.formatVersion).toBe(1);
		expect(identifiers(rebuilt.commands)).toEqual(["bilibili/get-hot", "github/get-trending"]);
		expect(listAllCommands()).toHaveLength(BUILTINS.length);
	});

	it("evicts a user command deleted outside the CLI and rewrites the index", async () => {
		const fixture = await createFixture(BUILTINS, [{ domain: "notes", action: "delete", description: "Delete" }]);
		await loadRegistry(fixture.options);
		expect(identifiers(listAllCommands())).toContain("notes/delete");

		await rm(join(fixture.userCommandsDir, "notes", "delete"), { recursive: true, force: true });

		expect(identifiers(listAllCommands())).not.toContain("notes/delete");

		// The eviction rebuild is fire-and-forget; wait for the rewritten index instead of sleeping.
		await vi.waitFor(
			async () => {
				const rebuilt = await readWrittenIndex(fixture);
				expect(rebuilt.commands.some((entry) => entry.source === "user")).toBe(false);
			},
			{ timeout: 5000 },
		);
	});
});

describe("registry index reads", () => {
	it("treats an unparsable index file as missing", async () => {
		const fixture = await createFixture(BUILTINS);
		await writeFile(fixture.indexPath, "{ not json", "utf8");

		await expect(readIndex(fixture.options)).resolves.toBeNull();
	});

	it("treats a document without the required fields as missing", async () => {
		const fixture = await createFixture(BUILTINS);
		await writeFile(fixture.indexPath, JSON.stringify({ formatVersion: 1 }), "utf8");

		await expect(readIndex(fixture.options)).resolves.toBeNull();
	});
});
