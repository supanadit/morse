import { Module } from '@nestjs/common';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { EnginesModule } from './engines/engines.module.js';
import { PromptsModule } from './prompts/prompts.module.js';
import { SessionsModule } from './sessions/sessions.module.js';
import { TerminalsModule } from './terminals/terminals.module.js';
import { UiStateModule } from './ui-state/ui-state.module.js';
import { WorkspaceModule } from './workspace/workspace.module.js';

@Module({
  imports: [
    EnginesModule,
    PromptsModule,
    SessionsModule,
    TerminalsModule,
    UiStateModule,
    WorkspaceModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
