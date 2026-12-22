import type { Locale } from '../../core/http/locale.js';

export type EmailMessage =
  | {
      template: 'verify_email';
      to: string;
      locale: Locale;
      data: { code: string; ttlMinutes: number };
    }
  | {
      template: 'reset_password';
      to: string;
      locale: Locale;
      data: { code: string; ttlMinutes: number };
    }
  | { template: 'password_changed'; to: string; locale: Locale; data: { at: string } };

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c] ?? c);

type Block = string | { code: string };

function layout(blocks: Block[]): string {
  const body = blocks
    .map((b) =>
      typeof b === 'string'
        ? `<p style="margin:0 0 12px">${escapeHtml(b)}</p>`
        : `<p style="font-size:28px;letter-spacing:6px;font-weight:700;margin:16px 0">${escapeHtml(b.code)}</p>`,
    )
    .join('');
  return `<!doctype html><html><body style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#111;max-width:520px;margin:24px auto;padding:0 16px">${body}<p style="color:#666;font-size:12px;margin-top:24px">NutriX</p></body></html>`;
}

function codeEmail(subject: string, intro: string, code: string, outro: string[]): RenderedEmail {
  return {
    subject,
    text: [intro, '', code, '', ...outro, '', 'NutriX'].join('\n'),
    html: layout([intro, { code }, ...outro]),
  };
}

/** Plain, accessible transactional emails in English and Hindi. */
export function renderEmail(message: EmailMessage): RenderedEmail {
  const hi = message.locale === 'hi';
  switch (message.template) {
    case 'verify_email': {
      const { code, ttlMinutes } = message.data;
      return hi
        ? codeEmail('आपका NutriX सत्यापन कोड', 'अपना ईमेल सत्यापित करने के लिए यह कोड दर्ज करें:', code, [
            `यह कोड ${ttlMinutes} मिनट तक मान्य है।`,
            'अगर आपने NutriX खाता नहीं बनाया है, तो इस ईमेल को अनदेखा करें।',
          ])
        : codeEmail(
            'Your NutriX verification code',
            'Enter this code to verify your email:',
            code,
            [
              `It's valid for ${ttlMinutes} minutes.`,
              "If you didn't create a NutriX account, you can ignore this email.",
            ],
          );
    }
    case 'reset_password': {
      const { code, ttlMinutes } = message.data;
      return hi
        ? codeEmail('NutriX पासवर्ड रीसेट कोड', 'अपना पासवर्ड रीसेट करने के लिए यह कोड दर्ज करें:', code, [
            `यह कोड ${ttlMinutes} मिनट तक मान्य है।`,
            'अगर आपने यह अनुरोध नहीं किया है, तो इस ईमेल को अनदेखा करें। आपका पासवर्ड नहीं बदलेगा।',
          ])
        : codeEmail(
            'Your NutriX password reset code',
            'Enter this code to reset your password:',
            code,
            [
              `It's valid for ${ttlMinutes} minutes.`,
              "If you didn't ask for this, ignore this email. Your password won't change.",
            ],
          );
    }
    case 'password_changed': {
      const lines = hi
        ? [
            'आपके NutriX खाते का पासवर्ड अभी बदला गया है, और अन्य सभी डिवाइस से साइन आउट कर दिया गया है।',
            'अगर यह आपने नहीं किया, तो तुरंत "पासवर्ड भूल गए" से पासवर्ड रीसेट करें और सहायता से संपर्क करें।',
          ]
        : [
            'The password for your NutriX account was just changed, and your other devices were signed out.',
            'If this wasn\'t you, reset your password now with "Forgot password" and contact support.',
          ];
      return {
        subject: hi ? 'आपका NutriX पासवर्ड बदला गया' : 'Your NutriX password was changed',
        text: [...lines, '', 'NutriX'].join('\n'),
        html: layout(lines),
      };
    }
  }
}
