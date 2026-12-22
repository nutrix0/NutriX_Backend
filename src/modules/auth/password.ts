import { hash, verify } from '@node-rs/argon2';
import { z } from 'zod';

export interface PasswordHasherOptions {
  memoryCostKiB: number;
  timeCost: number;
}

/** Most common passwords (and close variants) people still try; rejected outright. */
const COMMON_PASSWORDS = new Set([
  '12345678',
  '123456789',
  '1234567890',
  'password',
  'password1',
  'password123',
  'qwerty123',
  'qwertyuiop',
  '11111111',
  '00000000',
  'iloveyou',
  'abc12345',
  'abcd1234',
  'admin123',
  'welcome1',
  'letmein1',
  'india123',
  'india@123',
  'nutrix123',
  'fitness1',
  'sunshine',
  'princess',
  'football',
  'baseball',
  'superman',
  'trustno1',
  '87654321',
  '1q2w3e4r',
  'zaq12wsx',
  'passw0rd',
  'p@ssw0rd',
  'p@ssword',
  'qwerty12',
  'asdfghjk',
  'zxcvbnm1',
]);

/** NIST 800-63B style: length matters, composition rules don't. */
export const PasswordSchema = z
  .string()
  .min(8, 'must be at least 8 characters')
  .max(128, 'must be at most 128 characters')
  .refine((p) => !COMMON_PASSWORDS.has(p.toLowerCase()), 'is too common; choose another')
  .refine((p) => new Set(p).size >= 4, 'is too repetitive');

export class PasswordHasher {
  // A real argon2 hash of a random string, so unknown-user logins cost the same time.
  private dummyHash: Promise<string> | null = null;

  constructor(private readonly options: PasswordHasherOptions) {}

  hash(password: string): Promise<string> {
    return hash(password, {
      memoryCost: this.options.memoryCostKiB,
      timeCost: this.options.timeCost,
      parallelism: 1,
    });
  }

  async verify(passwordHash: string, password: string): Promise<boolean> {
    try {
      return await verify(passwordHash, password);
    } catch {
      return false;
    }
  }

  /** Burns the same CPU as a real verification; use when the account doesn't exist. */
  async verifyDummy(password: string): Promise<false> {
    this.dummyHash ??= this.hash(`dummy-${Math.random().toString(36)}`);
    await this.verify(await this.dummyHash, password);
    return false;
  }
}
