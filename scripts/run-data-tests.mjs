#!/usr/bin/env node
import { closeSync, existsSync, globSync, openSync, readFileSync, statSync, writeSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { parseArgs } from 'node:util';
import { isMainModule } from './lib/main-module.mjs';

const timingPath = new URL('./shared/data-test-durations.json', import.meta.url);

// CI builds the retained dist/ tree once in unit-built-output instead of in
// every unit shard. Historical /pro guards remain classified here while the
// public-fork failure baseline tracks their removal; WM_EXPECT_BUILT_OUTPUT=1
// keeps those retired assumptions loud rather than silently skipping them.
// Over-matching only moves a suite to the job that has the dashboard build; a
// suite that reads built output without naming it still fails loudly in a shard.
const BUILT_OUTPUT_REFERENCE = /built-output-guard|pro-built-output|WM_EXPECT_BUILT_OUTPUT|['"`/]dist\/|public\/pro\/|pro-test\/(?:node_modules|vite\.config)/;
const BUILT_OUTPUT_MODES = new Set(['all', 'only', 'exclude']);

export function loadFailureBaseline(path) {
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  if (parsed?.schema !== 'worldmonitor-public-fork-test-failures/v1' || typeof parsed.files !== 'object' || Array.isArray(parsed.files)) {
    throw new Error('Failure baseline must use worldmonitor-public-fork-test-failures/v1 with a files object');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(parsed.reviewBy ?? '')) {
    throw new Error('Failure baseline requires an ISO reviewBy date');
  }
  const today = new Date().toISOString().slice(0, 10);
  if (today > parsed.reviewBy) {
    throw new Error(`Failure baseline passed its ${parsed.reviewBy} review date; repair or explicitly re-review every remaining entry`);
  }
  const baseline = new Map();
  for (const [file, counts] of Object.entries(parsed.files)) {
    if (!/^(?:tests|cli\/test|api\/security)\/[^\0\r\n]+\.test\.(?:mjs|mts)$/.test(file)) {
      throw new Error(`Invalid failure-baseline path: ${file}`);
    }
    if (!counts || !Number.isSafeInteger(counts.failed) || counts.failed < 0
      || !Number.isSafeInteger(counts.cancelled) || counts.cancelled < 0) {
      throw new Error(`Invalid failure-baseline counts for ${file}`);
    }
    baseline.set(file, { failed: counts.failed, cancelled: counts.cancelled });
  }
  return baseline;
}

export function compareFailureBaseline(selected, summaries, baseline) {
  const selectedSet = new Set(selected);
  // Node's programmatic runner does not emit a file summary for every passing
  // file in a large multi-process run. A missing summary matters only for a
  // quarantined file, because that would make its expected failure unverified.
  const missing = selected.filter((file) => baseline.has(file) && !summaries.has(file));
  const unexpected = [];
  const stale = [];
  const changed = [];

  for (const file of selected) {
    const summary = summaries.get(file);
    if (!summary) continue;
    const expected = baseline.get(file);
    if (!expected) {
      if (!summary.success) unexpected.push(file);
      continue;
    }
    if (summary.success) {
      stale.push(file);
      continue;
    }
    const actual = {
      failed: summary.counts?.failed ?? 0,
      cancelled: summary.counts?.cancelled ?? 0,
    };
    if (actual.failed !== expected.failed || actual.cancelled !== expected.cancelled) {
      changed.push({ file, expected, actual });
    }
  }

  const unknown = [...baseline.keys()].filter((file) => !selectedSet.has(file));
  return { ok: missing.length === 0 && unexpected.length === 0 && stale.length === 0 && changed.length === 0, missing, unexpected, stale, changed, unknown };
}

export function readsBuiltOutput(source) {
  return BUILT_OUTPUT_REFERENCE.test(source);
}

export function selectByBuiltOutput(files, mode, readSource = (file) => readFileSync(file, 'utf8')) {
  if (!BUILT_OUTPUT_MODES.has(mode)) throw new Error('--built-output must be all, only or exclude');
  if (mode === 'all') return files;
  const wantBuilt = mode === 'only';
  return files.filter((file) => readsBuiltOutput(readSource(file)) === wantBuilt);
}

export function partitionTests(files, durations, total) {
  if (!Number.isSafeInteger(total) || total < 1) throw new Error('Shard count must be a positive integer');
  for (const duration of Object.values(durations)) {
    if (!Number.isFinite(duration) || duration <= 0) throw new Error('Test durations must be positive numbers');
  }
  const estimate = (file) => durations[file] ?? 1000;
  const ordered = [...new Set(files)].sort((a, b) => estimate(b) - estimate(a) || (a < b ? -1 : a > b ? 1 : 0));
  const shards = Array.from({ length: total }, () => ({ files: [], duration: 0 }));
  for (const file of ordered) {
    const shard = shards.reduce((least, next) => next.duration < least.duration ? next : least);
    shard.files.push(file);
    shard.duration += estimate(file);
  }
  return shards.map(({ files: selected }) => selected);
}

export async function main(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      shard: { type: 'string' },
      concurrency: { type: 'string', default: '4' },
      list: { type: 'boolean', default: false },
      'built-output': { type: 'string', default: 'all' },
      timings: { type: 'string' },
      'test-name-pattern': { type: 'string' },
      'failure-baseline': { type: 'string' },
    },
  });
  if (!/^[1-9]\d*$/.test(values.concurrency) || !Number.isSafeInteger(Number(values.concurrency))) {
    throw new Error('Concurrency must be a positive integer');
  }
  let index = 1;
  let total = 1;
  if (values.shard) {
    const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(values.shard);
    if (!match) throw new Error('Shard must be INDEX/TOTAL (for example 1/2)');
    [index, total] = match.slice(1).map(Number);
    if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || index > total) {
      throw new Error('Shard index must be between 1 and TOTAL');
    }
  }
  if (!positionals.length) throw new Error('Supply test files or globs');
  const allFiles = [...new Set(positionals.flatMap((pattern) => {
    const matches = (existsSync(pattern) && statSync(pattern).isFile() ? [pattern] : globSync(pattern))
      .map((file) => file.split(sep).join('/'));
    if (!matches.length) throw new Error(`No test files match ${pattern}`);
    return matches;
  }))];
  const failureBaseline = values['failure-baseline'] ? loadFailureBaseline(values['failure-baseline']) : undefined;
  if (failureBaseline) {
    const inventory = new Set(allFiles);
    const absent = [...failureBaseline.keys()].filter((file) => !inventory.has(file));
    if (absent.length) throw new Error(`Failure baseline names files outside the selected inventory: ${absent.join(', ')}`);
  }
  const files = selectByBuiltOutput(allFiles, values['built-output']);
  if (!files.length) throw new Error(`No test files remain for --built-output=${values['built-output']}`);
  const durations = JSON.parse(readFileSync(timingPath, 'utf8'));
  if (total > files.length) throw new Error('Shard count exceeds the test file count');
  const selected = partitionTests(files, durations, total)[index - 1];
  if (!selected.length) throw new Error('The selected shard contains no test files');
  if (values.list) {
    console.log(JSON.stringify(selected));
    return 0;
  }
  console.log(`Data tests: ${selected.length}/${files.length} files, shard ${index}/${total}, concurrency ${values.concurrency}`);
  const env = { ...process.env };
  // This is a new test run, even when a contract test invokes the CLI.
  delete env.NODE_TEST_CONTEXT;
  const timingFd = values.timings ? openSync(values.timings, 'w') : undefined;
  const summaries = new Map();
  let success = false;
  try {
    const events = run({
      files: selected.map((file) => resolve(file)),
      concurrency: Number(values.concurrency),
      timeout: 120000,
      execArgv: ['--import', 'tsx'],
      testNamePatterns: values['test-name-pattern'],
      env,
    });
    events.on('test:summary', (data) => {
      if (!data.file) success = data.success;
      if (data.file) summaries.set(relative(process.cwd(), data.file).split(sep).join('/'), data);
      if (timingFd !== undefined) writeSync(timingFd, `${JSON.stringify({
        file: data.file ? relative(process.cwd(), data.file).split(sep).join('/') : null,
        duration_ms: data.duration_ms,
        counts: data.counts,
        success: data.success,
      })}\n`);
    });
    await pipeline(events, new spec(), process.stdout, { end: false });
    if (failureBaseline) {
      const comparison = compareFailureBaseline(selected, summaries, failureBaseline);
      if (!comparison.ok) {
        if (comparison.missing.length) console.error(`Missing test summaries: ${comparison.missing.join(', ')}`);
        if (comparison.unexpected.length) console.error(`Unexpected failing files: ${comparison.unexpected.join(', ')}`);
        if (comparison.stale.length) console.error(`Failure baseline is stale; these files now pass: ${comparison.stale.join(', ')}`);
        for (const entry of comparison.changed) {
          console.error(`Failure count changed for ${entry.file}: expected ${JSON.stringify(entry.expected)}, got ${JSON.stringify(entry.actual)}`);
        }
        return 1;
      }
      const expectedHere = selected.filter((file) => failureBaseline.has(file)).length;
      console.log(`Failure baseline matched ${expectedHere} quarantined file(s); no unexpected file failures.`);
      return 0;
    }
    return success ? 0 : 1;
  } finally {
    if (timingFd !== undefined) closeSync(timingFd);
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
