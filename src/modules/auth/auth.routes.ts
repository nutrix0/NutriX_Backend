import { Router, type Request } from 'express';
import { z } from 'zod';
import { clientInfo, noStore } from '../../core/http/context.js';
import { errors } from '../../core/http/errors.js';
import { validateRequest } from '../../core/http/validate.js';
import type { LimiterFactory } from '../../core/middleware/limiter-factory.js';
import {
  jsonContent,
  problemResponse,
  secured,
  type ApiRegistry,
} from '../../core/openapi/registry.js';
import { MeResponse } from '../users/user.view.js';
import { authOf, type AuthGuard } from './auth.middleware.js';
import {
  ChangePasswordRequest,
  ForgotPasswordRequest,
  GoogleSignInRequest,
  LoginRequest,
  LogoutRequest,
  RefreshRequest,
  RegisterRequest,
  ResetPasswordRequest,
  SessionIdParams,
  VerifyEmailConfirmRequest,
} from './auth.schemas.js';
import type { AuthService } from './auth.service.js';
import type { SessionService } from './session.service.js';

export interface AuthRouterDeps {
  auth: AuthService;
  sessions: SessionService;
  requireAuth: AuthGuard;
  limiter: LimiterFactory;
  hashIp: (req: Request) => string | undefined;
  registerLimitPerHour: number;
}

const TokensResponse = z
  .object({
    tokenType: z.literal('Bearer'),
    accessToken: z.string(),
    accessTokenExpiresAt: z.string(),
    refreshToken: z.string().describe('Store securely; it rotates on every refresh'),
    refreshTokenExpiresAt: z.string(),
  })
  .meta({ id: 'Tokens' });

const RefreshResponse = TokensResponse.extend({
  deletionScheduledFor: z
    .string()
    .nullable()
    .describe('Set while the account is scheduled for deletion (ISO instant)'),
}).meta({ id: 'RefreshResult' });

const AuthResponse = TokensResponse.extend({ user: MeResponse, created: z.boolean() }).meta({
  id: 'AuthResult',
});

const SessionView = z
  .object({
    id: z.string(),
    current: z.boolean(),
    device: z.object({
      platform: z.string(),
      model: z.string().optional(),
      appVersion: z.string().optional(),
    }),
    userAgent: z.string().nullable(),
    createdAt: z.string(),
    lastUsedAt: z.string(),
    expiresAt: z.string(),
  })
  .meta({ id: 'Session' });

const MINUTE = 60_000;

