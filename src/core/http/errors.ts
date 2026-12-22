/**
 * Stable, machine-readable error codes. Clients switch on these, never on messages.
 * Adding a code is backwards compatible; renaming or removing one is a breaking change.
 */
export const ErrorCode = {
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  MALFORMED_JSON: 'MALFORMED_JSON',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  UNSUPPORTED_MEDIA_TYPE: 'UNSUPPORTED_MEDIA_TYPE',
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  ROUTE_NOT_FOUND: 'ROUTE_NOT_FOUND',
  CONFLICT: 'CONFLICT',
  RATE_LIMITED: 'RATE_LIMITED',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
  INTERNAL: 'INTERNAL',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export interface FieldError {
  /** Location-qualified path, e.g. `body.weightKg` or `query.limit`. */
  path: string;
  message: string;
  code?: string;
}

export interface AppErrorOptions {
  /** Human-readable explanation specific to this occurrence. Shown to clients. */
  detail?: string;
  errors?: FieldError[];
  cause?: unknown;
  /** Extra response headers, e.g. Retry-After. */
  headers?: Record<string, string>;
}

const DEFAULT_TITLES: Record<ErrorCode, string> = {
  VALIDATION_FAILED: 'Request validation failed',
  MALFORMED_JSON: 'Malformed JSON body',
  PAYLOAD_TOO_LARGE: 'Payload too large',
  UNSUPPORTED_MEDIA_TYPE: 'Unsupported media type',
  UNAUTHORIZED: 'Authentication required',
  FORBIDDEN: 'Not allowed',
  NOT_FOUND: 'Resource not found',
  ROUTE_NOT_FOUND: 'Route not found',
  CONFLICT: 'Conflict',
  RATE_LIMITED: 'Too many requests',
  SERVICE_UNAVAILABLE: 'Service temporarily unavailable',
  INTERNAL: 'Internal server error',
};

export function defaultTitle(code: ErrorCode): string {
  return DEFAULT_TITLES[code];
}

/** An expected, client-facing error. Anything else thrown is treated as a 500. */
export class AppError extends Error {
  override readonly name = 'AppError';
  readonly status: number;
  readonly code: ErrorCode;
  readonly detail: string | undefined;
  readonly errors: FieldError[] | undefined;
  readonly headers: Record<string, string> | undefined;

  constructor(status: number, code: ErrorCode, options: AppErrorOptions = {}) {
    super(options.detail ?? DEFAULT_TITLES[code], { cause: options.cause });
    this.status = status;
    this.code = code;
    this.detail = options.detail;
    this.errors = options.errors;
    this.headers = options.headers;
  }
}

export const errors = {
  validation: (fieldErrors: FieldError[], detail?: string) =>
    new AppError(400, ErrorCode.VALIDATION_FAILED, {
      errors: fieldErrors,
      detail: detail ?? 'One or more fields are invalid.',
    }),
  unauthorized: (detail?: string) => new AppError(401, ErrorCode.UNAUTHORIZED, { detail }),
  forbidden: (detail?: string) => new AppError(403, ErrorCode.FORBIDDEN, { detail }),
  notFound: (detail?: string) => new AppError(404, ErrorCode.NOT_FOUND, { detail }),
  conflict: (detail?: string) => new AppError(409, ErrorCode.CONFLICT, { detail }),
  unavailable: (detail?: string) => new AppError(503, ErrorCode.SERVICE_UNAVAILABLE, { detail }),
};
