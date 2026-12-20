/** Tiny typed client for the SurgeTix REST API (used by integration tests and setup scripts). */
export interface ApiResponse<T = Record<string, unknown>> {
  status: number;
  body: T;
}

export class SurgeTixApi {
  constructor(private readonly baseUrl: string) {}

  private async request<T>(
    method: string,
    path: string,
    opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<ApiResponse<T>> {
    const res = await fetch(new URL(path.replace(/^\//, ''), this.baseUrl), {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(opts.token ? { Authorization: opts.token } : {}),
        ...opts.headers,
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
  }

  createEvent(token: string, body: Record<string, unknown>): Promise<ApiResponse> {
    return this.request('POST', '/admin/events', { token, body });
  }
  getEvent(eventId: string): Promise<ApiResponse> {
    return this.request('GET', `/events/${eventId}`);
  }
  book(
    token: string,
    eventId: string,
    quantity: number,
    idempotencyKey: string,
  ): Promise<ApiResponse> {
    return this.request('POST', `/events/${eventId}/bookings`, {
      token,
      body: { quantity },
      headers: { 'Idempotency-Key': idempotencyKey },
    });
  }
  getBooking(token: string, bookingId: string): Promise<ApiResponse> {
    return this.request('GET', `/bookings/${bookingId}`, { token });
  }
  myBookings(token: string): Promise<ApiResponse> {
    return this.request('GET', '/me/bookings', { token });
  }
}
