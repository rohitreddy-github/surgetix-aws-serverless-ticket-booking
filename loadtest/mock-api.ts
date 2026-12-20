/**
 * Local stand-in for POST /events/{id}/bookings, used ONLY to dry-run loadtest/rush.js
 * without AWS (npm run loadtest:dryrun). It mimics the API contract: Idempotency-Key
 * replay -> 200 with the same bookingId, sold out -> 409, otherwise 202. It is NOT the
 * real system and its numbers must never be reported as results.
 */
import { createServer, type IncomingMessage } from 'node:http';
import { deriveBookingId } from '@surgetix/shared';

export interface MockApi {
  url: string;
  close: () => Promise<void>;
  stats: () => { accepted: number; replays: number; soldOut: number; ticketsHeld: number };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => resolve(body));
  });
}

export function startMockApi(capacity: number, port = 0): Promise<MockApi> {
  const bookings = new Map<string, { quantity: number }>();
  let ticketsLeft = capacity;
  let replays = 0;
  let soldOut = 0;

  const server = createServer((req, res) => {
    void (async () => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const match = /^\/events\/([^/]+)\/bookings$/.exec(req.url ?? '');
      if (req.method !== 'POST' || !match)
        return send(404, { error: { code: 'NOT_FOUND', message: 'no route' } });
      const token = req.headers.authorization;
      const key = req.headers['idempotency-key'];
      if (!token) return send(401, { error: { code: 'UNAUTHORIZED', message: 'no token' } });
      if (typeof key !== 'string')
        return send(400, { error: { code: 'MISSING_IDEMPOTENCY_KEY', message: 'key' } });
      const { quantity } = JSON.parse(await readBody(req)) as { quantity: number };
      const bookingId = deriveBookingId(token, key);
      if (bookings.has(bookingId)) {
        replays++;
        return send(200, { bookingId, status: 'PENDING', statusUrl: `/bookings/${bookingId}` });
      }
      if (ticketsLeft < quantity) {
        soldOut++;
        return send(409, { error: { code: 'SOLD_OUT', message: 'sold out' } });
      }
      ticketsLeft -= quantity;
      bookings.set(bookingId, { quantity });
      return send(202, { bookingId, status: 'PENDING', statusUrl: `/bookings/${bookingId}` });
    })();
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      const actualPort = typeof address === 'object' && address ? address.port : port;
      resolve({
        url: `http://127.0.0.1:${actualPort}/`,
        close: () => new Promise((r) => server.close(() => r())),
        stats: () => ({
          accepted: bookings.size,
          replays,
          soldOut,
          ticketsHeld: capacity - ticketsLeft,
        }),
      });
    });
  });
}
