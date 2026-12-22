import { Types } from 'mongoose';
import { AppError, ErrorCode } from '../../core/http/errors.js';
import type { ConsentService } from '../consents/consent.service.js';
import type { FieldCipher } from '../security/field-cipher.js';
import type { HealthProfileDoc, HealthProfileModel } from './health-profile.model.js';
import { QUESTIONNAIRE_VERSION, type HealthAnswers } from './health.questionnaire.js';

const ANSWERS_FIELD = 'health_profiles.answers';

export interface HealthProfileView {
  questionnaireVersion: number;
  answers: HealthAnswers;
  riskLevel: string;
  answeredAt: Date;
}

export class HealthProfileService {
  constructor(
    private readonly model: HealthProfileModel,
    private readonly cipher: FieldCipher,
    private readonly consents: ConsentService,
  ) {}

  private async requireConsent(userId: string) {
    if (!(await this.consents.isGranted(userId, 'health_data_processing'))) {
      throw new AppError(403, ErrorCode.CONSENT_REQUIRED, {
        detail: 'Grant the "health_data_processing" consent before sharing health information.',
      });
    }
  }

  async get(userId: string): Promise<HealthProfileView | null> {
    await this.requireConsent(userId);
    const doc = await this.model
      .findOne({ userId: new Types.ObjectId(userId) })
      .lean<HealthProfileDoc>();
    if (!doc) return null;
    return {
      questionnaireVersion: doc.questionnaireVersion,
      answers: await this.cipher.decryptJson<HealthAnswers>(userId, ANSWERS_FIELD, doc.answersEnc),
      riskLevel: doc.riskLevel,
      answeredAt: doc.answeredAt,
    };
  }

  async save(userId: string, answers: HealthAnswers): Promise<HealthProfileView> {
    await this.requireConsent(userId);
    const answeredAt = new Date();
    const answersEnc = await this.cipher.encryptJson(userId, ANSWERS_FIELD, answers);
    await this.model.updateOne(
      { userId: new Types.ObjectId(userId) },
      {
        $set: {
          questionnaireVersion: QUESTIONNAIRE_VERSION,
          answersEnc,
          answeredAt,
          // New answers need a fresh assessment.
          riskLevel: 'unassessed',
        },
      },
      { upsert: true },
    );
    return {
      questionnaireVersion: QUESTIONNAIRE_VERSION,
      answers,
      riskLevel: 'unassessed',
      answeredAt,
    };
  }

  /** Runs when health consent is withdrawn: the data is deleted, not just hidden. */
  async deleteForUser(userId: string): Promise<void> {
    await this.model.deleteOne({ userId: new Types.ObjectId(userId) });
  }
}
