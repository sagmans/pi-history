import { strict as assert } from "node:assert";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
	HISTORY_SCHEMA_VERSION,
	loadHistoryStore,
	type PromptHistoryFile,
} from "../src/history-store.ts";
import { createGlobalIdentity, GLOBAL_SCOPE_KEY } from "../src/project.ts";
import {
	assertOpaqueClearEpoch,
	FIXTURE_TIMESTAMP,
	FOREIGN_REVALIDATION_CASES,
	LEGACY_ENTRY,
	LEGACY_HISTORY_SCHEMA_VERSION,
	LEGACY_MIGRATION_CASES,
	LEGACY_PROMPT,
	makeClock,
	POST_CLEAR_PROMPT,
	POST_CLEAR_PROMPT_TIMESTAMP,
	seedHistoryFile,
	serializeHistory,
	UNSUPPORTED_SCHEMA_VERSION,
	withStoreFixture,
} from "./history-store-harness.ts";

test("missing store loads empty and creates no file until first save", async () => {
	await withStoreFixture(async ({ storePath, loadStore }) => {
		const store = await loadStore();

		assert.equal(store.entryCount, 0);
		assert.equal(existsSync(storePath), false);
	});
});

test("global store persists the sentinel scope in the shared history file", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "pi-history-global-store-"));
	try {
		const identity = createGlobalIdentity({
			historyBaseDir: path.join(root, "history"),
		});
		const store = await loadHistoryStore({
			identity,
			maxEntries: 500,
			now: () => "2026-07-01T00:00:00.000Z",
		});

		await store.recordPrompt("global prompt");

		const saved: PromptHistoryFile = JSON.parse(readFileSync(identity.historyFilePath, "utf8"));
		assert.equal(store.projectRoot, GLOBAL_SCOPE_KEY);
		assert.equal(saved.projectRoot, GLOBAL_SCOPE_KEY);
		assert.deepEqual(
			saved.entries.map((entry) => entry.text),
			["global prompt"],
		);
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
});

test("saving creates owner-only directory and file permissions", async () => {
	await withStoreFixture(async ({ historyBaseDir, storePath, loadStore }) => {
		const store = await loadStore();

		await store.recordPrompt("review the diff");

		assert.equal(statSync(historyBaseDir).mode & 0o777, 0o700);
		assert.equal(statSync(storePath).mode & 0o777, 0o600);
	});
});

test("whitespace-only prompts are skipped", async () => {
	await withStoreFixture(async ({ storePath, loadStore }) => {
		const store = await loadStore();
		const result = await store.recordPrompt(" \n\t ");

		assert.deepEqual(result, { kind: "skipped", reason: "empty" });
		assert.equal(existsSync(storePath), false);
	});
});

test("multiline prompt text is preserved", async () => {
	await withStoreFixture(async ({ loadStore }) => {
		const store = await loadStore();
		const prompt = "first line\nsecond line";

		await store.recordPrompt(prompt);

		assert.equal(store.entries[0]?.text, prompt);
	});
});

test("exact duplicate moves to newest and increments useCount", async () => {
	const clock = makeClock([
		"2026-07-01T00:00:00.000Z",
		"2026-07-01T00:00:01.000Z",
		"2026-07-01T00:00:02.000Z",
		"2026-07-01T00:00:03.000Z",
	]);
	await withStoreFixture(async ({ loadStore }) => {
		const store = await loadStore({ clock });

		await store.recordPrompt("alpha");
		await store.recordPrompt("beta");
		await store.recordPrompt("alpha");

		assert.deepEqual(
			store.entries.map((entry) => entry.text),
			["alpha", "beta"],
		);
		assert.equal(store.entries[0]?.useCount, 2);
		assert.equal(store.entries[0]?.createdAt, "2026-07-01T00:00:01.000Z");
		assert.equal(store.entries[0]?.updatedAt, "2026-07-01T00:00:03.000Z");
	});
});

test("history cap keeps newest entries", async () => {
	await withStoreFixture(async ({ loadStore }) => {
		const store = await loadStore({ maxEntries: 2 });

		await store.recordPrompt("alpha");
		await store.recordPrompt("beta");
		await store.recordPrompt("gamma");

		assert.deepEqual(
			store.entries.map((entry) => entry.text),
			["gamma", "beta"],
		);
	});
});

