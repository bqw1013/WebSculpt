import type { ValidationDetail } from "../../../../types/index.js";
import { validateCommandCode } from "./code.js";
import { addValidationError } from "./details.js";
import { validateCommandDocs } from "./docs.js";
import { validateManifestStructure } from "./manifest.js";

/** Input for layered validation of a command source package. */
export interface ValidateCommandSourceInput {
	/** Raw parsed manifest (may be any JSON value). */
	manifest: unknown;
	/** Command source code as a string. */
	code: string;
	/** Whether README.md exists in the source directory. */
	hasReadme: boolean;
	/** Whether context.md exists in the source directory. */
	hasContext: boolean;
	/** Content of README.md for content-quality checks. */
	readmeContent?: string;
	/** Content of context.md for content-quality checks. */
	contextContent?: string;
	/** Expected domain when validating for create/install. */
	expectedDomain?: string;
	/** Expected action when validating for create/install. */
	expectedAction?: string;
}

/**
 * Performs layered validation on a command package.
 *
 * L1: Structure validation (manifest shape, types, consistency).
 * L2: Compliance validation (prohibited code patterns).
 * L3: Contract validation (runtime-specific code requirements).
 * Assets: Completeness warnings for README.md and context.md.
 *
 * Returns a flat array of validation details. Callers determine success/failure
 * by checking for any "error"-level detail.
 */
export function validateCommandSource(input: ValidateCommandSourceInput): ValidationDetail[] {
	const details: ValidationDetail[] = [];

	if (input.manifest === null || typeof input.manifest !== "object") {
		addValidationError(details, "INVALID_MANIFEST", "Manifest must be a non-null object");
		return details;
	}

	const manifest = input.manifest as Record<string, unknown>;

	validateManifestStructure(manifest, details, input.expectedDomain, input.expectedAction);
	validateCommandCode(manifest, input.code, details);
	validateCommandDocs(input.hasReadme, input.hasContext, input.readmeContent, input.contextContent, details);

	return details;
}
