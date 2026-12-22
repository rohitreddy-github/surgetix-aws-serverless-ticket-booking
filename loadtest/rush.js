// k6 flash-sale rush (spec §10.3). Run through `npm run loadtest:run -- --total 500`.
//
// Scenario "rush": ramping-arrival-rate from 0 to the target rate over RAMP_SECONDS (default
// 10 s), held for HOLD_SECONDS (default 20 s). The target rate is chosen so that exactly TOTAL
// requests are sent; a longer hold spreads the same TOTAL at a lower rate.
// Each request: random user token, quantity 1-4, fresh Idempotency-Key; ~10 % are
// DELIBERATE DUPLICATES that replay an earlier accepted request (same key, same body)
// to prove idempotency (I4). 202/200/409 are expected; anything 5xx is a failure.
import http from 'k6/http';
import exec from 'k6/execution';
import { check } from 'k6';
import { Counter } from 'k6/metrics';
import { SharedArray } from 'k6/data';

const cfg = JSON.parse(open(__ENV.TOKENS_FILE || './.tokens.json'));
const tokens = new SharedArray('tokens', () => cfg.tokens);
const TOTAL = Number(__ENV.TOTAL || 500);
const DUPLICATE_RATE = Number(__ENV.DUPLICATE_RATE || 0.1);
const RAMP_SECONDS = Number(__ENV.RAMP_SECONDS || 10);
const HOLD_SECONDS = Number(__ENV.HOLD_SECONDS || 20);
// Arrivals over ramp + hold = rate * (ramp / 2 + hold). +5 % headroom because the discrete
// ramp delivers slightly fewer arrivals; the iterationInTest guard below caps it at TOTAL.
export const TARGET_RATE = Math.max(
  1,
  Math.ceil((TOTAL * 1.05) / (RAMP_SECONDS / 2 + HOLD_SECONDS)),
);

const status202 = new Counter('status_202');
const status200 = new Counter('status_200');
const status409 = new Counter('status_409');
const status4xxOther = new Counter('status_4xx_other');
const status5xx = new Counter('status_5xx');
const duplicatesSent = new Counter('duplicates_sent');
const duplicatesDeduplicated = new Counter('duplicates_deduplicated');
const duplicateMismatch = new Counter('duplicate_mismatch');

http.setResponseCallback(http.expectedStatuses(200, 202, 409));

export const options = {
  scenarios: {
    rush: {
      executor: 'ramping-arrival-rate',
      startRate: 0,
      timeUnit: '1s',
      preAllocatedVUs: Math.min(TARGET_RATE * 2, 1000),
      maxVUs: Math.min(TARGET_RATE * 6, 3000),
      stages: [
        { target: TARGET_RATE, duration: `${RAMP_SECONDS}s` },
        { target: TARGET_RATE, duration: `${HOLD_SECONDS}s` },
      ],
    },
  },
  thresholds: {
    // Unexpected responses (anything but 200/202/409) must stay below 1 %.
    http_req_failed: ['rate<0.01'],
    status_5xx: ['count<1'],
    duplicate_mismatch: ['count<1'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(50)', 'p(95)', 'p(99)', 'max'],
};

// Per-VU memory of accepted requests, used to send duplicates.
const accepted = [];

function newKey() {
  return `lt-${__VU}-${__ITER}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export default function () {
  // Send exactly TOTAL requests even though the arrival schedule may produce a few more.
  if (exec.scenario.iterationInTest >= TOTAL) return;

  let req;
  let isDuplicate = false;
  if (accepted.length > 0 && Math.random() < DUPLICATE_RATE) {
    req = accepted[Math.floor(Math.random() * accepted.length)];
    isDuplicate = true;
  } else {
    req = {
      token: tokens[Math.floor(Math.random() * tokens.length)],
      key: newKey(),
      quantity: 1 + Math.floor(Math.random() * 4),
      bookingId: undefined,
    };
  }

  const res = http.post(
    `${cfg.apiUrl}events/${cfg.eventId}/bookings`,
    JSON.stringify({ quantity: req.quantity }),
    {
      headers: {
        Authorization: req.token,
        'Idempotency-Key': req.key,
        'Content-Type': 'application/json',
      },
      tags: { kind: isDuplicate ? 'duplicate' : 'original' },
    },
  );

  if (res.status === 202) status202.add(1);
  else if (res.status === 200) status200.add(1);
  else if (res.status === 409) status409.add(1);
  else if (res.status >= 500) status5xx.add(1);
  else status4xxOther.add(1);

  check(res, { 'expected status (200/202/409)': (r) => [200, 202, 409].includes(r.status) });

  const ok = res.status === 200 || res.status === 202;
  const bookingId = ok ? res.json('bookingId') : undefined;
  if (isDuplicate) {
    duplicatesSent.add(1);
    if (ok) {
      if (bookingId === req.bookingId) duplicatesDeduplicated.add(1);
      else duplicateMismatch.add(1);
    }
  } else if (ok) {
    req.bookingId = bookingId;
    accepted.push(req);
  }
}

function count(data, name) {
  const m = data.metrics[name];
  return m ? m.values.count : 0;
}

export function handleSummary(data) {
  // Metrics are absent when no request completed (e.g. API unreachable): report zeros.
  const d = data.metrics.http_req_duration ? data.metrics.http_req_duration.values : {};
  const reqs = data.metrics.http_reqs ? data.metrics.http_reqs.values : { rate: 0 };
  const stats = {
    totalRequests: count(data, 'http_reqs'),
    status202: count(data, 'status_202'),
    status200: count(data, 'status_200'),
    status409: count(data, 'status_409'),
    status4xxOther: count(data, 'status_4xx_other'),
    status5xx: count(data, 'status_5xx'),
    duplicatesSent: count(data, 'duplicates_sent'),
    duplicatesDeduplicated: count(data, 'duplicates_deduplicated'),
    duplicateMismatches: count(data, 'duplicate_mismatch'),
    latencyMs: {
      p50: Math.round(d['p(50)'] || 0),
      p95: Math.round(d['p(95)'] || 0),
      p99: Math.round(d['p(99)'] || 0),
    },
    targetPeakRps: TARGET_RATE,
    avgRps: Math.round(reqs.rate * 10) / 10,
    durationSeconds: Math.round(data.state.testRunDurationMs / 100) / 10,
  };
  const failedThresholds = Object.entries(data.metrics)
    .filter(([, m]) => m.thresholds && Object.values(m.thresholds).some((t) => !t.ok))
    .map(([name]) => name);
  const text =
    `\nSurgeTix rush: ${stats.totalRequests} requests in ${stats.durationSeconds}s ` +
    `(target peak ${stats.targetPeakRps} rps, avg ${stats.avgRps} rps)\n` +
    `  202 ${stats.status202} | 200 ${stats.status200} | 409 ${stats.status409} | ` +
    `other 4xx ${stats.status4xxOther} | 5xx ${stats.status5xx}\n` +
    `  duplicates sent ${stats.duplicatesSent}, deduplicated ${stats.duplicatesDeduplicated}, ` +
    `mismatches ${stats.duplicateMismatches}\n` +
    `  latency p50 ${stats.latencyMs.p50} ms | p95 ${stats.latencyMs.p95} ms | p99 ${stats.latencyMs.p99} ms\n` +
    `  thresholds: ${failedThresholds.length ? `FAILED (${failedThresholds.join(', ')})` : 'all passed'}\n`;
  const out = { stats, failedThresholds, raw: data.metrics };
  return {
    stdout: text,
    [__ENV.SUMMARY_PATH || 'summary.json']: JSON.stringify(out, null, 2),
  };
}
