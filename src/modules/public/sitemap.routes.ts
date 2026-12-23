import { Router, type RequestHandler } from 'express';
import type { Model } from 'mongoose';
import { z } from 'zod';
import { jsonContent, type ApiRegistry } from '../../core/openapi/registry.js';

/**
 * Everything the website needs to build sitemap.xml and pre-render the public SEO pages:
 * every published exercise, food and recipe, with its slug, names and last change.
 */

interface SitemapDoc {
  slug: string;
  name: { en: string; hi?: string | null };
  updatedAt?: Date;
}

export interface SitemapRouterDeps {
  exercises: Model<object>;
  foods: Model<object>;
  recipes: Model<object>;
}

const Entry = z
  .object({
    slug: z.string(),
    name: z.object({ en: z.string(), hi: z.string().nullable() }),
    updatedAt: z.string().nullable(),
  })
  .meta({ id: 'SitemapEntry' });

const SitemapResponse = z
  .object({
    generatedAt: z.string(),
    exercises: z.array(Entry),
    foods: z.array(Entry),
    recipes: z.array(Entry),
  })
  .meta({ id: 'Sitemap' });

const LIVE = { status: 'published', deletedAt: { $exists: false } };

const publicCache: RequestHandler = (_req, res, next) => {
  res.set('Cache-Control', 'public, max-age=300, s-maxage=3600');
  next();
};

async function list(model: Model<object>) {
  const docs = await model
    .find(LIVE, { slug: 1, name: 1, updatedAt: 1, _id: 0 })
    .sort({ slug: 1 })
    .lean<SitemapDoc[]>();
  return docs.map((d) => ({
    slug: d.slug,
    name: { en: d.name.en, hi: d.name.hi ?? null },
    updatedAt: d.updatedAt?.toISOString() ?? null,
  }));
}

export function sitemapRouter(deps: SitemapRouterDeps): Router {
  const router = Router();
  router.get('/public/sitemap', publicCache, async (_req, res) => {
    const [exercises, foods, recipes] = await Promise.all([
      list(deps.exercises),
      list(deps.foods),
      list(deps.recipes),
    ]);
    res.json({ generatedAt: new Date().toISOString(), exercises, foods, recipes });
  });
  return router;
}

export function registerSitemapOpenApi(registry: ApiRegistry): void {
  registry.registerPath({
    method: 'get',
    path: '/v1/public/sitemap',
    tags: ['Public content'],
    summary: 'Slugs of every published exercise, food and recipe (for sitemaps and SSG)',
    responses: { 200: { description: 'All public pages', ...jsonContent(SitemapResponse) } },
  });
}
