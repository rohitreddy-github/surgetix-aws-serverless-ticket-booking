import { describe, expect, it } from 'vitest';
import {
  confirmedEmail,
  escapeHtml,
  failedEmail,
  failureMessage,
} from '../../services/notifier/src/templates';

describe('notifier templates', () => {
  it('confirmed e-mail lists every ticket link', () => {
    const mail = confirmedEmail('Rock & Roll', 'B1', [
      { ticketNumber: 1, jsonUrl: 'https://s3/1.json', qrUrl: 'https://s3/1.png' },
      { ticketNumber: 2, jsonUrl: 'https://s3/2.json', qrUrl: 'https://s3/2.png?a=1&b=2' },
    ]);
    expect(mail.subject).toBe('Your SurgeTix booking is confirmed');
    expect(mail.text).toContain('https://s3/2.png?a=1&b=2');
    expect(mail.html).toContain('Rock &amp; Roll');
    expect(mail.html).toContain('href="https://s3/2.png?a=1&amp;b=2"');
    expect(mail.html.match(/<li>/g)).toHaveLength(2);
  });
  it('failed e-mail explains the reason and says the user was not charged', () => {
    const mail = failedEmail('B1', 'PAYMENT_DECLINED');
    expect(mail.subject).toBe('Your SurgeTix booking could not be completed');
    expect(mail.text).toBe(
      'Your booking B1 could not be completed: your payment was declined. You were not charged.',
    );
  });
  it('refunded bookings say "refunded", not "not charged"', () => {
    expect(failedEmail('B1', 'HOLD_EXPIRED_REFUNDED').text).toContain('refunded in full');
  });
  it('falls back for unknown reasons and escapes HTML', () => {
    expect(failureMessage('WHATEVER')).toBe('an unexpected problem occurred');
    expect(escapeHtml(`<script>"x"&'y'</script>`)).toBe(
      '&lt;script&gt;&quot;x&quot;&amp;&#39;y&#39;&lt;/script&gt;',
    );
  });
});
