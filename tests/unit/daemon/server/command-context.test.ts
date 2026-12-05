import type { Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import { createCommandContext } from "../../../../src/daemon/server/executor/command-context.js";
import { createSecretRedactor } from "../../../../src/infra/secrets/redaction.js";
import type { SecretsService } from "../../../../src/infra/secrets/service.js";
import type { DomainReadResult } from "../../../../src/infra/secrets/types.js";
import type { SecretField, SecretsDeclaration } from "../../../../src/types/index.js";

const PASSWORD = "P@ssw0rd-secret";
const TOTP = "123456";

function okResult(values: Partial<Record<SecretField, string>>, missing: SecretField[] = []): DomainReadResult {
	return { status: "ok", values, missing };
}

function fakeService(readDomain: SecretsService["readDomain"]): SecretsService {
	const unused = async (): Promise<never> => {
		throw new Error("not used");
	};
	return { list: unused, readDomain, checkDomain: unused, checkAll: unused };
}

function setup(secrets: SecretsDeclaration | undefined, readDomain: SecretsService["readDomain"]) {
	const redactor = createSecretRedactor();
	const createService = vi.fn().mockResolvedValue(fakeService(readDomain));
	const page = {} as Page;
	const ctx = createCommandContext({ domain: "example.com", secrets, redactor, createService, page });
	return { ctx, redactor, createService };
}

describe("createCommandContext", () => {
	it("always provides wait and storage helpers and omits secrets without a declaration", () => {
		const { ctx, createService } = setup(undefined, vi.fn());

		expect(ctx.secrets).toBeUndefined();
		expect(typeof ctx.waitUntil).toBe("function");
		expect(typeof ctx.clearDomainStorage).toBe("function");
		expect(createService).not.toHaveBeenCalled();
	});

	it("does not read configuration or start the backend before the first get", () => {
		const readDomain = vi.fn<SecretsService["readDomain"]>();
		const { createService } = setup({ required: ["password"] }, readDomain);

		expect(createService).not.toHaveBeenCalled();
		expect(readDomain).not.toHaveBeenCalled();
	});

	it("rejects undeclared fields without starting the backend", async () => {
		const readDomain = vi.fn<SecretsService["readDomain"]>();
		const { ctx, createService } = setup({ optional: ["username"] }, readDomain);

		await expect(ctx.secrets?.get("password")).rejects.toMatchObject({ code: "COMMAND_EXECUTION_ERROR" });
		expect(createService).not.toHaveBeenCalled();
		expect(readDomain).not.toHaveBeenCalled();
	});

	it("loads declared static fields in declaration order on the first get", async () => {
		const readDomain = vi
			.fn<SecretsService["readDomain"]>()
			.mockResolvedValue(okResult({ username: "alice", password: PASSWORD }));
		const { ctx, createService } = setup({ required: ["username", "password"] }, readDomain);

		await expect(ctx.secrets?.get("password")).resolves.toBe(PASSWORD);
		expect(createService).toHaveBeenCalledTimes(1);
		expect(readDomain).toHaveBeenCalledTimes(1);
		expect(readDomain).toHaveBeenCalledWith("example.com", ["username", "password"], undefined);
	});

	it("reuses the completed cache for sequential reads", async () => {
		const readDomain = vi
			.fn<SecretsService["readDomain"]>()
			.mockResolvedValue(okResult({ username: "alice", password: PASSWORD }));
		const { ctx } = setup({ required: ["username", "password"] }, readDomain);

		await expect(ctx.secrets?.get("username")).resolves.toBe("alice");
		await expect(ctx.secrets?.get("password")).resolves.toBe(PASSWORD);
		expect(readDomain).toHaveBeenCalledTimes(1);
	});

	it("shares one in-flight read across concurrent gets", async () => {
		let releaseRead: ((result: DomainReadResult) => void) | undefined;
		const readDomain = vi.fn<SecretsService["readDomain"]>().mockImplementation(
			() =>
				new Promise<DomainReadResult>((resolve) => {
					releaseRead = resolve;
				}),
		);
		const { ctx } = setup({ required: ["username", "password"] }, readDomain);

		const first = ctx.secrets?.get("username");
		const second = ctx.secrets?.get("password");
		// Both gets must attach to the same in-flight read; a macrotask drains the
		// lazy service creation and static-load microtasks.
		await new Promise((resolve) => setImmediate(resolve));
		expect(readDomain).toHaveBeenCalledTimes(1);
		releaseRead?.(okResult({ username: "alice", password: PASSWORD }));

		await expect(Promise.all([first, second])).resolves.toEqual(["alice", PASSWORD]);
		expect(readDomain).toHaveBeenCalledTimes(1);
	});

	it("does not cache a failed read as a successful value", async () => {
		const failure = new Error("backend hiccup");
		const readDomain = vi
			.fn<SecretsService["readDomain"]>()
			.mockRejectedValueOnce(failure)
			.mockResolvedValueOnce(okResult({ password: PASSWORD }));
		const { ctx } = setup({ required: ["password"] }, readDomain);

		await expect(ctx.secrets?.get("password")).rejects.toBe(failure);
		await expect(ctx.secrets?.get("password")).resolves.toBe(PASSWORD);
		expect(readDomain).toHaveBeenCalledTimes(2);
	});

	it("returns SECRET_NOT_FOUND with domain and field for a missing required record", async () => {
		const readDomain = vi.fn<SecretsService["readDomain"]>().mockResolvedValue({
			status: "missing",
			values: {},
			missing: ["password"],
		});
		const { ctx } = setup({ required: ["password"] }, readDomain);

		await expect(ctx.secrets?.get("password")).rejects.toMatchObject({
			code: "SECRET_NOT_FOUND",
			domain: "example.com",
			field: "password",
		});
	});

	it("returns SECRET_NOT_FOUND with domain and field for a duplicated record", async () => {
		const readDomain = vi.fn<SecretsService["readDomain"]>().mockResolvedValue({
			status: "duplicate",
			values: {},
			missing: [],
		});
		const { ctx } = setup({ required: ["password"] }, readDomain);

		await expect(ctx.secrets?.get("password")).rejects.toMatchObject({
			code: "SECRET_NOT_FOUND",
			domain: "example.com",
			field: "password",
		});
	});

	it("returns undefined for a missing optional field", async () => {
		const readDomain = vi
			.fn<SecretsService["readDomain"]>()
			.mockResolvedValue(okResult({ username: "alice" }, ["password"]));
		const { ctx } = setup({ optional: ["password"], required: ["username"] }, readDomain);

		await expect(ctx.secrets?.get("password")).resolves.toBeUndefined();
		await expect(ctx.secrets?.get("username")).resolves.toBe("alice");
	});

	it("returns SECRET_NOT_FOUND when a required field is empty", async () => {
		const readDomain = vi
			.fn<SecretsService["readDomain"]>()
			.mockResolvedValue(okResult({ username: "alice" }, ["password"]));
		const { ctx } = setup({ required: ["username", "password"] }, readDomain);

		await expect(ctx.secrets?.get("password")).rejects.toMatchObject({
			code: "SECRET_NOT_FOUND",
			field: "password",
		});
	});

	it("generates TOTP only when requested", async () => {
		const readDomain = vi.fn<SecretsService["readDomain"]>().mockImplementation(async (_domain, fields) => {
			if (fields.includes("totp")) {
				return okResult({ totp: TOTP });
			}
			return okResult({ username: "alice", password: PASSWORD });
		});
		const { ctx } = setup({ required: ["username", "password", "totp"] }, readDomain);

		await expect(ctx.secrets?.get("password")).resolves.toBe(PASSWORD);
		expect(readDomain).toHaveBeenCalledTimes(1);
		expect(readDomain).not.toHaveBeenCalledWith("example.com", ["totp"], undefined);

		await expect(ctx.secrets?.get("totp")).resolves.toBe(TOTP);
		expect(readDomain).toHaveBeenLastCalledWith("example.com", ["totp"], undefined);
	});

	it("completes the static load on a first direct TOTP get", async () => {
		const readDomain = vi.fn<SecretsService["readDomain"]>().mockImplementation(async (_domain, fields) => {
			if (fields.includes("totp")) {
				return okResult({ totp: TOTP });
			}
			return okResult({ username: "alice", password: PASSWORD });
		});
		const { ctx } = setup({ required: ["username", "password", "totp"] }, readDomain);

		await expect(ctx.secrets?.get("totp")).resolves.toBe(TOTP);
		expect(readDomain).toHaveBeenNthCalledWith(1, "example.com", ["username", "password"], undefined);
		expect(readDomain).toHaveBeenNthCalledWith(2, "example.com", ["totp"], undefined);
	});

	it("does not issue an empty static read when only TOTP is declared", async () => {
		const readDomain = vi.fn<SecretsService["readDomain"]>().mockResolvedValue(okResult({ totp: TOTP }));
		const { ctx } = setup({ required: ["totp"] }, readDomain);

		await expect(ctx.secrets?.get("totp")).resolves.toBe(TOTP);
		expect(readDomain).toHaveBeenCalledTimes(1);
		expect(readDomain).toHaveBeenCalledWith("example.com", ["totp"], undefined);
	});

	it("returns undefined for a missing optional TOTP", async () => {
		const readDomain = vi.fn<SecretsService["readDomain"]>().mockImplementation(async (_domain, fields) => {
			if (fields.includes("totp")) {
				return okResult({}, ["totp"]);
			}
			return okResult({ username: "alice" });
		});
		const { ctx } = setup({ optional: ["totp"], required: ["username"] }, readDomain);

		await expect(ctx.secrets?.get("totp")).resolves.toBeUndefined();
	});

	it("returns SECRET_NOT_FOUND when a required TOTP is unavailable", async () => {
		const readDomain = vi.fn<SecretsService["readDomain"]>().mockImplementation(async (_domain, fields) => {
			if (fields.includes("totp")) {
				return okResult({}, ["totp"]);
			}
			return okResult({ username: "alice" });
		});
		const { ctx } = setup({ required: ["username", "totp"] }, readDomain);

		await expect(ctx.secrets?.get("totp")).rejects.toMatchObject({ code: "SECRET_NOT_FOUND", field: "totp" });
	});

	it("registers password and TOTP with the redactor but not the username", async () => {
		const readDomain = vi.fn<SecretsService["readDomain"]>().mockImplementation(async (_domain, fields) => {
			if (fields.includes("totp")) {
				return okResult({ totp: TOTP });
			}
			return okResult({ username: "alice", password: PASSWORD });
		});
		const { ctx, redactor } = setup({ required: ["username", "password", "totp"] }, readDomain);

		await ctx.secrets?.get("username");
		await ctx.secrets?.get("password");
		await ctx.secrets?.get("totp");

		expect(redactor.redactText(PASSWORD)).toBe("***");
		expect(redactor.redactText(TOTP)).toBe("***");
		expect(redactor.redactText("alice")).toBe("alice");
	});

	it("rereads credentials for every command execution", async () => {
		const readDomain = vi.fn<SecretsService["readDomain"]>().mockResolvedValue(okResult({ password: PASSWORD }));

		await setup({ required: ["password"] }, readDomain).ctx.secrets?.get("password");
		await setup({ required: ["password"] }, readDomain).ctx.secrets?.get("password");

		expect(readDomain).toHaveBeenCalledTimes(2);
	});
});
