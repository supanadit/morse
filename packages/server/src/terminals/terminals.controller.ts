import {
  Body,
  Controller,
  Delete,
  HttpCode,
  Param,
  Post,
  Sse,
  type MessageEvent,
} from '@nestjs/common';
import type {
  CreateTerminalRequest,
  TerminalInputRequest,
  TerminalResizeRequest,
  TerminalSessionInfo,
} from '@morse/protocol';
import type { Observable } from 'rxjs';
import { TerminalsService } from './terminals.service.js';

@Controller('api/terminals')
export class TerminalsController {
  constructor(private readonly terminalsService: TerminalsService) {}

  @Post()
  create(@Body() dto: CreateTerminalRequest): TerminalSessionInfo {
    return this.terminalsService.create(dto);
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
    this.terminalsService.write(id, dto.data ?? '');
  }

  @Post(':id/resize')
  @HttpCode(204)
  resize(
    @Param('id') id: string,
    @Body() dto: TerminalResizeRequest,
  ): void {
    this.terminalsService.resize(id, dto.cols, dto.rows);
  }

  @Delete(':id')
  @HttpCode(204)
  close(@Param('id') id: string): void {
    this.terminalsService.close(id);
  }
}
