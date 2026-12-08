import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { afterAll } from "vitest";

// Handlers resolve user-data paths from the home directory at module load time,
// so each integration test file gets an isolated home before its modules load.
const homeDir = mkdtempSync(join(tmpdir(), "websculpt-integration-home-"));
const drive = /^[A-Za-z]:/.exec(parse(homeDir).root)?.[0];

process.env.HOME = homeDir;
process.env.USERPROFILE = homeDir;
process.env.HOMEDRIVE = drive ?? "";
process.env.HOMEPATH = drive ? homeDir.slice(drive.length) : homeDir;

afterAll(async () => {
	await rm(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
