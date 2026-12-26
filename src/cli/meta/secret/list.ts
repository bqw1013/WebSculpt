import type { Command } from "commander";
import { type CreateSecretsServiceOptions, createSecretsService } from "../../../infra/secrets/service.js";
import { renderOutput } from "../../output/index.js";
import type { OutputFormat } from "../../output/types.js";
import { renderSecretList, type SecretCommandFailure, type SecretListResult } from "./render.js";
import { compareSecretDomains, orderSecretFields, secretFailureResult } from "./shared.js";

/**
 * Builds the `secret list` result from the configured backend.
 *
 * Entries are sorted by domain and expose only field names, never values.
 */
export async function handleSecretList(
	options: CreateSecretsServiceOptions = {},
): Promise<SecretListResult | SecretCommandFailure> {
	try {
		const service = await createSecretsService(options);
		const entries = await service.list();
		const result: SecretListResult = {
			success: true,
			backend: "keepassxc",
			entries: [...entries]
				.sort((a, b) => compareSecretDomains(a.domain, b.domain))
				.map((entry) => ({ domain: entry.domain, fields: orderSecretFields(entry.fields) })),
		};
		return result;
	} catch (error: unknown) {
		return secretFailureResult(error);
	}
}

/** Registers the `secret list` sub-command. */
export function registerSecretList(group: Command, format: () => OutputFormat): void {
	group
		.command("list")
		.description("List credential domains and their available fields")
		.action(async () => {
			renderOutput(await handleSecretList(), format(), renderSecretList);
		});
}
