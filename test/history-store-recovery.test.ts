import { strict as assert } from "node:assert";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import test from "node:test";

import { removeOrphanedTempArtifacts } from "../src/history-format.ts";
import { HISTORY_SCHEMA_VERSION } from "../src/history-store.ts";
import {
	assertCorruptHistoryRecoversOnClear,
	assertFailedPublicationPreservesState,
	assertOpaqueClearEpoch,
	CAUSAL_CLEAR_CASES,
	FIRST_CLEAR_TIMESTAMP,
	FIXTURE_TIMESTAMP,
	INTERVENING_PROMPT_TIMESTAMP,
	INVALID_CLEAR_METADATA,
	INVALID_SCHEMA_VERSIONS,
	LEGACY_ENTRY,
	LEGACY_HISTORY_SCHEMA_VERSION,
	makeClock,
	POST_CLEAR_PROMPT,
	POST_CLEAR_PROMPT_TIMESTAMP,
	SENSITIVE_PROMPT,
	STALE_CLEAR_EPOCH,
	seedHistoryFile,
	serializeHistory,
	withStoreFixture,
} from "./history-store-harness.ts";

for (const invalidSchema of INVALID_SCHEMA_VERSIONS) {
	test(`${invalidSchema.label} schema version remains recoverable corruption`, async () => {
		await withStoreFixture(async ({ projectRoot, storePath, loadStore }) => {
			const raw: Record<string, unknown> = {
				projectRoot,
				createdAt: FIXTURE_TIMESTAMP,
				updatedAt: FIXTURE_TIMESTAMP,
				entries: [],
			};
			if (invalidSchema.value !== undefined) raw.schemaVersion = invalidSchema.value;
			await assertCorruptHistoryRecoversOnClear(storePath, raw, loadStore);
		});
	});
}

for (const metadata of INVALID_CLEAR_METADATA) {
	for (const invalidCase of metadata.cases) {
		test(`${metadata.schema} ${invalidCase.label} ${metadata.name} is recoverable corruption`, async () => {
			await withStoreFixture(async ({ projectRoot, storePath, loadStore }) => {
				const raw: Record<string, unknown> = {
					schemaVersion: metadata.schemaVersion,
					projectRoot,
					createdAt: FIXTURE_TIMESTAMP,
					updatedAt: FIXTURE_TIMESTAMP,
					entries: [],
				};
				if (invalidCase.value !== undefined) raw[metadata.field] = invalidCase.value;
				const saved = await assertCorruptHistoryRecoversOnClear(
					storePath,
					raw,
					loadStore,
					() => FIXTURE_TIMESTAMP,
				);
				assertOpaqueClearEpoch(saved.clearEpoch);
			});
		});
	}
}

test("corrupt-history recovery clear supersedes stale-epoch memory", async () => {
	await withStoreFixture(async ({ projectRoot, storePath, loadStore }) => {
		seedHistoryFile(storePath, {
			schemaVersion: HISTORY_SCHEMA_VERSION,
			clearEpoch: STALE_CLEAR_EPOCH,
			projectRoot,
			createdAt: FIXTURE_TIMESTAMP,
			updatedAt: FIXTURE_TIMESTAMP,
			clearedAt: FIXTURE_TIMESTAMP,
			entries: [LEGACY_ENTRY],
		});
		const stale = await loadStore({ clock: () => FIXTURE_TIMESTAMP });
		seedHistoryFile(storePath, {
			schemaVersion: HISTORY_SCHEMA_VERSION,
			projectRoot,
			createdAt: FIXTURE_TIMESTAMP,
			updatedAt: FIXTURE_TIMESTAMP,
			entries: [],
		});
		const recovery = await loadStore({ clock: () => FIXTURE_TIMESTAMP });
		assert.equal(recovery.writeBlockedReason, "corrupt_history");

		assert.deepEqual(await recovery.clear(), { kind: "cleared" });
		await stale.recordPrompt(POST_CLEAR_PROMPT);

		const saved = JSON.parse(readFileSync(storePath, "utf8"));
		assert.deepEqual(
			saved.entries.map((entry: { text: string }) => entry.text),
			[POST_CLEAR_PROMPT],
		);
		assertOpaqueClearEpoch(saved.clearEpoch);
		assert.notEqual(saved.clearEpoch, STALE_CLEAR_EPOCH);
	});
});

