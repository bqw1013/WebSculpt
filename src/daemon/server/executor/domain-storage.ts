import type { CDPSession, Page } from "playwright-core";
import { createCommandError } from "../../../infra/command-error.js";

/** A validated storage-clearing target derived from one input domain. */
export interface DomainStorageTarget {
	/** Exact lowercase Cookie domain, including any leading dot. */
	cookieDomain: string;
	/** Hostname used for storage origin matching (lowercase, no leading dot). */
	hostname: string;
}

const DOMAIN_PATTERN = /^\.?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i;
const LOCAL_STORAGE_TYPE = "local_storage";

function invalidTarget(domain: string): Error {
	return createCommandError(
		"COMMAND_EXECUTION_ERROR",
		`Invalid storage domain "${domain}": expected a bare hostname with at most one leading dot`,
	);
}

/**
 * Validates and normalizes every target before any storage is modified.
 *
 * A leading dot is preserved for the Cookie domain and stripped for hostname
 * matching. Domains are lowercased because Cookie domains are case-insensitive
 * and stored in lowercase. Schemes, ports, paths, queries, fragments, empty
 * values, and empty arrays are rejected so invalid input can never become a
 * broad wipe.
 */
export function parseDomainStorageTargets(domains: unknown): DomainStorageTarget[] {
	if (!Array.isArray(domains) || domains.length === 0) {
		throw createCommandError("COMMAND_EXECUTION_ERROR", "clearDomainStorage requires a non-empty array of domains");
	}
	return domains.map((domain) => {
		if (typeof domain !== "string" || domain.length === 0 || !DOMAIN_PATTERN.test(domain)) {
			throw invalidTarget(typeof domain === "string" ? domain : String(domain));
		}
		const normalized = domain.toLowerCase();
		return { cookieDomain: normalized, hostname: normalized.replace(/^\./, "") };
	});
}

function currentHttpOrigin(page: Page): URL | null {
	try {
		const url = new URL(page.url());
		if (url.protocol !== "http:" && url.protocol !== "https:") return null;
		return url;
	} catch {
		return null;
	}
}

async function openCdpSession(page: Page): Promise<CDPSession> {
	return page.context().newCDPSession(page);
}

/** Allows tests to substitute the page-level CDP session. */
export type CdpSessionFactory = (page: Page) => Promise<CDPSession>;

/**
 * Returns the origin set whose localStorage must be cleared.
 *
 * Every target contributes its canonical HTTPS origin. The current page origin
 * is added when its hostname exactly matches a target, which covers HTTP and
 * non-standard-port origins that a canonical URL cannot express.
 */
export function resolveLocalStorageOrigins(page: Page, targets: DomainStorageTarget[]): string[] {
	const origins = new Set(targets.map((target) => `https://${target.hostname}`));
	const current = currentHttpOrigin(page);
	if (current && targets.some((target) => target.hostname === current.hostname)) {
		origins.add(current.origin);
	}
	return [...origins];
}

/** Per-call options for `ctx.clearDomainStorage(domains, options?)`. */
export interface ClearDomainStorageOptions {
	/**
	 * Cookie cleanup policy. Defaults to `false` so non-auth cookies (such as
	 * Cloudflare `cf_clearance`) survive server-side logout. Pass specific
	 * cookie names to remove only those cookies on each target domain, or `true`
	 * to clear every cookie on each target domain.
	 */
	cookies?: boolean | string[];
}

/** Function exposed on `ctx.clearDomainStorage`. */
export type ClearDomainStorageFn = (domains: string[], options?: ClearDomainStorageOptions) => Promise<void>;

type CookieClearPolicy = { mode: "none" } | { mode: "all" } | { mode: "names"; names: string[] };

const ALLOWED_OPTION_KEYS = new Set(["cookies"]);

/**
 * Validates per-call options before any storage is modified.
 *
 * Omitted options or `cookies: false` leave cookies untouched; `cookies: true`
 * clears all cookies for each target domain; a non-empty array of non-empty
 * cookie names clears only those cookies. Unknown keys are rejected so typos
 * such as `{ cookie: [...] }` never silently skip cookie clearing.
 */
