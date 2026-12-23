import path from 'node:path';
import PDFDocument from 'pdfkit';
import type { Locale } from '../../core/http/locale.js';
import { fontRuns } from '../progress/report-pdf.js';
import { PLANS } from './billing.plans.js';
import type { PaymentDoc } from './billing.models.js';

/**
 * A payment receipt (pdfkit, bundled Noto fonts so Hindi shapes correctly). It is NOT a GST tax
 * invoice: that needs the seller's legal name, address and GSTIN, which come with the business
 * registration (see docs/billing.md).
 */

const FONT_DIR = path.resolve('assets/fonts');

const LABELS = {
  en: {
    title: 'Payment receipt',
    receiptNo: 'Receipt number',
    date: 'Date',
    billedTo: 'Billed to',
    plan: 'Plan',
    amount: 'Amount paid',
    inclusive: 'inclusive of applicable taxes',
    method: 'Payment method',
    paymentId: 'Payment reference',
    status: 'Status',
    refunded: 'Refunded',
    statuses: {
      captured: 'Paid',
      refunded: 'Refunded',
      partially_refunded: 'Partly refunded',
      failed: 'Failed',
    },
    note: 'This is a receipt for your payment. It is not a GST tax invoice.',
    help: 'Questions about a payment? Write to support from Settings → Help in the app.',
  },
  hi: {
    title: 'भुगतान रसीद',
    receiptNo: 'रसीद संख्या',
    date: 'तारीख़',
    billedTo: 'किसके नाम',
    plan: 'प्लान',
    amount: 'भुगतान की गई राशि',
    inclusive: 'लागू करों सहित',
    method: 'भुगतान का तरीका',
    paymentId: 'भुगतान संदर्भ',
    status: 'स्थिति',
    refunded: 'वापस की गई राशि',
    statuses: {
      captured: 'भुगतान हुआ',
      refunded: 'पैसे वापस',
      partially_refunded: 'कुछ पैसे वापस',
      failed: 'असफल',
    },
    note: 'यह आपके भुगतान की रसीद है। यह GST टैक्स इनवॉइस नहीं है।',
    help: 'भुगतान के बारे में सवाल? ऐप में सेटिंग → मदद से सपोर्ट को लिखें।',
  },
} as const;

const METHODS: Record<string, { en: string; hi: string }> = {
  upi: { en: 'UPI', hi: 'UPI' },
  card: { en: 'Card', hi: 'कार्ड' },
  netbanking: { en: 'Net banking', hi: 'नेट बैंकिंग' },
  wallet: { en: 'Wallet', hi: 'वॉलेट' },
  emandate: { en: 'Bank mandate', hi: 'बैंक मैंडेट' },
  google_play: { en: 'Google Play', hi: 'Google Play' },
};

export const formatRupees = (paise: number) =>
  `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function renderReceiptPdf(
  payment: Pick<
    PaymentDoc,
    | 'receiptNumber'
    | 'paidAt'
    | 'planId'
    | 'amountPaise'
    | 'refundedPaise'
    | 'status'
    | 'method'
    | 'externalId'
  >,
  billedTo: string,
  locale: Locale,
): Promise<Buffer> {
  const L = LABELS[locale];
  const doc = new PDFDocument({
    size: 'A5',
    margin: 40,
    info: { Title: `NutriX ${payment.receiptNumber ?? ''}`.trim(), Author: 'NutriX' },
  });
  doc.registerFont('latin', path.join(FONT_DIR, 'NotoSans-Regular.ttf'));
  doc.registerFont('latinBold', path.join(FONT_DIR, 'NotoSans-Bold.ttf'));
  doc.registerFont('deva', path.join(FONT_DIR, 'NotoSansDevanagari-Regular.ttf'));
  doc.registerFont('devaBold', path.join(FONT_DIR, 'NotoSansDevanagari-Bold.ttf'));

  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => {
      resolve(Buffer.concat(chunks));
    });
    doc.on('error', reject);
  });

  const write = (text: string, o: { size?: number; bold?: boolean; color?: string } = {}) => {
    doc.fontSize(o.size ?? 10.5).fillColor(o.color ?? '#1f2933');
    const runs = locale === 'hi' ? fontRuns(text) : [{ latin: true, text }];
    runs.forEach((r, i) => {
      const font = r.latin ? (o.bold ? 'latinBold' : 'latin') : o.bold ? 'devaBold' : 'deva';
      doc.font(font).text(r.text, { continued: i < runs.length - 1 });
    });
  };
  const row = (label: string, value: string) => {
    write(label, { size: 8.5, color: '#7b8794' });
    write(value, { size: 11 });
    doc.moveDown(0.5);
  };

  write('NutriX', { size: 20, bold: true, color: '#1f3d2b' });
  write(L.title, { size: 13, bold: true });
  doc.moveDown(1);

  row(L.receiptNo, payment.receiptNumber ?? '—');
  row(L.date, payment.paidAt.toISOString().slice(0, 10));
  row(L.billedTo, billedTo);
  row(L.plan, PLANS[payment.planId].name[locale]);
  row(L.amount, `${formatRupees(payment.amountPaise)} (${L.inclusive})`);
  if (payment.refundedPaise > 0) row(L.refunded, formatRupees(payment.refundedPaise));
  row(L.status, L.statuses[payment.status]);
  if (payment.method) row(L.method, METHODS[payment.method]?.[locale] ?? payment.method);
  row(L.paymentId, payment.externalId);

  doc.moveDown(1);
  write(L.note, { size: 9, color: '#52606d' });
  doc.moveDown(0.3);
  write(L.help, { size: 9, color: '#52606d' });
  doc.end();
  return done;
}