export function authRouter(deps: AuthRouterDeps): Router {
  const router = Router();
  router.use('/auth', noStore);

  const ctx = (req: Request, device?: z.output<typeof RegisterRequest>['device']) => ({
    ...clientInfo(req, deps.hashIp),
    device,
  });

  const registerLimit = deps.limiter('auth-register', {
    limit: deps.registerLimitPerHour,
    windowMs: 60 * MINUTE,
  });
  const loginLimit = deps.limiter('auth-login', { limit: 20, windowMs: MINUTE });
  const codeLimit = deps.limiter('auth-codes', { limit: 10, windowMs: 15 * MINUTE });
  const refreshLimit = deps.limiter('auth-refresh', { limit: 60, windowMs: MINUTE });

  router.post('/auth/register', registerLimit, async (req, res) => {
    const { body } = validateRequest(req, { body: RegisterRequest });
    const result = await deps.auth.register(body, ctx(req, body.device));
    res.status(201).json(result);
  });

  router.post('/auth/login', loginLimit, async (req, res) => {
    const { body } = validateRequest(req, { body: LoginRequest });
    res.json(await deps.auth.login(body.email, body.password, ctx(req, body.device)));
  });

  router.post('/auth/google', loginLimit, async (req, res) => {
    const { body } = validateRequest(req, { body: GoogleSignInRequest });
    const result = await deps.auth.google(body, ctx(req, body.device));
    res.status(result.created ? 201 : 200).json(result);
  });

  router.post('/auth/refresh', refreshLimit, async (req, res) => {
    const { body } = validateRequest(req, { body: RefreshRequest });
    res.json(await deps.auth.refresh(body.refreshToken, ctx(req, body.device)));
  });

  router.post('/auth/logout', refreshLimit, async (req, res) => {
    const { body } = validateRequest(req, { body: LogoutRequest });
    await deps.auth.logout(body.refreshToken);
    res.status(204).end();
  });

  router.post('/auth/logout-all', deps.requireAuth, async (req, res) => {
    res.json({ revokedSessions: await deps.auth.logoutAll(authOf(req).userId) });
  });

  router.post('/auth/email/verify/request', codeLimit, deps.requireAuth, async (req, res) => {
    const result = await deps.auth.requestEmailVerification(authOf(req).userId);
    res.status(result.alreadyVerified ? 200 : 202).json(result);
  });

  router.post('/auth/email/verify/confirm', codeLimit, deps.requireAuth, async (req, res) => {
    const { body } = validateRequest(req, { body: VerifyEmailConfirmRequest });
    res.json(await deps.auth.confirmEmailVerification(authOf(req).userId, body.code));
  });

  router.post('/auth/password/forgot', codeLimit, async (req, res) => {
    const { body } = validateRequest(req, { body: ForgotPasswordRequest });
    await deps.auth.forgotPassword(body.email);
    res.status(202).json({
      message: 'If an account exists for this email, a reset code has been sent.',
    });
  });

  router.post('/auth/password/reset', codeLimit, async (req, res) => {
    const { body } = validateRequest(req, { body: ResetPasswordRequest });
    await deps.auth.resetPassword(body.email, body.code, body.newPassword);
    res.status(204).end();
  });

  router.post('/auth/password/change', loginLimit, deps.requireAuth, async (req, res) => {
    const { body } = validateRequest(req, { body: ChangePasswordRequest });
    res.json(await deps.auth.changePassword(authOf(req), body.currentPassword, body.newPassword));
  });

  router.get('/auth/sessions', deps.requireAuth, async (req, res) => {
    const auth = authOf(req);
    const sessions = await deps.sessions.listActive(auth.userId);
    res.json({
      sessions: sessions.map((s) => ({
        id: s._id.toString(),
        current: s._id.toString() === auth.sessionId,
        device: {
          platform: s.device?.platform ?? 'unknown',
          ...(s.device?.model ? { model: s.device.model } : {}),
          ...(s.device?.appVersion ? { appVersion: s.device.appVersion } : {}),
        },
        userAgent: s.userAgent ?? null,
        createdAt: s.createdAt.toISOString(),
        lastUsedAt: s.lastUsedAt.toISOString(),
        expiresAt: s.expiresAt.toISOString(),
      })),
    });
  });

  router.delete('/auth/sessions/:sessionId', deps.requireAuth, async (req, res) => {
    const { params } = validateRequest(req, { params: SessionIdParams });
    const revoked = await deps.sessions.revokeById(
      authOf(req).userId,
      params.sessionId,
      'user_revoked',
    );
    if (!revoked) throw errors.notFound('No active session with this id.');
    res.status(204).end();
  });

  return router;
}

