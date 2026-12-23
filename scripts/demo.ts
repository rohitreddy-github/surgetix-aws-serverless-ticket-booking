/**
 * npm run demo [-- --fast]
 *
 * A one-command walkthrough of the deployed stage, made for a screen recording:
 * a 3-seat event, a confirmed booking, an idempotent retry, a declined payment that gives
 * its seat back, the last seat, a sold-out rejection, and the invariant check.
 *
 * It uses temporary users (deleted at the end) whose e-mails go to the SES simulator, and it
 * prints no account IDs, URLs or pool IDs, so the output is safe to show.
 */
import { randomUUID } from 'node:crypto';
import { parseArgs } from './lib/args';
import { applyAwsProfile } from './lib/aws-env';

applyAwsProfile();
// Imported after applyAwsProfile so SDK clients created at import time use the profile.
const { createUser, deleteUser, generatePassword, login } = await import('./lib/cognito-users');
const { SurgeTixApi } = await import('./lib/api-client');
const { loadOutputs } = await import('./lib/outputs');
const { evaluateEvent } = await import('./lib/checker');
const { ADMIN_GROUP, UserPrefix } = await import('@surgetix/shared');

const pace = parseArgs().has('fast') ? 0 : 1_200;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const secs = (since: number) => `${((Date.now() - since) / 1000).toFixed(1)} s`;

const out = await loadOutputs();
const api = new SurgeTixApi(out.apiUrl);
const run = Date.now().toString(36);
const users = {
  admin: `demo-admin-${run}`,
  alice: `${UserPrefix.TEST_SUCCESS}alice-${run}`,
  bob: `${UserPrefix.TEST_DECLINE}bob-${run}`, // the fake provider always declines this prefix
  carol: `${UserPrefix.TEST_SUCCESS}carol-${run}`,
  dave: `${UserPrefix.TEST_SUCCESS}dave-${run}`,
};
type Who = keyof typeof users;
const tokens = {} as Record<Who, string>;

let failures = 0;
function step(n: number, text: string): void {
  console.log(`\n${n}. ${text}`);
}
function ok(text: string): void {
  console.log(`   ✓ ${text}`);
}
function bad(text: string): void {
  failures++;
  console.log(`   ✗ ${text}`);
}

async function waitForFinal(who: Who, bookingId: string): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 120_000;
  for (;;) {
    const res = await api.getBooking(tokens[who], bookingId);
    const status = String(res.body.status);
    if (!['PENDING', 'HELD', 'PAID'].includes(status) || Date.now() > deadline) return res.body;
    await sleep(1_000);
  }
}

async function available(eventId: string): Promise<number> {
  return Number((await api.getEvent(eventId)).body.available);
}

async function waitForAvailable(eventId: string, want: number): Promise<number> {
  const deadline = Date.now() + 30_000;
  let now = await available(eventId);
  while (now !== want && Date.now() < deadline) {
    await sleep(1_000);
    now = await available(eventId);
  }
  return now;
}

async function book(who: Who, eventId: string, quantity: number, key = randomUUID()) {
  return api.book(tokens[who], eventId, quantity, key);
}