test("lowering cap trims on next save", async () => {
	await withStoreFixture(async ({ loadStore }) => {
		const initial = await loadStore({ maxEntries: 3 });
		await initial.recordPrompt("alpha");
		await initial.recordPrompt("beta");
		await initial.recordPrompt("gamma");

		const lowered = await loadStore({ maxEntries: 2 });
		await lowered.recordPrompt("delta");

		assert.deepEqual(
			lowered.entries.map((entry) => entry.text),
			["delta", "gamma"],
		);
	});
});

test("corrupt JSON returns write-blocked state and preserves file", async () => {
	await withStoreFixture(async ({ storePath, loadStore }) => {
		mkdirSync(path.dirname(storePath), { recursive: true });
		writeFileSync(storePath, "not json", "utf8");

		const store = await loadStore();
		const result = await store.recordPrompt("alpha");

		assert.equal(store.writeBlocked, true);
		assert.equal(store.writeBlockedReason, "corrupt_history");
		assert.equal(result.kind, "blocked");
		assert.equal(store.warnings.join("\n").includes(storePath), false);
		assert.equal(readFileSync(storePath, "utf8"), "not json");

		const clearResult = await store.clear();

		assert.deepEqual(clearResult, { kind: "cleared" });
		assert.equal(store.writeBlocked, false);
		assert.equal((await loadStore()).writeBlocked, false);
	});
});

test("unsupported schema blocks mutations and preserves original bytes", async () => {
	await withStoreFixture(async ({ projectRoot, storePath, loadStore }) => {
		const original = serializeHistory({
			schemaVersion: UNSUPPORTED_SCHEMA_VERSION,
			projectRoot,
			createdAt: FIXTURE_TIMESTAMP,
			updatedAt: FIXTURE_TIMESTAMP,
			entries: [
				{
					text: "synthetic future prompt",
					createdAt: FIXTURE_TIMESTAMP,
					updatedAt: FIXTURE_TIMESTAMP,
					useCount: 1,
				},
			],
		});
		mkdirSync(path.dirname(storePath), { recursive: true });
		writeFileSync(storePath, original, "utf8");

		const store = await loadStore();
		assert.equal(store.writeBlockedReason, "unsupported_schema");

		const recordResult = await store.recordPrompt("new synthetic prompt");
		const clearResult = await store.clear();

		assert.equal(recordResult.kind, "blocked");
		if (recordResult.kind === "blocked") {
			assert.equal(recordResult.reason, "unsupported_schema");
		}
		assert.equal(clearResult.kind, "blocked");
		if (clearResult.kind === "blocked") {
			assert.equal(clearResult.reason, "unsupported_schema");
		}
		assert.equal(store.writeBlockedReason, "unsupported_schema");
		assert.equal(readFileSync(storePath, "utf8"), original);
	});
});

for (const migrationCase of LEGACY_MIGRATION_CASES) {
	test(`schema-1 history migrates on first mutation ${migrationCase.label}`, async () => {
		await withStoreFixture(async ({ projectRoot, storePath, loadStore }) => {
			const original = serializeHistory({
				schemaVersion: LEGACY_HISTORY_SCHEMA_VERSION,
				projectRoot,
				createdAt: FIXTURE_TIMESTAMP,
				updatedAt: FIXTURE_TIMESTAMP,
				...(migrationCase.clearedAt ? { clearedAt: migrationCase.clearedAt } : {}),
				entries: [LEGACY_ENTRY],
			});
			mkdirSync(path.dirname(storePath), { recursive: true });
			writeFileSync(storePath, original, "utf8");

			const store = await loadStore({
				clock: makeClock([FIXTURE_TIMESTAMP, POST_CLEAR_PROMPT_TIMESTAMP]),
			});

			assert.equal(readFileSync(storePath, "utf8"), original);
			assert.deepEqual(store.entries, [LEGACY_ENTRY]);

			await store.recordPrompt(POST_CLEAR_PROMPT);

			const saved = JSON.parse(readFileSync(storePath, "utf8"));
			assert.equal(saved.schemaVersion, HISTORY_SCHEMA_VERSION);
			if (migrationCase.expectsClearEpoch) {
				assertOpaqueClearEpoch(saved.clearEpoch);
			} else {
				assert.equal(saved.clearEpoch, null);
			}
			assert.equal(saved.clearGeneration, undefined);
			assert.equal(saved.clearedAt, migrationCase.clearedAt);
			assert.deepEqual(
				saved.entries.map((entry: { text: string }) => entry.text),
				[POST_CLEAR_PROMPT, LEGACY_PROMPT],
			);
			assert.deepEqual(saved.entries[1], LEGACY_ENTRY);
		});
	});
}

