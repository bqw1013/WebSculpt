import type { Command } from "commander";
import { validateSecretsDeclaration } from "../../../infra/secrets/declaration.js";
import {
	type CreateSecretsServiceOptions,
	createSecretsService,
	type DomainCheckResult,
} from "../../../infra/secrets/service.js";
import type { SecretField, ValidationDetail } from "../../../types/index.js";
import type { ResolvedCommand } from "../../engine/contract.js";
import type { CommandRegistry } from "../../engine/registry.js";
import { renderOutput } from "../../output/index.js";
import type { OutputFormat, ValidationErrorResult } from "../../output/types.js";
import { normalizeRuntime } from "../../runtime/index.js";
import {
	renderSecretCheckFailureOutcome,
	renderSecretCheckSuccess,
	type SecretCheckEntry,
	type SecretCheckFailure,
	type SecretCheckSuccess,
} from "./render.js";
import { orderSecretFields, secretFailureResult } from "./shared.js";

/** Required fields per domain plus any declaration validation failures. */
export interface SecretRequirements {
	requirements: Map<string, SecretField[]>;
	invalidCommands: string[];
	details: ValidationDetail[];
}

function dedupeEffectiveCommands(commands: ResolvedCommand[]): ResolvedCommand[] {
	const byCommand = new Map<string, ResolvedCommand>();
	for (const command of commands) {
		const key = `${command.manifest.domain}/${command.manifest.action}`;
		const existing = byCommand.get(key);
		// User commands override builtins with the same domain/action.
		if (!existing || command.source === "user") {
			byCommand.set(key, command);
		}
	}
	return [...byCommand.values()];
}

function orderedFields(fields: Set<SecretField>): SecretField[] {
	return orderSecretFields(fields);
}

/**
 * Resolves the effective registry into per-domain required credential fields.
 *
 * When a domain is given, only that domain is inspected and its record is
 * verified even without a declaration. Otherwise every effective command
 * contributes required fields, while optional-only declarations are skipped.
 * Invalid declarations are reported with the command identity instead of being
 * silently ignored.
 */
export function buildSecretRequirements(commands: ResolvedCommand[], domain?: string): SecretRequirements {
	const effective = dedupeEffectiveCommands(commands);
	const relevant =
		domain === undefined ? effective : effective.filter((command) => command.manifest.domain === domain);

	const invalidCommands: string[] = [];
	const details: ValidationDetail[] = [];
	for (const command of relevant) {
		const errors = validateSecretsDeclaration(command.manifest.secrets, normalizeRuntime(command.manifest.runtime));
		if (errors.length === 0) continue;
		const label = `${command.manifest.domain}/${command.manifest.action}`;
		if (!invalidCommands.includes(label)) invalidCommands.push(label);
		for (const error of errors) {
			details.push({ ...error, message: `${label}: ${error.message}` });
		}
	}

	// Malformed declarations must not be iterated: report validation first.
	if (details.length > 0) {
		return { requirements: new Map(), invalidCommands, details };
	}

	const requirements = new Map<string, SecretField[]>();
	if (domain !== undefined) {
		const fields = new Set<SecretField>();
		for (const command of relevant) {
			for (const field of command.manifest.secrets?.required ?? []) fields.add(field);
		}
		requirements.set(domain, orderedFields(fields));
		return { requirements, invalidCommands, details };
	}

	const byDomain = new Map<string, Set<SecretField>>();
	for (const command of relevant) {
		const required = command.manifest.secrets?.required;
		if (!required || required.length === 0) continue;
		const domainName = command.manifest.domain;
		let fields = byDomain.get(domainName);
		if (!fields) {
			fields = new Set<SecretField>();
			byDomain.set(domainName, fields);
		}
		for (const field of required) fields.add(field);
	}
	for (const [domainName, fields] of byDomain) {
		requirements.set(domainName, orderedFields(fields));
	}
	return { requirements, invalidCommands, details };
}

function validationErrorResult(details: ValidationDetail[], invalidCommands: string[]): ValidationErrorResult {
	return {
		success: false,
		error: {
			code: "VALIDATION_ERROR",
			message: `Invalid secrets declaration(s) in ${invalidCommands.length} command(s): ${invalidCommands.join(", ")}`,
			details,
		},
	};
}

function toCheckResult(results: DomainCheckResult[]): SecretCheckSuccess | SecretCheckFailure {
	const missing = results.filter((result) => result.status === "missing");
	if (missing.length === 0) {
		return {
			success: true,
			backend: "keepassxc",
			results: results.map((result): { domain: string; status: "ok" } => ({
				domain: result.domain,
				status: "ok",
			})),
		};
	}

	const entries = results.map((result): SecretCheckEntry => {
		if (result.status === "ok") {
			return { domain: result.domain, status: "ok" };
		}
		return {
			domain: result.domain,
			status: "missing",
			code: "SECRET_NOT_FOUND",
			...(result.missing && result.missing.length > 0 ? { missing: result.missing } : {}),
		};
	});

	const missingLabel = missing.length === 1 ? "domain" : "domains";
	return {
		success: false,
		backend: "keepassxc",
		error: {
			code: "SECRET_NOT_FOUND",
			message: `Missing required credentials for ${missing.length} ${missingLabel}: ${missing.map((result) => result.domain).join(", ")}`,
		},
		results: entries,
	};
}

/**
 * Builds the `secret check` result.
 *
 * The service is created before registry inspection so a broken configuration
 * reports `SECRETS_UNAVAILABLE` rather than a credential-record problem. The
 * backend is then verified once by `checkAll`; an unavailable backend stops
 * further checks, while one missing domain keeps the other results.
 *
 * @param registry - Command registry supplying effective secret declarations
 * @param domain - Optional domain to restrict checking to
 * @param options - Override options forwarded to the secrets service factory
 */
export async function handleSecretCheck(
	registry: CommandRegistry,
	domain?: string,
	options: CreateSecretsServiceOptions = {},
): Promise<SecretCheckSuccess | SecretCheckFailure | ValidationErrorResult> {
	let service: Awaited<ReturnType<typeof createSecretsService>>;
	try {
		service = await createSecretsService(options);
	} catch (error: unknown) {
		return secretFailureResult(error);
	}

	const { requirements, invalidCommands, details } = buildSecretRequirements(registry.listAll(), domain);
	if (details.length > 0) {
		return validationErrorResult(details, invalidCommands);
	}

	try {
		return toCheckResult(await service.checkAll(requirements));
	} catch (error: unknown) {
		return secretFailureResult(error);
	}
}

/** Registers the `secret check [domain]` sub-command. */
export function registerSecretCheck(group: Command, format: () => OutputFormat, registry: CommandRegistry): void {
	group
		.command("check [domain]")
		.description("Verify KeePassXC credentials and required records")
		.action(async (domain: string | undefined) => {
			renderOutput<SecretCheckSuccess, SecretCheckFailure | ValidationErrorResult>(
				await handleSecretCheck(registry, domain),
				format(),
				renderSecretCheckSuccess,
				renderSecretCheckFailureOutcome,
			);
		});
}
