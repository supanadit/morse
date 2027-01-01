import type { Server } from 'node:http';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { morseDaemonPaths, removeDaemonState } from '@morse/core';
import { AppModule } from './app.module.js';
import { startControlServer } from './control/control-server.js';
import { DaemonLifecycle } from './lifecycle/daemon.js';
import { SessionsService } from './sessions/sessions.service.js';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.useBodyParser('json', { limit: '50mb' });
  app.useBodyParser('urlencoded', { limit: '50mb', extended: true });
  app.enableCors();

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
  const logger = new Logger('morse');

  const paths = morseDaemonPaths();
  const server = app.getHttpServer() as Server;
  const daemon = new DaemonLifecycle({
    app,
    server,
    // Resolving the provider is side-effect free; `onModuleInit` (which starts
    // reconciling and spawning engines) only runs on `app.init()` below.
    sessions: app.get(SessionsService).runtime,
    host,
    port,
    instance: process.env.MORSE_INSTANCE?.trim() ?? '',
    startedAt: new Date().toISOString(),
    stateFile: paths.stateFile,
    logFile: paths.logFile,
    logger,
    onTerminated: () => {
      void terminate(0);
    },
  });

  // Binding the control socket is the single-instance lock and must happen
  // before anything observable: a losing daemon must not have spawned engine
  // workers or reconciled sessions for a data dir it does not own.
  const control = await startControlServer({
    path: paths.controlPath,
    handlers: daemon.controlHandlers(),
    logger,
  }).catch(async (error: unknown) => {
    // Another daemon owns this data dir; the CLI will adopt it instead.
    logger.error(error instanceof Error ? error.message : String(error));
    await app.close().catch(() => {});
    process.exit(0);
  });

  await app.init();

  const started = await daemon.resume({ host, port });
  if (!started.ok) {
    logger.error(started.message ?? 'Failed to bind the Morse listener.');
    await control.close();
    removeDaemonState(paths.stateFile);
    process.exit(1);
  }
  daemon.persistState();
  logger.log(`Morse server listening on ${started.status.url}`);
  if (uiDir && existsSync(uiDir)) {
    logger.log(`Frontend served from ${uiDir}`);
  }

  let exiting = false;
  const terminate = async (code: number): Promise<void> => {
    if (exiting) return;
    exiting = true;
    const watchdog = setTimeout(() => process.exit(code), 10_000);
    watchdog.unref?.();
    await control.close();
    removeDaemonState(paths.stateFile);
    clearTimeout(watchdog);
    process.exit(code);
  };

  // Logout, container stop and an accidental terminal Ctrl-C all converge on
  // the same guarded teardown the control socket uses.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void daemon.shutdown({ force: true });
    });
  }
}
await bootstrap();
