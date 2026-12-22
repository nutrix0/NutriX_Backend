import { Schema, model, type InferSchemaType, type Model } from 'mongoose';

/**
 * Runtime configuration editable without a deploy (admin dashboard in Phase 10).
 * Each document is one key; values are validated by the service that reads them.
 */
const systemConfigSchema = new Schema(
  {
    key: { type: String, required: true, trim: true, maxlength: 120 },
    value: { type: Schema.Types.Mixed, required: true },
    description: { type: String, maxlength: 500 },
    updatedBy: { type: String, maxlength: 64 },
  },
  { collection: 'system_config', timestamps: true, minimize: false },
);

// Same spec and name as migration 20261222000000, so dev autoIndex and prod migrations agree.
systemConfigSchema.index({ key: 1 }, { unique: true, name: 'key_1' });

export type SystemConfigDoc = InferSchemaType<typeof systemConfigSchema>;
export type SystemConfigModel = Model<SystemConfigDoc>;

export const SystemConfig: SystemConfigModel = model('SystemConfig', systemConfigSchema);
