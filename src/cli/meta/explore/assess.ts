import { access, constants } from "node:fs/promises";
import { join } from "node:path";
import type { Command } from "commander";
import { renderOutput } from "../../output/index.js";
import type { MetaCommandError } from "../../output/types.js";
import { auditTrace, parseAssessmentCandidate } from "./lib/explore-audit.js";
import { getExploreWorkspacePath, readExploreYaml, readTraceMd, writeExploreYaml } from "./lib/explore-io.js";
import {
	type ExploreAssessFailedResult,
	type ExploreAssessPassedResult,
	type ExploreAssessResult,
	renderExploreAssessPassedResult,
} from "./render.js";

/**
 * Audits an explore workspace's trace.md and persists the result to explore.yaml.
 *
 * @param baseDir - Directory that holds the project-local `.websculpt` tree
 */
export async function handleExploreAssess(
	name: string,
	baseDir = process.cwd(),
): Promise<ExploreAssessResult | MetaCommandError> {
	try {
		const workspacePath = getExploreWorkspacePath(name, baseDir);

		try {
			await access(workspacePath, constants.F_OK);
		} catch (err: unknown) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code === "ENOENT") {
				return {
					success: false,
					error: {
						code: "NOT_FOUND",
						message: `Explore workspace not found: ${workspacePath}`,
					},
				};
			}
			throw err;
		}

		const traceContent = await readTraceMd(workspacePath);
		if (traceContent === undefined) {
			return {
				success: false,
				error: {
					code: "EXPLORE_AUDIT_FAILED",
					message: "trace.md is missing",
				},
			};
		}

		const audit = auditTrace(traceContent);

		if (!audit.passed) {
			let message = "Audit failed";
			if (audit.missingHeadings.length > 0) {
				message += `; missing headings: ${audit.missingHeadings.join(", ")}`;
			}
			if (audit.emptyHeadings.length > 0) {
				message += `; empty headings: ${audit.emptyHeadings.join(", ")}`;
			}
			if (audit.keywordGaps.length > 0) {
				message += `; keyword gaps: ${audit.keywordGaps.join(", ")}`;
			}
			if (audit.missingSubHeadings.length > 0) {
				message += `; missing subheadings: ${audit.missingSubHeadings.join(", ")}`;
			}
			if (audit.emptySubHeadings.length > 0) {
				message += `; empty subheadings: ${audit.emptySubHeadings.join(", ")}`;
			}

			const errorCode = audit.code ?? "EXPLORE_AUDIT_FAILED";
			const result: ExploreAssessFailedResult = {
				success: false,
				explore: {
					name,
					path: workspacePath,
				},
				error: {
					code: errorCode,
					message,
				},
				audit: {
					missingHeadings: audit.missingHeadings,
					emptyHeadings: audit.emptyHeadings,
					keywordGaps: audit.keywordGaps,
					missingSubHeadings: audit.missingSubHeadings,
					emptySubHeadings: audit.emptySubHeadings,
				},
			};
			return result;
		}

		// Template guidance lives in HTML comments; strip them so placeholder text
		// is not parsed as an assessment.
		const contentWithoutComments = traceContent.replace(/<!--[\s\S]*?-->/g, "");
		const assessmentMatch = contentWithoutComments.match(/##\s+Assessment\n+([\s\S]*?)(?=\n##\s|$)/);
		let captureEligible = false;
		let candidate: string | undefined;

		if (assessmentMatch?.[1]) {
			const assessmentContent = assessmentMatch[1].trim();
			const parsed = parseAssessmentCandidate(assessmentContent);
			if (parsed === "no-candidate") {
				captureEligible = false;
			} else if (parsed !== undefined) {
				captureEligible = true;
				candidate = parsed;
			}
		}

		const exploreYamlPath = join(workspacePath, "explore.yaml");
		const metadata = await readExploreYaml(exploreYamlPath);
		metadata.assessment = {
			status: "passed",
			captureEligible,
			candidate,
			timestamp: new Date().toISOString(),
		};
		await writeExploreYaml(exploreYamlPath, metadata);

		const result: ExploreAssessPassedResult = {
			success: true,
			explore: {
				name,
				path: workspacePath,
			},
			assessment: {
				status: "passed",
				captureEligible,
				candidate,
			},
			next: captureEligible
				? `Candidate command identified: ${candidate}. Present the full contract to the user, record their agreement in "### Confirmation", and then proceed to "websculpt capture new".`
				: "No candidate identified. Explore phase complete without capture.",
		};
		return result;
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			success: false,
			error: { code: "EXPLORE_ASSESS_ERROR", message },
		};
	}
}

/** Registers the `explore assess` sub-command on the explore command group. */
export function registerExploreAssess(group: Command, format: () => "human" | "json"): void {
	group
		.command("assess <name>")
		.description("Audit an explore workspace's trace.md")
		.action(async (name: string) => {
			renderOutput(await handleExploreAssess(name), format(), renderExploreAssessPassedResult);
		});
}
