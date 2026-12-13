import { Module } from '@nestjs/common';
import { FileSessionStore, morseSessionsDir } from '@morse/core';
import { EnginesModule } from '../engines/engines.module.js';
import { SessionsController } from './sessions.controller.js';
import { SESSION_STORE, SessionsService } from './sessions.service.js';

@Module({
  imports: [EnginesModule],
  controllers: [SessionsController],
  providers: [
    {
      provide: SESSION_STORE,
      useFactory: () => new FileSessionStore(morseSessionsDir()),
    },
    SessionsService,
  ],
})
export class SessionsModule {}
