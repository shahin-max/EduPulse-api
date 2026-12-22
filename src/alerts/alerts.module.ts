import {
  BadRequestException,
  Controller,
  HttpCode,
  HttpStatus,
  Module,
  Post,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Mailer } from '@nestjs/mail';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { RoleCode, Roles } from '../common/auth.js';
import { alertMailSink, alertRecipients } from './alert-mail.js';

@ApiTags('Alerts')
@ApiBearerAuth()
@Controller('alerts')
export class AlertsController {
  constructor(
    private readonly mailer: Mailer,
    private readonly config: ConfigService,
  ) {}

  /** Emails a test alert to ALERT_EMAILS, to check that error alerts arrive. Admin only. */
  @Roles(RoleCode.ADMIN)
  @HttpCode(HttpStatus.OK)
  @Post('test')
  async test() {
    const sink = alertMailSink(this.mailer, this.config);
    if (!sink)
      throw new BadRequestException(
        'Error alerts are off: set ALERT_EMAILS and SMTP_URL on the server',
      );
    await sink({
      title: 'Test alert: error alerts are working',
      detail:
        'An admin sent this test from POST /api/v1/alerts/test. Nothing is wrong.',
      suppressed: 0,
      at: new Date(),
    });
    return { sentTo: alertRecipients(this.config).length };
  }
}

@Module({ controllers: [AlertsController] })
export class AlertsModule {}
