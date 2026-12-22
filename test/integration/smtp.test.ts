import { describe, expect, it } from 'vitest';
import { SmtpEmailSender } from '../../src/modules/email/email.sender.js';

const smtpUrl = process.env.TEST_SMTP_URL;
const mailpitApi = process.env.TEST_MAILPIT_API ?? 'http://localhost:8025';

interface MailpitList {
  messages: { ID: string; Subject: string; To: { Address: string }[] }[];
}

describe.skipIf(!smtpUrl)('SMTP delivery via Mailpit (set TEST_SMTP_URL to run)', () => {
  it('delivers a rendered verification email', async () => {
    const to = `smtp-test-${Date.now()}@example.com`;
    const sender = new SmtpEmailSender(smtpUrl!, 'NutriX <no-reply@nutrix.local>');
    await sender.send({
      template: 'verify_email',
      to,
      locale: 'en',
      data: { code: '424242', ttlMinutes: 15 },
    });
    sender.close();

    const search = await fetch(
      `${mailpitApi}/api/v1/search?query=${encodeURIComponent(`to:${to}`)}`,
    );
    const list = (await search.json()) as MailpitList;
    expect(list.messages).toHaveLength(1);
    expect(list.messages[0]?.Subject).toBe('Your NutriX verification code');

    const message = (await (
      await fetch(`${mailpitApi}/api/v1/message/${list.messages[0]!.ID}`)
    ).json()) as {
      Text: string;
      HTML: string;
    };
    expect(message.Text).toContain('424242');
    expect(message.HTML).toContain('424242');
    await fetch(`${mailpitApi}/api/v1/messages`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ IDs: [list.messages[0]!.ID] }),
    });
  });
});
