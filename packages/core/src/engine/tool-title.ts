const TOOL_TITLE_ALIASES: Readonly<Record<string, string>> = {
  bash: 'Run',
  execute: 'Run',
  shell: 'Run',
  run_command: 'Run',
  read: 'Read',
  edit: 'Edit',
  write: 'Write',
  grep: 'Search',
  glob: 'Find',
};

/**
 * Normalizes an engine tool name or ACP tool kind into a concise trace-step
 * title. Single source of truth for both the native transcript readers and the
 * live ACP event projection.
 */
export function formatToolTitle(name: string): string {
  return (
    TOOL_TITLE_ALIASES[name.toLowerCase()] ??
    name.charAt(0).toUpperCase() + name.slice(1)
  );
}
