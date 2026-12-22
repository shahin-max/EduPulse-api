import './common/bigint-json.js';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Mailer } from '@nestjs/mail';
import { AppModule } from './app.module.js';
import { ConfigService } from '@nestjs/config';
import { API_PREFIX, apiDocsEnabled, setupApp } from './setup-app.js';
import { AlertingLogger } from './alerts/alert-logger.js';
import { alertMailSink, alertRecipients } from './alerts/alert-mail.js';

const alerts = new AlertingLogger();

// A crash is alerted too. A rejected promise nobody handled is reported and the API keeps running;
// an uncaught exception leaves the process in an unknown state, so it exits (Railway restarts it)
// after giving the alert up to 5 seconds to go out.
process.on('unhandledRejection', (reason) =>
  alerts.error(
    reason instanceof Error ? reason : `Unhandled rejection: ${String(reason)}`,
    undefined,
    'Process',
  ),
);
process.on('uncaughtException', (error) => {
  alerts.error(error, undefined, 'Process');
  void Promise.race([
    alerts.flush(),
    new Promise((done) => setTimeout(done, 5000)),
  ]).finally(() => process.exit(1));
});

async function bootstrap() {
  const app = setupApp(await NestFactory.create(AppModule, { logger: alerts }));
  const config = app.get(ConfigService);
  alerts.attach(alertMailSink(app.get(Mailer), config));
  const port = Number(process.env.PORT ?? 34567);
  await app.listen(port, '0.0.0.0');
  const logger = new Logger('Bootstrap');
  logger.log(`API:     http://localhost:${port}/${API_PREFIX}`);
  if (apiDocsEnabled(config))
    logger.log(`Swagger: http://localhost:${port}/docs`);
  const recipients = alertRecipients(config).length;
  if (recipients && config.get<string>('SMTP_URL')?.trim())
    logger.log(`Error alerts: emailed to ${recipients} address(es)`);
  else if (config.get<string>('NODE_ENV') === 'production')
    logger.warn(
      'Error alerts are off: set ALERT_EMAILS and SMTP_URL to email them',
    );
}
await bootstrap();
