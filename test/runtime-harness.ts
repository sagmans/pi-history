import { strict as assert } from "node:assert";

import type {
	ExecOptions,
	ExecResult,
	InputEvent,
	InputEventResult,
} from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import {
	type EditorFactory,
	installPiHistoryForTest,
	type PiHistoryApi,
	type PiHistoryContext,
	type PiHistoryRuntime,
	type PiHistoryStore,
	type RuntimeInstallOptions,
} from "../index.ts";
import { IsolationLevel, type PiHistoryConfig } from "../src/config.ts";
import type { WrappedHistoryEditor } from "../src/history-editor.ts";
import type {
	ClearHistoryResult,
	HistoryBlockReason,
	HistoryEntry,
	RecordPromptResult,
} from "../src/history-store.ts";
import { createProjectIdentity, type ProjectExec } from "../src/project.ts";
import { testTheme } from "./theme-fixture.ts";

export const PROJECT_ROOT = "/workspace/project";
export const PI_AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";
export const HOME_ENV = "HOME";
export const TEST_EDITOR_WIDTH = 80;
export const NORMAL_EDITOR_INPUT = "x";
export const NON_TUI_MODES = ["rpc", "json", "print"] as const;
export type RuntimeMode = "tui" | (typeof NON_TUI_MODES)[number];

export type RuntimeFixtureOptions = {
	confirmResult?: boolean;
	configMaxEntries?: number;
	isolationLevel?: IsolationLevel;
	mode?: RuntimeMode;
};

export type RuntimeFixture = {
	pi: FakePi;
	context: FakeContext;
	store: FakeStore;
	options: RuntimeInstallOptions;
	install: (extraOptions?: Partial<RuntimeInstallOptions>) => PiHistoryRuntime;
	emitSessionStart: () => Promise<void>;
	emitInput: (input: {
		text: string;
		source: InputEvent["source"];
	}) => Promise<InputEventResult | void>;
	runCommand: (args: string) => Promise<void>;
};

