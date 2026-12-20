/**
 * npm run loadtest:dryrun -- [--total 300] [--capacity 100]
 *
 * Runs loadtest/rush.js against a LOCAL mock API (no AWS, no cost) to check the k6
 * script itself: arrival schedule, duplicates, status accounting and the summary file.
 * The numbers describe the mock, not SurgeTix; never put them in the README.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { intArg, parseArgs } from '../scripts/lib/args';
import { readLoadTestStats } from '../scripts/lib/k6-summary';
import { REPO_ROOT } from '../scripts/lib/outputs';
import { startMockApi } from './mock-api';
import type { TokensFile } from './common';

const args = parseArgs();
const total = intArg(args, 'total', 300);
const capacity = intArg(args, 'capacity', 100);
const k6 = process.env.K6_BIN ?? 'k6';

const api = await startMockApi(capacity);
const dir = mkdtempSync(join(tmpdir(), 'surgetix-dryrun-'));
try {
  const tokensFile = join(dir, 'tokens.json');
  const summaryPath = join(dir, 'summary.json');
  const fake: TokensFile = {
    apiUrl: api.url,
    eventId: 'DRYRUN',
    capacity,
    createdAt: new Date().toISOString(),
    usernames: Array.from({ length: 20 }, (_, i) => `dry-${i}`),
    tokens: Array.from({ length: 20 }, (_, i) => `dry-token-${i}`),
  };
  writeFileSync(tokensFile, JSON.stringify(fake));
  mkdirSync(join(REPO_ROOT, 'loadtest', 'out'), { recursive: true });

  // Async spawn: the mock API runs in THIS process, so the event loop must stay free.
  const exitCode = await new Promise<number>((resolve, reject) => {
    const child = spawn(k6, ['run', '--quiet', join(REPO_ROOT, 'loadtest', 'rush.js')], {
      stdio: 'inherit',
      env: {
        ...process.env,
        TOTAL: String(total),
        TOKENS_FILE: tokensFile,
        SUMMARY_PATH: summaryPath,
      },
    });
    child.on('error', (err) =>
      reject(new Error(`Could not start k6 (${err.message}). Install k6 or set K6_BIN.`)),
    );
    child.on('close', (code) => resolve(code ?? 1));
  });

  const stats = readLoadTestStats(summaryPath);
  const mock = api.stats();
  console.log('\nDry-run consistency checks (mock API, not real results):');
  const checks: [string, boolean][] = [
    [`exactly ${total} requests sent (got ${stats.totalRequests})`, stats.totalRequests === total],
    [
      `k6 202 count (${stats.status202}) == mock accepted (${mock.accepted})`,
      stats.status202 === mock.accepted,
    ],
    [`mock never oversold (${mock.ticketsHeld}/${capacity})`, mock.ticketsHeld <= capacity],
    [`duplicates sent (${stats.duplicatesSent}) > 0`, stats.duplicatesSent > 0],
    [`no duplicate mismatches (${stats.duplicateMismatches})`, stats.duplicateMismatches === 0],
    [`no 5xx (${stats.status5xx})`, stats.status5xx === 0],
    [`k6 exit code 0 (thresholds passed): ${exitCode}`, exitCode === 0],
  ];
  for (const [label, ok] of checks) console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}`);
  process.exitCode = checks.every(([, ok]) => ok) ? 0 : 1;
} finally {
  await api.close();
  rmSync(dir, { recursive: true, force: true });
}
