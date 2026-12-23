/**
 * Push delivery through the Expo Push API (free; no Firebase server key needed on our side).
 * `EXPO_ACCESS_TOKEN` is only needed if "enhanced push security" is turned on for the Expo
 * project. Tests inject their own sender; nothing here runs in tests.
 */

export const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
/** Expo accepts at most 100 messages per request. */
const CHUNK = 100;
export const EXPO_TOKEN = /^Expo(nent)?PushToken\[[A-Za-z0-9_-]{10,200}\]$/;

export interface PushMessage {
  to: string;
  title: string;
  body: string;
  data?: Record<string, string>;
  sound?: 'default';
  channelId?: string;
  priority?: 'default' | 'normal' | 'high';
}

export type PushTicket =
  { status: 'ok'; id: string } | { status: 'error'; message: string; details?: { error?: string } };

export interface PushSender {
  /** One ticket per message, in order. Throws only if the service can't be reached at all. */
  send(messages: readonly PushMessage[]): Promise<PushTicket[]>;
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export class ExpoPushSender implements PushSender {
  constructor(
    private readonly options: {
      accessToken?: string | undefined;
      fetch?: Fetch;
      timeoutMs?: number;
    } = {},
  ) {}

  async send(messages: readonly PushMessage[]): Promise<PushTicket[]> {
    const doFetch = this.options.fetch ?? fetch;
    const tickets: PushTicket[] = [];
    for (let i = 0; i < messages.length; i += CHUNK) {
      const chunk = messages.slice(i, i + CHUNK);
      const res = await doFetch(EXPO_PUSH_URL, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          ...(this.options.accessToken
            ? { Authorization: `Bearer ${this.options.accessToken}` }
            : {}),
        },
        body: JSON.stringify(chunk),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
      });
      const json = (await res.json().catch(() => ({}))) as {
        data?: PushTicket[];
        errors?: { message?: string }[];
      };
      if (!res.ok || !Array.isArray(json.data)) {
        const message = json.errors?.[0]?.message ?? `Expo push failed with HTTP ${res.status}`;
        tickets.push(...chunk.map(() => ({ status: 'error' as const, message })));
        continue;
      }
      tickets.push(...json.data);
    }
    return tickets;
  }
}

/** Used when push is turned off (PUSH_ENABLED=false): every message is reported as not sent. */
export class DisabledPushSender implements PushSender {
  send(messages: readonly PushMessage[]): Promise<PushTicket[]> {
    return Promise.resolve(
      messages.map(() => ({ status: 'error' as const, message: 'push disabled' })),
    );
  }
}
