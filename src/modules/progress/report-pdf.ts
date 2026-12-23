import path from 'node:path';
import PDFDocument from 'pdfkit';
import type { Locale } from '../../core/http/locale.js';
import type { ProgressService } from './progress.service.js';

/**
 * Printable progress report (pdfkit). Fonts are bundled (assets/fonts, SIL OFL): pdfkit shapes
 * Devanagari through fontkit, so Hindi reports render correctly (conjuncts, matras, reph).
 * Noto Sans Devanagari has no Latin letters, so Hindi text is written in runs: Latin letters in
 * Noto Sans, everything else in Noto Sans Devanagari.
 */

const FONT_DIR = path.resolve('assets/fonts');
const FONTS = {
  latin: path.join(FONT_DIR, 'NotoSans-Regular.ttf'),
  latinBold: path.join(FONT_DIR, 'NotoSans-Bold.ttf'),
  deva: path.join(FONT_DIR, 'NotoSansDevanagari-Regular.ttf'),
  devaBold: path.join(FONT_DIR, 'NotoSansDevanagari-Bold.ttf'),
};

type View = Awaited<ReturnType<ProgressService['view']>>;

const LABELS = {
  en: {
    weekly: 'Weekly progress report',
    monthly: 'Monthly progress report',
    generated: 'Generated',
    weight: 'Weight',
    latest: 'Latest weigh-in',
    trend: 'Trend (smoothed)',
    rate: 'Rate',
    perWeek: 'kg/week',
    nutrition: 'Nutrition',
    loggedDays: 'Days logged',
    avgKcal: 'Average calories',
    kcalRange: 'Target range',
    avgProtein: 'Average protein',
    target: 'target',
    proteinMet: 'Days protein target met',
    water: 'Water',
    avgWater: 'Average on logged days',
    waterMet: 'Days water target met',
    workouts: 'Workouts',
    adherence: 'Scheduled workouts done',
    sessions: 'Sessions',
    sets: 'Working sets',
    volume: 'Volume',
    minutes: 'Minutes trained',
    records: 'Personal records',
    strength: 'Estimated 1-rep max',
    recovery: 'Sleep and steps',
    sleepAvg: 'Average sleep',
    hours: 'h',
    nights: 'nights',
    stepsAvg: 'Average steps',
    streaks: 'Streaks',
    workoutStreak: 'Workout streak',
    loggingStreak: 'Logging streak',
    waterStreak: 'Water streak',
    longest: 'longest',
    badges: 'Badges earned',
    insights: 'Highlights',
    none: 'No data yet',
    disclaimer: 'NutriX gives general fitness and nutrition guidance, not medical advice.',
  },
  hi: {
    weekly: 'साप्ताहिक प्रगति रिपोर्ट',
    monthly: 'मासिक प्रगति रिपोर्ट',
    generated: 'बनाई गई',
    weight: 'वज़न',
    latest: 'आख़िरी वज़न',
    trend: 'रुझान (औसत)',
    rate: 'दर',
    perWeek: 'किलो/सप्ताह',
    nutrition: 'पोषण',
    loggedDays: 'दर्ज दिन',
    avgKcal: 'औसत कैलोरी',
    kcalRange: 'लक्ष्य सीमा',
    avgProtein: 'औसत प्रोटीन',
    target: 'लक्ष्य',
    proteinMet: 'प्रोटीन लक्ष्य पूरा होने वाले दिन',
    water: 'पानी',
    avgWater: 'दर्ज दिनों का औसत',
    waterMet: 'पानी लक्ष्य पूरा होने वाले दिन',
    workouts: 'वर्कआउट',
    adherence: 'पूरे किए गए तय वर्कआउट',
    sessions: 'सेशन',
    sets: 'वर्किंग सेट',
    volume: 'वॉल्यूम',
    minutes: 'ट्रेनिंग के मिनट',
    records: 'पर्सनल रिकॉर्ड',
    strength: 'अनुमानित 1-रेप मैक्स',
    recovery: 'नींद और कदम',
    sleepAvg: 'औसत नींद',
    hours: 'घंटे',
    nights: 'रातें',
    stepsAvg: 'औसत कदम',
    streaks: 'स्ट्रीक',
    workoutStreak: 'वर्कआउट स्ट्रीक',
    loggingStreak: 'लॉगिंग स्ट्रीक',
    waterStreak: 'पानी स्ट्रीक',
    longest: 'सबसे लंबी',
    badges: 'मिले बैज',
    insights: 'मुख्य बातें',
    none: 'अभी कोई डेटा नहीं',
    disclaimer: 'NutriX सामान्य फ़िटनेस और पोषण मार्गदर्शन देता है, यह चिकित्सा सलाह नहीं है।',
  },
} as const;

