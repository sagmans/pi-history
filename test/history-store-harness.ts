import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";

import { type Clock, HISTORY_SCHEMA_VERSION, loadHistoryStore } from "../src/history-store.ts";
import { createProjectIdentity } from "../src/project.ts";

export const FIXTURE_TIMESTAMP = "2026-07-01T00:00:00.000Z";
export const FIRST_CLEAR_TIMESTAMP = "2026-07-01T00:00:03.000Z";
export const INTERVENING_PROMPT_TIMESTAMP = "2026-07-01T00:00:04.000Z";
export const ROLLED_BACK_CLEAR_TIMESTAMP = "2026-07-01T00:00:01.000Z";
export const POST_CLEAR_PROMPT_TIMESTAMP = "2026-07-01T00:00:05.000Z";
export const LEGACY_HISTORY_SCHEMA_VERSION = 1;
export const GENERATION_HISTORY_SCHEMA_VERSION = 2;
export const UNSAFE_CLEAR_GENERATION = Number.MAX_SAFE_INTEGER + 1;
export const STALE_CLEAR_EPOCH = "epoch-stale-clear";
export const OVERLONG_CLEAR_EPOCH = "x".repeat(129);
export const SENSITIVE_PROMPT = "synthetic sensitive prompt";
export const POST_CLEAR_PROMPT = "synthetic post-clear prompt";
export const LEGACY_PROMPT = "synthetic legacy prompt";
export const LEGACY_ENTRY = {
	text: LEGACY_PROMPT,
	createdAt: FIXTURE_TIMESTAMP,
	updatedAt: FIXTURE_TIMESTAMP,
	useCount: 1,
} as const;
export const UNSUPPORTED_SCHEMA_VERSION = HISTORY_SCHEMA_VERSION + 1;
export const INVALID_SCHEMA_VERSIONS: ReadonlyArray<Readonly<{ label: string; value?: unknown }>> =
	[
		{ label: "missing" },
		{ label: "string", value: String(UNSUPPORTED_SCHEMA_VERSION) },
		{ label: "zero", value: 0 },
		{ label: "negative", value: -1 },
		{ label: "fractional", value: 1.5 },
	];
export const INVALID_CLEAR_METADATA = [
	{
		schema: "schema-2",
		schemaVersion: GENERATION_HISTORY_SCHEMA_VERSION,
		field: "clearGeneration",
		name: "clear generation",
		cases: [
			{ label: "missing", value: undefined },
			{ label: "string", value: "1" },
			{ label: "null", value: null },
			{ label: "boolean", value: true },
			{ label: "negative", value: -1 },
			{ label: "fractional", value: 0.5 },
			{ label: "unsafe", value: UNSAFE_CLEAR_GENERATION },
		],
	},
	{
		schema: "schema-3",
		schemaVersion: HISTORY_SCHEMA_VERSION,
		field: "clearEpoch",
		name: "clear epoch",
		cases: [
			{ label: "missing", value: undefined },
			{ label: "number", value: 1 },
			{ label: "boolean", value: true },
			{ label: "empty", value: "" },
			{ label: "overlong", value: OVERLONG_CLEAR_EPOCH },
		],
	},
] as const;
export const LEGACY_MIGRATION_CASES = [
	{
		label: "without a clear marker",
		clearedAt: undefined,
		expectsClearEpoch: false,
	},
	{
		label: "with a clear marker",
		clearedAt: FIXTURE_TIMESTAMP,
		expectsClearEpoch: true,
	},
] as const;
export const CAUSAL_CLEAR_CASES = [
	{
		label: "after clock rollback",
		secondClearAt: ROLLED_BACK_CLEAR_TIMESTAMP,
	},
	{
		label: "when clear clocks are equal",
		secondClearAt: FIRST_CLEAR_TIMESTAMP,
	},
] as const;
export const FOREIGN_REVALIDATION_CASES = [
	{ operation: "record", label: "recording" },
	{ operation: "clear", label: "replacement" },
] as const;

