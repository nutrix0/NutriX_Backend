import { randomBytes } from 'node:crypto';
import { Types, type Model } from 'mongoose';
import { AppError, ErrorCode, errors } from '../../core/http/errors.js';
import type { Logger } from '../../core/logger.js';
import { ageOn } from '../../engine/age.js';
import type { TransactionRunner } from '../auth/auth.service.js';
import { MIN_AGE_YEARS } from '../auth/auth.service.js';
import type { PasswordHasher } from '../auth/password.js';
import { currentNoticeVersion, type ConsentService } from '../consents/consent.service.js';
import type { EmailOutbox } from '../email/email.outbox.js';
import type { ProfileService } from '../profile/profile.service.js';
import type { UserModel } from '../users/user.model.js';
import type { Role } from '../users/roles.js';
import type { StaffInviteDoc } from './admin.models.js';
import { permissionsOf, StaffAuthService } from './staff-auth.service.js';

export const STAFF_ROLES = [
  'support',
  'content_manager',
  'analyst',
  'admin',
  'super_admin',
] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];
export const INVITE_TTL_HOURS = 72;

interface UserRow {
  _id: Types.ObjectId;
  email: string;
  role: Role;
  status: string;
  locale: 'en' | 'hi';
  lastLoginAt?: Date;
  createdAt: Date;
}

export interface StaffServiceDeps {
  users: UserModel;
  invites: Model<StaffInviteDoc>;
  staffAuth: StaffAuthService;
  hasher: PasswordHasher;
  consents: ConsentService;
  profiles: ProfileService;
  outbox: EmailOutbox;
  transaction: TransactionRunner;
  adminBaseUrl: string;
  logger: Logger;
  now?: () => Date;
}

const isDuplicateKey = (err: unknown) => (err as { code?: number } | null)?.code === 11000;

export class StaffService {
  constructor(private readonly deps: StaffServiceDeps) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  async list() {
    const rows = await this.deps.users
      .find(
        { role: { $ne: 'user' } },
        { email: 1, role: 1, status: 1, lastLoginAt: 1, createdAt: 1 },
      )
      .sort({ createdAt: 1 })
      .limit(500)
      .lean<UserRow[]>();
    const invites = await this.deps.invites
      .find({ acceptedAt: null, expiresAt: { $gt: this.now() } })
      .sort({ createdAt: -1 })
      .lean<StaffInviteDoc[]>();
    return {
      items: rows.map((u) => ({
        id: u._id.toHexString(),
        email: u.email,
        role: u.role,
        status: u.status,
        permissions: permissionsOf(u.role),
        lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
        createdAt: u.createdAt.toISOString(),
      })),
      pendingInvites: invites.map((i) => ({
        id: i._id.toHexString(),
        email: i.email,
        role: i.role,
        expiresAt: i.expiresAt.toISOString(),
        createdAt: i.createdAt.toISOString(),
      })),
    };
  }

  private async superAdminCount(): Promise<number> {
    return this.deps.users.countDocuments({ role: 'super_admin', status: 'active' });
  }

  /**
   * Changes an account's role. The last active super_admin can't be demoted. Every session of
   * the account ends; staff must sign in (and enrol TOTP) again.
   */
  async changeRole(actorId: string, userId: string, role: Role) {
    if (!Types.ObjectId.isValid(userId)) throw errors.notFound();
    const user = await this.deps.users.findById(userId).lean<UserRow>();
    if (!user) throw errors.notFound();
    if (user.role === role) return { before: user.role, after: role };
    if (
      user.role === 'super_admin' &&
      role !== 'super_admin' &&
      (await this.superAdminCount()) <= 1
    ) {
      throw errors.conflict('This is the last super admin. Promote someone else first.');
    }
    if (actorId === userId && role !== 'super_admin') {
      throw errors.conflict("You can't change your own role. Ask another super admin.");
    }
    await this.deps.users.updateOne({ _id: user._id }, { $set: { role } });
    if (role === 'user') await this.deps.staffAuth.removeSecurity(userId);
    await this.deps.staffAuth.endAllSessions(userId);
    return { before: user.role, after: role };
  }

  /** Removes staff access (role back to `user`). */
  async removeAccess(actorId: string, userId: string) {
    return this.changeRole(actorId, userId, 'user');
  }

  /**
   * Invites someone by email. They set a password from the link (and their date of birth if
   * they have no account yet), then sign in and enrol an authenticator app.
   */
  async invite(actorId: string, email: string, role: StaffRole) {
    const existing = await this.deps.users.findOne({ email }, { role: 1 }).lean<UserRow>();
    if (existing && existing.role !== 'user') {
      throw errors.conflict('This person already has staff access. Change their role instead.');
    }
    const token = randomBytes(32).toString('base64url');
    const now = this.now();
    const doc = await this.deps.invites.create({
      email,
      role,
      tokenHash: StaffAuthService.tokenHash(token),
      invitedBy: new Types.ObjectId(actorId),
      expiresAt: new Date(now.getTime() + INVITE_TTL_HOURS * 3_600_000),
      acceptedAt: null,
      createdAt: now,
    });
    await this.deps.outbox.enqueue({
      template: 'staff_invite',
      to: email,
      locale: 'en',
      data: {
        role,
        url: `${this.deps.adminBaseUrl}/invite?token=${token}`,
        ttlHours: INVITE_TTL_HOURS,
      },
    });
    return {
      id: doc._id.toHexString(),
      email,
      role,
      expiresAt: doc.expiresAt.toISOString(),
      accountExists: existing !== null,
    };
  }