test("repeated clears mint distinct epochs without a terminal state", async () => {
	await withStoreFixture(async ({ storePath, loadStore }) => {
		const store = await loadStore();
		const epochs: string[] = [];
		for (let index = 0; index < 3; index += 1) {
			await store.recordPrompt(`synthetic prompt ${index}`);
			assert.deepEqual(await store.clear(), { kind: "cleared" });
			const saved = JSON.parse(readFileSync(storePath, "utf8"));
			assertOpaqueClearEpoch(saved.clearEpoch);
			epochs.push(saved.clearEpoch);
		}

		assert.equal(new Set(epochs).size, epochs.length);
		assert.equal(store.writeBlocked, false);
	});
});

test("distinct legacy schema-1 clears never collapse into one lineage", async () => {
	await withStoreFixture(async ({ projectRoot, storePath, loadStore }) => {
		// An old writer's cleared file: the marker proves one clear happened.
		seedHistoryFile(storePath, {
			schemaVersion: LEGACY_HISTORY_SCHEMA_VERSION,
			projectRoot,
			createdAt: FIXTURE_TIMESTAMP,
			updatedAt: FIXTURE_TIMESTAMP,
			clearedAt: FIXTURE_TIMESTAMP,
			entries: [LEGACY_ENTRY],
		});
		const stale = await loadStore({ clock: () => FIXTURE_TIMESTAMP });

		// The old writer clears again on an equal clock; this is a distinct clear.
		seedHistoryFile(storePath, {
			schemaVersion: LEGACY_HISTORY_SCHEMA_VERSION,
			projectRoot,
			createdAt: FIXTURE_TIMESTAMP,
			updatedAt: FIXTURE_TIMESTAMP,
			clearedAt: FIXTURE_TIMESTAMP,
			entries: [],
		});

		await stale.recordPrompt(POST_CLEAR_PROMPT);

		const saved = JSON.parse(readFileSync(storePath, "utf8"));
		assert.deepEqual(
			saved.entries.map((entry: { text: string }) => entry.text),
			[POST_CLEAR_PROMPT],
		);
		assert.equal(saved.schemaVersion, HISTORY_SCHEMA_VERSION);
		assertOpaqueClearEpoch(saved.clearEpoch);
	});
});

test("malformed schema-1 content remains recoverable corruption", async () => {
	await withStoreFixture(async ({ projectRoot, storePath, loadStore }) => {
		// Version matches but an entry lacks required fields, so normalization must fail.
		const raw = {
			schemaVersion: LEGACY_HISTORY_SCHEMA_VERSION,
			projectRoot,
			createdAt: FIXTURE_TIMESTAMP,
			updatedAt: FIXTURE_TIMESTAMP,
			entries: [{ text: "synthetic prompt with missing fields" }],
		};
		await assertCorruptHistoryRecoversOnClear(storePath, raw, loadStore);
	});
});

test("project mismatch blocks writes instead of merging histories", async () => {
	await withStoreFixture(async ({ storePath, loadStore }) => {
		const foreign = {
			schemaVersion: HISTORY_SCHEMA_VERSION,
			clearEpoch: null,
			projectRoot: "/other/project",
			createdAt: FIXTURE_TIMESTAMP,
			updatedAt: FIXTURE_TIMESTAMP,
			entries: [],
		};
		seedHistoryFile(storePath, foreign);

		const store = await loadStore();
		const result = await store.recordPrompt("alpha");

		assert.equal(store.writeBlockedReason, "project_root_mismatch");
		assert.equal(result.kind, "blocked");
		assert.match(store.warnings.join("\n"), /belongs to/);
		assert.equal(store.warnings.join("\n").includes("/other/project"), false);
		assert.equal(store.warnings.join("\n").includes(storePath), false);

		const clearResult = await store.clear();

		assert.equal(clearResult.kind, "blocked");
		assert.equal(store.writeBlockedReason, "project_root_mismatch");
		assert.equal(JSON.parse(readFileSync(storePath, "utf8")).projectRoot, "/other/project");
	});
});

