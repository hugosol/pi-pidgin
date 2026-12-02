/**
 * The baseline record is only useful if it can be checked. These tests re-check the
 * correspondence it claims: the revision anchor, the artifact that runs acceptance,
 * and the dependency lockfile of this repository.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
	checkoutCarries,
	readBaselineRecord,
	readCheckoutCommit,
	readRevisionFile,
	resolveRecordPath,
	verifyLockfile,
} from "./baseline";

const record = readBaselineRecord();
const manifest: { packageManager: string } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
const testRuntime = manifest.packageManager;
const REFRESH_HINT =
	"refresh framework/docs/harness-baseline.json (sourceCombination lockfile sha256) after a deliberate dependency change";

test("baseline dependency paths support a relocated record root without changing absolute paths", () => {
	const worktree = path.resolve("isolated-worktree");
	const original = path.resolve("original-parent", "original-checkout");
	const absolute = path.resolve("external-anchor");
	expect(resolveRecordPath("../oracle", worktree, {})).toBe(path.resolve(worktree, "../oracle"));
	expect(resolveRecordPath("../oracle", worktree, { OMP_BASELINE_RECORD_ROOT: original })).toBe(path.resolve(original, "../oracle"));
	expect(resolveRecordPath(absolute, worktree, { OMP_BASELINE_RECORD_ROOT: original })).toBe(absolute);
});

describe("baseline record", () => {

	test("the recorded revision anchor is reachable in the checkout and names the recorded version", () => {
		const anchorPath = resolveRecordPath(record.harness.revisionAnchor.path);
		// The anchor is a revision, not a checkout position: the checkout that holds it may have moved
		// past it in commits of its own (the frozen baseline's later history removes material this
		// migration moved out), so what a run relies on is that the recorded revision is still in that
		// checkout's history and that its own bytes are the ones the record names. The record stays the
		// authority; the observed tip is recorded per run in the migration run record (D-01).
		expect(checkoutCarries(anchorPath, record.harness.revisionAnchor.commit)).toBe(true);

		const manifest = readRevisionFile(anchorPath, record.harness.revisionAnchor.commit, "packages/coding-agent/package.json");
		expect(manifest).not.toBeNull();
		const parsed = JSON.parse((manifest as Buffer).toString("utf8")) as { version?: string };
		expect(parsed.version).toBe(record.harness.revisionAnchor.version);

		// The record identifies that revision by its commit and by its tag; both have to name it.
		const tag = record.harness.revisionAnchor.tag;
		expect(tag).toBeDefined();
		expect(readCheckoutCommit(anchorPath, tag as string)).toEqual({
			commit: record.harness.revisionAnchor.commit,
			error: null,
		});
	});


	test("records the lockfile of this repository", () => {
		const own = verifyLockfile(record.sourceCombination.lockfile);
		const stale = [own]
			.filter(comparison => !comparison.matches)
			.map(
				comparison =>
					`${comparison.path}: recorded ${comparison.recordedSha256} but found ${comparison.actualSha256 ?? "<missing>"} — ${REFRESH_HINT}`,
			);
		expect(stale).toEqual([]);
	});

	test("records the accepted environment as conditions, not as pending work", () => {
		expect(process.platform as string).toBe(record.environment.platform);
		expect(process.arch as string).toBe(record.environment.arch);
		// The frozen record describes its historical run; package.json selects today's test runtime.
		expect(`bun@${Bun.version}`).toBe(testRuntime);
		expect(record.environment.nativesBuilt).toBe(false);
		expect(record.environment.checkoutRunsFullSession).toBe(false);
		expect(record.environment.conditions.length).toBeGreaterThan(0);
	});
});
