import type { AppNotification, NotificationSettings, NotificationType } from '../../shared/types.ts';
import { errMsg, type Logger } from '../log.ts';

const TIMEOUT_MS = 10_000;

/** ntfy shows known tags as emoji in front of the title. */
const TAG: Record<NotificationType, string> = {
  'schedule-started': 'electric_plug',
  'target-reached': 'battery',
  'command-failed': 'warning',
};

/** Publishes notifications to a self-hosted ntfy server (https://ntfy.sh), which delivers them to the phone. */
export class NtfyService {
  private readonly settings: () => NotificationSettings;
  private readonly log: Logger;
  private readonly fetchFn: typeof fetch;

  constructor(opts: { settings: () => NotificationSettings; log: Logger; fetchFn?: typeof fetch }) {
    this.settings = opts.settings;
    this.log = opts.log;
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  /** Does nothing without a server. Never throws: a failed notification must not disturb the control loop. */
  async notify(n: AppNotification): Promise<void> {
    if (!this.settings().ntfyUrl) return;
    try {
      await this.publish({ title: n.title, message: n.body, tags: [TAG[n.type]], priority: n.type === 'command-failed' ? 4 : 3 });
      this.log.debug(`Notification sent: ${n.title}`);
    } catch (err) {
      this.log.warn(`Notification "${n.title}" could not be sent: ${errMsg(err)}`);
    }
  }

  /** Throws when the server does not accept the message. */
  async test(): Promise<void> {
    if (!this.settings().ntfyUrl) throw new Error('No ntfy server configured');
    await this.publish({ title: 'Heliostat', message: 'Notifications work.', tags: ['sunny'], priority: 3 });
  }

  private async publish(message: { title: string; message: string; tags: string[]; priority: number }): Promise<void> {
    const { ntfyUrl, topic } = this.settings();
    // JSON goes to the root of the server, not to the topic URL
    const res = await this.fetchFn(new URL('/', ntfyUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic, ...message }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      const { error } = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(`ntfy answered HTTP ${res.status}${error ? ` (${error})` : ''}`);
    }
    await res.body?.cancel();
  }
}
