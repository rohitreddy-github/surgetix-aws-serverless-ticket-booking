import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from '../scripts/lib/outputs';

/** Git-ignored local file holding the load-test users' ID tokens (valid ~1 hour). */
export const TOKENS_FILE = join(REPO_ROOT, 'loadtest', '.tokens.json');
export const OUT_DIR = join(REPO_ROOT, 'loadtest', 'out');
export const LOADTEST_PREFIX = 'loadtest-';
export const LOADTEST_ADMIN = 'loadtest-admin';

export interface TokensFile {
  apiUrl: string;
  eventId: string;
  capacity: number;
  createdAt: string;
  usernames: string[];
  tokens: string[];
}

export function readTokensFile(): TokensFile {
  if (!existsSync(TOKENS_FILE)) {
    throw new Error(
      `${TOKENS_FILE} not found. Run: npm run loadtest:setup -- --users 200 --capacity 500`,
    );
  }
  return JSON.parse(readFileSync(TOKENS_FILE, 'utf8')) as TokensFile;
}

/** Cognito ID tokens last 1 hour; refuse to start a run with tokens about to expire. */
export function tokensAgeMinutes(): number {
  return (Date.now() - statSync(TOKENS_FILE).mtimeMs) / 60_000;
}

export function loadtestUsername(i: number): string {
  return `${LOADTEST_PREFIX}${String(i).padStart(4, '0')}`;
}
