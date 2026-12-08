import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { resolveConfig } from "vitest/node";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const reportDir = path.join(root, ".cache");

const TOPOLOGY_OPTION = /^--(?:retry|pool|maxWorkers|minWorkers|fileParallelism|no-file-parallelism|isolate|no-isolate|sequence|shard)(?:=|$)/;

function parseArgs(argv) {
	const options = { label: "full suite", out: undefined, passthrough: [] };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--") continue;
		if (arg === "--label") options.label = argv[++i];
		else if (arg === "--out") options.out = argv[++i];
		else options.passthrough.push(arg);
	}
	const topologyOverride = options.passthrough.find((arg) => TOPOLOGY_OPTION.test(arg));
	if (topologyOverride !== undefined) {
		throw new Error(
			`test:measure measures the declared execution profile and does not accept "${topologyOverride}". ` +
				"Change vitest.config.ts instead, or run Vitest directly.",
		);
	}
	return options;
}

function detectKeepassxc() {
	const result = spawnSync("keepassxc-cli", ["--version"], { encoding: "utf8" });
	if (result.status !== 0) return { available: false };
	return { available: true, version: (result.stdout || result.stderr).trim() };
}

async function readExecutionProfile() {
	const { vitestConfig } = await resolveConfig({}, { root });
	return {
		cpuCores: os.cpus().length,
		fileParallelism: vitestConfig.fileParallelism,
		maxWorkers: vitestConfig.maxWorkers ?? null,
		pool: vitestConfig.pool,
		projects: (vitestConfig.projects ?? []).map((project) => ({
			name: project.test?.name,
			retry: project.test?.retry ?? 0,
			declaredSerial: project.test?.fileParallelism === false,
		})),
	};
}

function layerOf(filePath) {
	const match = /tests[\\/](unit|integration|e2e)[\\/]/.exec(filePath);
	return match?.[1] ?? "other";
}

function summarizeReport(report) {
	const byLayer = {};
	const byFile = [];
	let cumulativeMs = 0;
	let tests = 0;
	for (const file of report.testResults) {
		const layer = layerOf(file.name);
		const entry = (byLayer[layer] ??= { files: 0, tests: 0, cumulativeMs: 0 });
		entry.files += 1;
		entry.tests += file.assertionResults.length;
		let fileMs = 0;
		for (const assertion of file.assertionResults) {
			fileMs += assertion.duration ?? 0;
			cumulativeMs += assertion.duration ?? 0;
			tests += 1;
		}
		entry.cumulativeMs += fileMs;
		byFile.push({ file: path.relative(root, file.name), layer, cumulativeMs: fileMs });
	}
	for (const entry of Object.values(byLayer)) {
		entry.cumulativeSeconds = Number((entry.cumulativeMs / 1000).toFixed(1));
		delete entry.cumulativeMs;
	}
	return {
		files: report.testResults.length,
		tests,
		passed: report.numPassedTests,
		failed: report.numFailedTests,
		skipped: report.numPendingTests,
		cumulativeSeconds: Number((cumulativeMs / 1000).toFixed(1)),
		layers: byLayer,
		slowestFiles: byFile
			.sort((a, b) => b.cumulativeMs - a.cumulativeMs)
			.slice(0, 10)
			.map((entry) => ({ ...entry, cumulativeSeconds: Number((entry.cumulativeMs / 1000).toFixed(1)) })),
	};
}

function stripAnsi(text) {
	return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function countRetries(output) {
	return (output.match(/\(retry x\d+\)/g) ?? []).length;
}

function parseVitestDuration(output) {
	const match = /Duration\s+([\d.]+)s/.exec(output);
	return match ? Number(match[1]) : null;
}

function printSummary(summary) {
	const lines = [
		`Test suite measurement: ${summary.label}`,
		`  External wall time:   ${summary.externalWallSeconds.toFixed(1)} s (npm test, includes build and startup)`,
		`  Vitest duration:      ${summary.vitestDurationSeconds ?? "n/a"} s`,
		`  Cumulative test time: ${summary.cumulativeSeconds} s`,
		`  Tests:                ${summary.passed} passed, ${summary.failed} failed, ${summary.skipped} skipped (${summary.tests} total)`,
		`  Files:                ${summary.files}`,
		`  Retries observed:     ${summary.retries}`,
		`  keepassxc-cli:        ${summary.externalTools.keepassxc.available ? summary.externalTools.keepassxc.version : "unavailable"}`,
		`  Node / Vitest:        ${summary.executionProfile.nodeVersion} / ${summary.executionProfile.vitestVersion}`,
		`  Parallelism:          fileParallelism=${summary.executionProfile.fileParallelism}, maxWorkers=${summary.executionProfile.maxWorkers ?? "default"}, pool=${summary.executionProfile.pool}, cpuCores=${summary.executionProfile.cpuCores}`,
	];
	for (const project of summary.executionProfile.projects) {
		lines.push(`    project ${project.name}: retry=${project.retry}, declaredSerial=${project.declaredSerial}`);
	}
	for (const [layer, entry] of Object.entries(summary.layers)) {
		lines.push(`  ${layer}: ${entry.files} files, ${entry.tests} tests, ${entry.cumulativeSeconds} s cumulative`);
	}
	for (const file of summary.slowestFiles) {
		lines.push(`  slowest: ${file.cumulativeSeconds} s  ${file.file}`);
	}
	console.log(lines.join("\n"));
}

async function main() {
	const options = parseArgs(process.argv.slice(2));
	fs.mkdirSync(reportDir, { recursive: true });
	// A per-run path keeps concurrent measurements from deleting each other's reports.
	const reportPath = path.join(reportDir, `test-suite-report-${process.pid}-${randomUUID()}.json`);

	const execArgs = [
		"test",
		"--",
		"--reporter=verbose",
		"--reporter=json",
		`--outputFile.json=${reportPath}`,
		...options.passthrough,
	];
	const startedAt = new Date().toISOString();
	const start = performance.now();
	const child = spawnSync("npm", execArgs, {
		cwd: root,
		encoding: "utf8",
		shell: process.platform === "win32",
		maxBuffer: 64 * 1024 * 1024,
	});
	const externalWallSeconds = (performance.now() - start) / 1000;
	const output = `${child.stdout ?? ""}${child.stderr ?? ""}`;
	process.stdout.write(output);
	const plainOutput = stripAnsi(output);

	if (!fs.existsSync(reportPath)) {
		console.error(`\nNo Vitest JSON report was produced at ${reportPath}.`);
		process.exit(child.status ?? 1);
	}

	const { version } = createRequire(import.meta.url)("vitest/package.json");
	const summary = {
		label: options.label,
		startedAt,
		externalWallSeconds: Number(externalWallSeconds.toFixed(1)),
		vitestDurationSeconds: parseVitestDuration(plainOutput),
		...summarizeReport(JSON.parse(fs.readFileSync(reportPath, "utf8"))),
		retries: countRetries(plainOutput),
		externalTools: { keepassxc: detectKeepassxc() },
		executionProfile: {
			nodeVersion: process.version,
			vitestVersion: version,
			...(await readExecutionProfile()),
		},
		vitestArgs: options.passthrough,
	};
	fs.rmSync(reportPath, { force: true });

	printSummary(summary);
	if (options.out) {
		fs.mkdirSync(path.dirname(path.resolve(root, options.out)), { recursive: true });
		fs.writeFileSync(path.resolve(root, options.out), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
		console.log(`\nWrote ${options.out}`);
	}
	process.exit(child.status ?? 1);
}

try {
	await main();
} catch (err) {
	console.error(err instanceof Error ? err.message : String(err));
	process.exit(1);
}
