import { Controller, Get, Param } from '@nestjs/common';
import type { EngineInfo, EngineModelsResponse } from '@morse/protocol';
import { EnginesService } from './engines.service.js';

@Controller('api/engines')
export class EnginesController {
  constructor(private readonly enginesService: EnginesService) {}

  @Get()
  listEngines(): Promise<EngineInfo[]> {
    return this.enginesService.listEngines();
  }

  @Get(':id/models')
  getEngineModels(@Param('id') id: string): Promise<EngineModelsResponse> {
    return this.enginesService.getEngineModels(id);
  }
}
