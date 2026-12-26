import type { ValidationDetail } from "../../../../types/index.js";
import { addValidationWarning } from "./manifest.js";

const EXPECTED_README_SECTIONS = ["## Description", "## Parameters", "## Usage"];
const EXPECTED_CONTEXT_SECTIONS = [
	"## Precipitation Background",
	"## Page Structure",
	"## Environment Dependencies",
	"## Failure Signals",
	"## Repair Clues",
	"## Value Assessment",
];

/**
 * Validates command documentation assets and expected README/context sections.
 *
 * @param hasReadme Whether README.md exists in the source directory.
 * @param hasContext Whether context.md exists in the source directory.
 * @param readmeContent Optional README content for section checks.
 * @param contextContent Optional context content for section checks.
 * @param details Shared list receiving validation details in deterministic order.
 */
export function validateCommandDocs(
	hasReadme: boolean,
	hasContext: boolean,
	readmeContent: string | undefined,
	contextContent: string | undefined,
	details: ValidationDetail[],
): void {
	validateAssets(hasReadme, hasContext, details);
	validateDocumentContent(readmeContent, contextContent, details);
}

function validateAssets(hasReadme: boolean, hasContext: boolean, details: ValidationDetail[]): void {
	if (!hasReadme) {
		addValidationWarning(details, "MISSING_README", "README.md is missing from the command package");
	}
	if (!hasContext) {
		addValidationWarning(details, "MISSING_CONTEXT", "context.md is missing from the command package");
	}
}

function validateDocumentContent(
	readmeContent: string | undefined,
	contextContent: string | undefined,
	details: ValidationDetail[],
): void {
	if (readmeContent !== undefined) {
		for (const section of EXPECTED_README_SECTIONS) {
			if (!readmeContent.includes(section)) {
				addValidationWarning(
					details,
					"MISSING_README_SECTION",
					`README.md is missing expected section: ${section.slice(3)}`,
				);
			}
		}
	}

	if (contextContent !== undefined) {
		for (const section of EXPECTED_CONTEXT_SECTIONS) {
			if (!contextContent.includes(section)) {
				addValidationWarning(
					details,
					"MISSING_CONTEXT_SECTION",
					`context.md is missing expected section: ${section.slice(3)}`,
				);
			}
		}
	}
}
