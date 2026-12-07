import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertReadableFile, KeePassxcProcessError, runKeepassxc } from "../../../../src/infra/secrets/process.js";

let tempDir: string;
let echoArgsScript: string;
let waitScript: string;
let bigOutputScript: string;
let exitScript: string;

beforeAll(() => {
	tempDir = mkdtempSync(join(tmpdir(), "ws-secrets-process-"));

	echoArgsScript = join(tempDir, "echo-args.mjs");
	writeFileSync(echoArgsScript, "process.stdout.write(JSON.stringify(process.argv.slice(2)));", "utf8");

	waitScript = join(tempDir, "wait.mjs");
	writeFileSync(waitScript, "setTimeout(() => process.stdout.write('done'), 10000);", "utf8");

	bigOutputScript = join(tempDir, "big-output.mjs");
	writeFileSync(bigOutputScript, "process.stdout.write('x'.repeat(5000));", "utf8");

	exitScript = join(tempDir, "exit.mjs");
	writeFileSync(
		exitScript,
		"process.stderr.write('boom'); process.stdout.write('partial'); process.exitCode = 3;",
		"utf8",
	);
});

afterAll(() => {
	rmSync(tempDir, { recursive: true, force: true });
});

describe("assertReadableFile", () => {
	it("rejects a directory as file_missing", () => {
		const error = (() => {
			try {
				assertReadableFile(tempDir, "the KeePassXC database");
			} catch (reason: unknown) {
				return reason;
			}
			throw new Error("expected assertReadableFile to throw");
		})();

		expect(error).toBeInstanceOf(KeePassxcProcessError);
		expect((error as KeePassxcProcessError).reason).toBe("file_missing");
	});
});

describe("runKeepassxc", () => {
	it("passes arguments verbatim without shell interpretation", async () => {
		const args = ["a b", "semi;colon", "$HOME", "quote\"and'quote", "&& echo injected"];
		const result = await runKeepassxc({
			executable: process.execPath,
			args: [echoArgsScript, ...args],
		});

		expect(result.exitCode).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual(args);
	});

	it("returns a non-zero exit code as a result instead of throwing", async () => {
		const result = await runKeepassxc({ executable: process.execPath, args: [exitScript] });

		expect(result).toEqual({ stdout: "partial", stderr: "boom", exitCode: 3 });
	});

	it("rejects a configured executable that does not exist as executable_missing", async () => {
		const missing = join(tempDir, "missing-keepassxc-cli");

		const error = await runKeepassxc({ executable: missing, args: [] }).catch((reason: unknown) => reason);

		expect(error).toBeInstanceOf(KeePassxcProcessError);
		expect((error as KeePassxcProcessError).reason).toBe("executable_missing");
		expect((error as KeePassxcProcessError).executable).toBe(missing);
	});

	it("rejects a PATH lookup miss as executable_missing without an executable path", async () => {
		const error = await runKeepassxc({ args: [], env: { ...process.env, PATH: "" } }).catch(
			(reason: unknown) => reason,
		);

		expect(error).toBeInstanceOf(KeePassxcProcessError);
		expect((error as KeePassxcProcessError).reason).toBe("executable_missing");
		expect((error as KeePassxcProcessError).executable).toBeUndefined();
	});

	it("kills the child and rejects with timeout when the deadline passes", async () => {
		const error = await runKeepassxc({
			executable: process.execPath,
			args: [waitScript],
			timeoutMs: 200,
		}).catch((reason: unknown) => reason);

		expect(error).toBeInstanceOf(KeePassxcProcessError);
		expect((error as KeePassxcProcessError).reason).toBe("timeout");
	});

	it("rejects with output_limit when stdout exceeds the allowed size", async () => {
		const error = await runKeepassxc({
			executable: process.execPath,
			args: [bigOutputScript],
			maxOutputBytes: 1000,
		}).catch((reason: unknown) => reason);

		expect(error).toBeInstanceOf(KeePassxcProcessError);
		expect((error as KeePassxcProcessError).reason).toBe("output_limit");
	});

	it("rejects with aborted when the signal is already aborted", async () => {
		const controller = new AbortController();
		controller.abort();

		const error = await runKeepassxc({
			executable: process.execPath,
			args: [waitScript],
			signal: controller.signal,
		}).catch((reason: unknown) => reason);

		expect(error).toBeInstanceOf(KeePassxcProcessError);
		expect((error as KeePassxcProcessError).reason).toBe("aborted");
	});

	it("rejects with aborted when the signal aborts mid-flight", async () => {
		const controller = new AbortController();
		const promise = runKeepassxc({
			executable: process.execPath,
			args: [waitScript],
			timeoutMs: 5000,
			signal: controller.signal,
		});
		setTimeout(() => controller.abort(), 100);

		const error = await promise.catch((reason: unknown) => reason);

		expect(error).toBeInstanceOf(KeePassxcProcessError);
		expect((error as KeePassxcProcessError).reason).toBe("aborted");
	});
});
