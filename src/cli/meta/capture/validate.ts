import { access, constants } from "node:fs/promises";
import { join } from "node:path";
import type { Command } from "commander";
import { renderOutput } from "../../output/index.js";
import type { MetaCommandError, ValidationErrorResult } from "../../output/types.js";
import { type CommandValidateResult, renderValidationResult } from "../command/render.js";
import { handleCommandValidate } from "../command/validate.js";
import { computeCaptureDraftFingerprint, inspectCaptureDraftManifest } from "./lib/capture-draft.js";
import {
	getCaptureDraftPath,
	getCaptureWorkspacePath,
	readCaptureYaml,
	writeValidationRecord,
} from "./lib/capture-io.js";

/**
 * Handles the `capture validate <name>` command.
 *
 * Wraps `command validate` for the draft directory and persists the result
 * to `validation.json` in the workspace root (success or failure).
 *
 * @param baseDir - Directory that holds the project-local `.websculpt` tree
 */
export async function handleCaptureValidate(
	name: string,
	baseDir = process.cwd(),
): Promise<CommandValidateResult | ValidationErrorResult | MetaCommandError> {
	const workspacePath = getCaptureWorkspacePath(name, baseDir);
	try {
		await access(join(workspacePath, "capture.yaml"), constants.F_OK);
	} catch {
		return {
			success: false,
			error: {
				code: "NOT_FOUND",
				message: `Capture workspace not found: ${workspacePath}`,
			},
		};
	}

	const captureYaml = await readCaptureYaml(join(workspacePath, "capture.yaml"));
	const draftPath = getCaptureDraftPath(name, baseDir);
	const result = await handleCommandValidate(draftPath, captureYaml.domain, captureYaml.action);
	const manifestInspection = await inspectCaptureDraftManifest(draftPath, captureYaml);
	const finalResult: CommandValidateResult | ValidationErrorResult | MetaCommandError =
		result.success && manifestInspection.mismatch !== undefined
			? {
					success: false,
					error: {
						code: "VALIDATION_ERROR",
						message: "Validation failed with 1 error(s)",
						details: [
							{
								code: "MANIFEST_MISMATCH",
								message: manifestInspection.mismatch.message,
								level: "error",
							},
						],
					},
				}
			: result;

	if (finalResult.success) {
		finalResult.message = "Next: capture finalize";
	}

	// Persist validation result so capture status can reference it.
	const validationRecord = {
		success: finalResult.success,
		draftFingerprint: await computeCaptureDraftFingerprint(name, captureYaml, baseDir),
		timestamp: new Date().toISOString(),
		...(finalResult.success
			? { warnings: finalResult.warnings }
			: {
					errors:
						"details" in finalResult.error && Array.isArray(finalResult.error.details)
							? finalResult.error.details
							: undefined,
				}),
	};

	await writeValidationRecord(workspacePath, validationRecord);

	return finalResult;
}

/** Registers the `capture validate` sub-command. */
export function registerCaptureValidate(group: Command, format: () => "human" | "json"): void {
	group
		.command("validate <name>")
		.description("Validate the draft command in a capture workspace")
		.action(async (name: string) => {
			renderOutput(await handleCaptureValidate(name), format(), renderValidationResult);
		});
}
