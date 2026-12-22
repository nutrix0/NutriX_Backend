import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { Locale } from '../../core/http/locale.js';

export const LEGAL_DOCS = ['privacy-notice', 'terms', 'health-disclaimer'] as const;
export type LegalDocId = (typeof LEGAL_DOCS)[number];

/**
 * Current version of each document. Bump the version whenever the text changes materially;
 * consents record the version the user saw, and clients re-prompt when it changes.
 */
export const LEGAL_VERSIONS: Record<LegalDocId, string> = {
  'privacy-notice': '2026-12-22-draft',
  terms: '2026-12-22-draft',
  'health-disclaimer': '2026-12-22-draft',
};

export const LegalDocumentResponse = z
  .object({
    doc: z.enum(LEGAL_DOCS),
    version: z.string(),
    locale: z.enum(['en', 'hi']).describe('Locale of the returned content'),
    requestedLocale: z.enum(['en', 'hi']),
    status: z.enum(['draft', 'in_force']),
    format: z.literal('markdown'),
    content: z.string(),
  })
  .meta({ id: 'LegalDocument' });
export type LegalDocumentResponse = z.infer<typeof LegalDocumentResponse>;

const LEGAL_DIR = new URL('../../../legal/', import.meta.url);

/** Loads documents once at startup. Hindi falls back to English until translations are reviewed. */
export class LegalDocuments {
  private readonly content = new Map<string, string>();

  constructor(baseDir: URL = LEGAL_DIR) {
    for (const doc of LEGAL_DOCS) {
      this.content.set(`en:${doc}`, readFileSync(new URL(`en/${doc}.md`, baseDir), 'utf8'));
      try {
        this.content.set(`hi:${doc}`, readFileSync(new URL(`hi/${doc}.md`, baseDir), 'utf8'));
      } catch {
        // No reviewed Hindi translation yet.
      }
    }
  }

  get(doc: LegalDocId, locale: Locale): LegalDocumentResponse {
    const localized = this.content.get(`${locale}:${doc}`);
    const content = localized ?? this.content.get(`en:${doc}`) ?? '';
    const version = LEGAL_VERSIONS[doc];
    return {
      doc,
      version,
      locale: localized ? locale : 'en',
      requestedLocale: locale,
      status: version.endsWith('-draft') ? 'draft' : 'in_force',
      format: 'markdown',
      content,
    };
  }
}
