export interface DropdownOption {
  id: string;
  label: string;
  group?: string;
  description?: string;
  badge?: string;
  tags?: string[];
  meta?: string;
  disabled?: boolean;
}

export interface DropdownGroup {
  label: string | null;
  items: DropdownOption[];
}
