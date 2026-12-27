import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';

export interface ActivityRailItem {
  readonly id: string;
  readonly label: string;
  readonly tooltip?: string;
  readonly icon: 'sessions' | 'prompts' | 'extensions' | 'settings';
  readonly badge?: number;
  readonly position?: 'top' | 'bottom';
}

/**
 * VS Code-style left Activity Bar rail. Driven purely by `items` so new
 * workbench features (prompts, skills, MCP, workflows, settings, etc.) can
 * plug in without modifying the rail shell.
 */
@Component({
  selector: 'app-activity-rail',
  templateUrl: './activity-rail.html',
  styleUrl: './activity-rail.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ActivityRail {
  readonly items = input.required<readonly ActivityRailItem[]>();
  readonly activeId = input<string | null>(null);
  readonly sidebarOpen = input<boolean>(false);

  readonly selectItem = output<string>();

  protected readonly topItems = computed(() =>
    this.items().filter((item) => item.position !== 'bottom'),
  );
  protected readonly bottomItems = computed(() =>
    this.items().filter((item) => item.position === 'bottom'),
  );
}
