import { readFile } from "node:fs/promises";

import type { BlockReason } from "./block-reason.ts";
import { hasErrorCode } from "./guards.ts";
import {
	blockedHistory,
	clearBlockResult,
	createEmptyHistory,
	currentIsoTimestamp,
	mergeHistories,
	mintClearEpoch,
	parseHistoryText,
	removeOrphanedTempArtifacts,
	upsertPrompt,
	writeHistoryFile,
} from "./history-format.ts";
import { withHistoryFileLock } from "./history-lock.ts";
import { type ProjectIdentity, validateStoredProjectRoot } from "./project.ts";

export const HISTORY_SCHEMA_VERSION = 3;

export type HistoryEntry = {
	text: string;
	createdAt: string;
	updatedAt: string;
	useCount: number;
};

export type PromptHistoryFile = {
	schemaVersion: number;
	projectRoot: string;
	createdAt: string;
	updatedAt: string;
	clearEpoch: string | null;
	clearedAt?: string;
	entries: HistoryEntry[];
};

// Re-exported under the storage-facing name so callers depend on storage
// vocabulary while the canonical union lives in one place.
export type HistoryBlockReason = BlockReason;

type ClearHistoryBlockReason = Exclude<HistoryBlockReason, "corrupt_history">;

export type LoadHistoryResult =
	| {
			kind: "ready";
			history: PromptHistoryFile;
			warnings: string[];
	  }
	| {
			kind: "blocked";
			history: PromptHistoryFile;
			reason: HistoryBlockReason;
			warnings: string[];
	  };

export type RecordPromptResult =
	| { kind: "recorded"; entryCount: number }
	| { kind: "skipped"; reason: "empty" }
	| { kind: "blocked"; reason: HistoryBlockReason; warnings: string[] };

export type ClearHistoryResult =
	| { kind: "cleared" }
	| { kind: "blocked"; reason: ClearHistoryBlockReason; warnings: string[] };

export type Clock = () => string;

export class HistoryStore {
	private readonly identity: ProjectIdentity;
	private readonly maxEntries: number;
	private loaded: LoadHistoryResult;
	private readonly now: Clock;

	constructor(
		identity: ProjectIdentity,
		maxEntries: number,
		loaded: LoadHistoryResult,
		now: Clock = currentIsoTimestamp,
	) {
		this.identity = identity;
		this.maxEntries = maxEntries;
		this.loaded = loaded;
		this.now = now;
	}

	get projectRoot(): string {
		return this.identity.projectRoot;
	}

	get historyFilePath(): string {
		return this.identity.historyFilePath;
	}

	get entries(): readonly HistoryEntry[] {
		return this.loaded.history.entries;
	}

	get entryCount(): number {
		return this.loaded.history.entries.length;
	}

	get writeBlocked(): boolean {
		return this.loaded.kind === "blocked";
	}

	get writeBlockedReason(): HistoryBlockReason | undefined {
		return this.loaded.kind === "blocked" ? this.loaded.reason : undefined;
	}

	get warnings(): readonly string[] {
		return this.loaded.warnings;
	}

	async recordPrompt(text: string): Promise<RecordPromptResult> {
		if (text.trim().length === 0) return { kind: "skipped", reason: "empty" };
		// A session blocked at load time returns from memory instead of re-reading
		// under the lock on every input: the file is unlikely to self-heal
		// mid-session, and the next session start restores freshness.
		if (this.loaded.kind === "blocked") {
			return {
				kind: "blocked",
				reason: this.loaded.reason,
				warnings: this.loaded.warnings,
			};
		}

		return withHistoryFileLock(this.identity.historyFilePath, async (fence) => {
			const timestamp = this.now();
			const latest = await loadHistoryFile({
				identity: this.identity,
				now: () => timestamp,
			});
			if (latest.kind === "blocked") {
				this.loaded = latest;
				return {
					kind: "blocked",
					reason: latest.reason,
					warnings: latest.warnings,
				};
			}

			const merged = mergeHistories({
				identity: this.identity,
				maxEntries: this.maxEntries,
				now: timestamp,
				latest: latest.history,
				memory:
					latest.history.clearEpoch === this.loaded.history.clearEpoch
						? this.loaded.history
						: undefined,
			});
			const nextHistory = upsertPrompt({
				history: merged,
				text,
				maxEntries: this.maxEntries,
				now: timestamp,
			});
			await writeHistoryFile(this.identity.historyFilePath, nextHistory, fence);
			this.loaded = { ...latest, history: nextHistory };
			return { kind: "recorded", entryCount: nextHistory.entries.length };
		});
	}

