import type { ConfigService } from '@nestjs/config';
import type { Mailer } from '@nestjs/mail';
import type { Alert, AlertSink } from './alert-logger.js';

/** ALERT_EMAILS: comma-separated addresses that get error alerts. */
export function alertRecipients(config: ConfigService): string[] {
  return (config.get<string>('ALERT_EMAILS') ?? '')
    .split(',')
    .map((address) => address.trim())
    .filter(Boolean);
}

/** Names the server in the subject, so staging and live alerts are told apart. */
export function alertLabel(config: ConfigService): string {
  return (
    config.get<string>('ALERT_LABEL')?.trim() ||
    config.get<string>('NODE_ENV')?.trim() ||
    'development'
  );
}

/** The plain-text email for one alert. */
export function alertEmail(alert: Alert, label: string) {
  const when = alert.at.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'medium',
    timeStyle: 'medium',
  });
  return {
    subject: `[EduPulse ${label}] ${alert.title}`.slice(0, 200),
    text: [
      `Something went wrong on the EduPulse API (${label}).`,
      '',
      `When:    ${when} IST`,
      ...(alert.request ? [`Request: ${alert.request}`] : []),
      ...(alert.context ? [`Where:   ${alert.context}`] : []),
      ...(alert.suppressed > 0
        ? [
            `Also:    ${alert.suppressed} other error(s) since the last alert were not emailed (repeats or over the hourly limit); see the server logs.`,
          ]
        : []),
      '',
      alert.detail,
      '',
      '--',
      'The same error is emailed at most once every 30 minutes, and at most 10 alerts an hour.',
      'Full logs: Railway > EduPulse API > Deployments > View logs.',
    ].join('\n'),
  };
}

/**
 * Sends alerts by email, through the API's normal SMTP. Undefined (alerts only logged) when
 * ALERT_EMAILS or SMTP_URL is not set.
 */
export function alertMailSink(
  mailer: Mailer,
  config: ConfigService,
): AlertSink | undefined {
  const to = alertRecipients(config);
  if (!to.length || !config.get<string>('SMTP_URL')?.trim()) return undefined;
  const label = alertLabel(config);
  return async (alert) => {
    await mailer.send({ to, ...alertEmail(alert, label) });
  };
}
