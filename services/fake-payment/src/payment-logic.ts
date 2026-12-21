import { UserPrefix } from '@surgetix/shared';

export type PaymentOutcome = 'SUCCESS' | 'DECLINE' | 'TIMEOUT' | 'SLOW_SUCCESS';

export interface PaymentRates {
  failureRate: number;
  timeoutRate: number;
}

/** A random source in [0, 1). Injected so tests can use a seeded generator. */
export type Rng = () => number;

/** Not retryable: the card was declined. The saga must NOT retry this. */
export class PaymentDeclined extends Error {
  constructor(message = 'Payment declined by provider') {
    super(message);
    this.name = 'PaymentDeclined';
  }
}

/** Retryable: the provider did not answer in time. The saga retries this (2x, backoff). */
export class PaymentProviderTimeout extends Error {
  constructor(message = 'Payment provider timed out') {
    super(message);
    this.name = 'PaymentProviderTimeout';
  }
}

/**
 * Decide what the simulated provider does for one call.
 * One random draw r: [0, timeoutRate) -> TIMEOUT, [timeoutRate, timeoutRate + failureRate) -> DECLINE.
 * Deterministic test overrides (dev only) key off the userId prefix.
 */
export function decideOutcome(
  userId: string,
  rates: PaymentRates,
  rng: Rng,
  allowTestOverrides: boolean,
): PaymentOutcome {
  if (allowTestOverrides) {
    if (userId.startsWith(UserPrefix.TEST_DECLINE)) return 'DECLINE';
    if (userId.startsWith(UserPrefix.TEST_TIMEOUT)) return 'TIMEOUT';
    if (userId.startsWith(UserPrefix.TEST_SLOW)) return 'SLOW_SUCCESS';
    if (userId.startsWith(UserPrefix.TEST_SUCCESS)) return 'SUCCESS';
  }
  const r = rng();
  if (r < rates.timeoutRate) return 'TIMEOUT';
  if (r < rates.timeoutRate + rates.failureRate) return 'DECLINE';
  return 'SUCCESS';
}

/** Uniform random latency in [min, max] milliseconds. */
export function randomLatencyMs(min: number, max: number, rng: Rng): number {
  if (max < min) throw new Error('MAX_LATENCY_MS must be >= MIN_LATENCY_MS');
  return Math.round(min + rng() * (max - min));
}

/** Small seeded PRNG (mulberry32) for deterministic unit tests. */
export function seededRng(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