	async clear(): Promise<ClearHistoryResult> {
		// Same stale-safe short-circuit as recordPrompt: a blocked clear returns
		// from memory; the under-lock revalidation below catches a file that
		// became blocked after this session loaded ready.
		const existingBlock = clearBlockResult(
			this.loaded.kind === "blocked" ? this.loaded.reason : undefined,
			this.loaded.warnings,
		);
		if (existingBlock) return existingBlock;

		return withHistoryFileLock(this.identity.historyFilePath, async (fence) => {
			const timestamp = this.now();
			// Validate under the replacement lock so another version cannot race in a new schema.
			const latest = await loadHistoryFile({
				identity: this.identity,
				now: () => timestamp,
			});
			if (latest.kind === "blocked") {
				const latestBlock = clearBlockResult(latest.reason, latest.warnings);
				if (latestBlock) {
					this.loaded = latest;
					return latestBlock;
				}
			}

			// Orphaned temp copies hold prompt bytes; remove them while the lock
			// is held so a confirmed clear leaves no readable residue behind.
			await removeOrphanedTempArtifacts(this.identity.historyFilePath);
			// Every confirmed clear mints a fresh opaque epoch: causal order never
			// depends on wall-clock time or reusable counters, so no terminal
			// exhaustion state exists.
			const nextHistory = {
				...createEmptyHistory(this.identity.projectRoot, timestamp),
				clearEpoch: mintClearEpoch(),
				clearedAt: timestamp,
			};
			await writeHistoryFile(this.identity.historyFilePath, nextHistory, fence);
			this.loaded = { kind: "ready", history: nextHistory, warnings: [] };
			return { kind: "cleared" };
		});
	}
}

export async function loadHistoryStore(input: {
	identity: ProjectIdentity;
	maxEntries: number;
	now?: Clock;
}): Promise<HistoryStore> {
	const now = input.now ?? currentIsoTimestamp;
	const loaded = await loadHistoryFile({ identity: input.identity, now });
	return new HistoryStore(input.identity, input.maxEntries, loaded, now);
}

export async function loadHistoryFile(input: {
	identity: ProjectIdentity;
	now?: Clock;
}): Promise<LoadHistoryResult> {
	const now = input.now ?? currentIsoTimestamp;
	let text: string;
	try {
		text = await readFile(input.identity.historyFilePath, "utf8");
	} catch (error) {
		if (hasErrorCode(error, "ENOENT")) {
			return {
				kind: "ready",
				history: createEmptyHistory(input.identity.projectRoot, now()),
				warnings: [],
			};
		}
		return blockedHistory({
			identity: input.identity,
			now: now(),
			reason: "corrupt_history",
			warning: "unable to read history file; writes blocked",
		});
	}

	const parsed = parseHistoryText(text);
	switch (parsed.kind) {
		case "unsupported_schema":
			return blockedHistory({
				identity: input.identity,
				now: now(),
				reason: "unsupported_schema",
				warning: "history schema is unsupported; mutations blocked",
			});
		case "corrupt":
			return blockedHistory({
				identity: input.identity,
				now: now(),
				reason: "corrupt_history",
				warning: "history file is corrupt; writes blocked",
			});
		case "ready":
			break;
		default: {
			const exhaustive: never = parsed;
			return exhaustive;
		}
	}

	const validation = validateStoredProjectRoot({
		identity: input.identity,
		storedProjectRoot: parsed.history.projectRoot,
	});
	if (validation.kind === "mismatch") {
		return blockedHistory({
			identity: input.identity,
			now: now(),
			reason: "project_root_mismatch",
			warning: "history file belongs to another project; writes blocked",
		});
	}

	return { kind: "ready", history: parsed.history, warnings: [] };
}
