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
  | { template: 'password_changed'; to: string; locale: Locale; data: { at: string } }
  | {
      template: 'delete_account_code';
      to: string;
      locale: Locale;
      data: { code: string; ttlMinutes: number };
    }
  | {
      template: 'deletion_link';
      to: string;
      locale: Locale;
      data: { url: string; ttlHours: number };
    }
  | {
      template: 'deletion_scheduled';
      to: string;
      locale: Locale;
      /** scheduledFor: ISO instant; manageUrl: where to cancel on the web. */
      data: { scheduledFor: string; manageUrl: string };
    }
  | { template: 'deletion_cancelled'; to: string; locale: Locale; data: { at: string } }
  | { template: 'account_erased'; to: string; locale: Locale; data: { at: string } }
  | {
      template: 'staff_invite';
      to: string;
      locale: Locale;
      /** role: staff role name; url: single-use link to set a password; ttlHours: link lifetime. */
      data: { role: string; url: string; ttlHours: number };
    }
  | {
      template: 'support_reply';
      to: string;
      locale: Locale;
      /** number: ticket number; subject: the ticket subject; url: where to read the reply. */
      data: { number: number; subject: string; url: string };
    };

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

type Block = string | { code: string } | { link: string; label: string };

function block(b: Block): string {
  if (typeof b === 'string') return `<p style="margin:0 0 12px">${escapeHtml(b)}</p>`;
  if ('code' in b)
    return `<p style="font-size:28px;letter-spacing:6px;font-weight:700;margin:16px 0">${escapeHtml(b.code)}</p>`;
  return `<p style="margin:16px 0"><a href="${escapeHtml(b.link)}" style="background:#1f4d3a;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none;display:inline-block">${escapeHtml(b.label)}</a></p><p style="margin:0 0 12px;font-size:12px;color:#666;word-break:break-all">${escapeHtml(b.link)}</p>`;
}

function layout(blocks: Block[]): string {
  const body = blocks.map(block).join('');
  return `<!doctype html><html><body style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#111;max-width:520px;margin:24px auto;padding:0 16px">${body}<p style="color:#666;font-size:12px;margin-top:24px">NutriX</p></body></html>`;
}

function codeEmail(subject: string, intro: string, code: string, outro: string[]): RenderedEmail {
  return {
    subject,
    text: [intro, '', code, '', ...outro, '', 'NutriX'].join('\n'),
    html: layout([intro, { code }, ...outro]),
  };
}

function plain(subject: string, lines: Block[]): RenderedEmail {
  const text = lines.map((b) =>
    typeof b === 'string' ? b : 'code' in b ? b.code : `${b.label}: ${b.link}`,
  );
  return { subject, text: [...text, '', 'NutriX'].join('\n'), html: layout(lines) };
}

