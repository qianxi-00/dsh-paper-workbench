import assert from 'node:assert/strict';
import { formatSummary, planCleanup } from './cleanup-actions.mjs';

const run = (id, workflowId, workflowName, headBranch, createdAt, status, conclusion) => ({
  id: String(id),
  workflow_id: workflowId,
  name: workflowName,
  head_branch: headBranch,
  created_at: createdAt,
  status,
  conclusion,
});

const plan = planCleanup({
  runs: [
    run(101, 1, 'CI', 'dev', '2025-01-01T00:00:00Z', 'completed', 'success'),
    run(103, 1, 'CI', 'dev', '2025-01-02T00:00:00Z', 'completed', 'success'),
    run(102, 1, 'CI', 'dev', '2025-01-03T00:00:00Z', 'completed', 'failure'),
    run(203, 1, 'CI', 'feature/pr', '2025-01-01T00:00:00Z', 'completed', 'success'),
    run(202, 1, 'CI', 'feature/pr', '2025-01-02T00:00:00Z', 'completed', 'success'),
    run(201, 1, 'CI', 'feature/pr', '2025-01-03T00:00:00Z', 'completed', 'failure'),
    run(301, 1, 'CI', 'merged-branch', '2025-01-02T12:00:00Z', 'completed', 'success'),
    run(401, 2, 'Release', 'v1.2.0', '2025-01-01T00:00:00Z', 'completed', 'success'),
    run(402, 2, 'Release', 'v1.2.0', '2025-01-02T00:00:00Z', 'completed', 'failure'),
    run(501, 2, 'Release', 'draft-tag', '2025-01-03T00:00:00Z', 'completed', 'success'),
    run(601, 1, 'CI', 'old-runner', '2024-12-31T00:00:00Z', 'in_progress', null),
  ],
  artifacts: [
    { id: 71, expired: false, workflow_run: { id: 103 } },
    { id: 72, expired: false, workflow_run: { id: 101 } },
    { id: 73, expired: true, workflow_run: { id: 102 } },
    { id: 74, expired: false },
  ],
  caches: [
    { id: 81, ref: 'refs/heads/main', last_accessed_at: '2025-01-01T00:00:00Z' },
    { id: 82, ref: 'refs/heads/main', last_accessed_at: '2025-01-02T00:00:00Z' },
    { id: 83, ref: 'refs/heads/feature', last_accessed_at: '2025-01-01T00:00:00Z' },
  ],
  openPullBranches: ['feature/pr'],
  publishedReleaseTags: ['v1.2.0'],
});

assert.deepEqual(plan.keepRunIds, ['102', '103', '201', '202', '301', '401', '402', '501', '601']);
assert.deepEqual(plan.deleteRunIds, ['101', '203']);
assert.deepEqual(plan.keepArtifactIds, ['71', '74']);
assert.deepEqual(plan.deleteArtifactIds, ['72', '73']);
assert.deepEqual(plan.keepCacheIds, ['82', '83']);
assert.deepEqual(plan.deleteCacheIds, ['81']);

const artifactSafety = planCleanup({
  runs: [
    run(701, 1, 'CI', 'dev', '2025-01-01T00:00:00Z', 'in_progress', null),
    run(707, 1, 'CI', 'dev', '2025-01-01T00:00:00Z', 'queued', null),
    run(708, 1, 'CI', 'dev', '2025-01-01T00:00:00Z', 'waiting', null),
    run(709, 1, 'CI', 'dev', '2025-01-01T00:00:00Z', 'requested', null),
    run(710, 1, 'CI', 'dev', '2025-01-01T00:00:00Z', 'pending', null),
    run(702, 1, 'CI', 'dev', '2025-01-03T00:00:00Z', 'completed', 'success'),
    run(703, 1, 'CI', 'dev', '2025-01-02T00:00:00Z', 'completed', 'success'),
  ],
  artifacts: [
    { id: 900, expired: false, workflow_run: { id: 999 } },
    { id: 901, expired: true, workflow_run: { id: 701 } },
    { id: 911, expired: true, workflow_run: { id: 707 } },
    { id: 912, expired: true, workflow_run: { id: 708 } },
    { id: 913, expired: true, workflow_run: { id: 709 } },
    { id: 914, expired: true, workflow_run: { id: 710 } },
    { id: 902, expired: false },
    { id: 903, expired: true, workflow_run: null },
    { id: 904, expired: false, workflow_run: { id: 703 } },
    { id: 905, expired: false, workflow_run: { id: 702 } },
    { id: 906, expired: true, workflow_run: { id: 702 } },
  ],
  caches: [],
  openPullBranches: [],
  publishedReleaseTags: [],
});
assert.deepEqual(artifactSafety.keepArtifactIds, ['900', '901', '902', '903', '905', '911', '912', '913', '914']);
assert.deepEqual(artifactSafety.deleteArtifactIds, ['904', '906']);
assert.deepEqual(artifactSafety.keepArtifactReasons, {
  missingAssociation: ['902', '903'],
  runMissingFromSnapshot: ['900'],
  activeRun: ['901', '911', '912', '913', '914'],
  retainedRun: ['905'],
});
const summary = formatSummary({
  before: { runs: [], artifacts: [], caches: [] },
  plan: artifactSafety,
  deleted: { runs: [], artifacts: [], caches: [] },
});
assert.match(summary, /Artifact has no run association \(kept conservatively\): 902, 903/);
assert.match(summary, /Associated run is absent from this run snapshot \(kept conservatively\): 900/);
assert.match(summary, /Associated run is not completed \(protected\): 901/);

const releaseDispatchRetention = planCleanup({
  now: Date.parse('2026-12-04T00:00:00Z'),
  runs: [
    { ...run(801, 2, 'Release', 'main', '2026-12-03T01:00:00Z', 'completed', 'success'), event: 'workflow_dispatch' },
    { ...run(802, 2, 'Release', 'main', '2026-12-03T03:00:00Z', 'completed', 'success'), event: 'workflow_dispatch' },
    { ...run(803, 2, 'Release', 'main', '2026-12-03T05:00:00Z', 'completed', 'failure'), event: 'workflow_dispatch' },
    { ...run(804, 2, 'Release', 'main', '2026-11-01T00:00:00Z', 'completed', 'success'), event: 'workflow_dispatch' },
  ],
  artifacts: [
    { id: 951, expired: false, workflow_run: { id: 801 } },
    { id: 952, expired: false, workflow_run: { id: 802 } },
    { id: 954, expired: false, workflow_run: { id: 804 } },
  ],
  caches: [],
  openPullBranches: [],
  publishedReleaseTags: [],
});
assert.deepEqual(releaseDispatchRetention.keepRunIds, ['801', '802', '803']);
assert.deepEqual(releaseDispatchRetention.deleteRunIds, ['804']);
assert.deepEqual(releaseDispatchRetention.keepArtifactIds, ['951', '952']);
assert.deepEqual(releaseDispatchRetention.deleteArtifactIds, ['954']);

console.log('Actions retention policy checks passed.');
