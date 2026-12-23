import type { Logger } from '../../core/logger.js';
import type { ContentType } from './revision.model.js';

/** One CMS transition, for the staff audit log. */
export interface ContentAuditEvent {
  actorId: string;
  actorRole: string;
  action:
    | 'content.draft_created'
    | 'content.draft_edited'
    | 'content.submitted'
    | 'content.commented'
    | 'content.rejected'
    | 'content.published'
    | 'content.withdrawn'
    | 'content.retired'
    | 'content.restored';
  type: ContentType;
  key: string;
  revision?: number;
  note?: string;
}

/**
 * Where CMS transitions are recorded. The revision documents keep their own event history; this
 * sink feeds the staff-wide audit log (the admin core's audit service when it is wired in).
 */
export interface ContentAudit {
  record(event: ContentAuditEvent): Promise<void>;
}

/** Default sink: structured log lines (until the staff audit service is wired). */
export class LoggerContentAudit implements ContentAudit {
  constructor(private readonly logger: Logger) {}
  record(event: ContentAuditEvent): Promise<void> {
    this.logger.info({ audit: event }, 'content audit');
    return Promise.resolve();
  }
}

/**
 * Adapter for the staff audit service (`AuditService.record`, matched structurally so this module
 * doesn't depend on the admin module's internals).
 */
export function contentAuditFrom(service: {
  record: (entry: {
    actorId: string | null;
    actorRole: string;
    action: string;
    targetType: string;
    targetId?: string | null;
    reason?: string | null;
    after?: unknown;
  }) => Promise<unknown>;
}): ContentAudit {
  return {
    async record(e) {
      await service.record({
        actorId: e.actorId,
        actorRole: e.actorRole,
        action: e.action,
        targetType: `content.${e.type}`,
        targetId: e.key,
        reason: e.note ?? null,
        ...(e.revision !== undefined ? { after: { revision: e.revision } } : {}),
      });
    },
  };
}
