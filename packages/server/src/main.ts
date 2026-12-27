import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.useBodyParser('json', { limit: '50mb' });
  app.useBodyParser('urlencoded', { limit: '50mb', extended: true });
  app.enableCors();
  app.enableShutdownHooks();

  const expectedInstance = process.env.MORSE_INSTANCE?.trim();
  let shuttingDown = false;
  const triggerGracefulShutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const httpServer = app.getHttpServer() as {
      closeAllConnections?: () => void;
    };
    httpServer?.closeAllConnections?.();
    const forceExitTimer = setTimeout(() => process.exit(0), 2000);
    forceExitTimer.unref?.();
    void app
      .close()
      .catch(() => {})
      .finally(() => process.exit(0));
  };

  if (expectedInstance) {
    app.use(
      '/api/internal/shutdown',
      (
        req: {
          method: string;
          headers: Record<string, string | string[] | undefined>;
          socket?: { remoteAddress?: string };
        },
        res: {
          setHeader: (name: string, value: string) => void;
          status: (code: number) => { json: (body: unknown) => void };
        },
        next: () => void,
      ) => {
        if (req.method !== 'POST') {
          next();
          return;
        }
        const remote = req.socket?.remoteAddress ?? '';
        const isLoopback =
          remote === '127.0.0.1' ||
          remote === '::1' ||
          remote === '::ffff:127.0.0.1';
        const token = req.headers['x-morse-instance'];
        if (!isLoopback || token !== expectedInstance) {
          res.status(403).json({ ok: false });
          return;
        }
        res.setHeader('Connection', 'close');
        res.status(202).json({ ok: true });
        setTimeout(triggerGracefulShutdown, 25);
      },
    );
  }

  const uiDir = process.env.MORSE_UI_DIR?.trim();
  if (uiDir && existsSync(uiDir)) {
    app.useStaticAssets(uiDir);
    const indexHtml = join(uiDir, 'index.html');
    if (existsSync(indexHtml)) {
      app.use((req: { method: string; path: string }, res: { sendFile: (path: string) => void }, next: () => void) => {
        if (req.method === 'GET' && !req.path.startsWith('/api') && !req.path.includes('.')) {
          res.sendFile(indexHtml);
          return;
        }
        next();
      });
    }
  }

  const rawPort = process.env.MORSE_PORT?.trim() || process.env.PORT?.trim();
  const port = rawPort ? Number(rawPort) : 3000;
  const host = process.env.MORSE_HOST?.trim() || process.env.HOST?.trim() || '127.0.0.1';
  await app.listen(port, host);

  const logger = new Logger('morse');
  logger.log(`Morse server listening on http://${host}:${port}`);
  if (uiDir && existsSync(uiDir)) {
    logger.log(`Frontend served from ${uiDir}`);
  }
}
await bootstrap();
