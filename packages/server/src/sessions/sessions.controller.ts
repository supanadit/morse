import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Sse,
  type MessageEvent,
} from '@nestjs/common';
import type {
  CreateSessionRequest,
  ReconcileSessionsResponse,
  RenameSessionRequest,
  SendPromptRequest,
  SessionDetail,
  SessionMessage,
  SessionMessagesPage,
  SessionSummary,
  SetSessionModeRequest,
  SetSessionModelRequest,
  SetSessionThinkingRequest,
} from '@morse/protocol';
import type { Observable } from 'rxjs';
import { SessionsService } from './sessions.service.js';

@Controller('api/sessions')
export class SessionsController {
  constructor(private readonly sessionsService: SessionsService) {}

  @Get()
  listSessions(
    @Query('q') q?: string,
    @Query('cwd') cwd?: string,
    @Query('engine') engine?: string,
    @Query('includeSubagents') includeSubagents?: string,
  ): Promise<SessionSummary[]> {
    return this.sessionsService.listSessions({
      q,
      cwd,
      engine,
      includeSubagents: includeSubagents === 'true',
    });
  }

  @Post('reconcile')
  reconcileSessions(): Promise<ReconcileSessionsResponse> {
    return this.sessionsService.reconcileAllSessions();
  }

  @Sse('events')
  streamGlobalEvents(): Observable<MessageEvent> {
    return this.sessionsService.streamGlobalEvents();
  }

  @Post()
  createSession(@Body() dto: CreateSessionRequest): Promise<SessionDetail> {
    return this.sessionsService.createSession(dto);
  }

  @Get(':id')
  getSession(
    @Param('id') id: string,
    @Query('limit') limit?: string,
    @Query('before') before?: string,
  ): Promise<SessionDetail> {
    return this.sessionsService.getSession(id, {
      ...(limit ? { limit: Number(limit) } : {}),
      ...(before ? { before: Number(before) } : {}),
    });
  }

  @Get(':id/messages')
  getSessionMessages(
    @Param('id') id: string,
    @Query('limit') limit?: string,
    @Query('before') before?: string,
  ): Promise<SessionMessagesPage> {
    return this.sessionsService.getSessionMessages(id, {
      ...(limit ? { limit: Number(limit) } : {}),
      ...(before ? { before: Number(before) } : {}),
    });
  }

  @Patch(':id')
  renameSession(
    @Param('id') id: string,
    @Body() dto: RenameSessionRequest,
  ): Promise<SessionSummary> {
    return this.sessionsService.renameSession(id, dto);
  }

  @Post(':id/prompt')
  sendPrompt(
    @Param('id') id: string,
    @Body() dto: SendPromptRequest,
  ): Promise<SessionMessage> {
    return this.sessionsService.sendPrompt(id, dto);
  }

  @Post(':id/model')
  setModel(
    @Param('id') id: string,
    @Body() dto: SetSessionModelRequest,
  ): Promise<SessionDetail> {
    return this.sessionsService.setModel(id, dto);
  }

  @Post(':id/mode')
  setMode(
    @Param('id') id: string,
    @Body() dto: SetSessionModeRequest,
  ): Promise<SessionDetail> {
    return this.sessionsService.setMode(id, dto);
  }

  @Post(':id/thinking')
  setThinkingLevel(
    @Param('id') id: string,
    @Body() dto: SetSessionThinkingRequest,
  ): Promise<SessionDetail> {
    return this.sessionsService.setThinkingLevel(id, dto);
  }

  @Post(':id/abort')
  @HttpCode(HttpStatus.NO_CONTENT)
  abortSession(@Param('id') id: string): Promise<void> {
    return this.sessionsService.abortSession(id);
  }

  @Delete('project')
  deleteProject(
    @Query('cwd') cwd?: string,
  ): Promise<{ deletedCount: number; deletedIds: string[] }> {
    return this.sessionsService.deleteProject(cwd ?? '');
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  deleteSession(@Param('id') id: string): Promise<void> {
    return this.sessionsService.deleteSession(id);
  }

  @Sse(':id/events')
  streamEvents(@Param('id') id: string): Observable<MessageEvent> {
    return this.sessionsService.streamEvents(id);
  }
}
