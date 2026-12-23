import { z } from 'zod';
import { AppError, ErrorCode, defaultTitle, type FieldError } from './errors.js';

/** RFC 9457 problem details, extended with a stable `code` and the `requestId`. */
export const ProblemSchema = z
  .object({
    type: z.string().describe('URI identifying the problem type'),
    title: z.string(),
    status: z.number().int(),
    code: z.enum(Object.values(ErrorCode) as [ErrorCode, ...ErrorCode[]]),
    detail: z.string().optional(),
    instance: z.string().optional(),
    requestId: z.string().optional(),
    errors: z
      .array(z.object({ path: z.string(), message: z.string(), code: z.string().optional() }))
      .optional(),
  })
  .meta({ id: 'Problem', description: 'RFC 9457 problem details' });

export type Problem = z.infer<typeof ProblemSchema>;

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

export function problemType(code: ErrorCode): string {
  return `urn:nutrix:problem:${code.toLowerCase().replaceAll('_', '-')}`;
}

export interface ProblemResult {
  problem: Problem;
  headers: Record<string, string>;
  /** Unexpected errors (5xx) that should be logged at error level and reported. */
  unexpected: boolean;
}

interface BodyParserError {
  type: string;
  status?: number;
  expose?: boolean;
}

function isBodyParserError(err: unknown): err is BodyParserError {
  return (
    typeof err === 'object' &&
    err !== null &&
    'type' in err &&
    typeof err.type === 'string' &&
    ('status' in err || 'statusCode' in err)
  );
}

function fromAppError(err: AppError): Omit<ProblemResult, 'problem'> & { problem: Problem } {
  const problem: Problem = {
    type: problemType(err.code),
    title: defaultTitle(err.code),
    status: err.status,
    code: err.code,
  };
  if (err.detail) problem.detail = err.detail;
  if (err.errors?.length) problem.errors = err.errors;
  return {
    problem,
    headers: err.headers ?? {}, // A 503 we raise on purpose (dependency down, feature off) is expected, not a bug report.
    unexpected: err.status >= 500 && err.status !== 503,
  };
}

/** Maps anything thrown inside a request to a problem response. Never leaks internals. */
export function toProblem(err: unknown, context: { instance?: string; requestId?: string } = {}) {
  let result: ProblemResult;

  if (err instanceof AppError) {
    result = fromAppError(err);
  } else if (isBodyParserError(err)) {
    const mapped =
      err.type === 'entity.too.large'
        ? new AppError(413, ErrorCode.PAYLOAD_TOO_LARGE, {
            detail: 'Request body exceeds the size limit.',
          })
        : err.type === 'entity.parse.failed'
          ? new AppError(400, ErrorCode.MALFORMED_JSON, {
              detail: 'Request body is not valid JSON.',
            })
          : err.type === 'encoding.unsupported' || err.type === 'charset.unsupported'
            ? new AppError(415, ErrorCode.UNSUPPORTED_MEDIA_TYPE, {
                detail: 'Unsupported body encoding.',
              })
            : new AppError(400, ErrorCode.VALIDATION_FAILED, {
                detail: 'Request body could not be read.',
              });
    result = fromAppError(mapped);
  } else {
    result = fromAppError(
      new AppError(500, ErrorCode.INTERNAL, { detail: 'An unexpected error occurred.' }),
    );
  }

  if (context.instance) result.problem.instance = context.instance;
  if (context.requestId) result.problem.requestId = context.requestId;
  return result;
}

export function fieldErrorsFromZod(error: z.ZodError, location: string): FieldError[] {
  return error.issues.map((issue) => ({
    path: [location, ...issue.path.map(String)].join('.'),
    message: issue.message,
    code: issue.code,
  }));
}
