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
  TOKEN_EXPIRED: 'TOKEN_EXPIRED',
  INVALID_TOKEN: 'INVALID_TOKEN',
  INVALID_REFRESH_TOKEN: 'INVALID_REFRESH_TOKEN',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  INVALID_CODE: 'INVALID_CODE',
  INVALID_LINK: 'INVALID_LINK',
  FORBIDDEN: 'FORBIDDEN',
  AGE_RESTRICTED: 'AGE_RESTRICTED',
  ACCOUNT_SUSPENDED: 'ACCOUNT_SUSPENDED',
  CONSENT_REQUIRED: 'CONSENT_REQUIRED',
  EMAIL_ALREADY_REGISTERED: 'EMAIL_ALREADY_REGISTERED',
  NOTICE_VERSION_MISMATCH: 'NOTICE_VERSION_MISMATCH',
  CONSENT_NOT_WITHDRAWABLE: 'CONSENT_NOT_WITHDRAWABLE',
  ONBOARDING_INCOMPLETE: 'ONBOARDING_INCOMPLETE',
  FEATURE_DISABLED: 'FEATURE_DISABLED',
  TOO_MANY_ATTEMPTS: 'TOO_MANY_ATTEMPTS',
  NOT_FOUND: 'NOT_FOUND',
  ROUTE_NOT_FOUND: 'ROUTE_NOT_FOUND',
  CONFLICT: 'CONFLICT',
  PRECONDITION_FAILED: 'PRECONDITION_FAILED',
  PRECONDITION_REQUIRED: 'PRECONDITION_REQUIRED',
  PLAN_INVALID: 'PLAN_INVALID',
  NO_ACTIVE_PLAN: 'NO_ACTIVE_PLAN',
  MEAL_PLAN_INVALID: 'MEAL_PLAN_INVALID',
  NUTRITION_LIBRARY_UNAVAILABLE: 'NUTRITION_LIBRARY_UNAVAILABLE',
  IDEMPOTENCY_KEY_REQUIRED: 'IDEMPOTENCY_KEY_REQUIRED',
  IDEMPOTENCY_KEY_REUSED: 'IDEMPOTENCY_KEY_REUSED',
  IDEMPOTENCY_IN_PROGRESS: 'IDEMPOTENCY_IN_PROGRESS',
  RATE_LIMITED: 'RATE_LIMITED',
  AI_QUOTA_EXCEEDED: 'AI_QUOTA_EXCEEDED',
  AI_UNAVAILABLE: 'AI_UNAVAILABLE',
  PROPOSAL_EXPIRED: 'PROPOSAL_EXPIRED',
  PROPOSAL_STALE: 'PROPOSAL_STALE',
  ALREADY_SUBSCRIBED: 'ALREADY_SUBSCRIBED',
  PURCHASE_IN_USE: 'PURCHASE_IN_USE',
  INVALID_SIGNATURE: 'INVALID_SIGNATURE',
  PAYMENT_PROVIDER_ERROR: 'PAYMENT_PROVIDER_ERROR',
  MFA_REQUIRED: 'MFA_REQUIRED',
  STEP_UP_REQUIRED: 'STEP_UP_REQUIRED',
  PASSWORD_CHANGE_REQUIRED: 'PASSWORD_CHANGE_REQUIRED',
  ADMIN_SESSION_EXPIRED: 'ADMIN_SESSION_EXPIRED',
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
  TOKEN_EXPIRED: 'Access token expired',
  INVALID_TOKEN: 'Invalid access token',
  INVALID_REFRESH_TOKEN: 'Invalid refresh token',
  INVALID_CREDENTIALS: 'Invalid email or password',
  INVALID_CODE: 'Invalid or expired code',
  INVALID_LINK: 'Invalid or expired link',
  FORBIDDEN: 'Not allowed',
  AGE_RESTRICTED: 'Age requirement not met',
  ACCOUNT_SUSPENDED: 'Account suspended',
  CONSENT_REQUIRED: 'Consent required',
  EMAIL_ALREADY_REGISTERED: 'Email already registered',
  NOTICE_VERSION_MISMATCH: 'Notice version is not current',
  CONSENT_NOT_WITHDRAWABLE: 'Consent cannot be withdrawn',
  ONBOARDING_INCOMPLETE: 'Onboarding incomplete',
  FEATURE_DISABLED: 'Feature not available',
  TOO_MANY_ATTEMPTS: 'Too many attempts',
  NOT_FOUND: 'Resource not found',
  ROUTE_NOT_FOUND: 'Route not found',
  CONFLICT: 'Conflict',
  PRECONDITION_FAILED: 'The resource changed since you read it',
  PRECONDITION_REQUIRED: 'If-Match header required',
  PLAN_INVALID: 'Plan failed validation',
  NO_ACTIVE_PLAN: 'No active workout plan',
  MEAL_PLAN_INVALID: 'Meal plan failed validation',
  NUTRITION_LIBRARY_UNAVAILABLE: 'Food library not ready',
  IDEMPOTENCY_KEY_REQUIRED: 'Idempotency-Key header required',
  IDEMPOTENCY_KEY_REUSED: 'Idempotency-Key reused with a different request',
  IDEMPOTENCY_IN_PROGRESS: 'A request with this Idempotency-Key is still running',
  RATE_LIMITED: 'Too many requests',
  AI_QUOTA_EXCEEDED: 'AI allowance used up',
  AI_UNAVAILABLE: 'The AI coach is not available right now',
  PROPOSAL_EXPIRED: 'This suggestion has expired',
  PROPOSAL_STALE: 'This suggestion no longer fits your plan',
  ALREADY_SUBSCRIBED: 'You already have Premium',
  PURCHASE_IN_USE: 'This purchase belongs to another account',
  INVALID_SIGNATURE: 'Signature verification failed',
  PAYMENT_PROVIDER_ERROR: 'The payment provider could not be reached',
  MFA_REQUIRED: 'Two-step verification required',
  STEP_UP_REQUIRED: 'Confirm with your authenticator code first',
  PASSWORD_CHANGE_REQUIRED: 'Set a new password first',
  ADMIN_SESSION_EXPIRED: 'Admin session expired',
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
