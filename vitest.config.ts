import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		environment: "node",
		hookTimeout: 20_000,
		testTimeout: 20_000,
		include: [],
		// E2E files run in parallel with the other projects: each test uses an
		// isolated home and working directory, and tests that need the shared
		// daemon pipe or a CDP browser skip when the resource is busy. Vitest
		// treats `fileParallelism` as a top-level option, so it cannot be
		// configured per project.
		projects: [
			{
				extends: true,
				test: {
					name: "unit",
					include: ["tests/unit/**/*.test.ts"],
					passWithNoTests: true,
				},
			},
			{
				extends: true,
				test: {
					name: "integration",
					include: ["tests/integration/**/*.test.ts"],
					setupFiles: ["./tests/integration/setup.ts"],
					passWithNoTests: true,
				},
			},
			{
				extends: true,
				test: {
					name: "e2e",
					include: ["tests/e2e/**/*.test.ts"],
				},
			},
		],
	},
});