export function parseClearDomainStorageOptions(options: unknown): CookieClearPolicy {
	if (options === undefined) {
		return { mode: "none" };
	}
	if (options === null || typeof options !== "object" || Array.isArray(options)) {
		throw createCommandError("COMMAND_EXECUTION_ERROR", "clearDomainStorage options must be an object");
	}
	for (const key of Object.keys(options)) {
		if (!ALLOWED_OPTION_KEYS.has(key)) {
			throw createCommandError("COMMAND_EXECUTION_ERROR", `Unknown clearDomainStorage option "${key}"`);
		}
	}
	const { cookies } = options as { cookies?: unknown };
	if (cookies === undefined || cookies === false) {
		return { mode: "none" };
	}
	if (cookies === true) {
		return { mode: "all" };
	}
	if (!Array.isArray(cookies) || cookies.length === 0) {
		throw createCommandError(
			"COMMAND_EXECUTION_ERROR",
			"clearDomainStorage options.cookies must be a boolean or a non-empty array of cookie names",
		);
	}
	const names: string[] = [];
	const seen = new Set<string>();
	for (const name of cookies) {
		if (typeof name !== "string" || name.length === 0 || name.trim() !== name) {
			throw createCommandError(
				"COMMAND_EXECUTION_ERROR",
				`Invalid cookie name "${typeof name === "string" ? name : String(name)}": expected a non-empty string without surrounding whitespace`,
			);
		}
		if (!seen.has(name)) {
			seen.add(name);
			names.push(name);
		}
	}
	return { mode: "names", names };
}

async function clearTargetCookies(
	page: Page,
	targets: DomainStorageTarget[],
	policy: CookieClearPolicy,
): Promise<void> {
	if (policy.mode === "none") return;
	const context = page.context();
	const cookieDomains = [...new Set(targets.map((target) => target.cookieDomain))];
	if (policy.mode === "all") {
		for (const domain of cookieDomains) {
			await context.clearCookies({ domain });
		}
		return;
	}
	for (const domain of cookieDomains) {
		for (const name of policy.names) {
			await context.clearCookies({ domain, name });
		}
	}
}

/** Inputs for {@link createClearDomainStorage}. */
export interface CreateClearDomainStorageOptions {
	/** Page whose cookies and storage are cleared. */
	page: Page;
	/** Overrides the page-level CDP session; used by tests. */
	createCdpSession?: CdpSessionFactory;
}

/**
 * Clears target localStorage origins, the current page's sessionStorage, and
 * optionally target cookies.
 *
 * By default cookies are left untouched so server-side logout handles auth
 * cookies without wiping unrelated cookies such as `cf_clearance`. When
 * `options.cookies` is enabled, Cookie domains are cleared as exact lowercase
 * strings so `github.com` and `.github.com` remain distinct. localStorage uses
 * a page-level CDP session and only the `local_storage` storage type.
 * sessionStorage is checked and cleared inside a single page JavaScript task,
 * so a navigation race cannot clear a different site. Cookie, localStorage, and
 * sessionStorage failures propagate to the command; detaching the auxiliary CDP
 * session is best-effort because the storage clear has already completed by
 * then.
 */
export function createClearDomainStorage(options: CreateClearDomainStorageOptions): ClearDomainStorageFn {
	return async (domains: unknown, callOptions?: unknown) => {
		const targets = parseDomainStorageTargets(domains);
		const cookiePolicy = parseClearDomainStorageOptions(callOptions);
		const { page } = options;

		await clearTargetCookies(page, targets, cookiePolicy);

		const session = await (options.createCdpSession ?? openCdpSession)(page);
		try {
			for (const origin of resolveLocalStorageOrigins(page, targets)) {
				await session.send("Storage.clearDataForOrigin", { origin, storageTypes: LOCAL_STORAGE_TYPE });
			}
		} finally {
			// The storage clear already succeeded; a detach failure must not turn
			// it into a reported failure.
			await session.detach().catch(() => {});
		}

		const hostnames = [...new Set(targets.map((target) => target.hostname))];
		await page.evaluate((targetHostnames: string[]) => {
			// The evaluate callback runs in the page, where DOM globals exist but
			// are not part of this project's TypeScript lib.
			const scope = globalThis as unknown as {
				location: { protocol: string; hostname: string };
				sessionStorage: { clear(): void };
			};
			const { protocol, hostname } = scope.location;
			if (protocol !== "http:" && protocol !== "https:") return;
			if (!targetHostnames.includes(hostname)) return;
			scope.sessionStorage.clear();
		}, hostnames);
	};
}
