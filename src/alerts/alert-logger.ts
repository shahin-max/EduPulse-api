import { AsyncLocalStorage } from 'node:async_hooks';
import { ConsoleLogger } from '@nestjs/common';

/** One error worth telling a person about. */
export type Alert = {
  title: string;
  detail: string;
  context?: string;
  /** "POST /api/v1/fees/payments" when it happened while handling a request. */
  request?: string;
  /** Errors left out since the previous alert (repeats, or over the hourly limit). */
  suppressed: number;
  at: Date;
};
export type AlertSink = (alert: Alert) => Promise<void>;

/**
 * Method and path of the request being handled, for alerts. Never the query string or body:
 * they can hold tokens and personal data.
 */
export const requestContext = new AsyncLocalStorage<string>();

/** The same error is sent at most once in this time. */
export const REPEAT_MS = 30 * 60_000;
/** At most this many alerts an hour, whatever happens. */
export const MAX_PER_HOUR = 10;
const HOUR_MS = 60 * 60_000;
const DETAIL_MAX = 4000;
/** Errors from sending alerts themselves are never alerted on (that could loop). */
const QUIET = new Set(['Alerts']);

/**
 * Nest's console logger, which also hands every logged error to a sink (email, see alert-mail.ts).
 * Everything Nest logs as an error passes here: unhandled exceptions in requests (500s), failed
 * scheduled jobs, unknown database errors, failed uploads and emails, and process crashes.
 * Client mistakes (4xx) are not logged as errors, so they never alert.
 */
export class AlertingLogger extends ConsoleLogger {
  private sink?: AlertSink;
  private readonly lastSent = new Map<string, number>();
  private readonly recent: number[] = [];
  private readonly pending = new Set<Promise<void>>();
  private suppressed = 0;

  constructor(private readonly now: () => number = Date.now) {
    super();
  }

  attach(sink: AlertSink | undefined): void {
    this.sink = sink;
  }

  override error(message: unknown, ...rest: unknown[]): void {
    super.error(message, ...rest);
    this.report(message, rest);
  }

  /** Resolves when the alerts being sent have gone (or failed). */
  async flush(): Promise<void> {
    await Promise.all(this.pending);
  }

  /** Nest calls error(message, stack?, context?); a Logger with a context always passes both. */
  private report(message: unknown, rest: unknown[]): void {
    if (!this.sink) return;
    const last = rest.at(-1);
    const context = rest.length && typeof last === 'string' ? last : undefined;
    if (context && QUIET.has(context)) return;

    const error = message instanceof Error ? message : undefined;
    const text = error
      ? `${error.name}: ${error.message}`
      : typeof message === 'string'
        ? message
        : (JSON.stringify(message) ?? String(message));
    const stack =
      error?.stack ??
      (rest.length >= 2 && typeof rest[0] === 'string' ? rest[0] : undefined);

    const t = this.now();
    const key = `${context ?? ''}|${firstLine(text).replace(/\d+/g, '#')}`;
    if ((this.lastSent.get(key) ?? -Infinity) > t - REPEAT_MS) {
      this.suppressed += 1;
      return;
    }
    while (this.recent.length && this.recent[0] <= t - HOUR_MS)
      this.recent.shift();
    if (this.recent.length >= MAX_PER_HOUR) {
      this.suppressed += 1;
      return;
    }
    this.remember(key, t);

    const alert: Alert = {
      title: firstLine(text).slice(0, 150) || 'Error',
      detail: (stack && stack.includes(firstLine(text))
        ? stack
        : [text, stack].filter(Boolean).join('\n')
      ).slice(0, DETAIL_MAX),
      context,
      request: requestContext.getStore(),
      suppressed: this.suppressed,
      at: new Date(t),
    };
    this.suppressed = 0;
    const sending: Promise<void> = this.sink(alert)
      .catch((failure: unknown) =>
        this.warn(`Alert email failed: ${String(failure)}`, 'Alerts'),
      )
      .finally(() => this.pending.delete(sending));
    this.pending.add(sending);
  }

  private remember(key: string, t: number): void {
    this.recent.push(t);
    this.lastSent.set(key, t);
    if (this.lastSent.size > 500)
      for (const [k, sent] of this.lastSent)
        if (sent <= t - REPEAT_MS) this.lastSent.delete(k);
  }
}

const firstLine = (text: string) => text.split('\n', 1)[0].trim();