test("clear revalidates a newly unsupported schema before replacement", async () => {
	await withStoreFixture(async ({ projectRoot, storePath, loadStore }) => {
		const store = await loadStore();
		const replacement = serializeHistory({
			schemaVersion: UNSUPPORTED_SCHEMA_VERSION,
			projectRoot,
			createdAt: FIXTURE_TIMESTAMP,
			updatedAt: FIXTURE_TIMESTAMP,
			entries: [],
		});
		mkdirSync(path.dirname(storePath), { recursive: true });
		writeFileSync(storePath, replacement, "utf8");

		const clearResult = await store.clear();

		assert.equal(clearResult.kind, "blocked");
		if (clearResult.kind === "blocked") {
			assert.equal(clearResult.reason, "unsupported_schema");
		}
		assert.equal(store.writeBlockedReason, "unsupported_schema");
		assert.equal(readFileSync(storePath, "utf8"), replacement);
	});
});

test("record revalidates a newly unsupported schema before recording", async () => {
	await withStoreFixture(async ({ projectRoot, storePath, loadStore }) => {
		const store = await loadStore();
		const replacement = serializeHistory({
			schemaVersion: UNSUPPORTED_SCHEMA_VERSION,
			projectRoot,
			createdAt: FIXTURE_TIMESTAMP,
			updatedAt: FIXTURE_TIMESTAMP,
			entries: [
				{
					text: "synthetic future prompt",
					createdAt: FIXTURE_TIMESTAMP,
					updatedAt: FIXTURE_TIMESTAMP,
					useCount: 1,
				},
			],
		});
		mkdirSync(path.dirname(storePath), { recursive: true });
		writeFileSync(storePath, replacement, "utf8");

		const recordResult = await store.recordPrompt("new synthetic prompt");

		assert.equal(recordResult.kind, "blocked");
		if (recordResult.kind === "blocked") {
			assert.equal(recordResult.reason, "unsupported_schema");
		}
		assert.equal(store.writeBlockedReason, "unsupported_schema");
		assert.equal(readFileSync(storePath, "utf8"), replacement);
	});
});

for (const revalidationCase of FOREIGN_REVALIDATION_CASES) {
	test(`${revalidationCase.operation} revalidates a newly foreign project root before ${revalidationCase.label}`, async () => {
		await withStoreFixture(async ({ storePath, loadStore }) => {
			const store = await loadStore();
			const foreign = {
				schemaVersion: HISTORY_SCHEMA_VERSION,
				clearEpoch: null,
				projectRoot: "/other/project",
				createdAt: FIXTURE_TIMESTAMP,
				updatedAt: FIXTURE_TIMESTAMP,
				entries: [],
			};
			seedHistoryFile(storePath, foreign);

			const result =
				revalidationCase.operation === "record"
					? await store.recordPrompt("alpha")
					: await store.clear();

			assert.equal(result.kind, "blocked");
			if (result.kind === "blocked") {
				assert.equal(result.reason, "project_root_mismatch");
			}
			assert.equal(store.writeBlockedReason, "project_root_mismatch");
			assert.equal(JSON.parse(readFileSync(storePath, "utf8")).projectRoot, "/other/project");
		});
	});
}

test("empty prompt skips before an existing block is reported", async () => {
	await withStoreFixture(async ({ projectRoot, storePath, loadStore }) => {
		const original = serializeHistory({
			schemaVersion: UNSUPPORTED_SCHEMA_VERSION,
			projectRoot,
			createdAt: FIXTURE_TIMESTAMP,
			updatedAt: FIXTURE_TIMESTAMP,
			entries: [],
		});
		mkdirSync(path.dirname(storePath), { recursive: true });
		writeFileSync(storePath, original, "utf8");

		const store = await loadStore();
		assert.equal(store.writeBlocked, true);
		const result = await store.recordPrompt("   ");

		assert.deepEqual(result, { kind: "skipped", reason: "empty" });
	});
});
