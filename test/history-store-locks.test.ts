import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { withHistoryFileLock } from "../src/history-lock.ts";
import { LOCK_REMOVAL_CLAIM_DIRECTORY } from "../src/lock-directory.ts";
import {
	deferred,
	FIXTURE_TIMESTAMP,
	withStoreFixture,
	writeLockOwnerFixture,
} from "./history-store-harness.ts";

test("stale lock owned by a dead process is reclaimed", async () => {
	await withStoreFixture(async ({ storePath, loadStore }) => {
		const lockPath = `${storePath}.lock`;
		mkdirSync(lockPath, { recursive: true, mode: 0o700 });
		writeLockOwnerFixture(lockPath, {
			pid: 999_999,
			host: "stale-host",
			createdAt: "2000-01-01T00:00:00.000Z",
		});

		const store = await loadStore();
		await store.recordPrompt("alpha");

		assert.equal(store.entries[0]?.text, "alpha");
		assert.equal(existsSync(lockPath), false);
	});
});

test("stale history reclaimers wait for an existing removal claim", async () => {
	await withStoreFixture(async ({ storePath }) => {
		const lockPath = `${storePath}.lock`;
		mkdirSync(lockPath, { recursive: true, mode: 0o700 });
		writeLockOwnerFixture(lockPath, {
			pid: 999_999,
			host: hostname(),
			createdAt: FIXTURE_TIMESTAMP,
		});
		mkdirSync(path.join(lockPath, LOCK_REMOVAL_CLAIM_DIRECTORY));
		const releases = [deferred(), deferred()];
		const entered: number[] = [];
		const contenders = releases.map((release, index) =>
			withHistoryFileLock(storePath, async () => {
				entered.push(index);
				await release.promise;
			}),
		);

		await delay(100);
		const enteredWhileClaimed = entered.length;
		for (const release of releases) release.resolve();
		rmSync(path.join(lockPath, LOCK_REMOVAL_CLAIM_DIRECTORY), {
			force: true,
			recursive: true,
		});
		await Promise.all(contenders);

		assert.equal(enteredWhileClaimed, 0);
		assert.deepEqual(new Set(entered), new Set([0, 1]));
		assert.equal(existsSync(lockPath), false);
	});
});

test("live same-host owner is never evicted by lock age alone", async () => {
	await withStoreFixture(async ({ storePath }) => {
		const lockPath = `${storePath}.lock`;
		mkdirSync(lockPath, { recursive: true, mode: 0o700 });
		writeLockOwnerFixture(lockPath, {
			pid: process.pid,
			host: hostname(),
			createdAt: "2000-01-01T00:00:00.000Z",
		});

		await assert.rejects(
			withHistoryFileLock(storePath, async () => "unreachable"),
			/timed out waiting for history lock/,
		);
		assert.equal(existsSync(lockPath), true);
	});
});

test("dead owner is reclaimed and the successor publishes", async () => {
	await withStoreFixture(async ({ storePath }) => {
		const lockPath = `${storePath}.lock`;
		mkdirSync(lockPath, { recursive: true, mode: 0o700 });
		writeLockOwnerFixture(lockPath, {
			pid: 999_999,
			host: hostname(),
			createdAt: FIXTURE_TIMESTAMP,
		});

		const result = await withHistoryFileLock(storePath, async () => "acquired");

		assert.equal(result, "acquired");
		assert.equal(existsSync(lockPath), false);
	});
});

test("old owner release cannot delete a successor lock", async () => {
	await withStoreFixture(async ({ storePath }) => {
		const lockPath = `${storePath}.lock`;
		const oldHoldsLock = deferred();
		const oldMayFinish = deferred();
		const oldOwner = withHistoryFileLock(storePath, async () => {
			oldHoldsLock.resolve();
			await oldMayFinish.promise;
		});
		await oldHoldsLock.promise;

		// Simulate reclamation: a successor takes over the same lock path.
		rmSync(lockPath, { force: true, recursive: true });
		const successorHoldsLock = deferred();
		const successorMayFinish = deferred();
		const successor = withHistoryFileLock(storePath, async () => {
			successorHoldsLock.resolve();
			await successorMayFinish.promise;
		});
		await successorHoldsLock.promise;

		oldMayFinish.resolve();
		await oldOwner;
		assert.equal(existsSync(lockPath), true);

		successorMayFinish.resolve();
		await successor;
		assert.equal(existsSync(lockPath), false);
	});
});

test("resumed displaced writer cannot fence or publish over a successor", async () => {
	await withStoreFixture(async ({ storePath }) => {
		const lockPath = `${storePath}.lock`;
		const displacedHoldsLock = deferred();
		const displacedMayResume = deferred();
		const displaced = withHistoryFileLock(storePath, async (fence) => {
			displacedHoldsLock.resolve();
			await displacedMayResume.promise;
			await fence();
			return "published";
		});
		await displacedHoldsLock.promise;

		rmSync(lockPath, { force: true, recursive: true });
		const markerPath = `${storePath}.successor-marker`;
		await withHistoryFileLock(storePath, async () => {
			writeFileSync(markerPath, "published", { mode: 0o600 });
		});

		displacedMayResume.resolve();
		await assert.rejects(displaced, /ownership/);
		assert.equal(readFileSync(markerPath, "utf8"), "published");
		assert.equal(existsSync(lockPath), false);
	});
});
