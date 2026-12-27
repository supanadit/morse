import { Injectable, inject } from '@angular/core';
import type { SessionMessage } from '@morse/protocol';
import { SessionApiService } from '@core/api/session-api.service';
import { extractApiErrorMessage } from '@core/utils/api-error';
import { SessionRunClockService } from './session-run-clock.service';
import {
  MESSAGE_PAGE_SIZE,
  OPTIMISTIC_USER_PREFIX,
  SessionStore,
} from './session.store';

/**
 * Coordinates interactive message mutations (edit, fork, compact, history
 * paging) against session state owned by `SessionStore`.
 */
@Injectable({ providedIn: 'root' })
export class SessionMessageActionsService {
  private readonly store = inject(SessionStore);
  private readonly api = inject(SessionApiService);
  private readonly runClock = inject(SessionRunClockService);

  async compactSession(instructions?: string): Promise<void> {
    const active = this.store.activeSession();
    if (!active) return;
    if (this.store.streaming()) {
      try {
        const state = await this.api.enqueuePrompt(active.id, {
          text: 'Compact context',
          compaction: instructions ? { instructions } : {},
        });
        this.store.applyQueueState(state);
      } catch (error) {
        this.store.errorMessage.set(
          extractApiErrorMessage(error, 'Failed to queue compaction'),
        );
      }
      return;
    }
    this.store.errorMessage.set(null);
    this.store.streaming.set(true);
    this.store.setSessionStreaming(active.id, true);
    this.runClock.start(active.id, active.messages);
    this.store.activity.set({
      sessionId: active.id,
      status: 'thinking',
      detail: 'Compacting context',
    });
    this.store.markPromptStartPending(active.id);
    try {
      await this.api.compactSession(active.id, instructions);
    } catch (error) {
      this.store.streaming.set(false);
      this.store.activity.set(null);
      this.store.setSessionStreaming(active.id, false);
      this.runClock.stop(active.id);
      this.store.errorMessage.set(
        extractApiErrorMessage(error, 'Failed to compact session'),
      );
    } finally {
      this.store.unmarkPromptStartPending(active.id);
    }
  }

  async loadOlderMessages(limit = MESSAGE_PAGE_SIZE): Promise<boolean> {
    const session = this.store.activeSession();
    if (
      !session ||
      !session.hasMoreMessages ||
      this.store.loadingOlderMessages()
    ) {
      return false;
    }
    const before = session.firstMessageIndex ?? 0;
    if (before <= 0) {
      return false;
    }

    this.store.loadingOlderMessages.set(true);
    try {
      const page = await this.api.getSessionMessages(session.id, {
        limit,
        before,
        ...(session.messages[0]?.id
          ? { beforeId: session.messages[0].id }
          : {}),
      });
      if (this.store.activeSession()?.id !== session.id) {
        return false;
      }
      this.store.activeSession.update((current) => {
        if (!current || current.id !== session.id) {
          return current;
        }
        return {
          ...current,
          messages: [...page.messages, ...current.messages],
          totalMessages: page.totalMessages,
          hasMoreMessages: page.hasMoreMessages,
          firstMessageIndex: page.firstMessageIndex,
        };
      });
      return true;
    } catch {
      return false;
    } finally {
      this.store.loadingOlderMessages.set(false);
    }
  }

  async editUserMessage(
    message: SessionMessage,
    rawText: string,
  ): Promise<void> {
    const session = this.store.activeSession();
    if (!session || this.store.messageActionBusyId() !== null) return;
    const text = rawText.trim();
    if (!text && !message.attachments?.length) {
      return;
    }

    const editIndex = session.messages.findIndex((m) => m.id === message.id);
    const previousSession = session;
    const optimisticUserMessage: SessionMessage = {
      id: `${OPTIMISTIC_USER_PREFIX}${Date.now()}`,
      role: 'user',
      text,
      createdAt: new Date().toISOString(),
      ...(message.attachments?.length
        ? { attachments: structuredClone(message.attachments) }
        : {}),
    };
    const nextMessages =
      editIndex >= 0
        ? [...session.messages.slice(0, editIndex), optimisticUserMessage]
        : [...session.messages, optimisticUserMessage];

    this.store.errorMessage.set(null);
    this.store.messageActionBusyId.set(message.id);
    this.store.emitUiIntent({ kind: 'cancel-edit' });
    this.store.activeSession.set({
      ...session,
      messages: nextMessages,
      streaming: true,
    });
    this.store.streaming.set(true);
    this.store.setSessionStreaming(session.id, true);
    this.runClock.start(session.id, nextMessages);
    this.store.activity.set({
      sessionId: session.id,
      status: 'thinking',
      detail: 'Sending prompt...',
    });
    this.store.emitUiIntent({ kind: 'scroll-to-bottom', force: true });

    this.store.markPromptStartPending(session.id);
    try {
      const result = await this.api.editSessionMessage(session.id, {
        messageId: message.id,
        text,
      });
      this.store.upsertSessionSummary(result.session);
    } catch (error) {
      this.store.activeSession.set(previousSession);
      this.store.setSessionStreaming(session.id, false);
      this.store.streaming.set(false);
      this.store.activity.set(null);
      this.store.errorMessage.set(
        extractApiErrorMessage(error, 'Failed to edit message'),
      );
    } finally {
      this.store.unmarkPromptStartPending(session.id);
      this.store.messageActionBusyId.set(null);
    }
  }

  async forkUserMessage(message: SessionMessage): Promise<void> {
    const session = this.store.activeSession();
    if (
      !session ||
      this.store.streaming() ||
      this.store.messageActionBusyId() !== null ||
      this.store.activeEngineCapabilities()?.messageFork !== true
    ) {
      return;
    }

    this.store.emitUiIntent({ kind: 'cancel-edit' });
    this.store.errorMessage.set(null);
    this.store.messageActionBusyId.set(message.id);
    try {
      const result = await this.api.forkSessionMessage(session.id, {
        messageId: message.id,
      });
      this.store.upsertSessionSummary(result.session);
      await this.store.selectSession(result.session.id, true);
      this.store.emitUiIntent({
        kind: 'seed-draft',
        text: result.seedText,
        attachments: result.seedAttachments,
        sessionId: result.session.id,
      });
    } catch (error) {
      this.store.errorMessage.set(
        extractApiErrorMessage(error, 'Failed to fork from message'),
      );
    } finally {
      this.store.messageActionBusyId.set(null);
    }
  }
}