/** Splits text into runs: Latin letters vs everything else (digits and punctuation work in both). */
export function fontRuns(text: string): { latin: boolean; text: string }[] {
  const runs: { latin: boolean; text: string }[] = [];
  for (const ch of text) {
    const latin = /[A-Za-z\u00C0-\u024F]/.test(ch);
    const neutral = /[\s\d.,:;()\-–—/%+×·'"!?]/.test(ch);
    const last = runs.at(-1);
    if (last && (neutral || last.latin === latin)) last.text += ch;
    else runs.push({ latin, text: ch });
  }
  return runs;
}

export function renderReportPdf(view: View, locale: Locale, generatedAt: Date): Promise<Buffer> {
  const L = LABELS[locale];
  const doc = new PDFDocument({
    size: 'A4',
    margin: 48,
    info: {
      Title: `NutriX ${view.from} – ${view.to}`,
      Author: 'NutriX',
      CreationDate: generatedAt,
    },
  });
  doc.registerFont('latin', FONTS.latin);
  doc.registerFont('latinBold', FONTS.latinBold);
  doc.registerFont('deva', FONTS.deva);
  doc.registerFont('devaBold', FONTS.devaBold);

  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => {
      resolve(Buffer.concat(chunks));
    });
    doc.on('error', reject);
  });

  const write = (
    text: string,
    opts: { size?: number; bold?: boolean; color?: string; gap?: number } = {},
  ) => {
    doc.fontSize(opts.size ?? 10.5).fillColor(opts.color ?? '#1f2933');
    const runs = locale === 'hi' ? fontRuns(text) : [{ latin: true, text }];
    runs.forEach((r, i) => {
      const font = r.latin ? (opts.bold ? 'latinBold' : 'latin') : opts.bold ? 'devaBold' : 'deva';
      doc.font(font).text(r.text, { continued: i < runs.length - 1 });
    });
    if (opts.gap) doc.moveDown(opts.gap);
  };
  const heading = (text: string) => {
    if (doc.y > doc.page.height - 140) doc.addPage();
    doc.moveDown(0.6);
    write(text, { size: 13, bold: true, color: '#0f766e', gap: 0.2 });
  };
  const row = (label: string, value: string) => {
    write(`${label}: ${value}`);
  };
  const num = (v: number | null | undefined, unit = '') =>
    v === null || v === undefined ? '—' : `${v}${unit ? ` ${unit}` : ''}`;

  write(`NutriX — ${view.range === 'week' ? L.weekly : L.monthly}`, {
    size: 18,
    bold: true,
    gap: 0.1,
  });
  write(`${view.from} – ${view.to}`, { size: 11, color: '#52606d' });
  write(`${L.generated}: ${generatedAt.toISOString().slice(0, 10)}`, {
    size: 9,
    color: '#7b8794',
    gap: 0.4,
  });

  if (view.insights.length) {
    heading(L.insights);
    for (const i of view.insights) write(`• ${i.message}`, { gap: 0.1 });
  }

  heading(L.weight);
  write(view.weight.message);
  row(L.latest, num(view.weight.latestKg, 'kg'));
  row(L.trend, num(view.weight.emaKg, 'kg'));
  if (view.weight.rateKgPerWeek !== null) row(L.rate, num(view.weight.rateKgPerWeek, L.perWeek));

  heading(L.nutrition);
  if (view.intake) {
    row(L.loggedDays, `${view.intake.loggedDays} / ${view.elapsedDays}`);
    if (view.display.showCalorieNumbers && view.intake.targets.kcalRange) {
      row(L.avgKcal, num(view.intake.avgKcal, 'kcal'));
      row(
        L.kcalRange,
        `${view.intake.targets.kcalRange.min}–${view.intake.targets.kcalRange.max} kcal`,
      );
    }
    row(
      L.avgProtein,
      `${num(view.intake.avgProteinG, 'g')} (${L.target} ${view.intake.targets.proteinG} g)`,
    );
    row(L.proteinMet, `${view.intake.daysProteinMet} / ${view.intake.loggedDays}`);
  } else write(L.none);

  heading(L.water);
  row(L.avgWater, num(view.water.avgMl, 'ml'));
  if (view.water.targetMl !== null)
    row(
      L.waterMet,
      `${view.water.daysMet ?? 0} / ${view.elapsedDays} (${L.target} ${view.water.targetMl} ml)`,
    );

  heading(L.workouts);
  const a = view.workouts.adherence;
  row(
    L.adherence,
    a.scheduled ? `${a.done} / ${a.scheduled}${a.pct !== null ? ` (${a.pct}%)` : ''}` : '—',
  );
  row(L.sessions, String(view.workouts.sessions));
  row(L.sets, String(view.workouts.setCount));
  row(L.volume, num(view.workouts.volumeKg, 'kg'));
  row(L.minutes, String(view.workouts.durationMin));
  if (view.workouts.e1rm.length) {
    write(`${L.strength}:`, { bold: true });
    for (const e of view.workouts.e1rm) {
      const change = e.changeKg === null ? '' : ` (${e.changeKg >= 0 ? '+' : ''}${e.changeKg} kg)`;
      write(`  ${e.name ?? e.exerciseId}: ${e.lastKg} kg${change}`);
    }
  }
  if (view.personalRecords.length) {
    write(`${L.records}:`, { bold: true });
    for (const p of view.personalRecords.slice(0, 12))
      write(`  ${p.localDate} · ${p.name ?? p.exerciseId}: ${p.value} ${p.unit}`);
  }

  heading(L.recovery);
  row(
    L.sleepAvg,
    view.sleep.avgHours === null
      ? '—'
      : `${view.sleep.avgHours} ${L.hours} (${view.sleep.nights} ${L.nights})`,
  );
  row(L.stepsAvg, num(view.steps.avgSteps));

  heading(L.streaks);
  const s = view.streaks;
  row(L.workoutStreak, `${s.workout.current} (${L.longest} ${s.workout.longest})`);
  row(L.loggingStreak, `${s.logging.current} (${L.longest} ${s.logging.longest})`);
  if (s.water) row(L.waterStreak, `${s.water.current} (${L.longest} ${s.water.longest})`);

  if (view.badges.length) {
    heading(L.badges);
    for (const b of view.badges) write(`• ${b.title}`);
  }

  doc.moveDown(1.2);
  write(L.disclaimer, { size: 8.5, color: '#7b8794' });
  doc.end();
  return done;
}
