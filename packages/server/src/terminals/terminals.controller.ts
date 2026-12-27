import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Sse,
  type MessageEvent,
} from '@nestjs/common';
import type {
  CreateTerminalRequest,
  RenameTerminalRequest,
  TerminalCapabilities,
  TerminalInputRequest,
  TerminalKind,
  TerminalResizeRequest,
  TerminalSessionInfo,
} from '@morse/protocol';
import type { Observable } from 'rxjs';
import { TerminalsService } from './terminals.service.js';

@Controller('api/terminals')
export class TerminalsController {
  constructor(private readonly terminalsService: TerminalsService) {}

  @Get('capabilities')
  capabilities(): TerminalCapabilities {
    return this.terminalsService.capabilities();
  }

  @Get()
  list(@Query('kind') kind?: string): TerminalSessionInfo[] {
    const resolved: TerminalKind = kind === 'tui' ? 'tui' : 'shell';
    return this.terminalsService.list(resolved);
  }

  @Post()
  create(@Body() dto: CreateTerminalRequest = {}): TerminalSessionInfo {
    return this.terminalsService.create(dto ?? {});
  }

  @Patch(':id')
  rename(
    @Param('id') id: string,
    @Body() dto: RenameTerminalRequest,
  ): TerminalSessionInfo {
    return this.terminalsService.rename(id, dto?.title ?? '');
  }

  @Post(':id/restart')
  restart(@Param('id') id: string): TerminalSessionInfo {
    return this.terminalsService.restart(id);
  }

  @Post(':id/clear')
  @HttpCode(204)
  clear(@Param('id') id: string): void {
    this.terminalsService.clear(id);
  }

  @Sse(':id/events')
  streamEvents(@Param('id') id: string): Observable<MessageEvent> {
    return this.terminalsService.stream(id);
  }

  @Post(':id/input')
  @HttpCode(204)
  sendInput(
    @Param('id') id: string,
    @Body() dto: TerminalInputRequest,
  ): void {
    this.terminalsService.write(id, dto?.data ?? '');
  }

  @Post(':id/resize')
  @HttpCode(204)
  resize(
    @Param('id') id: string,
    @Body() dto: TerminalResizeRequest,
  ): void {
    this.terminalsService.resize(id, dto?.cols, dto?.rows);
  }

  @Delete(':id')
  @HttpCode(204)
  close(@Param('id') id: string): void {
    this.terminalsService.close(id);
  }
}
