import {
  ChangeDetectionStrategy,
  Component,
  input,
  output,
  signal,
} from '@angular/core';
import {
  fileBaseName,
  fileDirName,
  fileIconKind,
  type FileIconKind,
} from '@shared/utils/file-tree';
import type { GitChangeGroup, GitChangeItem } from '@features/git/utils/git-status';
import { setWorkspaceDragData } from '@features/workspace/utils/workspace-drag';
import { FileIcon } from '@shared/ui/file-icon/file-icon';

/**
 * Staged and Unstaged change lists with group collapse, stage/unstage all,
 * per-file checkbox, status letter badge, and click-to-open-diff.
 */
@Component({
  selector: 'app-git-change-list',
  imports: [FileIcon],
  templateUrl: './git-change-list.html',
  styleUrl: './git-change-list.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class GitChangeList {
  readonly cwd = input<string | undefined>(undefined);
  readonly groups = input.required<readonly GitChangeGroup[]>();
  readonly stagedCollapsed = input(false);
  readonly unstagedCollapsed = input(false);
  readonly busy = input(false);
  readonly activeFilePath = input<string | undefined>(undefined);
  readonly emptyMessage = input('Working tree clean');

  readonly toggleGroup = output<'staged' | 'unstaged'>();
  readonly toggleAll = output<GitChangeGroup>();
  readonly toggleRow = output<{ path: string; staged: boolean }>();
  readonly openRow = output<GitChangeItem>();

  protected readonly draggingPath = signal<string | null>(null);

  protected isCollapsed(group: GitChangeGroup): boolean {
    return group.id === 'staged'
      ? this.stagedCollapsed()
      : this.unstagedCollapsed();
  }

  protected onCheckboxChange(
    row: GitChangeItem,
    event: Event,
  ): void {
    const checked = (event.target as HTMLInputElement).checked;
    this.toggleRow.emit({ path: row.path, staged: checked });
  }

  protected baseName(path: string): string {
    return fileBaseName(path);
  }

  protected dirName(path: string): string {
    return fileDirName(path);
  }

  protected onRowDragStart(event: DragEvent, row: GitChangeItem): void {
    const target = event.target as HTMLElement | null;
    if (target?.closest('input, button')) {
      event.preventDefault();
      return;
    }
    setWorkspaceDragData(event.dataTransfer, {
      path: row.path,
      kind: 'file',
      cwd: this.cwd(),
    });
    this.draggingPath.set(row.path);
  }

  protected onRowDragEnd(): void {
    this.draggingPath.set(null);
  }

  protected iconFor(path: string): FileIconKind {
    return fileIconKind(path, false);
  }
}
