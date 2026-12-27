import { Body, Controller, Delete, Get, Post, Query } from '@nestjs/common';
import type {
  DiscoveredPromptTemplate,
  ParsePromptTemplateRequest,
  PromptTemplate,
  PromptTemplateScope,
  SavePromptTemplateRequest,
} from '@morse/protocol';
import { PromptsService } from './prompts.service.js';

@Controller('api/prompts')
export class PromptsController {
  constructor(private readonly promptsService: PromptsService) {}

  @Get()
  list(@Query('cwd') cwd?: string): PromptTemplate[] {
    return this.promptsService.list(cwd);
  }

  @Get('discover')
  discover(@Query('cwd') cwd?: string): DiscoveredPromptTemplate[] {
    return this.promptsService.discover(cwd);
  }

  @Post()
  save(@Body() payload: SavePromptTemplateRequest): PromptTemplate {
    return this.promptsService.save(payload);
  }

  @Post('parse')
  parse(@Body() payload: ParsePromptTemplateRequest): PromptTemplate {
    return this.promptsService.parse(payload);
  }

  @Delete()
  delete(
    @Query('name') name: string,
    @Query('scope') scope: PromptTemplateScope,
    @Query('cwd') cwd?: string,
  ): { deleted: boolean } {
    return this.promptsService.delete({
      name: name ?? '',
      scope: scope === 'project' ? 'project' : 'global',
      cwd: cwd?.trim() || undefined,
    });
  }
}
