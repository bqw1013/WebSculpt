import { validateSecretsDeclaration } from "../../../../infra/secrets/declaration.js";
import type { ValidationDetail } from "../../../../types/index.js";
import { normalizeRuntime, runtimeRequiresBrowser, VALID_RUNTIMES } from "../../../runtime/index.js";

/**
 * Appends an error-level validation detail to the shared result list.
 *
 * @param details Shared list receiving validation details.
 * @param code Stable validation issue code.
 * @param message Human-readable validation message.
 */
export function addValidationError(details: ValidationDetail[], code: string, message: string): void {
	details.push({ code, message, level: "error" });
}

/**
 * Appends a warning-level validation detail to the shared result list.
 *
 * @param details Shared list receiving validation details.
 * @param code Stable validation issue code.
 * @param message Human-readable validation message.
 */
export function addValidationWarning(details: ValidationDetail[], code: string, message: string): void {
	details.push({ code, message, level: "warning" });
}

/**
 * Validates manifest structure, identity fields, runtime flags, secrets declarations,
 * prerequisites, and parameter definitions.
 *
 * @param manifest Parsed manifest object to validate.
 * @param details Shared list receiving validation details in deterministic order.
 * @param expectedDomain Expected domain for injection simulation.
 * @param expectedAction Expected action for injection simulation.
 */
