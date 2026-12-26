import type { Dirent } from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ResolvedCommand } from "../../../../src/cli/engine/contract.js";
import type { CommandRegistry } from "../../../../src/cli/engine/registry.js";
import { handleCommandExport } from "../../../../src/cli/meta/command/export.js";

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof FsPromises>();
	return {
		...actual,
		copyFile: vi.fn().mockResolvedValue(undefined),
		mkdir: vi.fn().mockResolvedValue(undefined),
		rm: vi.fn().mockResolvedValue(undefined),
		writeFile: vi.fn().mockResolvedValue(undefined),
		access: vi.fn().mockRejectedValue(new Error("ENOENT")),
		readdir: vi.fn().mockResolvedValue([]),
	};
});

function buildMockCommand(domain: string, action: string, source: "user" | "builtin" = "user"): ResolvedCommand {
	return {
		manifest: {
			id: `${domain}-${action}`,
			domain,
			action,
			description: `${domain} ${action} command`,
			runtime: "node",
			parameters: [],
			requiresBrowser: false,
		},
		commandPath: `/home/.websculpt/commands/${domain}/${action}/command.js`,
		source,
		runtime: "node",
	};
}

const registry = {
	listAll: vi.fn<() => ResolvedCommand[]>(() => []),
	find: vi.fn<(domain: string, action: string) => ResolvedCommand | null>(() => null),
} satisfies CommandRegistry;

describe("handleCommandExport identifier resolution", () => {
	const tmpDir = join("/tmp", "websculpt-export-test");

	it("exports all resolved commands when no identifiers are given", async () => {
		const mockCmds = [
			buildMockCommand("notes", "save"),
			buildMockCommand("notes", "delete"),
			buildMockCommand("tasks", "list"),
		];
		registry.listAll.mockReturnValue(mockCmds);

		const result = await handleCommandExport(registry, [], { to: tmpDir });

		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.exported).toHaveLength(3);
			expect(new Set(result.exported)).toEqual(new Set(["notes/save", "notes/delete", "tasks/list"]));
		}
	});

	it("exports only commands in the specified domain", async () => {
		const mockCmds = [
			buildMockCommand("notes", "save"),
			buildMockCommand("notes", "delete"),
			buildMockCommand("tasks", "list"),
		];
		registry.listAll.mockReturnValue(mockCmds);

		const result = await handleCommandExport(registry, ["notes"], { to: tmpDir });

		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.exported).toEqual(["notes/delete", "notes/save"]);
		}
	});

	it("exports a single command by domain/action identifier", async () => {
		const mockCmds = [buildMockCommand("notes", "save"), buildMockCommand("tasks", "list")];
		registry.listAll.mockReturnValue(mockCmds);

		const result = await handleCommandExport(registry, ["notes/save"], { to: tmpDir });

		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.exported).toEqual(["notes/save"]);
		}
	});

	it("returns union of matches for mixed identifiers", async () => {
		const mockCmds = [
			buildMockCommand("notes", "save"),
			buildMockCommand("notes", "delete"),
			buildMockCommand("tasks", "list"),
			buildMockCommand("tasks", "complete"),
		];
		registry.listAll.mockReturnValue(mockCmds);

		const result = await handleCommandExport(registry, ["notes/save", "tasks"], { to: tmpDir });

		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.exported).toHaveLength(3);
			expect(result.exported).toContain("notes/save");
			expect(result.exported).toContain("tasks/list");
			expect(result.exported).toContain("tasks/complete");
		}
	});

	it("returns NO_COMMANDS_MATCHED when no commands match any identifier", async () => {
		registry.listAll.mockReturnValue([]);

		const result = await handleCommandExport(registry, ["nonexistent"], { to: tmpDir });

		expect(result.success).toBe(false);
		if (!result.success) {
			expect(result.error.code).toBe("NO_COMMANDS_MATCHED");
		}
	});

	it("excludes duplicate matches across identifiers", async () => {
		const mockCmds = [buildMockCommand("notes", "save"), buildMockCommand("notes", "delete")];
		registry.listAll.mockReturnValue(mockCmds);

		const result = await handleCommandExport(registry, ["notes", "notes/save"], { to: tmpDir });

		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.exported).toEqual(["notes/delete", "notes/save"]);
		}
	});
});

describe("handleCommandExport directory safety", () => {
	const tmpDir = join("/tmp", "websculpt-export-nonempty");

	it("rejects non-empty target directory", async () => {
		registry.listAll.mockReturnValue([buildMockCommand("notes", "save")]);

		vi.mocked(readdir).mockResolvedValueOnce(["existing-file.txt"] as unknown as Dirent[]);

		const result = await handleCommandExport(registry, [], { to: tmpDir });

		expect(result.success).toBe(false);
		if (!result.success) {
			expect(result.error.code).toBe("DIRECTORY_NOT_EMPTY");
		}
	});
});
