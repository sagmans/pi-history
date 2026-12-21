import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { hasErrorCode } from "./guards.ts";
import {
	type LockOwner,
	normalizeLockOwnerRecord,
	removeLockDirectoryIf,
} from "./lock-directory.ts";
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from "./project.ts";

const LOCK_RETRY_DELAY_MS = 25;
const LOCK_TIMEOUT_MS = 2000;
const LOCK_STALE_MS = 30_000;
const LOCK_OWNER_FILE = "owner.json";

export type HistoryLockFence = () => Promise<void>;

export async function ensureHistoryDirectory(filePath: string): Promise<void> {
	const directory = path.dirname(filePath);
	await mkdir(directory, { recursive: true, mode: PRIVATE_DIR_MODE });
	await chmod(directory, PRIVATE_DIR_MODE);
}

/**
 * Serialize mutations to the project history file under a fenced lock directory.
 */
export async function withHistoryFileLock<Result>(
	filePath: string,
	operation: (fence: HistoryLockFence) => Promise<Result>,
): Promise<Result> {
	await ensureHistoryDirectory(filePath);
	const lockPath = `${filePath}.lock`;
	const owner = await acquireHistoryLock(lockPath);
	const fence = () => assertLockOwnership(lockPath, owner.token);
	try {
		return await operation(fence);
	} finally {
		await releaseHistoryLock(lockPath, owner.token);
	}
}

async function acquireHistoryLock(lockPath: string): Promise<LockOwner> {
	const startedAt = Date.now();
	for (;;) {
		try {
			await mkdir(lockPath, { mode: PRIVATE_DIR_MODE });
			try {
				await chmod(lockPath, PRIVATE_DIR_MODE);
				return await writeLockOwner(lockPath);
			} catch (error) {
				await rm(lockPath, { force: true, recursive: true });
				throw error;
			}
		} catch (error) {
			if (!hasErrorCode(error, "EEXIST")) throw error;
			if (await reclaimStaleLock(lockPath)) continue;
			if (Date.now() - startedAt >= LOCK_TIMEOUT_MS) {
				throw new Error(`timed out waiting for history lock ${lockPath}`);
			}
			await delay(LOCK_RETRY_DELAY_MS);
		}
	}
}

// The token fences this lock instance: release and publication must match it,
// so a displaced owner can never delete or overwrite a successor's lock.
async function writeLockOwner(lockPath: string): Promise<LockOwner> {
	const owner: LockOwner = {
		pid: process.pid,
		host: hostname(),
		createdAt: new Date().toISOString(),
		token: randomUUID(),
	};
	const ownerPath = path.join(lockPath, LOCK_OWNER_FILE);
	await writeFile(ownerPath, `${JSON.stringify(owner)}\n`, {
		encoding: "utf8",
		mode: PRIVATE_FILE_MODE,
	});
	await chmod(ownerPath, PRIVATE_FILE_MODE);
	return owner;
}

async function assertLockOwnership(lockPath: string, token: string): Promise<void> {
	const owner = await readLockOwner(lockPath);
	if (owner?.token !== token) {
		throw new Error("history lock ownership lost");
	}
}

async function releaseHistoryLock(lockPath: string, token: string): Promise<void> {
	await removeLockDirectoryIf(lockPath, async () => {
		const owner = await readLockOwner(lockPath);
		return owner?.token === token;
	});
}

async function reclaimStaleLock(lockPath: string): Promise<boolean> {
	const owner = await readLockOwner(lockPath);
	if (owner) {
		if (lockOwnerIsActive(owner)) return false;
		return removeLockDirectoryIf(lockPath, async () => {
			const current = await readLockOwner(lockPath);
			return current?.token === owner.token && !lockOwnerIsActive(current);
		});
	}

	const stats = await stat(lockPath).catch(() => undefined);
	if (!stats || Date.now() - stats.mtimeMs <= LOCK_STALE_MS) return false;
	return removeLockDirectoryIf(lockPath, async () => !(await readLockOwner(lockPath)));
}

async function readLockOwner(lockPath: string): Promise<LockOwner | undefined> {
	try {
		return normalizeLockOwnerRecord(
			JSON.parse(await readFile(path.join(lockPath, LOCK_OWNER_FILE), "utf8")),
		);
	} catch {
		return undefined;
	}
}

function lockOwnerIsActive(owner: LockOwner): boolean {
	// Same-host liveness is decidable, so a live owner is never evicted by age.
	if (owner.host === hostname()) {
		try {
			process.kill(owner.pid, 0);
			return true;
		} catch {
			return false;
		}
	}
	// Cross-host liveness is undecidable locally; bound takeover by owner age.
	const createdAtMs = Date.parse(owner.createdAt);
	if (!Number.isFinite(createdAtMs)) return false;
	return Date.now() - createdAtMs <= LOCK_STALE_MS;
}
