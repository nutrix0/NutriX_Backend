import { z } from 'zod';
import { PasswordSchema } from './password.js';

export const EmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .pipe(z.email({ error: 'must be a valid email address' }));

/** Calendar date, e.g. 1995-08-15. */
export const DateOnly = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD')
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
  }, 'must be a real date');

export const TimezoneSchema = z
  .string()
  .max(64)
  .refine((tz) => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }, 'must be an IANA time zone such as Asia/Kolkata');

export const DeviceSchema = z
  .object({
    platform: z.enum(['android', 'ios', 'web', 'unknown']).default('unknown'),
    model: z.string().trim().max(100).optional(),
    appVersion: z.string().trim().max(32).optional(),
  })
  .strict()
  .meta({ id: 'Device' });

export const RequiredConsentsSchema = z
  .object({
    termsVersion: z.string().min(1).max(64).describe('Version of the terms the user accepted'),
    privacyNoticeVersion: z.string().min(1).max(64).describe('Version of the privacy notice shown'),
  })
  .strict()
  .meta({ id: 'RequiredConsents' });

export const RegisterRequest = z
  .object({
    email: EmailSchema,
    password: PasswordSchema,
    dob: DateOnly,
    locale: z.enum(['en', 'hi']).optional(),
    timezone: TimezoneSchema.optional(),
    consents: RequiredConsentsSchema,
    device: DeviceSchema.optional(),
  })
  .strict()
  .refine((r) => r.password.toLowerCase() !== r.email, {
    error: 'must not be the same as your email',
    path: ['password'],
  })
  .meta({
    id: 'RegisterRequest',
    example: {
      email: 'asha@example.com',
      password: 'masala chai at dawn',
      dob: '1995-08-15',
      locale: 'en',
      timezone: 'Asia/Kolkata',
      consents: { termsVersion: '2026-12-22-draft', privacyNoticeVersion: '2026-12-22-draft' },
      device: { platform: 'web' },
    },
  });

export const LoginRequest = z
  .object({
    email: EmailSchema,
    password: z.string().min(1).max(128),
    device: DeviceSchema.optional(),
  })
  .strict()
  .meta({
    id: 'LoginRequest',
    example: {
      email: 'asha@example.com',
      password: 'masala chai at dawn',
      device: { platform: 'web' },
    },
  });

export const GoogleSignInRequest = z
  .object({
    idToken: z.string().min(20).max(4096),
    /** Required only when this creates a new account. */
    dob: DateOnly.optional(),
    consents: RequiredConsentsSchema.optional(),
    locale: z.enum(['en', 'hi']).optional(),
    timezone: TimezoneSchema.optional(),
    device: DeviceSchema.optional(),
  })
  .strict()
  .meta({ id: 'GoogleSignInRequest' });

export const RefreshRequest = z
  .object({ refreshToken: z.string().min(20).max(200), device: DeviceSchema.optional() })
  .strict()
  .meta({ id: 'RefreshRequest' });

export const LogoutRequest = z
  .object({ refreshToken: z.string().min(20).max(200) })
  .strict()
  .meta({ id: 'LogoutRequest' });

export const CodeSchema = z.string().regex(/^\d{6}$/, 'must be the 6-digit code from the email');

export const VerifyEmailConfirmRequest = z
  .object({ code: CodeSchema })
  .strict()
  .meta({
    id: 'VerifyEmailConfirmRequest',
    example: { code: '123456' },
  });

export const ForgotPasswordRequest = z
  .object({ email: EmailSchema })
  .strict()
  .meta({
    id: 'ForgotPasswordRequest',
    example: { email: 'asha@example.com' },
  });

export const ResetPasswordRequest = z
  .object({ email: EmailSchema, code: CodeSchema, newPassword: PasswordSchema })
  .strict()
  .refine((r) => r.newPassword.toLowerCase() !== r.email, {
    error: 'must not be the same as your email',
    path: ['newPassword'],
  })
  .meta({
    id: 'ResetPasswordRequest',
    example: { email: 'asha@example.com', code: '123456', newPassword: 'filter coffee at noon' },
  });

export const ChangePasswordRequest = z
  .object({ currentPassword: z.string().min(1).max(128), newPassword: PasswordSchema })
  .strict()
  .refine((r) => r.currentPassword !== r.newPassword, {
    error: 'must differ from your current password',
    path: ['newPassword'],
  })
  .meta({
    id: 'ChangePasswordRequest',
    example: { currentPassword: 'masala chai at dawn', newPassword: 'filter coffee at noon' },
  });

export const SessionIdParams = z.object({ sessionId: z.string().regex(/^[a-f0-9]{24}$/i) });

export type RegisterRequest = z.output<typeof RegisterRequest>;
export type GoogleSignInRequest = z.output<typeof GoogleSignInRequest>;
export type Device = z.output<typeof DeviceSchema>;
