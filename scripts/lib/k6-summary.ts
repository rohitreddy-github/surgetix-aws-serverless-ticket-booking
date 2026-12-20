import { readFileSync } from 'node:fs';
import type { LoadTestStats } from './invariants';

/** Shape written by loadtest/rush.js handleSummary(). */
export interface RushSummaryFile {
  stats: LoadTestStats;
}

export function readLoadTestStats(path: string): LoadTestStats {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as RushSummaryFile;
  return parsed.stats;
}
