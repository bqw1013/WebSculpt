import type { SecretField } from "../../types/index.js";
import { readSecretsConfig } from "./config.js";
import { createKeepassxcBackend } from "./keepassxc.js";
import {
	type DomainReadResult,
	type KeepassxcSecretsConfig,
	type SecretEntry,
	type SecretsBackend,
	secretsUnavailable,
} from "./types.js";

/** Per-domain outcome of a credential check. */
export interface DomainCheckResult {
	domain: string;
	status: "ok" | "missing";
	missing?: SecretField[];
}

/** Shared secrets operations used by both the CLI and the daemon. */
export interface SecretsService {
	list(signal?: AbortSignal): Promise<SecretEntry[]>;
	readDomain(domain: string, fields: SecretField[], signal?: AbortSignal): Promise<DomainReadResult>;
	checkDomain(domain: string, required: SecretField[], signal?: AbortSignal): Promise<DomainCheckResult>;
	checkAll(requirements: Map<string, SecretField[]>, signal?: AbortSignal): Promise<DomainCheckResult[]>;
}

/** Options for {@link createSecretsService}. */
export interface CreateSecretsServiceOptions {
	configPath?: string;
	/** Backend factory, overridable in tests. Defaults to the KeePassXC adapter. */
	createBackend?: (config: KeepassxcSecretsConfig) => SecretsBackend;
}

/**
 * Builds a secrets service over a backend instance.
 *
 * A single domain's missing record does not stop other checks; an unavailable
 * backend rejects the whole operation so the caller can stop dependent work.
 */
export function createSecretsServiceFromBackend(backend: SecretsBackend): SecretsService {
	async function checkDomain(
		domain: string,
		required: SecretField[],
		signal?: AbortSignal,
	): Promise<DomainCheckResult> {
		const result = await backend.readDomain(domain, required, signal);
		if (result.status !== "ok") {
			return { domain, status: "missing", missing: [...required] };
		}
		const missing = required.filter((field) => result.missing.includes(field));
		return missing.length > 0 ? { domain, status: "missing", missing } : { domain, status: "ok" };
	}

	return {
		async list(signal) {
			return await backend.listEntries(signal);
		},

		async readDomain(domain, fields, signal) {
			return await backend.readDomain(domain, fields, signal);
		},

		checkDomain,

		async checkAll(requirements, signal) {
			// Verify the backend once before per-domain checks so an unlock failure
			// is never reported as a missing account record.
			await backend.probe(signal);
			const results: DomainCheckResult[] = [];
			for (const domain of [...requirements.keys()].sort()) {
				const required = requirements.get(domain) ?? [];
				results.push(await checkDomain(domain, required, signal));
			}
			return results;
		},
	};
}

/**
 * Reads the current secrets configuration and creates a service.
 *
 * Configuration is read per invocation so edits take effect without a daemon
 * restart. A missing configuration raises `SECRETS_UNAVAILABLE`.
 */
export async function createSecretsService(options: CreateSecretsServiceOptions = {}): Promise<SecretsService> {
	const config = await readSecretsConfig(options.configPath);
	if (!config) {
		throw secretsUnavailable(
			'No "secrets" configuration found. Run "websculpt secret config set --database <path> --keyfile <path>" to configure KeePassXC access.',
		);
	}
	const createBackend =
		options.createBackend ?? ((config: KeepassxcSecretsConfig) => createKeepassxcBackend({ config }));
	const backend = createBackend(config);
	return createSecretsServiceFromBackend(backend);
}
