import type { WorkspaceApiService } from '@core/api/workspace-api.service';
import { extractApiErrorMessage } from '@core/utils/api-error';
import type { FileTabState } from '@features/workspace/models/workspace-tab.models';

export async function loadFileTabPatch(
  api: WorkspaceApiService,
  tab: Pick<FileTabState, 'cwd' | 'path'>,
): Promise<Partial<FileTabState>> {
  try {
    const preview = await api.readFile(tab.cwd, tab.path);
    return {
      content: preview.content,
      size: preview.size,
      binary: preview.binary,
      mimeType: preview.mimeType,
      truncated: preview.truncated,
      loading: false,
      error: undefined,
    };
  } catch (error) {
    return {
      loading: false,
      error: extractApiErrorMessage(error, 'Failed to read file'),
    };
  }
}

export async function loadDiffTabPatch(
  api: WorkspaceApiService,
  tab: Pick<FileTabState, 'cwd' | 'path' | 'commitHash'>,
): Promise<Partial<FileTabState>> {
  try {
    const result = await api.gitDiff(tab.cwd, tab.path, tab.commitHash);
    return {
      diff: result.diff,
      diffLoading: false,
      diffError: undefined,
    };
  } catch (error) {
    return {
      diffLoading: false,
      diffError: extractApiErrorMessage(error, 'Failed to load diff'),
    };
  }
}
