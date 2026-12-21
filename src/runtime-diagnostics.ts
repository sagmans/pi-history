import type { PiHistoryConfig } from "./config.ts";
import { IsolationLevel } from "./config.ts";
import {
	createDiagnosticSnapshot,
	type DiagnosticSnapshot,
	diagnosticSeverity,
	type EditorDiagnosticState,
	formatDiagnostic,
	type GhostDegradationReason,
	type InitializationFailureReason,
	type StorageDegradationReason,
} from "./diagnostics.ts";
import type { HistoryStore, RecordPromptResult } from "./history-store.ts";
import type { LegacyProfileMigrationEvent } from "./legacy-profile-migration.ts";
import type { ProjectIdentity } from "./project.ts";

export type PiHistoryDiagnosticContext = {
	mode: "tui" | "rpc" | "json" | "print";
	hasUI?: boolean;
	ui: {
		notify(message: string, type?: "info" | "warning" | "error"): void;
	};
};

export type RuntimeState = {
	config: PiHistoryConfig | undefined;
	warnings: string[];
	identity: ProjectIdentity | undefined;
	store: HistoryStore | undefined;
	lastError: string | undefined;
	initializationFailureReason: InitializationFailureReason | undefined;
	storageDegradationReason: StorageDegradationReason | undefined;
	editor: EditorDiagnosticState;
	notifiedKeys: Set<string>;
	editorInstalled: boolean;
	storagePrepared: boolean;
};

export function createInitialRuntimeState(): RuntimeState {
	return {
		config: undefined,
		warnings: [],
		identity: undefined,
		store: undefined,
		lastError: undefined,
		initializationFailureReason: undefined,
		storageDegradationReason: undefined,
		editor: { editor: "ready" },
		notifiedKeys: new Set(),
		editorInstalled: false,
		storagePrepared: false,
	};
}

export function isTui(ctx: Pick<PiHistoryDiagnosticContext, "mode">): boolean {
	return ctx.mode === "tui";
}

