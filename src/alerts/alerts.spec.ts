import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import {
  AlertingLogger,
  MAX_PER_HOUR,
  REPEAT_MS,
  requestContext,
  type Alert,
} from './alert-logger.js';
import { alertEmail, alertMailSink, alertRecipients } from './alert-mail.js';

function setup() {
  let now = Date.parse('2026-12-22T10:00:00Z');
  const sent: Alert[] = [];
  const logger = new AlertingLogger(() => now);
  logger.setLogLevels([]); // keep test output quiet; error() still reports
  logger.attach(async (alert) => {
    sent.push(alert);
  });
  return { logger, sent, advance: (ms: number) => (now += ms) };
}

describe('AlertingLogger', () => {
  it('alerts on a logged error with its stack, context and request', async () => {
    const { logger, sent } = setup();
    const error = new TypeError('Cannot read properties of undefined');
    requestContext.run('POST /api/v1/fees/payments', () =>
      logger.error(error, undefined, 'ExceptionsHandler'),
    );
    await logger.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      title: 'TypeError: Cannot read properties of undefined',
      context: 'ExceptionsHandler',
      request: 'POST /api/v1/fees/payments',
      suppressed: 0,
    });
    expect(sent[0].detail).toContain('alerts.spec.ts');
  });

  it('takes the stack and context Logger passes with a message', async () => {
    const { logger, sent } = setup();
    logger.error(
      'Cloudinary upload failed: timeout',
      'Error: timeout\n    at upload',
      'Cloudinary',
    );
    logger.error(
      'Notification emails failed',
      undefined,
      'NotificationsService',
    );
    await logger.flush();
    expect(sent.map((a) => [a.title, a.context])).toEqual([
      ['Cloudinary upload failed: timeout', 'Cloudinary'],
      ['Notification emails failed', 'NotificationsService'],
    ]);
    expect(sent[0].detail).toBe(
      'Cloudinary upload failed: timeout\nError: timeout\n    at upload',
    );
    expect(sent[0].request).toBeUndefined();
  });

  it('sends the same error once per 30 minutes and counts the repeats', async () => {
    const { logger, sent, advance } = setup();
    logger.error('Payment 17 failed', undefined, 'Fees');
    logger.error('Payment 18 failed', undefined, 'Fees'); // same error, other id
    logger.error('Payment 19 failed', undefined, 'Fees');
    advance(REPEAT_MS - 1);
    logger.error('Payment 20 failed', undefined, 'Fees');
    expect(sent).toHaveLength(1);
    advance(1);
    logger.error('Payment 21 failed', undefined, 'Fees');
    await logger.flush();
    expect(sent).toHaveLength(2);
    expect(sent[1].suppressed).toBe(3);
  });

  it('sends at most MAX_PER_HOUR alerts an hour', async () => {
    const { logger, sent, advance } = setup();
    for (let i = 0; i < MAX_PER_HOUR + 5; i++)
      logger.error(`Different error ${'x'.repeat(i)}`, undefined, 'Jobs');
    expect(sent).toHaveLength(MAX_PER_HOUR);
    advance(60 * 60_000);
    logger.error('Another one', undefined, 'Jobs');
    await logger.flush();
    expect(sent).toHaveLength(MAX_PER_HOUR + 1);
    expect(sent.at(-1)?.suppressed).toBe(5);
  });

  it('reaches errors logged through Nest Logger instances', async () => {
    const { logger, sent } = setup();
    Logger.overrideLogger(logger);
    try {
      new Logger('ScheduledJobs').error('Job failed');
      new Logger('Bootstrap').warn('only a warning');
    } finally {
      Logger.overrideLogger(true);
    }
    await logger.flush();
    expect(sent.map((a) => [a.title, a.context])).toEqual([
      ['Job failed', 'ScheduledJobs'],
    ]);
  });

  it('does nothing without a sink, and survives a failing one', async () => {
    const quiet = new AlertingLogger();
    quiet.setLogLevels([]);
    quiet.error('no sink');
    await quiet.flush();

    const { logger } = setup();
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    logger.attach(() => Promise.reject(new Error('SMTP down')));
    logger.error('boom', undefined, 'Somewhere');
    await logger.flush();
    expect(warn).toHaveBeenCalledWith(
      'Alert email failed: Error: SMTP down',
      'Alerts',
    );
  });

  it('never alerts on its own failures', async () => {
    const { logger, sent } = setup();
    logger.error('Alert email failed', undefined, 'Alerts');
    await logger.flush();
    expect(sent).toHaveLength(0);
  });
});

describe('alert email', () => {
  const config = (values: Record<string, string>) =>
    ({ get: (key: string) => values[key] }) as unknown as ConfigService;

  it('is off unless ALERT_EMAILS and SMTP_URL are both set', () => {
    const mailer = { send: vi.fn() } as never;
    expect(
      alertMailSink(mailer, config({ SMTP_URL: 'smtp://x' })),
    ).toBeUndefined();
    expect(
      alertMailSink(mailer, config({ ALERT_EMAILS: 'a@b.in' })),
    ).toBeUndefined();
    expect(
      alertRecipients(config({ ALERT_EMAILS: ' a@b.in, ,c@d.in ' })),
    ).toEqual(['a@b.in', 'c@d.in']);
  });

  it('emails every recipient, labelled with the server', async () => {
    const send = vi.fn().mockResolvedValue({});
    const sink = alertMailSink(
      { send } as never,
      config({
        ALERT_EMAILS: 'a@b.in,c@d.in',
        SMTP_URL: 'smtp://x',
        ALERT_LABEL: 'staging',
      }),
    );
    await sink!({
      title: 'Boom',
      detail: 'Error: Boom\n  at x',
      suppressed: 2,
      request: 'GET /api/v1/x',
      at: new Date('2026-12-22T10:00:00Z'),
    });
    const message = send.mock.calls[0][0];
    expect(message.to).toEqual(['a@b.in', 'c@d.in']);
    expect(message.subject).toBe('[EduPulse staging] Boom');
    expect(message.text).toContain('22 Dec 2026, 3:30:00 pm IST');
    expect(message.text).toContain('Request: GET /api/v1/x');
    expect(message.text).toContain('2 other error(s)');
    expect(message.text).toContain('Error: Boom\n  at x');
  });

  it('leaves out the lines it has no value for', () => {
    const email = alertEmail(
      { title: 'T', detail: 'D', suppressed: 0, at: new Date() },
      'production',
    );
    expect(email.subject).toBe('[EduPulse production] T');
    expect(email.text).not.toContain('Request:');
  });
});
