import { Logger } from '@nestjs/common';
import { AlertingLogger, type Alert } from '../src/alerts/alert-logger.js';
import { CatalogService } from '../src/catalog/catalog.service.js';
import {
  api,
  bearer,
  closeTestApp,
  createTestApp,
  createUser,
  type TestContext,
} from './helpers.js';

describe('Error alerts (e2e)', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestApp();
  });

  afterAll(async () => {
    Logger.overrideLogger(true);
    await closeTestApp(ctx);
  });

  it('alerts on a server error with the failing request, not on client errors', async () => {
    const sent: Alert[] = [];
    const logger = new AlertingLogger();
    logger.setLogLevels([]);
    logger.attach(async (alert) => {
      sent.push(alert);
    });
    Logger.overrideLogger(logger);

    // A client error (unknown route, bad id) is not an alert.
    await ctx.http().get(api('/courses/no-such-course')).expect(404);

    const failure = vi
      .spyOn(ctx.app.get(CatalogService), 'listCourses')
      .mockRejectedValueOnce(new Error('database exploded'));
    await ctx.http().get(api('/courses?includeAll=true')).expect(500);
    failure.mockRestore();
    await logger.flush();

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      title: 'Error: database exploded',
      context: 'ExceptionsHandler',
      request: 'GET /api/v1/courses', // the query string is never included
    });
  });

  it('test alert: admin only, and explains when alerts are not set up', async () => {
    const student = await createUser(ctx, ['STUDENT']);
    const admin = await createUser(ctx, ['ADMIN']);
    await ctx.http().post(api('/alerts/test')).expect(401);
    await ctx
      .http()
      .post(api('/alerts/test'))
      .set(bearer(student.token))
      .expect(403);
    const res = await ctx
      .http()
      .post(api('/alerts/test'))
      .set(bearer(admin.token))
      .expect(400);
    expect(res.body.message).toMatch(/ALERT_EMAILS and SMTP_URL/);
  });
});
