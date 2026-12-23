import { Types } from 'mongoose';
import { AppError, ErrorCode } from '../../core/http/errors.js';
import { localize, type Locale } from '../../core/http/locale.js';
import { assessSafety, SAFETY_VERSION, type SafetyAssessment } from '../../engine/safety.js';
import { NO_SAFETY_DATA, type SafetyContext } from '../../engine/targets.js';
import type { ConstraintTag, Referral, RiskLevel } from '../../engine/vocab.js';
import type { ConsentService } from '../consents/consent.service.js';
import type { FieldCipher } from '../security/field-cipher.js';
import type { HealthProfileDoc, HealthProfileModel } from './health-profile.model.js';
import { QUESTIONNAIRE_VERSION, type HealthAnswers } from './health.questionnaire.js';
import { CLEARANCE_MESSAGE, REFERRAL_MESSAGES } from './safety.messages.js';
import { memo } from '../../core/http/request-cache.js';

const ANSWERS_FIELD = 'health_profiles.answers';
const ASSESSMENT_FIELD = 'health_profiles.assessment';

export interface AssessmentView {
  riskLevel: RiskLevel;
  requiresClearance: boolean;
  clearanceMessage: string | null;
  constraintTags: ConstraintTag[];
  referrals: { code: Referral; message: string }[];
  assessorVersion: string;
}

export interface HealthProfileView {
  questionnaireVersion: number;
  answers: HealthAnswers;
  riskLevel: RiskLevel;
  answeredAt: Date;
  assessment: AssessmentView;
}

type ChangeListener = (userId: string) => Promise<void>;

export class HealthProfileService {
  private readonly listeners: ChangeListener[] = [];

  constructor(
    private readonly model: HealthProfileModel,
    private readonly cipher: FieldCipher,
    private readonly consents: ConsentService,
  ) {}

  /** Called after answers are saved (e.g. to recompute targets). */
  onChange(listener: ChangeListener): void {
    this.listeners.push(listener);
  }

  private async requireConsent(userId: string) {
    if (!(await this.consents.isGranted(userId, 'health_data_processing'))) {
      throw new AppError(403, ErrorCode.CONSENT_REQUIRED, {
        detail: 'Grant the "health_data_processing" consent before sharing health information.',
      });
    }
  }

  private find(userId: string) {
    return this.model.findOne({ userId: new Types.ObjectId(userId) }).lean<HealthProfileDoc>();
  }

  async get(userId: string, locale: Locale = 'en'): Promise<HealthProfileView | null> {
    await this.requireConsent(userId);
    const doc = await this.find(userId);
    if (!doc) return null;
    const answers = await this.decryptAnswers(userId, doc);
    const assessment = await this.currentAssessment(userId, doc, answers);
    return this.view(doc.questionnaireVersion, answers, doc.answeredAt, assessment, locale);
  }

  async save(
    userId: string,
    answers: HealthAnswers,
    locale: Locale = 'en',
  ): Promise<HealthProfileView> {
    await this.requireConsent(userId);
    const answeredAt = new Date();
    const assessment = assessSafety(answers);
    const [answersEnc, assessmentEnc] = await Promise.all([
      this.cipher.encryptJson(userId, ANSWERS_FIELD, answers),
      this.cipher.encryptJson(userId, ASSESSMENT_FIELD, assessment),
    ]);
    await this.model.updateOne(
      { userId: new Types.ObjectId(userId) },
      {
        $set: {
          questionnaireVersion: QUESTIONNAIRE_VERSION,
          answersEnc,
          answeredAt,
          assessmentEnc,
          riskLevel: assessment.riskLevel,
          requiresClearance: assessment.requiresClearance,
          assessorVersion: assessment.assessorVersion,
          assessedAt: answeredAt,
        },
      },
      { upsert: true },
    );
    for (const listener of this.listeners) await listener(userId);
    return this.view(QUESTIONNAIRE_VERSION, answers, answeredAt, assessment, locale);
  }

  /**
   * Safety inputs for the fitness engine. No consent check: a health profile only exists
   * while consent is granted, because withdrawal deletes it.
   */
  safetyContext(userId: string): Promise<SafetyContext> {
    return memo(`safety:${userId}`, () => this.loadSafetyContext(userId));
  }

  private async loadSafetyContext(userId: string): Promise<SafetyContext> {
    const doc = await this.find(userId);
    if (!doc) return NO_SAFETY_DATA;
    const a = await this.currentAssessment(userId, doc);
    return {
      riskLevel: a.riskLevel,
      requiresClearance: a.requiresClearance,
      constraintTags: a.constraintTags,
    };
  }

  /** Runs when health consent is withdrawn: the data is deleted, not just hidden. */
  async deleteForUser(userId: string): Promise<void> {
    await this.model.deleteOne({ userId: new Types.ObjectId(userId) });
  }

  private decryptAnswers(userId: string, doc: HealthProfileDoc) {
    return this.cipher.decryptJson<HealthAnswers>(userId, ANSWERS_FIELD, doc.answersEnc);
  }

  /** Returns the stored assessment, re-assessing (and saving) if it's missing or outdated. */
  private async currentAssessment(
    userId: string,
    doc: HealthProfileDoc,
    answers?: HealthAnswers,
  ): Promise<SafetyAssessment> {
    if (doc.assessmentEnc && doc.assessorVersion === SAFETY_VERSION) {
      return this.cipher.decryptJson<SafetyAssessment>(userId, ASSESSMENT_FIELD, doc.assessmentEnc);
    }
    const assessment = assessSafety(answers ?? (await this.decryptAnswers(userId, doc)));
    // Only store it if the answers haven't changed since we read them.
    await this.model.updateOne(
      { _id: doc._id, answersEnc: doc.answersEnc },
      {
        $set: {
          assessmentEnc: await this.cipher.encryptJson(userId, ASSESSMENT_FIELD, assessment),
          riskLevel: assessment.riskLevel,
          requiresClearance: assessment.requiresClearance,
          assessorVersion: assessment.assessorVersion,
          assessedAt: new Date(),
        },
      },
    );
    return assessment;
  }

  private view(
    questionnaireVersion: number,
    answers: HealthAnswers,
    answeredAt: Date,
    a: SafetyAssessment,
    locale: Locale,
  ): HealthProfileView {
    return {
      questionnaireVersion,
      answers,
      riskLevel: a.riskLevel,
      answeredAt,
      assessment: {
        riskLevel: a.riskLevel,
        requiresClearance: a.requiresClearance,
        clearanceMessage: a.requiresClearance ? localize(CLEARANCE_MESSAGE, locale) : null,
        constraintTags: a.constraintTags,
        referrals: a.referrals.map((code) => ({
          code,
          message: localize(REFERRAL_MESSAGES[code], locale),
        })),
        assessorVersion: a.assessorVersion,
      },
    };
  }
}
