/** Result shape for a successful skill install. */
export interface SkillInstallResult {
	success: true;
	results: Array<{ agent: string; skill: string; status: "installed" | "skipped" | "replaced" }>;
}

/** Result shape for a successful skill uninstall. */
export interface SkillUninstallResult {
	success: true;
	results: Array<{ agent: string; skill: string; status: "removed" | "not_found" }>;
}

/** Result shape for a successful skill status. */
export interface SkillStatusResult {
	success: true;
	lines: string[];
}

/** Prints skill install or uninstall results grouped by agent. */
export function renderSkillResults(result: SkillInstallResult | SkillUninstallResult): void {
	const byAgent = new Map<string, Array<{ skill: string; status: string }>>();
	for (const r of result.results) {
		const list = byAgent.get(r.agent) ?? [];
		list.push({ skill: r.skill, status: r.status });
		byAgent.set(r.agent, list);
	}

	for (const [agent, items] of byAgent) {
		console.log(`${agent}:`);
		for (const item of items) {
			console.log(`  ${item.skill}: ${item.status}`);
		}
	}
}

/** Prints each preformatted skill status line. */
export function renderSkillStatus(result: SkillStatusResult): void {
	for (const line of result.lines) {
		console.log(line);
	}
}
