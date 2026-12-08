import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createIsolatedHome, parseJsonOutput, readJsonFile, removeTempDir, runCli } from "./helpers/cli";

interface DraftPayload {
	success: boolean;
	draftPath: string;
	files: string[];
	runtime: string;
	nextSteps: Array<{ action: string; file?: string; command?: string }>;
	error?: { code: string };
}

describe("command draft", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		await Promise.all(tempDirs.splice(0).map(async (dirPath) => await removeTempDir(dirPath)));
	});

	it("creates a browser draft with declared parameters and actionable next steps", async () => {
		const homeDir = await createIsolatedHome();
		tempDirs.push(homeDir);
		const draftPath = join(homeDir, "drafts", "zhihu-articles");

		const result = await runCli(
			[
				"command",
				"draft",
				"zhihu",
				"articles",
				"--runtime",
				"browser",
				"--param",
				"author:required",
				"--param",
				"limit:default=10",
				"--to",
				draftPath,
				"--format",
				"json",
			],
			homeDir,
		);
		const payload = parseJsonOutput<DraftPayload>(result.stdout);

		expect(result.exitCode).toBe(0);
		expect(payload.success).toBe(true);
		expect(payload.draftPath).toBe(draftPath);
		expect(payload.runtime).toBe("browser");
		expect(payload.files).toEqual(["manifest.json", "command.js", "README.md", "context.md"]);

		const manifest = await readJsonFile<{ parameters: unknown[]; requiresBrowser: boolean }>(
			join(draftPath, "manifest.json"),
		);
		expect(manifest.parameters).toEqual([
			{ name: "author", required: true },
			{ name: "limit", required: false, default: 10 },
		]);
		expect(manifest.requiresBrowser).toBe(true);
		expect(await readFile(join(draftPath, "command.js"), "utf8")).toContain(
			"export default async (page, params, cwd, ctx) => {",
		);
		expect(await readFile(join(draftPath, "README.md"), "utf8")).not.toContain("EMPTY_RESULT");

		const commands = payload.nextSteps.flatMap((step) => step.command ?? []);
		expect(commands).toContain(`websculpt command validate --from-dir "${draftPath}"`);
		expect(commands).toContain(`websculpt command create zhihu articles --from-dir "${draftPath}"`);
	});

	it("reports ALREADY_EXISTS for an existing draft and overwrites it with --force", async () => {
		const homeDir = await createIsolatedHome();
		tempDirs.push(homeDir);
		const draftPath = join(homeDir, "draft");

		const first = await runCli(
			["command", "draft", "example", "hello", "--to", draftPath, "--format", "json"],
			homeDir,
		);
		expect(first.exitCode).toBe(0);

		const second = await runCli(
			["command", "draft", "example", "hello", "--to", draftPath, "--format", "json"],
			homeDir,
		);
		const secondPayload = parseJsonOutput<DraftPayload>(second.stdout);
		expect(second.exitCode).toBe(1);
		expect(secondPayload.success).toBe(false);
		expect(secondPayload.error?.code).toBe("ALREADY_EXISTS");

		const third = await runCli(
			["command", "draft", "example", "hello", "--force", "--to", draftPath, "--format", "json"],
			homeDir,
		);
		expect(third.exitCode).toBe(0);
		expect(parseJsonOutput<DraftPayload>(third.stdout).success).toBe(true);
	});

	it("produces a draft consumable by command create --from-dir", async () => {
		const homeDir = await createIsolatedHome();
		tempDirs.push(homeDir);
		const draftPath = join(homeDir, "draft");

		const draftResult = await runCli(
			["command", "draft", "test", "cmd", "--runtime", "node", "--to", draftPath, "--format", "json"],
			homeDir,
		);
		expect(draftResult.exitCode).toBe(0);

		// The draft leaves the description empty, so fill it before create validates the package.
		const manifestPath = join(draftPath, "manifest.json");
		const manifest = JSON.parse(await readFile(manifestPath, "utf-8"));
		manifest.description = "A test command description";
		await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

		const createResult = await runCli(
			["command", "create", "test", "cmd", "--from-dir", draftPath, "--format", "json"],
			homeDir,
		);
		const createPayload = parseJsonOutput<{ success: boolean; command?: string; error?: { code: string } }>(
			createResult.stdout,
		);

		expect(createResult.exitCode).toBe(0);
		expect(createPayload.success).toBe(true);
		expect(createPayload.command).toBe("test/cmd");
	});
});
