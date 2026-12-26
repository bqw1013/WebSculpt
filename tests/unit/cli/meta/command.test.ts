import type * as FsPromises from "node:fs/promises";
import { access, readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import type { ResolvedCommand } from "../../../../src/cli/engine/contract.js";
import type { CommandRegistry } from "../../../../src/cli/engine/registry.js";
import { handleCommandShow } from "../../../../src/cli/meta/command/show.js";

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof FsPromises>();
	return {
		...actual,
		access: vi.fn(),
		readFile: vi.fn(),
	};
});

function createRegistry(command: ResolvedCommand | null = null): CommandRegistry {
	return {
		listAll: vi.fn(() => (command ? [command] : [])),
		find: vi.fn(() => command),
	};
}

describe("handleCommandShow", () => {
	it("returns NOT_FOUND when command does not exist", async () => {
		const registry = createRegistry();
		const result = await handleCommandShow(registry, "nonexistent", "action");
		expect(result).toEqual({
			success: false,
			error: {
				code: "NOT_FOUND",
				message: 'Command "nonexistent/action" does not exist.',
			},
		});
	});

	it("returns full contract card for an existing command", async () => {
		const registry = createRegistry({
			manifest: {
				id: "example-hello",
				domain: "example",
				action: "hello",
				description: "Say hello",
				runtime: "node",
				parameters: [{ name: "name", required: false, description: "Name to greet" }],
				prerequisites: ["Requires user login"],
				requiresBrowser: false,
			},
			commandPath: "/tmp/commands/example/hello/command.js",
			source: "builtin",
			runtime: "node",
		});
		vi.mocked(access).mockResolvedValue(undefined);

		const result = await handleCommandShow(registry, "example", "hello");
		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.command.id).toBe("example-hello");
		expect(result.command.prerequisites).toContain("Requires user login");
		expect(result.command.assets).toEqual({
			manifest: true,
			readme: true,
			context: true,
			entryFile: true,
		});
	});

	it("merges system prerequisites for browser runtime", async () => {
		const registry = createRegistry({
			manifest: {
				id: "github-get-trending",
				domain: "github",
				action: "get-trending",
				description: "Fetch trending",
				runtime: "browser",
				requiresBrowser: true,
			},
			commandPath: "/tmp/commands/github/get-trending/command.js",
			source: "builtin",
			runtime: "browser",
		});
		vi.mocked(access).mockResolvedValue(undefined);

		const result = await handleCommandShow(registry, "github", "get-trending");
		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.command.prerequisites).toContain("Requires Chrome or Edge running with remote debugging enabled.");
	});

	it("includes declared secret fields from the manifest", async () => {
		const registry = createRegistry({
			manifest: {
				id: "example-login",
				domain: "example",
				action: "login",
				description: "Log in",
				runtime: "browser",
				parameters: [],
				requiresBrowser: true,
				secrets: { required: ["username", "password"], optional: ["totp"] },
			},
			commandPath: "/tmp/commands/example/login/command.js",
			source: "builtin",
			runtime: "browser",
		});
		vi.mocked(access).mockResolvedValue(undefined);

		const result = await handleCommandShow(registry, "example", "login");
		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.command.secrets).toEqual({ required: ["username", "password"], optional: ["totp"] });
	});

	it("omits the secrets field when the manifest does not declare it", async () => {
		const registry = createRegistry({
			manifest: {
				id: "example-hello",
				domain: "example",
				action: "hello",
				description: "Say hello",
				runtime: "node",
				requiresBrowser: false,
			},
			commandPath: "/tmp/commands/example/hello/command.js",
			source: "builtin",
			runtime: "node",
		});
		vi.mocked(access).mockResolvedValue(undefined);

		const result = await handleCommandShow(registry, "example", "hello");
		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.command).not.toHaveProperty("secrets");
	});

	it("returns readmeContent when includeReadme is true and README.md exists", async () => {
		const registry = createRegistry({
			manifest: {
				id: "example-hello",
				domain: "example",
				action: "hello",
				description: "Say hello",
				runtime: "node",
				requiresBrowser: false,
			},
			commandPath: "/tmp/commands/example/hello/command.js",
			source: "builtin",
			runtime: "node",
		});
		vi.mocked(access).mockImplementation(async (path) => {
			if (String(path).endsWith("README.md")) {
				return undefined;
			}
			throw new Error("ENOENT");
		});
		vi.mocked(readFile).mockResolvedValue("# Hello\nUsage info");

		const result = await handleCommandShow(registry, "example", "hello", true);
		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.readmeContent).toBe("# Hello\nUsage info");
	});

	it("omits readmeContent when includeReadme is true but README.md is missing", async () => {
		const registry = createRegistry({
			manifest: {
				id: "example-hello",
				domain: "example",
				action: "hello",
				description: "Say hello",
				runtime: "node",
				requiresBrowser: false,
			},
			commandPath: "/tmp/commands/example/hello/command.js",
			source: "builtin",
			runtime: "node",
		});
		vi.mocked(access).mockRejectedValue(new Error("ENOENT"));

		const result = await handleCommandShow(registry, "example", "hello", true);
		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.readmeContent).toBeUndefined();
	});
});