console.log('SurgeTix live demo: dev stage, ap-south-1\n');
console.log('Creating temporary users (admin, Alice, Bob, Carol, Dave)...');
try {
  for (const [who, username] of Object.entries(users) as [Who, string][]) {
    const pw = generatePassword();
    await createUser(
      out.userPoolId,
      username,
      pw,
      who === 'admin' ? { groups: [ADMIN_GROUP] } : {},
    );
    tokens[who] = await login(out.userPoolClientId, username, pw);
  }

  step(1, 'Admin creates "Demo Concert" with 3 seats (max 2 per booking)');
  const ev = await api.createEvent(tokens.admin, {
    name: `Demo Concert ${run}`,
    venue: 'SurgeTix Demo Hall',
    startsAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    saleOpensAt: new Date(Date.now() - 60_000).toISOString(),
    capacity: 3,
    maxPerBooking: 2,
  });
  if (ev.status !== 201) throw new Error(`createEvent -> ${ev.status} ${JSON.stringify(ev.body)}`);
  const eventId = String(ev.body.eventId);
  ok(`event created, available seats: ${await available(eventId)}`);
  await sleep(pace);

  step(2, 'Alice books 2 seats');
  const aliceKey = randomUUID();
  let t = Date.now();
  const a = await book('alice', eventId, 2, aliceKey);
  ok(`API answered ${a.status} ${String(a.body.status)} in ${secs(t)} (the saga runs async)`);
  const aliceId = String(a.body.bookingId);
  const aFinal = await waitForFinal('alice', aliceId);
  if (aFinal.status === 'CONFIRMED') {
    const n = (aFinal.ticketIds as unknown[] | undefined)?.length ?? 0;
    ok(`CONFIRMED in ${secs(t)}: reserve -> pay -> confirm, ${n} tickets issued`);
  } else bad(`expected CONFIRMED, got ${String(aFinal.status)}`);
  ok(`available seats: ${await available(eventId)}`);
  await sleep(pace);

  step(3, "Alice's app times out and retries with the same Idempotency-Key");
  const retry = await book('alice', eventId, 2, aliceKey);
  if (retry.body.bookingId === aliceId)
    ok(`API answered ${retry.status}: same booking returned, no second charge, no extra seats`);
  else bad(`retry returned a different booking (${retry.status})`);
  ok(`available seats: ${await available(eventId)}`);
  await sleep(pace);

  step(4, 'Bob books 1 seat, but his card is declined');
  t = Date.now();
  const b = await book('bob', eventId, 1);
  const bFinal = await waitForFinal('bob', String(b.body.bookingId));
  if (bFinal.status === 'FAILED_PAYMENT')
    ok(`FAILED_PAYMENT (${String(bFinal.failureReason)}) in ${secs(t)}`);
  else bad(`expected FAILED_PAYMENT, got ${String(bFinal.status)}`);
  const afterBob = await waitForAvailable(eventId, 1);
  if (afterBob === 1) ok('compensation released his held seat: available seats back to 1');
  else bad(`expected 1 seat available, got ${afterBob}`);
  await sleep(pace);

  step(5, 'Carol books the last seat');
  t = Date.now();
  const c = await book('carol', eventId, 1);
  const cFinal = await waitForFinal('carol', String(c.body.bookingId));
  if (cFinal.status === 'CONFIRMED') ok(`CONFIRMED in ${secs(t)}`);
  else bad(`expected CONFIRMED, got ${String(cFinal.status)}`);
  ok(`available seats: ${await available(eventId)}`);
  await sleep(pace);

  step(6, 'Dave tries to book after the sell-out');
  const d = await book('dave', eventId, 1);
  if (d.status === 409) {
    ok('API answered 409 SOLD_OUT straight away (fast-reject flag)');
  } else {
    const dFinal = await waitForFinal('dave', String(d.body.bookingId));
    if (dFinal.status === 'REJECTED_SOLD_OUT')
      ok('accepted (202), then the saga rejected it: REJECTED_SOLD_OUT, no seat oversold');
    else bad(`expected a sold-out rejection, got ${d.status} ${String(dFinal.status)}`);
  }
  await sleep(pace);

  step(7, 'Invariant check on the database (I1-I5 + dead-letter queues)');
  const report = await evaluateEvent(out, eventId);
  for (const check of report.checks) {
    (check.pass ? ok : bad)(`${check.id.padEnd(4)} ${check.name}`);
  }
  console.log(
    `   sold ${String(report.stats.ticketsSold ?? '?')} / 3, overall: ${report.pass ? 'PASS' : 'FAIL'}`,
  );

  console.log(
    '\nTo see the workflow graphs: AWS console -> Step Functions -> surgetix-dev-booking-saga.\n' +
      "The newest executions are this demo's (Bob's run shows the compensation path).",
  );
} finally {
  for (const username of Object.values(users))
    await deleteUser(out.userPoolId, username).catch(() => undefined);
  console.log('\nTemporary users deleted.');
}
console.log(
  failures === 0
    ? 'Demo finished: every step behaved as expected.'
    : `${failures} step(s) did not behave as expected.`,
);
process.exitCode = failures === 0 ? 0 : 1;
