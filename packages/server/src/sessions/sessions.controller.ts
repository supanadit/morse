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
  EditMessageRequest,
  EditMessageResponse,
  EnqueuePromptRequest,
  ForkMessageRequest,
  ForkMessageResponse,
  PrepareSwitchEngineRequest,
  PrepareSwitchEngineResponse,
  ReconcileSessionsResponse,
  RenameSessionRequest,
  ReorderQueueRequest,
  ResolveInteractionRequest,
  SendPromptRequest,
  SessionDetail,
  SessionMessage,
  SessionMessagesPage,
  SessionQueueState,
  SessionSummary,
  SetSessionModeRequest,
  SetSessionModelRequest,
  SetSessionThinkingRequest,
  StopBackgroundTaskRequest,
  StopBackgroundTaskResponse,
  StopSessionRequest,
  StopSessionResponse,
  SwitchEngineRequest,
  SwitchEngineResponse,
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
    @Query('beforeId') beforeId?: string,
  ): Promise<SessionDetail> {
    return this.sessionsService.getSession(id, {
      ...(limit ? { limit: Number(limit) } : {}),
      ...(before ? { before: Number(before) } : {}),
      ...(beforeId ? { beforeId } : {}),
    });
  }

  @Get(':id/messages')
  getSessionMessages(
    @Param('id') id: string,
    @Query('limit') limit?: string,
    @Query('before') before?: string,
    @Query('beforeId') beforeId?: string,
  ): Promise<SessionMessagesPage> {
    return this.sessionsService.getSessionMessages(id, {
      ...(limit ? { limit: Number(limit) } : {}),
      ...(before ? { before: Number(before) } : {}),
      ...(beforeId ? { beforeId } : {}),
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

  @Post(':id/fork')
  forkMessage(
    @Param('id') id: string,
    @Body() dto: ForkMessageRequest,
  ): Promise<ForkMessageResponse> {
    return this.sessionsService.forkMessage(id, dto);
  }

  @Post(':id/edit')
  editMessage(
    @Param('id') id: string,
    @Body() dto: EditMessageRequest,
  ): Promise<EditMessageResponse> {
    return this.sessionsService.editMessage(id, dto);
  }

  @Post(':id/compact')
  compactSession(
    @Param('id') id: string,
    @Body() dto?: { instructions?: string },
  ): Promise<{ started: boolean }> {
    return this.sessionsService.compactSession(id, dto?.instructions);
  }

  @Post(':id/switch-engine/prepare')
  prepareSwitchEngine(
    @Param('id') id: string,
    @Body() dto: PrepareSwitchEngineRequest,
  ): Promise<PrepareSwitchEngineResponse> {
    return this.sessionsService.prepareSwitchEngine(id, dto);
  }

  @Post(':id/switch-engine')
  switchEngine(
    @Param('id') id: string,
    @Body() dto: SwitchEngineRequest,
  ): Promise<SwitchEngineResponse> {
    return this.sessionsService.switchEngine(id, dto);
  }

  @Get(':id/queue')
  getQueue(@Param('id') id: string): SessionQueueState {
    return this.sessionsService.getQueueState(id);
  }

  @Post(':id/queue')
  enqueuePrompt(
    @Param('id') id: string,
    @Body() dto: EnqueuePromptRequest,
  ): Promise<SessionQueueState> {
    return this.sessionsService.enqueuePrompt(id, dto);
  }

  @Post(':id/queue/reorder')
  reorderQueue(
    @Param('id') id: string,
    @Body() dto: ReorderQueueRequest,
  ): SessionQueueState {
    return this.sessionsService.reorderQueue(id, dto.itemId, dto.targetId);
  }

  @Post(':id/queue/continue')
  continueQueue(@Param('id') id: string): Promise<SessionQueueState> {
    return this.sessionsService.continueQueue(id);
  }

  @Post(':id/queue/continue-answer')
  continueInterruptedAnswer(
    @Param('id') id: string,
  ): Promise<SessionQueueState> {
    return this.sessionsService.continueInterruptedAnswer(id);
  }

  @Post(':id/queue/resume')
  resumeQueue(@Param('id') id: string): SessionQueueState {
    return this.sessionsService.resumeQueue(id);
  }

  @Post(':id/queue/:itemId/send')
  sendQueuedNow(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
  ): Promise<SessionQueueState> {
    return this.sessionsService.sendQueuedNow(id, itemId);
  }

  @Delete(':id/queue/:itemId')
  removeQueuedPrompt(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
  ): SessionQueueState {
    return this.sessionsService.removeQueuedPrompt(id, itemId);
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
  @HttpCode(HttpStatus.OK)
  abortSession(
    @Param('id') id: string,
    @Body() dto?: StopSessionRequest,
  ): Promise<StopSessionResponse> {
    return this.sessionsService.abortSession(id, dto);
  }

  @Post(':id/background-tasks/:taskId/stop')
  stopBackgroundTask(
    @Param('id') id: string,
    @Param('taskId') taskId: string,
    @Body() dto?: StopBackgroundTaskRequest,
  ): Promise<StopBackgroundTaskResponse> {
    return this.sessionsService.stopBackgroundTask(id, taskId, dto);
  }

  @Post(':id/interactions/:interactionId')
  resolveInteraction(
    @Param('id') id: string,
    @Param('interactionId') interactionId: string,
    @Body() dto: ResolveInteractionRequest,
  ): { ok: true } {
    return this.sessionsService.resolveInteraction(id, interactionId, dto);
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
