import { Controller, Get, Param, Query } from '@nestjs/common';
import type {
  EngineInfo,
  EngineModelsResponse,
  EngineQuota,
  EngineTuiAction,
} from '@morse/protocol';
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

  @Get(':id/quota')
  async getEngineQuota(
    @Param('id') id: string,
    @Query('refresh') refresh?: string,
  ): Promise<EngineQuota | null> {
    const quota = await this.enginesService.getEngineQuota(
      id,
      refresh === 'true' || refresh === '1',
    );
    return quota ?? null;
  }

  @Get(':id/tui-actions')
  getTuiActions(@Param('id') id: string): EngineTuiAction[] {
    return this.enginesService.getTuiActions(id);
  }
}
