/** Browser command identity used to derive execution behavior. */
export interface BrowserCommandIdentity {
	domain: string;
	action: string;
}

/** Execution-scoped browser behavior resolved from command metadata. */
export interface BrowserExecutionPolicy {
	/** `close` disposes the page after execution; `pool` returns it to the reusable pool. */
	pageDisposition: "close" | "pool";
	/** Commands sharing a key are serialized; absent keys run concurrently. */
	serializationKey?: string;
}

/**
 * Resolves how a browser command uses pages and concurrency.
 *
 * Authentication writes must never leak their page into the reusable pool and
 * must not run concurrently for the same domain. `login` and `logout` share
 * one key so they serialize against each other.
 */
export function resolveBrowserExecutionPolicy(command: BrowserCommandIdentity): BrowserExecutionPolicy {
	if (command.action === "login" || command.action === "logout") {
		return { pageDisposition: "close", serializationKey: `auth-write:${command.domain}` };
	}
	return { pageDisposition: "pool" };
}
