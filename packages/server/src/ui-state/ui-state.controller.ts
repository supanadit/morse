import { Body, Controller, Get, Post } from '@nestjs/common';
import type { WorkbenchUiState } from '@morse/protocol';
import { UiStateService } from './ui-state.service.js';

@Controller('api/ui-state')
export class UiStateController {
  constructor(private readonly uiStateService: UiStateService) {}

  @Get()
  get(): WorkbenchUiState | null {
    return this.uiStateService.get();
  }

  @Post()
  save(@Body() payload: WorkbenchUiState): WorkbenchUiState {
    return this.uiStateService.save(payload);
  }
}
