export interface ActivityRailItem {
  readonly id: string;
  readonly label: string;
  readonly tooltip?: string;
  readonly icon: 'sessions' | 'prompts' | 'extensions' | 'settings';
  readonly badge?: number;
  readonly position?: 'top' | 'bottom';
}