/** A date like "22 January 2027" in the reader's language, in India time. */
function longDate(iso: string, locale: Locale): string {
  return new Intl.DateTimeFormat(locale === 'hi' ? 'hi-IN' : 'en-IN', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  }).format(new Date(iso));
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
    case 'delete_account_code': {
      const { code, ttlMinutes } = message.data;
      return hi
        ? codeEmail(
            'NutriX खाता हटाने का कोड',
            'अपना NutriX खाता हटाने की पुष्टि के लिए यह कोड दर्ज करें:',
            code,
            [
              `यह कोड ${ttlMinutes} मिनट तक मान्य है।`,
              'अगर आपने यह अनुरोध नहीं किया है, तो इस ईमेल को अनदेखा करें। आपका खाता नहीं हटेगा।',
            ],
          )
        : codeEmail(
            'Your NutriX account deletion code',
            'Enter this code to confirm deleting your NutriX account:',
            code,
            [
              `It's valid for ${ttlMinutes} minutes.`,
              "If you didn't ask for this, ignore this email. Your account won't be deleted.",
            ],
          );
    }
    case 'deletion_link': {
      const { url, ttlHours } = message.data;
      return hi
        ? plain('अपना NutriX खाता हटाने की पुष्टि करें', [
            'किसी ने इस ईमेल पते वाले NutriX खाते को हटाने का अनुरोध किया है।',
            'अगर यह आप थे, तो पुष्टि के लिए नीचे दिए बटन पर टैप करें। खाता 30 दिन बाद स्थायी रूप से हटा दिया जाएगा, और तब तक आप इसे रद्द कर सकते हैं।',
            { link: url, label: 'खाता हटाने की पुष्टि करें' },
            `यह लिंक ${ttlHours} घंटे तक और केवल एक बार काम करेगा।`,
            'अगर आपने यह अनुरोध नहीं किया है, तो इस ईमेल को अनदेखा करें। कुछ नहीं बदलेगा।',
          ])
        : plain('Confirm deleting your NutriX account', [
            'Someone asked to delete the NutriX account that uses this email address.',
            'If it was you, confirm with the button below. The account is permanently deleted after 30 days, and you can cancel until then.',
            { link: url, label: 'Confirm account deletion' },
            `The link works once, for ${ttlHours} hours.`,
            "If you didn't ask for this, ignore this email. Nothing will change.",
          ]);
    }
    case 'deletion_scheduled': {
      const date = longDate(message.data.scheduledFor, message.locale);
      const url = message.data.manageUrl;
      return hi
        ? plain('आपका NutriX खाता हटाया जाएगा', [
            `आपका NutriX खाता और उसका सारा डेटा ${date} को स्थायी रूप से हटा दिया जाएगा। आपको सभी डिवाइस से साइन आउट कर दिया गया है।`,
            'मन बदल गया? उस तारीख से पहले कभी भी ऐप या वेबसाइट में साइन इन करें और सेटिंग्स → गोपनीयता में "हटाना रद्द करें" चुनें।',
            { link: url, label: 'गोपनीयता सेटिंग्स खोलें' },
            'अगर यह अनुरोध आपने नहीं किया, तो तुरंत साइन इन करके इसे रद्द करें और अपना पासवर्ड बदलें।',
          ])
        : plain('Your NutriX account will be deleted', [
            `Your NutriX account and all its data will be permanently deleted on ${date}. You've been signed out on every device.`,
            'Changed your mind? Sign in to the app or website any time before then and choose "Cancel deletion" in Settings → Privacy.',
            { link: url, label: 'Open privacy settings' },
            "If you didn't ask for this, sign in now to cancel it and change your password.",
          ]);
    }
    case 'deletion_cancelled':
      return hi
        ? plain('आपका NutriX खाता नहीं हटाया जाएगा', [
            'आपके NutriX खाते को हटाने का अनुरोध रद्द कर दिया गया है। आपका खाता और डेटा पहले जैसे बने रहेंगे।',
            'अगर यह आपने नहीं किया, तो अपना पासवर्ड बदलें और सहायता से संपर्क करें।',
          ])
        : plain('Your NutriX account will not be deleted', [
            'The request to delete your NutriX account was cancelled. Your account and data stay as they were.',
            "If this wasn't you, change your password and contact support.",
          ]);
    case 'account_erased':
      return hi
        ? plain('आपका NutriX खाता हटा दिया गया है', [
            'जैसा आपने अनुरोध किया था, आपका NutriX खाता और उससे जुड़ा सारा डेटा स्थायी रूप से हटा दिया गया है।',
            'यह आखिरी ईमेल है जो हम इस पते पर भेजेंगे। NutriX इस्तेमाल करने के लिए धन्यवाद।',
          ])
        : plain('Your NutriX account has been deleted', [
            'As you asked, your NutriX account and all the data linked to it have been permanently deleted.',
            "This is the last email we'll send to this address. Thank you for using NutriX.",
          ]);
    case 'staff_invite': {
      const { role, url, ttlHours } = message.data;
      return hi
        ? plain('NutriX एडमिन में आमंत्रण', [
            `आपको NutriX एडमिन डैशबोर्ड में "${role}" भूमिका के साथ जोड़ा गया है।`,
            'पासवर्ड सेट करने के लिए नीचे दिए बटन पर टैप करें। फिर साइन इन करके ऑथेंटिकेटर ऐप से दो-चरणीय सत्यापन चालू करें।',
            { link: url, label: 'पासवर्ड सेट करें' },
            `यह लिंक ${ttlHours} घंटे तक और केवल एक बार काम करेगा। अगर आपको इसकी उम्मीद नहीं थी, तो इस ईमेल को अनदेखा करें।`,
          ])
        : plain("You've been invited to NutriX Admin", [
            `You've been given the "${role}" role on the NutriX admin dashboard.`,
            'Set your password with the button below, then sign in and turn on two-step verification with an authenticator app.',
            { link: url, label: 'Set your password' },
            `The link works once, for ${ttlHours} hours. If you weren't expecting this, ignore this email.`,
          ]);
    }
    case 'support_reply': {
      const { number, subject, url } = message.data;
      return hi
        ? plain(`आपके सहायता अनुरोध #${number} का जवाब`, [
            `NutriX सहायता ने आपके अनुरोध "${subject}" का जवाब दिया है।`,
            'जवाब पढ़ने और उत्तर देने के लिए ऐप या वेबसाइट में सहायता खोलें।',
            { link: url, label: 'जवाब पढ़ें' },
          ])
        : plain(`Reply to your support request #${number}`, [
            `NutriX support replied to your request "${subject}".`,
            'Open Support in the app or on the website to read it and reply.',
            { link: url, label: 'Read the reply' },
          ]);
    }
  }
}
