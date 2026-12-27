import { Module } from '@nestjs/common';
import { UiStateController } from './ui-state.controller.js';
import { UiStateService } from './ui-state.service.js';

@Module({
  controllers: [UiStateController],
  providers: [UiStateService],
  exports: [UiStateService],
})
export class UiStateModule {}