export async function withEnvironmentVariables<Result>(
	values: Readonly<Record<string, string>>,
	operation: () => Promise<Result>,
): Promise<Result> {
	const previous = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
	try {
		Object.assign(process.env, values);
		return await operation();
	} finally {
		for (const [name, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
}

export function notificationText(context: FakeContext): string {
	return context.notifications.map((notification) => notification.message).join("\n");
}

export function instantiateInstalledEditor(context: FakeContext): WrappedHistoryEditor {
	const factory = context.editorFactory;
	assert.ok(factory, "editor wrapper should be installed");
	return factory(
		{ terminal: { rows: 24 }, requestRender: () => {} } as never,
		testTheme as never,
		new KeybindingsManager(TUI_KEYBINDINGS) as never,
	) as WrappedHistoryEditor;
}

export function buildFixtureConfig(options: RuntimeFixtureOptions): PiHistoryConfig {
	return {
		maxEntries: options.configMaxEntries ?? 500,
		isolationLevel: options.isolationLevel ?? IsolationLevel.Project,
	};
}

export function createRuntimeFixture(options: RuntimeFixtureOptions = {}): RuntimeFixture {
	const identity = createProjectIdentity({
		kind: "directory",
		projectRoot: PROJECT_ROOT,
		historyBaseDir: "/private/history",
	});
	const store = new FakeStore(identity.historyFilePath, PROJECT_ROOT);
	const context = new FakeContext(options.confirmResult ?? true, options.mode ?? "tui");
	const pi = new FakePi();
	const fixtureOptions: RuntimeInstallOptions = {
		config: buildFixtureConfig(options),
		resolveIdentity: async () => identity,
		loadStore: async () => store,
	};
	return {
		pi,
		context,
		store,
		options: fixtureOptions,
		install: (extraOptions: Partial<RuntimeInstallOptions> = {}) =>
			installPiHistoryForTest(pi, { ...fixtureOptions, ...extraOptions }),
		emitSessionStart: async () => {
			await pi.sessionStartHandler?.({}, context);
		},
		emitInput: async (input) => {
			const event = makeInputEvent(input.text, input.source);
			return pi.inputHandler?.(event, context);
		},
		runCommand: async (args) => {
			const command = pi.commands.get("pi-history");
			assert.ok(command, "pi-history command should be registered");
			await command.handler(args, context);
		},
	};
}

export async function setupTransientRecordDegradation(): Promise<RuntimeFixture> {
	const fixture = createRuntimeFixture();
	fixture.store.recordError = new Error("transient capture failure");
	fixture.install();
	await fixture.emitSessionStart();
	await fixture.emitInput({ text: "first", source: "interactive" });
	await fixture.runCommand("status");
	assert.match(fixture.context.notifications.at(-1)?.message ?? "", /state=storage_degraded/);
	return fixture;
}

function makeInputEvent(text: string, source: InputEvent["source"]): InputEvent {
	return { type: "input", text, source };
}

export function entry(text: string): HistoryEntry {
	return {
		text,
		createdAt: "2026-07-01T00:00:00.000Z",
		updatedAt: "2026-07-01T00:00:00.000Z",
		useCount: 1,
	};
}

export class FakeStore implements PiHistoryStore {
	recorded: string[] = [];
	entriesSnapshot: HistoryEntry[] = [];
	blockReason: HistoryBlockReason | undefined;
	recordError: Error | undefined;
	clearError: Error | undefined;
	clearBlockReason: Exclude<HistoryBlockReason, "corrupt_history"> | undefined;
	clearCount = 0;

	readonly historyFilePath: string;
	readonly projectRoot: string;

	constructor(historyFilePath: string, projectRoot: string = PROJECT_ROOT) {
		this.historyFilePath = historyFilePath;
		this.projectRoot = projectRoot;
	}

	get entries(): readonly HistoryEntry[] {
		return this.entriesSnapshot.length > 0 ? this.entriesSnapshot : this.recorded.map(entry);
	}

	get entryCount(): number {
		return this.entries.length;
	}

	get writeBlocked(): boolean {
		return this.blockReason !== undefined;
	}

	get writeBlockedReason(): HistoryBlockReason | undefined {
		return this.blockReason;
	}

	get warnings(): readonly string[] {
		return this.blockReason ? [`blocked: ${this.blockReason}`] : [];
	}

	async recordPrompt(text: string): Promise<RecordPromptResult> {
		if (this.recordError) throw this.recordError;
		if (this.blockReason) {
			return {
				kind: "blocked",
				reason: this.blockReason,
				warnings: [...this.warnings],
			};
		}
		this.recorded = [text, ...this.recorded.filter((entryText) => entryText !== text)];
		return { kind: "recorded", entryCount: this.recorded.length };
	}

	async clear(): Promise<ClearHistoryResult> {
		this.clearCount++;
		if (this.clearError) throw this.clearError;
		if (this.clearBlockReason) {
			return {
				kind: "blocked",
				reason: this.clearBlockReason,
				warnings: [`blocked: ${this.clearBlockReason}`],
			};
		}
		this.recorded = [];
		this.entriesSnapshot = [];
		return { kind: "cleared" };
	}
}

export class FakeContext implements PiHistoryContext {
	notifications: Array<{
		message: string;
		type: "info" | "warning" | "error" | undefined;
	}> = [];
	confirmMessages: string[] = [];
	cwd = PROJECT_ROOT;
	editorFactory: EditorFactory | undefined;
	hasUI: boolean;
	uiAccessCount = 0;

	private readonly confirmResult: boolean;
	readonly mode: RuntimeMode;

	constructor(confirmResult: boolean, mode: RuntimeMode) {
		this.confirmResult = confirmResult;
		this.mode = mode;
		this.hasUI = mode === "tui" || mode === "rpc";
	}

	ui: PiHistoryContext["ui"] = {
		notify: (message: string, type?: "info" | "warning" | "error") => {
			this.uiAccessCount++;
			this.notifications.push({ message, type });
		},
		confirm: async (_title: string, message: string) => {
			this.uiAccessCount++;
			this.confirmMessages.push(message);
			return this.confirmResult;
		},
		theme: testTheme,
		getEditorComponent: () => {
			this.uiAccessCount++;
			return this.editorFactory;
		},
		setEditorComponent: (factory: EditorFactory | undefined) => {
			this.uiAccessCount++;
			this.editorFactory = factory;
		},
	};
}

export class RuntimeEditor implements WrappedHistoryEditor {
	handled: string[] = [];
	focused = false;
	onSubmit?: (text: string) => void;
	onChange?: (text: string) => void;
	disableSubmit = false;
	borderColor?: (text: string) => string;

	private text: string;
	private readonly renderCursor;

	constructor(text: string, renderCursor = true) {
		this.text = text;
		this.renderCursor = renderCursor;
	}

	render(width: number): string[] {
		const cursor = this.renderCursor ? "\x1b[7m \x1b[0m" : "";
		return [`${this.text}${cursor}`.padEnd(width, " ")];
	}

	handleInput(data: string): void {
		this.handled.push(data);
	}

	invalidate(): void {}

	getText(): string {
		return this.text;
	}

	setText(text: string): void {
		this.text = text;
	}

	insertTextAtCursor(text: string): void {
		this.text += text;
	}

	getLines(): string[] {
		return this.text.split("\n");
	}

	getCursor(): { line: number; col: number } {
		const lines = this.getLines();
		const line = lines.length - 1;
		return { line, col: lines[line]?.length ?? 0 };
	}
}

export class CompatiblePassthroughEditor implements WrappedHistoryEditor {
	focused = false;
	onSubmit?: (text: string) => void;
	onChange?: (text: string) => void;
	disableSubmit = false;
	borderColor?: (text: string) => string;

	private readonly inner: WrappedHistoryEditor;

	constructor(inner: WrappedHistoryEditor) {
		this.inner = inner;
	}

	render(width: number): string[] {
		return this.inner.render(width);
	}

	handleInput(data: string): void {
		this.inner.handleInput(data);
	}

	invalidate(): void {
		this.inner.invalidate();
	}

	getText(): string {
		return this.inner.getText();
	}

	setText(text: string): void {
		this.inner.setText(text);
	}

	insertTextAtCursor(text: string): void {
		this.inner.insertTextAtCursor?.(text);
	}

	getLines(): string[] {
		return this.inner.getLines?.() ?? this.inner.getText().split("\n");
	}

	getCursor(): { line: number; col: number } {
		return this.inner.getCursor?.() ?? { line: 0, col: this.inner.getText().length };
	}
}

export class FakePi implements PiHistoryApi {
	commands = new Map<string, { handler: (args: string, ctx: PiHistoryContext) => Promise<void> }>();
	sessionStartHandler:
		| ((event: unknown, ctx: PiHistoryContext) => void | Promise<void>)
		| undefined;
	inputHandler:
		| ((
				event: InputEvent,
				ctx: PiHistoryContext,
		  ) => InputEventResult | void | Promise<InputEventResult | void>)
		| undefined;
	exec: ProjectExec = async (_command: string, _args: string[], _options?: ExecOptions) =>
		failure();

	on(
		event: "session_start",
		handler: (event: unknown, ctx: PiHistoryContext) => void | Promise<void>,
	): void;
	on(
		event: "input",
		handler: (
			event: InputEvent,
			ctx: PiHistoryContext,
		) => InputEventResult | void | Promise<InputEventResult | void>,
	): void;
	on(
		event: "session_start" | "input",
		handler:
			| ((event: unknown, ctx: PiHistoryContext) => void | Promise<void>)
			| ((
					event: InputEvent,
					ctx: PiHistoryContext,
			  ) => InputEventResult | void | Promise<InputEventResult | void>),
	): void {
		if (event === "session_start") {
			this.sessionStartHandler = handler as (
				event: unknown,
				ctx: PiHistoryContext,
			) => void | Promise<void>;
			return;
		}
		this.inputHandler = handler as (
			event: InputEvent,
			ctx: PiHistoryContext,
		) => InputEventResult | void | Promise<InputEventResult | void>;
	}

	registerCommand(
		name: string,
		options: {
			handler: (args: string, ctx: PiHistoryContext) => Promise<void>;
		},
	): void {
		this.commands.set(name, options);
	}
}

function failure(): ExecResult {
	return { stdout: "", stderr: "", code: 1, killed: false };
}
