import { Module } from '@nestjs/common';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { EnginesModule } from './engines/engines.module.js';
import { SessionsModule } from './sessions/sessions.module.js';
import { TerminalsModule } from './terminals/terminals.module.js';
import { WorkspaceModule } from './workspace/workspace.module.js';

@Module({
  imports: [EnginesModule, SessionsModule, TerminalsModule, WorkspaceModule],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
