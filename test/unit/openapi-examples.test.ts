import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { LEGAL_VERSIONS } from '../../src/modules/legal/legal-documents.js';
import {
  ChangePasswordRequest,
  ForgotPasswordRequest,
  LoginRequest,
  RegisterRequest,
  ResetPasswordRequest,
  VerifyEmailConfirmRequest,
} from '../../src/modules/auth/auth.schemas.js';
import { HealthAnswers } from '../../src/modules/health/health.questionnaire.js';
import { STEP_SCHEMAS } from '../../src/modules/profile/onboarding.steps.js';

/** Swagger UI pre-fills requests with these examples, so each must pass its own schema. */
const schemas: [string, z.ZodType][] = [
  ['RegisterRequest', RegisterRequest],
  ['LoginRequest', LoginRequest],
  ['ForgotPasswordRequest', ForgotPasswordRequest],
  ['ResetPasswordRequest', ResetPasswordRequest],
  ['ChangePasswordRequest', ChangePasswordRequest],
  ['VerifyEmailConfirmRequest', VerifyEmailConfirmRequest],
  ['HealthAnswers', HealthAnswers],
  ...Object.entries(STEP_SCHEMAS),
];

describe('OpenAPI request examples', () => {
  it.each(schemas)('%s example is valid', (_name, schema) => {
    const example = schema.meta()?.example;
    expect(example).toBeDefined();
    const result = schema.safeParse(example);
    expect(result.error?.issues ?? []).toEqual([]);
  });

  it('registration example uses the current notice versions', () => {
    const example = RegisterRequest.meta()?.example as { consents: Record<string, string> };
    expect(example.consents).toEqual({
      termsVersion: LEGAL_VERSIONS.terms,
      privacyNoticeVersion: LEGAL_VERSIONS['privacy-notice'],
    });
  });
});
