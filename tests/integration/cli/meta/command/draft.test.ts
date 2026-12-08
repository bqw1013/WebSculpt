import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { handleCommandDraft } from "../../../../../src/cli/meta/command/draft.js";
import { readJsonFile } from "./fixtures.js";

const RESERVED_DOMAINS = ["command", "config", "skill", "daemon", "capture", "scope", "explore", "secret"];

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
	const dirPath = await mkdtemp(join(tmpdir(), "websculpt-command-draft-"));
	tempDirs.push(dirPath);
	return dirPath;
}

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(async (dirPath) => await rm(dirPath, { recursive: true, force: true })));
});

describe("handleCommandDraft with a real draft directory", () => {
	it("writes a node manifest, entry file, README, and context", async () => {
		const baseDir = await createTempDir();
		const draftPath = join(baseDir, "draft");
		const result = await handleCommandDraft("example", "hello", { to: draftPath });

		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.draftPath).toBe(draftPath);
		expect(result.runtime).toBe("node");
		expect(result.files).toEqual(["manifest.json", "command.js", "README.md", "context.md"]);

		expect(await readJsonFile(join(draftPath, "manifest.json"))).toEqual({
			runtime: "node",
			description: "",
			parameters: [],
			requiresBrowser: false,
			authRequired: "unknown",
		});
		expect(await readFile(join(draftPath, "command.js"), "utf8")).toContain("export default async function(params)");
		const readme = await readFile(join(draftPath, "README.md"), "utf8");
		expect(readme).toContain("# example/hello");
		expect(readme).toContain("Generated draft for a `node` runtime command.");
		expect(await readFile(join(draftPath, "context.md"), "utf8")).toContain("## Page Structure");
	});

	it("writes a browser draft with the browser contract and no legacy EMPTY_RESULT guidance", async () => {
		const baseDir = await createTempDir();
		const draftPath = join(baseDir, "draft");
		const result = await handleCommandDraft("zhihu", "articles", { runtime: "browser", to: draftPath });

		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.runtime).toBe("browser");

		expect(await readJsonFile(join(draftPath, "manifest.json"))).toEqual({
			runtime: "browser",
			description: "",
			parameters: [],
			requiresBrowser: true,
			authRequired: "unknown",
		});
		const code = await readFile(join(draftPath, "command.js"), "utf8");
		expect(code).toContain("export default async (page, params, cwd, ctx) => {");
		expect(code).not.toContain("import");
		const readme = await readFile(join(draftPath, "README.md"), "utf8");
		expect(readme).not.toContain("EMPTY_RESULT");
		expect(readme).toContain("## Common Error Codes");
	});

	it("pre-fills manifest parameters and code assignments from --param specs", async () => {
		const baseDir = await createTempDir();
		const draftPath = join(baseDir, "draft");
		const result = await handleCommandDraft("paramtest", "cmd", {
			runtime: "browser",
			to: draftPath,
			param: ["author:required", "limit:default=10"],
		});

		expect(result.success).toBe(true);
		if (!result.success) return;

		const manifest = await readJsonFile<{ parameters: unknown[] }>(join(draftPath, "manifest.json"));
		expect(manifest.parameters).toEqual([
			{ name: "author", required: true },
			{ name: "limit", required: false, default: 10 },
		]);

		const code = await readFile(join(draftPath, "command.js"), "utf8");
		expect(code).toContain("const author = params.author;");
		expect(code).toContain("const limit = parseInt(params.limit, 10);");
	});

	it("rejects every reserved domain without creating a directory", async () => {
		const baseDir = await createTempDir();

		for (const domain of RESERVED_DOMAINS) {
			const result = await handleCommandDraft(domain, "test", { to: join(baseDir, domain) });

			expect(result.success).toBe(false);
			if (!result.success) {
				expect(result.error.code).toBe("RESERVED_DOMAIN");
			}
			await expect(access(join(baseDir, domain))).rejects.toThrow();
		}
	});

	it("refuses an existing draft without --force and replaces it with --force", async () => {
		const baseDir = await createTempDir();
		const draftPath = join(baseDir, "draft");
		await expect(handleCommandDraft("example", "hello", { to: draftPath })).resolves.toMatchObject({
			success: true,
		});
		const stalePath = join(draftPath, "stale.txt");
		await writeFile(stalePath, "stale", "utf8");

		const withoutForce = await handleCommandDraft("example", "hello", { to: draftPath });
		expect(withoutForce.success).toBe(false);
		if (!withoutForce.success) {
			expect(withoutForce.error.code).toBe("ALREADY_EXISTS");
		}
		await expect(readFile(stalePath, "utf8")).resolves.toBe("stale");

		const forced = await handleCommandDraft("example", "hello", { runtime: "browser", force: true, to: draftPath });
		expect(forced.success).toBe(true);
		await expect(access(stalePath)).rejects.toThrow();
		const manifest = await readJsonFile<{ runtime: string }>(join(draftPath, "manifest.json"));
		expect(manifest.runtime).toBe("browser");
	});

	it("returns next steps that target the generated draft path", async () => {
		const baseDir = await createTempDir();
		const draftPath = join(baseDir, "draft");
		const result = await handleCommandDraft("example", "hello", { to: draftPath });

		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.nextSteps).toEqual([
			{ action: "Edit the command entry file to implement your logic", file: "command.js" },
			{ action: "Update manifest.json with description and any additional metadata", file: "manifest.json" },
			{ action: "Update README.md with command description and parameters", file: "README.md" },
			{ action: "Add any design notes or context to context.md", file: "context.md" },
			{
				action: "Validate the draft before creating",
				command: `websculpt command validate --from-dir "${draftPath}"`,
			},
			{
				action: "Create the command from the draft",
				command: `websculpt command create example hello --from-dir "${draftPath}"`,
			},
		]);
	});

	it("warns when the selected runtime is not executable", async () => {
		const baseDir = await createTempDir();
		const draftPath = join(baseDir, "draft");
		const result = await handleCommandDraft("test", "shellcmd", { runtime: "shell", to: draftPath });

		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.files).toContain("command.sh");
		expect(result.warnings).toEqual([
			{
				code: "RUNTIME_NOT_EXECUTABLE",
				message:
					'The "shell" runtime is not yet executable by the CLI. Only "node" and "browser" commands can be run at this time.',
				level: "warning",
			},
		]);
		expect(result.nextSteps.at(-1)?.action).toContain('the "shell" runtime is not yet executable');
	});
});
