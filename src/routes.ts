import { Router } from 'express';
import {
  createRegistry,
  generateOpenApiDocument,
  type ApiRegistry,
} from './core/openapi/registry.js';
import { configRouter, registerSystemOpenApi } from './modules/system/system.routes.js';
import type { SystemConfigService } from './modules/system/system-config.service.js';

export interface V1Dependencies {
  systemConfig: SystemConfigService;
  openApi: { enabled: boolean; title: string; version: string };
}

/** Every module registers its OpenAPI paths here. Also used by `npm run openapi`. */
export function buildApiRegistry(): ApiRegistry {
  const registry = createRegistry();
  registerSystemOpenApi(registry);
  return registry;
}

export function buildV1Router(deps: V1Dependencies): Router {
  const router = Router();
  router.use(configRouter(deps.systemConfig));

  if (deps.openApi.enabled) {
    let document: unknown;
    router.get('/openapi.json', (_req, res) => {
      document ??= generateOpenApiDocument(buildApiRegistry(), deps.openApi);
      res.json(document);
    });
  }
  return router;
}