  async revokeInvite(inviteId: string) {
    if (!Types.ObjectId.isValid(inviteId)) throw errors.notFound();
    const res = await this.deps.invites.deleteOne({ _id: inviteId, acceptedAt: null });
    if (res.deletedCount === 0) throw errors.notFound();
  }

  /** Accepts an invitation: sets the password (creating the account when needed). */
  async acceptInvite(token: string, input: { password: string; dob?: string | undefined }) {
    const now = this.now();
    const invite = await this.deps.invites
      .findOneAndUpdate(
        {
          tokenHash: StaffAuthService.tokenHash(token),
          acceptedAt: null,
          expiresAt: { $gt: now },
        },
        { $set: { acceptedAt: now } },
        { returnDocument: 'after' },
      )
      .lean<StaffInviteDoc>();
    if (!invite) throw new AppError(400, ErrorCode.INVALID_LINK);
    try {
      const passwordHash = await this.deps.hasher.hash(input.password);
      const existing = await this.deps.users.findOne({ email: invite.email }).lean<UserRow>();
      let userId: Types.ObjectId;
      if (existing) {
        userId = existing._id;
        await this.deps.users.updateOne(
          { _id: userId },
          { $set: { role: invite.role, passwordHash, passwordChangedAt: now } },
        );
        await this.deps.users.updateOne(
          { _id: userId, 'authProviders.provider': { $ne: 'password' } },
          { $push: { authProviders: { provider: 'password', linkedAt: now } } },
        );
      } else {
        if (!input.dob) {
          throw errors.validation([
            { path: 'body.dob', message: 'required to create your account' },
          ]);
        }
        userId = await this.createAccount(invite.email, input.dob, passwordHash, invite.role);
      }
      await this.deps.staffAuth.resetStaffSecurity(userId, false);
      await this.deps.staffAuth.endAllSessions(userId.toHexString());
      return { email: invite.email, role: invite.role, userId: userId.toHexString() };
    } catch (err) {
      // Let the person try again with the same link.
      await this.deps.invites.updateOne({ _id: invite._id }, { $set: { acceptedAt: null } });
      throw err;
    }
  }

  private async createAccount(email: string, dob: string, passwordHash: string, role: Role) {
    const date = new Date(`${dob}T00:00:00Z`);
    if (ageOn(date, this.now()) < MIN_AGE_YEARS) {
      throw new AppError(403, ErrorCode.AGE_RESTRICTED);
    }
    const now = this.now();
    try {
      return await this.deps.transaction(async (session) => {
        const [user] = await this.deps.users.create(
          [
            {
              email,
              dob: date,
              role,
              locale: 'en',
              emailVerifiedAt: now,
              passwordHash,
              passwordChangedAt: now,
              authProviders: [{ provider: 'password', linkedAt: now }],
            },
          ],
          { session },
        );
        if (!user) throw new Error('user insert returned nothing');
        const id = user._id.toHexString();
        for (const purpose of ['terms', 'privacy_notice'] as const) {
          await this.deps.consents.record(
            id,
            purpose,
            true,
            currentNoticeVersion(purpose),
            { locale: 'en', channel: 'web' },
            session,
          );
        }
        await this.deps.profiles.createEmpty(id, session);
        return user._id;
      });
    } catch (err) {
      if (isDuplicateKey(err)) throw errors.conflict('An account with this email already exists.');
      throw err;
    }
  }

  /**
   * Bootstrap (npm run admin:create): creates or promotes an account with a random temporary
   * password, which must be changed at first sign-in, followed by TOTP enrolment.
   */
  async createOrPromote(email: string, role: StaffRole, dob?: string) {
    const temporaryPassword = StaffAuthService.temporaryPassword();
    const passwordHash = await this.deps.hasher.hash(temporaryPassword);
    const existing = await this.deps.users.findOne({ email }).lean<UserRow>();
    let userId: Types.ObjectId;
    let created = false;
    if (existing) {
      userId = existing._id;
      await this.deps.users.updateOne(
        { _id: userId },
        { $set: { role, status: 'active', passwordHash, passwordChangedAt: this.now() } },
      );
      await this.deps.users.updateOne(
        { _id: userId, 'authProviders.provider': { $ne: 'password' } },
        { $push: { authProviders: { provider: 'password', linkedAt: this.now() } } },
      );
    } else {
      if (!dob) throw new Error('--dob YYYY-MM-DD is required to create a new account');
      userId = await this.createAccount(email, dob, passwordHash, role);
      created = true;
    }
    await this.deps.staffAuth.resetStaffSecurity(userId, true);
    await this.deps.staffAuth.endAllSessions(userId.toHexString());
    return { userId: userId.toHexString(), created, temporaryPassword };
  }
}