export function canUseUi(ctx: Pick<PiHistoryDiagnosticContext, "hasUI">): boolean {
	return ctx.hasUI !== false;
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function notify(
	ctx: PiHistoryDiagnosticContext,
	message: string,
	type: "info" | "warning" | "error",
): void {
	if (!canUseUi(ctx)) return;
	ctx.ui.notify(message, type);
}

export function notifyOnce(
	ctx: PiHistoryDiagnosticContext,
	state: RuntimeState,
	key: string,
	message: string,
	type: "info" | "warning" | "error",
): void {
	if (state.notifiedKeys.has(key)) return;
	state.notifiedKeys.add(key);
	notify(ctx, message, type);
}

export function handleInitializationFailure(
	ctx: PiHistoryDiagnosticContext,
	state: RuntimeState,
	reason: InitializationFailureReason,
	error: unknown,
): void {
	state.identity = undefined;
	state.store = undefined;
	state.lastError = errorMessage(error);
	state.initializationFailureReason = reason;
	notifyOnce(
		ctx,
		state,
		`init:${state.lastError}`,
		`pi-history unavailable: ${state.lastError}`,
		"warning",
	);
}

export function handleRecordResult(
	ctx: PiHistoryDiagnosticContext,
	state: RuntimeState,
	result: RecordPromptResult,
): void {
	if (result.kind === "recorded") {
		state.storageDegradationReason = undefined;
		return;
	}
	if (result.kind !== "blocked") return;
	notifyOnce(
		ctx,
		state,
		`record:${result.reason}`,
		`pi-history write blocked: ${result.reason}`,
		"warning",
	);
}

export function buildStatus(
	state: RuntimeState,
	store: Pick<HistoryStore, "entryCount" | "writeBlocked" | "writeBlockedReason"> | undefined,
): { message: string; type: "info" | "warning" } {
	const snapshot = buildDiagnosticSnapshot(state, store);
	return snapshot
		? { message: formatDiagnostic(snapshot), type: diagnosticSeverity(snapshot) }
		: { message: "pi-history is not initialized", type: "info" };
}

function buildDiagnosticSnapshot(
	state: RuntimeState,
	store: Pick<HistoryStore, "entryCount" | "writeBlocked" | "writeBlockedReason"> | undefined,
): DiagnosticSnapshot | undefined {
	if (state.initializationFailureReason === "configuration_load_failed") {
		return createDiagnosticSnapshot({
			initialization: "failed",
			initializationReason: state.initializationFailureReason,
			storage: "unavailable",
			...state.editor,
		});
	}
	if (state.initializationFailureReason && state.config) {
		return createDiagnosticSnapshot({
			initialization: "failed",
			initializationReason: state.initializationFailureReason,
			storage: "unavailable",
			...state.editor,
			cap: state.config.maxEntries,
			scope:
				state.config.isolationLevel === IsolationLevel.Global
					? IsolationLevel.Global
					: IsolationLevel.Project,
		});
	}
	if (!store || !state.identity || !state.config) return undefined;
	const scope =
		state.identity.isolationLevel === IsolationLevel.Global
			? IsolationLevel.Global
			: IsolationLevel.Project;
	if (store.writeBlocked) {
		const blockReason = store.writeBlockedReason;
		// writeBlocked is true only when the store set a bounded reason; the guard
		// narrows undefined out for the diagnostic contract without a cast.
		if (blockReason) {
			return createDiagnosticSnapshot({
				initialization: "ready",
				storage: "write_blocked",
				storageReason: blockReason,
				...state.editor,
				cap: state.config.maxEntries,
				scope,
			});
		}
	}
	if (state.storageDegradationReason) {
		return createDiagnosticSnapshot({
			initialization: "ready",
			storage: "degraded",
			storageReason: state.storageDegradationReason,
			...state.editor,
			cap: state.config.maxEntries,
			scope,
		});
	}
	return createDiagnosticSnapshot({
		initialization: "ready",
		storage: "ready",
		...state.editor,
		entries: store.entryCount,
		cap: state.config.maxEntries,
		scope,
	});
}

export function ghostDegradationMessage(reason: GhostDegradationReason): string {
	switch (reason) {
		case "missing_lines":
			return "wrapped editor does not expose lines";
		case "missing_cursor":
			return "wrapped editor does not expose cursor";
		case "missing_insertion":
			return "wrapped editor cannot accept ghost text";
		case "missing_render_seam":
			return "wrapped editor has no safe ghost render seam";
		default: {
			const exhaustive: never = reason;
			return exhaustive;
		}
	}
}

export function notifyMigrationEvents(
	ctx: PiHistoryDiagnosticContext,
	events: readonly LegacyProfileMigrationEvent[],
): void {
	for (const event of events) {
		switch (event) {
			case "snapshot_created":
				notify(
					ctx,
					"pi-history froze legacy data for profile migration; pre-snapshot history may be shared across profiles",
					"warning",
				);
				break;
			case "snapshot_empty":
				notify(ctx, "pi-history found no legacy data to migrate", "info");
				break;
			case "profile_imported":
				notify(
					ctx,
					"pi-history imported frozen legacy data into this profile; review or clear history if needed",
					"warning",
				);
				break;
			default: {
				const exhaustive: never = event;
				throw new Error(`unsupported migration event: ${exhaustive}`);
			}
		}
	}
}

export function notifyConfigWarnings(ctx: PiHistoryDiagnosticContext, state: RuntimeState): void {
	for (const warning of state.warnings) {
		notifyOnce(ctx, state, `config:${warning}`, `pi-history config warning: ${warning}`, "warning");
	}
}

export function notifyStoreWarnings(
	ctx: PiHistoryDiagnosticContext,
	state: RuntimeState,
	warnings: readonly string[],
): void {
	for (const warning of warnings) {
		notifyOnce(ctx, state, `store:${warning}`, `pi-history warning: ${warning}`, "warning");
	}
}
