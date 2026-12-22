import { Router } from 'express';
import { z } from 'zod';
import { resolveLocale } from '../../core/http/locale.js';
import { validateRequest } from '../../core/http/validate.js';
import { jsonContent, problemResponse, type ApiRegistry } from '../../core/openapi/registry.js';
import { LEGAL_DOCS, LegalDocumentResponse, type LegalDocuments } from './legal-documents.js';

const LegalParams = z.object({ doc: z.enum(LEGAL_DOCS) });

export function legalRouter(documents: LegalDocuments): Router {
  const router = Router();
  router.get('/legal/:doc', (req, res) => {
    const { params } = validateRequest(req, { params: LegalParams });
    const document = documents.get(params.doc, resolveLocale(req));
    res
      .set('Cache-Control', 'public, max-age=300')
      .set('Vary', 'Accept-Language')
      .set('ETag', `"${document.doc}-${document.version}-${document.locale}"`)
      .json(document);
  });
  return router;
}

export function registerLegalOpenApi(registry: ApiRegistry): void {
  registry.registerPath({
    method: 'get',
    path: '/v1/legal/{doc}',
    tags: ['Privacy & consent'],
    summary: 'Privacy notice, terms or health disclaimer (markdown) with its current version',
    request: { params: LegalParams },
    responses: {
      200: { description: 'Document', ...jsonContent(LegalDocumentResponse) },
      400: problemResponse('Unknown document'),
    },
  });
}
