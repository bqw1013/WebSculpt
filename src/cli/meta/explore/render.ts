import { printKeyValue } from "../../output/formatters.js";

/** Result shape for a successful explore workspace creation. */
export interface ExploreNewResult {
	success: true;
	explore: {
		name: string;
		path: string;
		intent: string;
	};
	next: string;
}

/** Renders a successful `explore new` result in human-readable form. */
export function renderExploreNewResult(result: ExploreNewResult): void {
	console.log(`Explore workspace created at ${result.explore.path}`);
	console.log("");
	printKeyValue("name:", result.explore.name);
	printKeyValue("intent:", result.explore.intent);
	console.log("");
	console.log(`Next: ${result.next}`);
}

/** Result shape for a successful explore assess. */
export interface ExploreAssessPassedResult {
	success: true;
	explore: {
		name: string;
		path: string;
	};
	assessment: {
		status: "passed";
		captureEligible: boolean;
		candidate?: string;
	};
	next: string;
}

/** Result shape for a failed explore assess. */
export interface ExploreAssessFailedResult {
	success: false;
	explore: {
		name: string;
		path: string;
	};
	error: {
		code: string;
		message: string;
	};
	audit: {
		missingHeadings: string[];
		emptyHeadings: string[];
		keywordGaps: string[];
		missingSubHeadings: string[];
		emptySubHeadings: string[];
	};
}

/** Union of explore assess results. */
export type ExploreAssessResult = ExploreAssessPassedResult | ExploreAssessFailedResult;

/** Renders a successful explore assessment in human-readable form. */
export function renderExploreAssessPassedResult(result: ExploreAssessPassedResult): void {
	console.log(`Explore assessment for ${result.explore.name}`);
	console.log(`Workspace: ${result.explore.path}`);
	console.log("");
	printKeyValue("status:", result.assessment.status);
	printKeyValue("capture eligible:", result.assessment.captureEligible ? "yes" : "no");
	if (result.assessment.candidate !== undefined) {
		printKeyValue("candidate:", result.assessment.candidate);
	}
	console.log("");
	console.log(`Next: ${result.next}`);
}