test("concurrent saves merge latest file content", async () => {
	const clock = makeClock([
		"2026-07-01T00:00:00.000Z",
		"2026-07-01T00:00:01.000Z",
		"2026-07-01T00:00:02.000Z",
		"2026-07-01T00:00:03.000Z",
		"2026-07-01T00:00:04.000Z",
		"2026-07-01T00:00:05.000Z",
	]);
	await withStoreFixture(async ({ loadStore }) => {
		const first = await loadStore({ clock });
		const second = await loadStore({ clock });

		await first.recordPrompt("from first session");
		await second.recordPrompt("from second session");
		const reloaded = await loadStore({ clock });

		assert.deepEqual(
			reloaded.entries.map((entry) => entry.text),
			["from second session", "from first session"],
		);
	});
});

test("parallel saves are serialized without losing prompts", async () => {
	await withStoreFixture(async ({ loadStore }) => {
		const prompts = Array.from({ length: 8 }, (_, index) => `prompt ${index}`);
		const stores = await Promise.all(prompts.map(() => loadStore()));

		await Promise.all(
			prompts.map((prompt, index) => {
				const store = stores[index];
				if (!store) throw new Error(`missing store for ${prompt}`);
				return store.recordPrompt(prompt);
			}),
		);
		const reloaded = await loadStore();

		assert.equal(reloaded.entries.length, prompts.length);
		assert.deepEqual(new Set(reloaded.entries.map((entry) => entry.text)), new Set(prompts));
	});
});

test("record publication failure preserves prior in-memory state", async (context) => {
	await assertFailedPublicationPreservesState(context, (store) =>
		store.recordPrompt(POST_CLEAR_PROMPT),
	);
});

test("clear publication failure preserves prior in-memory state", async (context) => {
	await assertFailedPublicationPreservesState(context, (store) => store.clear());
});

test("clear wipes current project history and records a clear marker", async () => {
	await withStoreFixture(async ({ storePath, loadStore }) => {
		const store = await loadStore();
		await store.recordPrompt("alpha");

		const result = await store.clear();
		const reloaded = await loadStore();

		assert.deepEqual(result, { kind: "cleared" });
		assert.equal(store.entryCount, 0);
		assert.equal(reloaded.entryCount, 0);
		assert.equal(existsSync(storePath), true);
	});
});

test("clear prevents older open sessions from resurrecting prompts", async () => {
	const clock = makeClock([
		"2026-07-01T00:00:00.000Z",
		"2026-07-01T00:00:01.000Z",
		"2026-07-01T00:00:02.000Z",
		"2026-07-01T00:00:03.000Z",
	]);
	await withStoreFixture(async ({ loadStore }) => {
		const first = await loadStore({ clock });
		await first.recordPrompt("secret old prompt");
		const second = await loadStore({ clock });

		await first.clear();
		await second.recordPrompt("new prompt");
		const reloaded = await loadStore({ clock });

		assert.deepEqual(
			reloaded.entries.map((entry) => entry.text),
			["new prompt"],
		);
	});
});

