import { randomUUID } from "node:crypto";
import { chmod, lstat, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { isPositiveInteger, isRecord } from "./guards.ts";
import { ensureHistoryDirectory, type HistoryLockFence } from "./history-lock.ts";
import {
	type ClearHistoryResult,
	HISTORY_SCHEMA_VERSION,
	type HistoryBlockReason,
	type HistoryEntry,
	type LoadHistoryResult,
	type PromptHistoryFile,
} from "./history-store.ts";
import { PRIVATE_FILE_MODE, type ProjectIdentity } from "./project.ts";

const LEGACY_HISTORY_SCHEMA_VERSION = 1;
const GENERATION_HISTORY_SCHEMA_VERSION = 2;
const MAX_CLEAR_EPOCH_LENGTH = 128;
const ORPHAN_CLEANUP_MESSAGE = "unable to remove orphaned history artifacts";

export function currentIsoTimestamp(): string {
	return new Date().toISOString();
}

export function mintClearEpoch(): string {
	return randomUUID();
}

export function createEmptyHistory(projectRoot: string, now: string): PromptHistoryFile {
	return {
		schemaVersion: HISTORY_SCHEMA_VERSION,
		projectRoot,
		createdAt: now,
		updatedAt: now,
		clearEpoch: null,
		entries: [],
	};
}

export function upsertPrompt(input: {
	history: PromptHistoryFile;
	text: string;
	maxEntries: number;
	now: string;
}): PromptHistoryFile {
	const existing = input.history.entries.find((entry) => entry.text === input.text);
	const nextEntry: HistoryEntry = existing
		? {
				...existing,
				updatedAt: laterTimestamp(existing.updatedAt, input.now),
				useCount: existing.useCount + 1,
			}
		: {
				text: input.text,
				createdAt: input.now,
				updatedAt: input.now,
				useCount: 1,
			};
	return {
		...input.history,
		updatedAt: laterTimestamp(input.history.updatedAt, input.now),
		entries: [
			nextEntry,
			...input.history.entries.filter((entry) => entry.text !== input.text),
		].slice(0, input.maxEntries),
	};
}

export function mergeHistories(input: {
	identity: ProjectIdentity;
	maxEntries: number;
	now: string;
	latest: PromptHistoryFile;
	memory?: PromptHistoryFile;
}): PromptHistoryFile {
	const byText = new Map<string, HistoryEntry>();
	let createdAt = input.now;
	let updatedAt = input.now;
	let clearedAt: string | undefined;
	for (const history of input.memory ? [input.latest, input.memory] : [input.latest]) {
		createdAt = earlierTimestamp(createdAt, history.createdAt);
		updatedAt = laterTimestamp(updatedAt, history.updatedAt);
		if (history.clearedAt) {
			clearedAt = clearedAt ? laterTimestamp(clearedAt, history.clearedAt) : history.clearedAt;
		}
		for (const entry of history.entries) {
			byText.set(entry.text, mergeEntry(byText.get(entry.text), entry));
		}
	}
	// Relational comparison keeps timestamp ordering locale-independent and
	// consistent with earlierTimestamp/laterTimestamp; newest updatedAt first.
	const entries = [...byText.values()]
		.sort((left, right) =>
			left.updatedAt > right.updatedAt ? -1 : left.updatedAt < right.updatedAt ? 1 : 0,
		)
		.slice(0, input.maxEntries);
	return withOptionalClearMarker(
		{
			schemaVersion: HISTORY_SCHEMA_VERSION,
			projectRoot: input.identity.projectRoot,
			createdAt,
			updatedAt,
			// Merged histories share one lineage by construction; keep that epoch.
			clearEpoch: input.latest.clearEpoch,
			entries,
		},
		clearedAt,
	);
}

function tempArtifactPattern(filePath: string): RegExp {
	const base = path.basename(filePath).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`^${base}\\.\\d+\\.\\d+\\.tmp$`);
}

export async function removeOrphanedTempArtifacts(filePath: string): Promise<void> {
	const directory = path.dirname(filePath);
	const pattern = tempArtifactPattern(filePath);
	for (const entry of await readdir(directory)) {
		if (!pattern.test(entry)) continue;
		const candidate = path.join(directory, entry);
		try {
			// lstat never follows: symlinks and non-regular entries stay untouched.
			const stats = await lstat(candidate);
			if (stats.isSymbolicLink() || !stats.isFile()) continue;
			await rm(candidate, { force: true });
		} catch {
			// Path-free by contract: clear failures surface this message to users.
			throw new Error(ORPHAN_CLEANUP_MESSAGE);
		}
	}
}

export type ParsedHistoryText =
	| Readonly<{ kind: "ready"; history: PromptHistoryFile }>
	| Readonly<{ kind: "corrupt" }>
	| Readonly<{ kind: "unsupported_schema" }>;

export function parseHistoryText(text: string): ParsedHistoryText {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return { kind: "corrupt" };
	}
	if (!isRecord(raw) || !isPositiveInteger(raw.schemaVersion)) return { kind: "corrupt" };
	// Unknown positive versions may be valid to newer code, so preserve them.
	switch (raw.schemaVersion) {
		case HISTORY_SCHEMA_VERSION:
		case GENERATION_HISTORY_SCHEMA_VERSION:
		case LEGACY_HISTORY_SCHEMA_VERSION:
			break;
		default:
			return { kind: "unsupported_schema" };
	}
	const history = normalizeHistoryFile(raw);
	return history ? { kind: "ready", history } : { kind: "corrupt" };
}

