import type { Page } from "playwright-core";
import { createCommandError } from "../../../infra/command-error.js";
import type { SecretRedactor } from "../../../infra/secrets/redaction.js";
import { createSecretsService, type SecretsService } from "../../../infra/secrets/service.js";
import { type DomainReadResult, type SecretFieldValues, secretNotFound } from "../../../infra/secrets/types.js";
import type { SecretField, SecretsDeclaration } from "../../../types/index.js";
import { type CdpSessionFactory, type ClearDomainStorageFn, createClearDomainStorage } from "./domain-storage.js";
import { createWaitUntil, type WaitUntilFn } from "./wait-until.js";

/** Credential access granted to a single command execution. */
export interface SecretsContext {
	/**
	 * Reads a declared credential field for the command's domain.
	 *
	 * Optional fields resolve to `undefined` when absent; required fields raise
	 * `SECRET_NOT_FOUND`. Undeclared fields raise `COMMAND_EXECUTION_ERROR`
	 * without starting the backend.
	 */
	get(field: SecretField): Promise<string | undefined>;
}

/**
 * Fourth browser handler argument. Always passed; `secrets` is present only
 * when the command declares credentials, so the shared four-argument signature
 * never grants secret access implicitly.
 */
export interface CommandContext {
	secrets?: SecretsContext;
	/** Polls until the page reports the expected state or the wait terminates. */
	waitUntil: WaitUntilFn;
	/** Clears localStorage for the given domain origins, the current page's sessionStorage, and optionally cookies. */
	clearDomainStorage: ClearDomainStorageFn;
}

/** Inputs for {@link createCommandContext}. */
export interface CreateCommandContextOptions {
	domain: string;
	secrets?: SecretsDeclaration;
	signal?: AbortSignal;
	/** Execution-scoped redactor that receives every loaded secret value. */
	redactor: SecretRedactor;
	/** Page injected into the command for waits and storage clearing. */
	page: Page;
	/** Overrides config/backend creation; used by tests. */
	createService?: () => Promise<SecretsService>;
	/** Overrides the page-level CDP session; used by tests. */
	createCdpSession?: CdpSessionFactory;
}

interface LoadedFields {
	status: DomainReadResult["status"];
	values: SecretFieldValues;
	missing: SecretField[];
}

function createSecretsContext(options: CreateCommandContextOptions, declaration: SecretsDeclaration): SecretsContext {
	const { domain, signal, redactor } = options;
	const required = new Set<SecretField>(declaration.required ?? []);
	const declared = new Set<SecretField>([...(declaration.required ?? []), ...(declaration.optional ?? [])]);
	// TOTP is generated on demand, so it is excluded from the eager static load.
	const staticFields = [...declared].filter((field) => field !== "totp");

	const createService = options.createService ?? (() => createSecretsService());
	let servicePromise: Promise<SecretsService> | null = null;
	let staticPromise: Promise<LoadedFields> | null = null;
	let totpPromise: Promise<string | undefined> | null = null;

	// A failed creation is not cached so a later get() can retry.
	function getService(): Promise<SecretsService> {
		if (!servicePromise) {
			servicePromise = createService().catch((error: unknown) => {
				servicePromise = null;
				throw error;
			});
		}
		return servicePromise;
	}

	function missingMessage(loaded: LoadedFields, field: SecretField): string {
		switch (loaded.status) {
			case "duplicate":
				return `Multiple credential entries match domain "${domain}".`;
			case "missing":
				return `No credential entry found for domain "${domain}".`;
			default:
				return `Required credential field "${field}" is empty or missing for domain "${domain}".`;
		}
	}

	function unavailable(loaded: LoadedFields, field: SecretField): string | undefined {
		if (required.has(field)) {
			throw secretNotFound(missingMessage(loaded, field), { domain, field });
		}
		return undefined;
	}

	// A rejected load is not treated as a successful cache entry.
	function loadStatic(): Promise<LoadedFields> {
		if (!staticPromise) {
			staticPromise = (async (): Promise<LoadedFields> => {
				const service = await getService();
				const result = await service.readDomain(domain, staticFields, signal);
				for (const field of staticFields) {
					const value = result.values[field];
					if (field === "password" && value) {
						redactor.register(value);
					}
				}
				return { status: result.status, values: result.values, missing: result.missing };
			})().catch((error: unknown) => {
				staticPromise = null;
				throw error;
			});
		}
		return staticPromise;
	}

	async function readStaticField(field: SecretField): Promise<string | undefined> {
		const loaded = await loadStatic();
		if (loaded.status !== "ok") {
			return unavailable(loaded, field);
		}
		const value = loaded.values[field];
		if (loaded.missing.includes(field) || typeof value !== "string" || value.length === 0) {
			return unavailable(loaded, field);
		}
		return value;
	}

	function loadTotp(): Promise<string | undefined> {
		if (!totpPromise) {
			totpPromise = (async (): Promise<string | undefined> => {
				const service = await getService();
				const result = await service.readDomain(domain, ["totp"], signal);
				const loaded: LoadedFields = { status: result.status, values: result.values, missing: result.missing };
				if (result.status !== "ok") {
					return unavailable(loaded, "totp");
				}
				const value = result.values.totp;
				if (typeof value !== "string" || value.length === 0) {
					return unavailable(loaded, "totp");
				}
				redactor.register(value);
				return value;
			})().catch((error: unknown) => {
				totpPromise = null;
				throw error;
			});
		}
		return totpPromise;
	}

	return {
		async get(field) {
			if (!declared.has(field)) {
				throw createCommandError(
					"COMMAND_EXECUTION_ERROR",
					`Secret field "${field}" is not declared by domain "${domain}". Declare it in the command manifest's secrets.required or secrets.optional.`,
				);
			}
			if (field === "totp") {
				// A first direct TOTP request also completes the declared static load,
				// so later static reads do not trigger another backend call.
				if (staticFields.length > 0) {
					const loaded = await loadStatic();
					if (loaded.status !== "ok") {
						return unavailable(loaded, "totp");
					}
				}
				return loadTotp();
			}
			return readStaticField(field);
		},
	};
}

/**
 * Creates the execution-scoped command context.
 *
 * `waitUntil` and `clearDomainStorage` are always available.
 */
export function createCommandContext(options: CreateCommandContextOptions): CommandContext {
	const context: CommandContext = {
		waitUntil: createWaitUntil(options.page, options.signal),
		clearDomainStorage: createClearDomainStorage({
			page: options.page,
			createCdpSession: options.createCdpSession,
		}),
	};
	if (options.secrets !== undefined) {
		context.secrets = createSecretsContext(options, options.secrets);
	}
	return context;
}
