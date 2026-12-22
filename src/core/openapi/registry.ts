import { OpenAPIRegistry, OpenApiGeneratorV31 } from '@asteasolutions/zod-to-openapi';
import { ProblemSchema, PROBLEM_CONTENT_TYPE } from '../http/problem.js';

export type ApiRegistry = OpenAPIRegistry;

/** Standard error responses shared by every operation. */
export const problemResponse = (description: string) => ({
  description,
  content: { [PROBLEM_CONTENT_TYPE]: { schema: ProblemSchema } },
});

/**
 * Schemas become named components through `.meta({ id })` when an operation references them,
 * so no `extendZodWithOpenApi` patching of Zod is needed.
 */
export function createRegistry(): OpenAPIRegistry {
  return new OpenAPIRegistry();
}

export function generateOpenApiDocument(
  registry: OpenAPIRegistry,
  info: { title: string; version: string },
) {
  const generator = new OpenApiGeneratorV31(registry.definitions);
  return generator.generateDocument({
    openapi: '3.1.0',
    info: {
      title: info.title,
      version: info.version,
      description:
        'NutriX REST API. Errors use RFC 9457 problem details (application/problem+json) with a stable `code`.',
    },
    servers: [{ url: '/' }],
  });
}