export function validateManifestStructure(
	manifest: Record<string, unknown>,
	details: ValidationDetail[],
	expectedDomain: string | undefined,
	expectedAction: string | undefined,
): void {
	const rawRuntime = manifest.runtime;
	const runtime = normalizeRuntime(rawRuntime as string | undefined);
	if (typeof rawRuntime === "string" && !(VALID_RUNTIMES as readonly string[]).includes(rawRuntime)) {
		addValidationError(details, "INVALID_RUNTIME", `Runtime must be one of: ${VALID_RUNTIMES.join(", ")}`);
	}

	const id = manifest.id;
	const domain = manifest.domain;
	const action = manifest.action;

	if (expectedDomain !== undefined && expectedAction !== undefined) {
		// Full injection simulation mode: missing fields are warnings, mismatches are errors.
		if (id === undefined || id === null || id === "") {
			addValidationWarning(
				details,
				"MISSING_IDENTITY_FIELDS",
				"Manifest is missing 'id' (will be injected on install)",
			);
		} else if (typeof id !== "string" || id !== `${expectedDomain}-${expectedAction}`) {
			addValidationError(
				details,
				"ID_MISMATCH",
				`Manifest id "${id}" does not match "${expectedDomain}-${expectedAction}"`,
			);
		}

		if (domain === undefined || domain === null || domain === "") {
			addValidationWarning(
				details,
				"MISSING_IDENTITY_FIELDS",
				"Manifest is missing 'domain' (will be injected on install)",
			);
		} else if (typeof domain !== "string" || domain !== expectedDomain) {
			addValidationError(
				details,
				"ID_MISMATCH",
				`Manifest domain "${domain}" does not match expected "${expectedDomain}"`,
			);
		}

		if (action === undefined || action === null || action === "") {
			addValidationWarning(
				details,
				"MISSING_IDENTITY_FIELDS",
				"Manifest is missing 'action' (will be injected on install)",
			);
		} else if (typeof action !== "string" || action !== expectedAction) {
			addValidationError(
				details,
				"ID_MISMATCH",
				`Manifest action "${action}" does not match expected "${expectedAction}"`,
			);
		}
	} else {
		// Preflight mode without domain/action: missing fields are a single warning.
		const missing: string[] = [];
		if (id === undefined || id === null || (typeof id === "string" && id.trim().length === 0)) {
			missing.push("id");
		}
		if (domain === undefined || domain === null || (typeof domain === "string" && domain.trim().length === 0)) {
			missing.push("domain");
		}
		if (action === undefined || action === null || (typeof action === "string" && action.trim().length === 0)) {
			missing.push("action");
		}

		if (missing.length > 0) {
			addValidationWarning(
				details,
				"MISSING_IDENTITY_FIELDS",
				`Manifest is missing identity field(s): ${missing.join(", ")}`,
			);
		}

		// When all identity fields are present, validate consistency.
		if (missing.length === 0 && typeof id === "string" && typeof domain === "string" && typeof action === "string") {
			if (id !== `${domain}-${action}`) {
				addValidationError(details, "ID_MISMATCH", `Manifest id "${id}" does not match "${domain}-${action}"`);
			}
		}
	}

	// Description validation
	if (typeof manifest.description !== "string" || manifest.description.trim().length === 0) {
		addValidationError(details, "MISSING_DESCRIPTION", "Manifest 'description' must be a non-empty string");
	}

	// requiresBrowser validation
	if (!Object.hasOwn(manifest, "requiresBrowser")) {
		addValidationError(details, "MISSING_REQUIRES_BROWSER", "Manifest 'requiresBrowser' is required");
	} else if (typeof manifest.requiresBrowser !== "boolean") {
		addValidationError(details, "INVALID_REQUIRES_BROWSER", "Manifest 'requiresBrowser' must be a boolean");
	} else {
		if (runtimeRequiresBrowser(runtime) && manifest.requiresBrowser !== true) {
			addValidationError(details, "RUNTIME_BROWSER_MISMATCH", "browser runtime requires requiresBrowser: true");
		}
		if (!runtimeRequiresBrowser(runtime) && manifest.requiresBrowser !== false) {
			addValidationError(details, "RUNTIME_BROWSER_MISMATCH", `${runtime} runtime requires requiresBrowser: false`);
		}
	}

	// authRequired validation
	if (Object.hasOwn(manifest, "authRequired")) {
		const auth = manifest.authRequired;
		if (typeof auth !== "string" || !["required", "not-required", "unknown"].includes(auth)) {
			addValidationError(
				details,
				"INVALID_AUTH_REQUIRED",
				'Manifest \'authRequired\' must be one of: "required", "not-required", "unknown"',
			);
		}
	}

	// secrets declaration validation
	if (Object.hasOwn(manifest, "secrets")) {
		details.push(...validateSecretsDeclaration(manifest.secrets, runtime));
	}

	// Prerequisites validation
	const prerequisites = manifest.prerequisites;
	if (prerequisites !== undefined) {
		if (!Array.isArray(prerequisites)) {
			addValidationError(details, "INVALID_PREREQUISITES", "Manifest 'prerequisites' must be an array of strings");
		} else {
			for (let i = 0; i < prerequisites.length; i++) {
				if (typeof prerequisites[i] !== "string") {
					addValidationError(
						details,
						"INVALID_PREREQUISITES",
						`Manifest 'prerequisites' must be an array of strings; element at index ${i} is not a string`,
					);
					break;
				}
			}
		}
	}

	// Parameter validation
	const parameters = manifest.parameters;
	if (parameters !== undefined) {
		if (!Array.isArray(parameters)) {
			addValidationError(details, "INVALID_PARAMETERS", "Manifest 'parameters' must be an array");
		} else {
			const seenNames = new Set<string>();
			for (let i = 0; i < parameters.length; i++) {
				const param = parameters[i];
				if (param === null || typeof param !== "object") {
					addValidationError(details, "INVALID_PARAMETERS", `Parameter at index ${i} must be an object`);
					continue;
				}
				const p = param as Record<string, unknown>;
				if (typeof p.name !== "string" || p.name.trim().length === 0) {
					addValidationError(details, "MISSING_PARAM_NAME", `Parameter at index ${i} is missing a valid 'name'`);
				} else {
					if (seenNames.has(p.name)) {
						addValidationError(details, "DUPLICATE_PARAM_NAME", `Duplicate parameter name: "${p.name}"`);
					}
					seenNames.add(p.name);
				}

				if (p.default !== undefined || p.type !== undefined) {
					if (p.type !== undefined && p.type !== "string" && p.type !== "boolean") {
						addValidationError(
							details,
							"INVALID_PARAM_TYPE",
							`Parameter "${p.name ?? `"index ${i}`}" type must be "string" or "boolean"`,
						);
					} else if (p.default !== undefined) {
						const defaultType = typeof p.default;
						if (p.type === "boolean") {
							if (defaultType !== "boolean") {
								addValidationError(
									details,
									"INVALID_PARAM_DEFAULT",
									`Parameter "${p.name ?? `"index ${i}`}" boolean default must be a boolean`,
								);
							}
						} else if (defaultType !== "string" && defaultType !== "number" && defaultType !== "boolean") {
							addValidationError(
								details,
								"INVALID_PARAM_DEFAULT",
								`Parameter "${p.name ?? `"index ${i}`}" default must be a string, number, or boolean`,
							);
						}
					}
				}
			}
		}
	}
}
