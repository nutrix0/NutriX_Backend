import { createTransport, type Transporter } from 'nodemailer';
import { renderEmail, type EmailMessage } from './email.templates.js';

export interface EmailSender {
  send(message: EmailMessage): Promise<void>;
  close(): void;
}

/** Sends through any SMTP server: Mailpit locally, a transactional provider in production. */
export class SmtpEmailSender implements EmailSender {
  private readonly transport: Transporter;

  constructor(
    smtpUrl: string,
    private readonly from: string,
  ) {
    this.transport = createTransport(smtpUrl);
  }

  async send(message: EmailMessage): Promise<void> {
    const rendered = renderEmail(message);
    await this.transport.sendMail({
      from: this.from,
      to: message.to,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
    });
  }

  close(): void {
    this.transport.close();
  }
}