export function registerAuthOpenApi(registry: ApiRegistry): void {
  const tags = ['Auth'];
  const body = (schema: z.ZodType) => ({ body: { required: true, ...jsonContent(schema) } });
  const common = {
    400: problemResponse('Validation failed (VALIDATION_FAILED)'),
    429: problemResponse('Rate limited (RATE_LIMITED, TOO_MANY_ATTEMPTS)'),
  };

  registry.registerPath({
    method: 'post',
    path: '/v1/auth/register',
    tags,
    summary: 'Create an account with email and password (18+ only)',
    description:
      'Requires the current terms and privacy notice versions (GET /v1/legal/{doc}). Sends a 6-digit verification code by email.',
    request: body(RegisterRequest),
    responses: {
      201: { description: 'Account created and signed in', ...jsonContent(AuthResponse) },
      403: problemResponse('Under 18 (AGE_RESTRICTED)'),
      409: problemResponse('EMAIL_ALREADY_REGISTERED or NOTICE_VERSION_MISMATCH'),
      ...common,
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/auth/login',
    tags,
    summary: 'Sign in with email and password',
    request: body(LoginRequest),
    responses: {
      200: { description: 'Signed in', ...jsonContent(AuthResponse) },
      401: problemResponse('INVALID_CREDENTIALS'),
      403: problemResponse('Account suspended (ACCOUNT_SUSPENDED)'),
      ...common,
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/auth/google',
    tags,
    summary: 'Sign in or sign up with a Google ID token',
    description:
      'For a new account, also send dob and consents; otherwise 400 tells the client to collect them.',
    request: body(GoogleSignInRequest),
    responses: {
      200: { description: 'Signed in to an existing account', ...jsonContent(AuthResponse) },
      201: { description: 'Account created', ...jsonContent(AuthResponse) },
      401: problemResponse('Invalid Google token (INVALID_TOKEN)'),
      403: problemResponse('AGE_RESTRICTED or ACCOUNT_SUSPENDED'),
      404: problemResponse('Google Sign-In not configured (FEATURE_DISABLED)'),
      ...common,
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/auth/refresh',
    tags,
    summary: 'Exchange a refresh token for new tokens (rotation)',
    description:
      'The old refresh token stops working. Re-using an old token ends the session (theft protection).',
    request: body(RefreshRequest),
    responses: {
      200: { description: 'New tokens', ...jsonContent(RefreshResponse) },
      401: problemResponse('INVALID_REFRESH_TOKEN'),
      ...common,
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/auth/logout',
    tags,
    summary: 'End this device’s session',
    request: body(LogoutRequest),
    responses: { 204: { description: 'Signed out' }, ...common },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/auth/logout-all',
    tags,
    security: secured,
    summary: 'Sign out of every device, including this one',
    responses: {
      200: {
        description: 'Sessions revoked',
        ...jsonContent(z.object({ revokedSessions: z.number().int() })),
      },
      401: problemResponse('UNAUTHORIZED, TOKEN_EXPIRED or INVALID_TOKEN'),
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/auth/email/verify/request',
    tags,
    security: secured,
    summary: 'Email a new verification code',
    responses: {
      202: {
        description: 'Code sent',
        ...jsonContent(z.object({ alreadyVerified: z.literal(false) })),
      },
      200: {
        description: 'Already verified',
        ...jsonContent(z.object({ alreadyVerified: z.literal(true) })),
      },
      401: problemResponse('Not signed in'),
      429: problemResponse('Wait before requesting another code (TOO_MANY_ATTEMPTS)'),
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/auth/email/verify/confirm',
    tags,
    security: secured,
    summary: 'Confirm the emailed verification code',
    request: body(VerifyEmailConfirmRequest),
    responses: {
      200: { description: 'Email verified', ...jsonContent(MeResponse) },
      400: problemResponse('INVALID_CODE or VALIDATION_FAILED'),
      401: problemResponse('Not signed in'),
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/auth/password/forgot',
    tags,
    summary: 'Email a password reset code',
    description: 'Always returns 202, whether or not the account exists.',
    request: body(ForgotPasswordRequest),
    responses: {
      202: { description: 'Accepted', ...jsonContent(z.object({ message: z.string() })) },
      ...common,
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/auth/password/reset',
    tags,
    summary: 'Set a new password with the emailed code; signs out every device',
    request: body(ResetPasswordRequest),
    responses: {
      204: { description: 'Password changed' },
      ...common,
      400: problemResponse('INVALID_CODE or VALIDATION_FAILED'),
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/auth/password/change',
    tags,
    security: secured,
    summary: 'Change password; signs out other devices',
    request: body(ChangePasswordRequest),
    responses: {
      200: {
        description: 'Changed',
        ...jsonContent(z.object({ otherSessionsRevoked: z.number().int() })),
      },
      400: problemResponse('Current password wrong (INVALID_CREDENTIALS) or VALIDATION_FAILED'),
      401: problemResponse('Not signed in'),
      409: problemResponse('Account has no password (CONFLICT)'),
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/auth/sessions',
    tags,
    security: secured,
    summary: 'List signed-in devices',
    responses: {
      200: {
        description: 'Active sessions',
        ...jsonContent(z.object({ sessions: z.array(SessionView) })),
      },
      401: problemResponse('Not signed in'),
    },
  });
  registry.registerPath({
    method: 'delete',
    path: '/v1/auth/sessions/{sessionId}',
    tags,
    security: secured,
    summary: 'Sign out one device',
    request: { params: SessionIdParams },
    responses: {
      204: { description: 'Session ended' },
      404: problemResponse('No such active session (NOT_FOUND)'),
      401: problemResponse('Not signed in'),
    },
  });
}
