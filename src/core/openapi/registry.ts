import { OpenAPIRegistry, OpenApiGeneratorV31 } from '@asteasolutions/zod-to-openapi';
import type { z } from 'zod';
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
  const document = generator.generateDocument({
    openapi: '3.1.0',
    info: {
      title: info.title,
      version: info.version,
      description:
        'NutriX REST API. Errors use RFC 9457 problem details (application/problem+json) with a stable `code`.',
    },
    servers: [{ url: '/' }],
  });
  return fixNullableRefs(document);
}

type Json = unknown;

const isNullableObjectType = (node: Json): boolean => {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
  const keys = Object.keys(node);
  const type = (node as { type?: unknown }).type;
  return (
    keys.length === 1 &&
    Array.isArray(type) &&
    type.length === 2 &&
    type.includes('object') &&
    type.includes('null')
  );
};

/**
 * zod-to-openapi renders `.nullable()` on a named schema as
 * `allOf: [{ $ref }, { type: ['object', 'null'] }]`, which client generators read as
 * "X and (empty object or null)". OpenAPI 3.1 says it directly: `anyOf: [{ $ref }, { type: 'null' }]`.
 */
export function fixNullableRefs<T>(node: T): T {
  if (Array.isArray(node)) return node.map((n: Json) => fixNullableRefs(n)) as T;
  if (!node || typeof node !== 'object') return node;
  const out: Record<string, Json> = {};
  for (const [key, value] of Object.entries(node)) out[key] = fixNullableRefs(value);
  const allOf = out.allOf;
  if (
    Array.isArray(allOf) &&
    allOf.length === 2 &&
    typeof (allOf[0] as { $ref?: unknown }).$ref === 'string' &&
    isNullableObjectType(allOf[1])
  ) {
    const { allOf: _replaced, ...rest } = out;
    return { ...rest, anyOf: [allOf[0], { type: 'null' }] } as T;
  }
  return out as T;
}

export const BEARER_AUTH = 'bearerAuth';

/** Declares the bearer token scheme used by `security: [{ bearerAuth: [] }]`. */
export function registerBearerAuth(registry: OpenAPIRegistry): void {
  registry.registerComponent('securitySchemes', BEARER_AUTH, {
    type: 'http',
    scheme: 'bearer',
    bearerFormat: 'JWT',
    description:
      'Access token from /v1/auth/login, /register, /google or /refresh (valid 15 minutes).',
  });
}

export const secured = [{ [BEARER_AUTH]: [] }];

export const jsonContent = (schema: z.ZodType) => ({
  content: { 'application/json': { schema } },
});
