/**
 * npm run smoke:email -- --to <verified-address>
 *
 * M5 check (spec section 13): sends ONE real booking confirmation e-mail to a real inbox.
 * The integration tests only mail the SES simulator, so this is the only path that proves a
 * human receives the e-mail and that its ticket links work.
 *
 * It creates a temporary admin and a temporary buyer whose Cognito e-mail is --to, creates
 * a 1-seat event, books it, waits for CONFIRMED, prints the outcome, and deletes both users.
 * In the SES sandbox, --to must be a verified identity.
 */
import { randomUUID } from 'node:crypto';
import { applyAwsProfile } from './lib/aws-env';
import { parseArgs } from './lib/args';

applyAwsProfile();
// Imported after applyAwsProfile so SDK clients created at import time use the profile.
const { createUser, deleteUser, generatePassword, login } = await import('./lib/cognito-users');
const { SurgeTixApi } = await import('./lib/api-client');
const { loadOutputs } = await import('./lib/outputs');
const { ADMIN_GROUP } = await import('@surgetix/shared');

const to = parseArgs().get('to');
if (!to || !/^[^@\s]+@[^@\s]+$/.test(to)) {
  console.error('Usage: npm run smoke:email -- --to <verified-address>');
  process.exit(1);
}

const out = await loadOutputs();
const api = new SurgeTixApi(out.apiUrl);
const run = Date.now().toString(36);
const admin = `smoke-admin-${run}`;
const buyer = `test-success-smoke-${run}`; // always approved by the fake provider

try {
  const adminPw = generatePassword();
  const buyerPw = generatePassword();
  await createUser(out.userPoolId, admin, adminPw, { groups: [ADMIN_GROUP] });
  await createUser(out.userPoolId, buyer, buyerPw, { email: to });
  const adminToken = await login(out.userPoolClientId, admin, adminPw);
  const buyerToken = await login(out.userPoolClientId, buyer, buyerPw);

  const ev = await api.createEvent(adminToken, {
    name: `Email check ${run}`,
    venue: 'SurgeTix Test Hall',
    startsAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    saleOpensAt: new Date(Date.now() - 60_000).toISOString(),
    capacity: 1,
    maxPerBooking: 1,
  });
  if (ev.status !== 201) throw new Error(`createEvent -> ${ev.status} ${JSON.stringify(ev.body)}`);
  const eventId = String(ev.body.eventId);

  const booked = await api.book(buyerToken, eventId, 1, `smoke-${randomUUID()}`);
  if (booked.status !== 202)
    throw new Error(`book -> ${booked.status} ${JSON.stringify(booked.body)}`);
  const bookingId = String(booked.body.bookingId);
  console.log(`Booking ${bookingId} accepted; waiting for the saga...`);

  const start = Date.now();
  let status = 'PENDING';
  let body: Record<string, unknown> = {};
  while (Date.now() - start < 120_000) {
    const res = await api.getBooking(buyerToken, bookingId);
    body = res.body;
    status = String(body.status);
    if (!['PENDING', 'HELD', 'PAID'].includes(status)) break;
    await new Promise((r) => setTimeout(r, 2_000));
  }
  console.log(`Final status: ${status} after ${Math.round((Date.now() - start) / 1000)}s`);
  if (status !== 'CONFIRMED') {
    console.log(JSON.stringify(body, null, 2));
    process.exitCode = 1;
  } else {
    // Ticket generation and the e-mail run asynchronously after CONFIRMED.
    console.log(
      'CONFIRMED. The ticket generator and notifier run from the BookingConfirmed event;\n' +
        'the e-mail should arrive within a minute (check spam). Open each ticket link in it.',
    );
  }
} finally {
  for (const u of [admin, buyer]) await deleteUser(out.userPoolId, u).catch(() => undefined);
  console.log('Temporary users deleted.');
}