for (const clearCase of CAUSAL_CLEAR_CASES) {
	test(`later clear prevents stale-session resurrection ${clearCase.label}`, async () => {
		const firstClock = makeClock([
			FIXTURE_TIMESTAMP,
			FIRST_CLEAR_TIMESTAMP,
			INTERVENING_PROMPT_TIMESTAMP,
			clearCase.secondClearAt,
		]);
		const staleClock = makeClock([INTERVENING_PROMPT_TIMESTAMP, POST_CLEAR_PROMPT_TIMESTAMP]);
		await withStoreFixture(async ({ storePath, loadStore }) => {
			const first = await loadStore({ clock: firstClock });
			await first.clear();
			await first.recordPrompt(SENSITIVE_PROMPT);
			const stale = await loadStore({ clock: staleClock });
			const firstClearEpoch = JSON.parse(readFileSync(storePath, "utf8")).clearEpoch;
			assertOpaqueClearEpoch(firstClearEpoch);

			await first.clear();
			await stale.recordPrompt(POST_CLEAR_PROMPT);
			const reloaded = await loadStore();
			const saved = JSON.parse(readFileSync(storePath, "utf8"));

			assert.deepEqual(
				reloaded.entries.map((entry) => entry.text),
				[POST_CLEAR_PROMPT],
			);
			assertOpaqueClearEpoch(saved.clearEpoch);
			assert.notEqual(saved.clearEpoch, firstClearEpoch);
			assert.equal(saved.clearedAt, clearCase.secondClearAt);
		});
	});
}

test("clear removes crash-orphaned temp artifacts for the active history", async () => {
	await withStoreFixture(async ({ storePath, loadStore }) => {
		const store = await loadStore();
		await store.recordPrompt("alpha");
		const orphanPath = `${storePath}.12345.67890.tmp`;
		writeFileSync(orphanPath, serializeHistory({ entries: [{ text: SENSITIVE_PROMPT }] }), {
			mode: 0o600,
		});

		assert.deepEqual(await store.clear(), { kind: "cleared" });

		assert.equal(existsSync(orphanPath), false);
		assert.equal(existsSync(storePath), true);
		assert.equal(statSync(storePath).mode & 0o777, 0o600);
	});
});

test("clear preserves unsafe or unrelated temp-shaped entries", async () => {
	await withStoreFixture(async ({ storePath, loadStore }) => {
		const store = await loadStore();
		await store.recordPrompt("alpha");
		const targetPath = `${storePath}.target`;
		const symlinkPath = `${storePath}.11111.22222.tmp`;
		const directoryPath = `${storePath}.33333.44444.tmp`;
		const malformedPath = `${storePath}.notapid.tmp`;
		const unrelatedPath = `${storePath}.unrelated`;
		writeFileSync(targetPath, "target", { mode: 0o600 });
		symlinkSync(targetPath, symlinkPath);
		mkdirSync(directoryPath);
		writeFileSync(malformedPath, "malformed", { mode: 0o600 });
		writeFileSync(unrelatedPath, "unrelated", { mode: 0o600 });

		assert.deepEqual(await store.clear(), { kind: "cleared" });

		assert.equal(lstatSync(symlinkPath).isSymbolicLink(), true);
		assert.equal(statSync(directoryPath).isDirectory(), true);
		assert.equal(readFileSync(malformedPath, "utf8"), "malformed");
		assert.equal(readFileSync(unrelatedPath, "utf8"), "unrelated");
		assert.equal(readFileSync(targetPath, "utf8"), "target");
	});
});

test("orphan cleanup fails safely when an artifact cannot be removed", async () => {
	// Root bypasses directory permission bits, so this failure mode is untestable there.
	if (process.getuid?.() === 0) return;
	await withStoreFixture(async ({ storePath }) => {
		mkdirSync(path.dirname(storePath), { recursive: true });
		const orphanPath = `${storePath}.12345.67890.tmp`;
		writeFileSync(orphanPath, "orphan", { mode: 0o600 });
		const directory = path.dirname(storePath);
		chmodSync(directory, 0o500);
		try {
			await assert.rejects(
				removeOrphanedTempArtifacts(storePath),
				/unable to remove orphaned history artifacts/,
			);
			assert.equal(readFileSync(orphanPath, "utf8"), "orphan");
		} finally {
			chmodSync(directory, 0o700);
		}
	});
});