export async function writeHistoryFile(
	filePath: string,
	history: PromptHistoryFile,
	fence: HistoryLockFence,
): Promise<void> {
	await ensureHistoryDirectory(filePath);
	const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	const data = `${JSON.stringify(history, null, 2)}\n`;
	try {
		await writeFile(tempPath, data, {
			encoding: "utf8",
			mode: PRIVATE_FILE_MODE,
		});
		await chmod(tempPath, PRIVATE_FILE_MODE);
		// Fence before rename: a displaced writer must not publish over newer state.
		await fence();
		await rename(tempPath, filePath);
	} catch (error) {
		await rm(tempPath, { force: true });
		throw error;
	}
}

export function clearBlockResult(
	reason: HistoryBlockReason | undefined,
	warnings: string[],
): Extract<ClearHistoryResult, { kind: "blocked" }> | undefined {
	if (!reason || reason === "corrupt_history") return undefined;
	return { kind: "blocked", reason, warnings };
}

export function blockedHistory(input: {
	identity: ProjectIdentity;
	now: string;
	reason: HistoryBlockReason;
	warning: string;
}): LoadHistoryResult {
	return {
		kind: "blocked",
		history: createEmptyHistory(input.identity.projectRoot, input.now),
		reason: input.reason,
		warnings: [input.warning],
	};
}

function mergeEntry(existing: HistoryEntry | undefined, next: HistoryEntry): HistoryEntry {
	if (!existing) return next;
	return {
		text: next.text,
		createdAt: earlierTimestamp(existing.createdAt, next.createdAt),
		updatedAt: laterTimestamp(existing.updatedAt, next.updatedAt),
		useCount: Math.max(existing.useCount, next.useCount),
	};
}

function normalizeHistoryFile(raw: Record<string, unknown>): PromptHistoryFile | undefined {
	if (!Array.isArray(raw.entries)) return undefined;
	const base = normalizeHistoryBase(raw);
	const entries = normalizeEntries(raw.entries);
	if (!base || !entries) return undefined;
	if (raw.clearedAt !== undefined && typeof raw.clearedAt !== "string") return undefined;
	const clearEpoch = normalizeClearEpoch(raw);
	if (clearEpoch === undefined) return undefined;
	return withOptionalClearMarker({ ...base, clearEpoch, entries }, raw.clearedAt);
}

// Legacy formats cannot name a stable lineage across reads: any clear marker
// (schema-1) or nonzero generation (schema-2) mints a fresh epoch per read, so
// revalidated disk always wins over session memory and distinct legacy clears
// never collapse into one lineage. Schema-2 stays strict because it is this
// extension's own shipped format.
function normalizeClearEpoch(raw: Record<string, unknown>): string | null | undefined {
	if (raw.schemaVersion === HISTORY_SCHEMA_VERSION) {
		const { clearEpoch } = raw;
		if (clearEpoch === null) return null;
		if (
			typeof clearEpoch === "string" &&
			clearEpoch.length > 0 &&
			clearEpoch.length <= MAX_CLEAR_EPOCH_LENGTH
		) {
			return clearEpoch;
		}
		return undefined;
	}
	if (raw.schemaVersion === GENERATION_HISTORY_SCHEMA_VERSION) {
		const generation = raw.clearGeneration;
		if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) {
			return undefined;
		}
		return generation === 0 ? null : mintClearEpoch();
	}
	return raw.clearedAt === undefined ? null : mintClearEpoch();
}

function normalizeHistoryBase(
	raw: Record<string, unknown>,
): Omit<PromptHistoryFile, "entries" | "clearEpoch" | "clearedAt"> | undefined {
	const { projectRoot, createdAt, updatedAt } = raw;
	if (typeof projectRoot !== "string") return undefined;
	if (typeof createdAt !== "string") return undefined;
	if (typeof updatedAt !== "string") return undefined;
	return {
		schemaVersion: HISTORY_SCHEMA_VERSION,
		projectRoot,
		createdAt,
		updatedAt,
	};
}

function withOptionalClearMarker(
	history: PromptHistoryFile,
	clearedAt: string | undefined,
): PromptHistoryFile {
	return clearedAt ? { ...history, clearedAt } : history;
}

function normalizeEntries(rawEntries: unknown[]): HistoryEntry[] | undefined {
	const entries: HistoryEntry[] = [];
	for (const rawEntry of rawEntries) {
		const entry = normalizeEntry(rawEntry);
		if (!entry) return undefined;
		entries.push(entry);
	}
	return entries;
}

function normalizeEntry(raw: unknown): HistoryEntry | undefined {
	if (!isRecord(raw)) return undefined;
	if (typeof raw.text !== "string") return undefined;
	if (typeof raw.createdAt !== "string") return undefined;
	if (typeof raw.updatedAt !== "string") return undefined;
	if (!isPositiveInteger(raw.useCount)) return undefined;
	return {
		text: raw.text,
		createdAt: raw.createdAt,
		updatedAt: raw.updatedAt,
		useCount: raw.useCount,
	};
}

function earlierTimestamp(left: string, right: string): string {
	return left <= right ? left : right;
}

function laterTimestamp(left: string, right: string): string {
	return left >= right ? left : right;
}