export type Fixture = {
	projectRoot: string;
	historyBaseDir: string;
	storePath: string;
	loadStore: (options?: {
		maxEntries?: number;
		clock?: Clock;
	}) => Promise<Awaited<ReturnType<typeof loadHistoryStore>>>;
};

export async function withStoreFixture(
	testBody: (fixture: Fixture) => Promise<void>,
): Promise<void> {
	const root = mkdtempSync(path.join(tmpdir(), "pi-history-store-"));
	try {
		const projectRoot = path.join(root, "repo");
		const historyBaseDir = path.join(root, "history");
		const identity = createProjectIdentity({
			kind: "directory",
			projectRoot,
			historyBaseDir,
		});
		await testBody({
			projectRoot,
			historyBaseDir,
			storePath: identity.historyFilePath,
			loadStore: (options) =>
				loadHistoryStore({
					identity,
					maxEntries: options?.maxEntries ?? 500,
					now: options?.clock,
				}),
		});
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
}

export function serializeHistory(history: unknown): string {
	return `${JSON.stringify(history, null, 2)}\n`;
}

export function seedHistoryFile(storePath: string, history: unknown): void {
	mkdirSync(path.dirname(storePath), { recursive: true });
	writeFileSync(storePath, serializeHistory(history), "utf8");
}

export function writeLockOwnerFixture(
	lockPath: string,
	owner: { pid: number; host: string; createdAt: string },
): void {
	writeFileSync(
		path.join(lockPath, "owner.json"),
		`${JSON.stringify({ ...owner, token: "fixture-token" })}\n`,
		{ encoding: "utf8", mode: 0o600 },
	);
}

export function assertOpaqueClearEpoch(value: unknown): void {
	assert.equal(typeof value, "string");
	assert.notEqual((value as string).length, 0);
}

export function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((release) => {
		resolve = release;
	});
	return { promise, resolve };
}

export function makeClock(values: string[]): Clock {
	let index = 0;
	return () => values[index++] ?? values[values.length - 1] ?? FIXTURE_TIMESTAMP;
}

export async function assertCorruptHistoryRecoversOnClear(
	storePath: string,
	raw: unknown,
	loadStore: Fixture["loadStore"],
	clock?: Clock,
): Promise<Record<string, unknown>> {
	seedHistoryFile(storePath, raw);
	const store = await loadStore(clock ? { clock } : undefined);
	assert.equal(store.writeBlockedReason, "corrupt_history");

	const clearResult = await store.clear();
	assert.equal(store.writeBlocked, false);
	assert.deepEqual(clearResult, { kind: "cleared" });

	const saved = JSON.parse(readFileSync(storePath, "utf8")) as Record<string, unknown>;
	assert.equal(saved.schemaVersion, HISTORY_SCHEMA_VERSION);
	return saved;
}

export async function assertFailedPublicationPreservesState(
	context: TestContext,
	triggerFailure: (store: Awaited<ReturnType<Fixture["loadStore"]>>) => Promise<unknown>,
): Promise<void> {
	context.mock.timers.enable({ apis: ["Date"], now: new Date(FIXTURE_TIMESTAMP) });
	await withStoreFixture(async ({ storePath, loadStore }) => {
		const store = await loadStore({ clock: () => FIXTURE_TIMESTAMP });
		await store.recordPrompt(LEGACY_PROMPT);
		const priorEntries = [...store.entries];
		const priorWarnings = [...store.warnings];
		mkdirSync(`${storePath}.${process.pid}.${Date.now()}.tmp`);

		await assert.rejects(triggerFailure(store));

		assert.deepEqual(store.entries, priorEntries);
		assert.equal(store.writeBlockedReason, undefined);
		assert.deepEqual(store.warnings, priorWarnings);
		assert.deepEqual(
			JSON.parse(readFileSync(storePath, "utf8")).entries.map(
				(entry: { text: string }) => entry.text,
			),
			[LEGACY_PROMPT],
		);
	});
}
