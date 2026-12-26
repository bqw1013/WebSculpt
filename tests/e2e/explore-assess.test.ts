import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { candidateTrace, incompleteTrace, writeExploreWorkspace } from "../helpers/explore-workspace";
import { createIsolatedHome, parseJsonOutput, removeTempDir, runCli } from "./helpers/cli";

interface ExploreAssessPayload {
	explore?: {
		name: string;
		path: string;
	};
	assessment?: {
		status: string;
		captureEligible: boolean;
		candidate?: string;
	};
	audit?: {
		missingHeadings: string[];
		emptyHeadings: string[];
		keywordGaps: string[];
		missingSubHeadings: string[];
		emptySubHeadings: string[];
	};
	error?: {
		code: string;
		message: string;
	};
	next?: string;
	success: boolean;
}

interface ExploreYaml {
	assessment?: {
		status: string;
		captureEligible: boolean;
		candidate?: string;
	};
}

describe("explore assess", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		await Promise.all(tempDirs.splice(0).map(async (dirPath) => await removeTempDir(dirPath)));
	});

	it("passes a candidate trace and persists the assessment", async () => {
		const { homeDir, workDir } = await createExploreTestDirs(tempDirs);
		const { workspacePath } = await writeExploreWorkspace(workDir, { name: "with-candidate" });
		await writeFile(join(workspacePath, "trace.md"), candidateTrace(), "utf8");

		const result = await runExploreAssess(homeDir, workDir, ["with-candidate"]);
		const payload = parseJsonOutput<ExploreAssessPayload>(result.stdout);

		expect(result.exitCode).toBe(0);
		expect(payload.success).toBe(true);
		expect(payload.assessment).toEqual({
			status: "passed",
			captureEligible: true,
			candidate: "example/collect",
		});
		expect(payload.next).toContain("capture new");

		const exploreYaml = parse(await readFile(join(workspacePath, "explore.yaml"), "utf8")) as ExploreYaml;
		expect(exploreYaml.assessment).toMatchObject({
			status: "passed",
			captureEligible: true,
			candidate: "example/collect",
		});
	});

	it("reports the audit gaps with exit 1 when a required section is missing", async () => {
		const { homeDir, workDir } = await createExploreTestDirs(tempDirs);
		const { workspacePath } = await writeExploreWorkspace(workDir, { name: "incomplete" });
		await writeFile(join(workspacePath, "trace.md"), incompleteTrace(), "utf8");

		const result = await runExploreAssess(homeDir, workDir, ["incomplete"]);
		const payload = parseJsonOutput<ExploreAssessPayload>(result.stdout);

		expect(result.exitCode).toBe(1);
		expect(payload.success).toBe(false);
		expect(payload.error?.code).toBe("EXPLORE_AUDIT_FAILED");
		expect(payload.audit?.missingHeadings).toEqual(["Protocol"]);
	});

	it("prints the generic audit error with exit 1 in human mode", async () => {
		const { homeDir, workDir } = await createExploreTestDirs(tempDirs);
		const { workspacePath } = await writeExploreWorkspace(workDir, { name: "incomplete-human" });
		await writeFile(join(workspacePath, "trace.md"), incompleteTrace(), "utf8");

		const result = await runCli(["explore", "assess", "incomplete-human"], homeDir, { cwd: workDir });

		expect(result.exitCode).toBe(1);
		expect(result.stdout.trim()).toBe("EXPLORE_AUDIT_FAILED: Audit failed; missing headings: Protocol");
		expect(result.stdout).not.toContain("Explore assessment failed");
	});

	it("returns NOT_FOUND with exit 1 for a missing workspace", async () => {
		const { homeDir, workDir } = await createExploreTestDirs(tempDirs);

		const result = await runExploreAssess(homeDir, workDir, ["no-such-explore"]);
		const payload = parseJsonOutput<ExploreAssessPayload>(result.stdout);

		expect(result.exitCode).toBe(1);
		expect(payload.success).toBe(false);
		expect(payload.error?.code).toBe("NOT_FOUND");
	});
});

async function createExploreTestDirs(tempDirs: string[]): Promise<{ homeDir: string; workDir: string }> {
	const homeDir = await createIsolatedHome();
	const workDir = await createIsolatedHome();
	tempDirs.push(homeDir, workDir);
	return { homeDir, workDir };
}

async function runExploreAssess(homeDir: string, workDir: string, args: string[]) {
	return await runCli(["explore", "assess", ...args, "--format", "json"], homeDir, { cwd: workDir });
}
