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
