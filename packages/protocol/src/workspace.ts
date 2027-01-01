export interface DirectoryEntry {
  name: string;
  path: string;
}

export interface DirectoryListing {
  path: string;
  parent?: string;
  directories: DirectoryEntry[];
  isGitRepo: boolean;
  roots: DirectoryEntry[];
}

export interface WorkspaceDirItem {
  name: string;
  /** Project-relative POSIX path. */
  path: string;
  kind: 'dir' | 'file';
  size?: number;
}

export interface WorkspaceDirListing {
  /** Project-relative POSIX path (`''` for root). */
  path: string;
  entries: WorkspaceDirItem[];
}

export interface WorkspaceFilesListing {
  cwd: string;
  files: string[];
  /** Project-relative POSIX directory paths (without trailing `/`), sorted. */
  directories?: string[];
  truncated: boolean;
}

export interface WorkspaceFilePreview {
  path: string;
  content: string;
  size: number;
  truncated: boolean;
  binary: boolean;
  /** Detected MIME type for previewable media files (e.g. `image/png`, `image/svg+xml`). */
  mimeType?: string;
}

export interface WorkspaceSearchMatchRange {
  /** Inclusive 0-based UTF-16 offset within `lineText`. */
  start: number;
  /** Exclusive 0-based UTF-16 offset within `lineText`. */
  end: number;
}

export interface WorkspaceSearchResult {
  /** Project-relative POSIX path. */
  path: string;
  /** 1-based line number of the match. */
  line: number;
  /** 1-based column number of the first match on this line. */
  column: number;
  /** Line content (windowed around the first match for very long lines). */
  lineText: string;
  /** All match ranges within `lineText`. */
  matches: WorkspaceSearchMatchRange[];
}

export interface WorkspaceSearchRequest {
  cwd: string;
  query: string;
  matchCase?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
  /** Comma/semicolon/space-separated globs, with `!pattern` exclusions. */
  fileMask?: string;
  /** Optional project-relative directory prefix to search within. */
  directory?: string;
  /** Optional explicit project-relative file list (e.g. Open Files scope). */
  paths?: string[];
  /** Maximum matched lines returned (default 500, capped at 2000). */
  maxMatches?: number;
}

export interface WorkspaceSearchResponse {
  cwd: string;
  query: string;
  results: WorkspaceSearchResult[];
  /** Total individual match occurrences across returned lines. */
  totalMatches: number;
  /** Number of distinct files with at least one returned match. */
  matchedFiles: number;
  /** Number of candidate text files scanned. */
  scannedFiles: number;
  /** True when stopped early because `maxMatches` was reached. */
  truncated: boolean;
}

export type WorkspaceChangeScope = 'fs' | 'git-status' | 'git-history';

export interface WorkspaceChangedEvent {
  /** Canonical workspace root `cwd` (matches session `cwd`). */
  cwd: string;
  /** Affected UI domains for this coalesced batch. */
  scopes: WorkspaceChangeScope[];
  /** Relative POSIX parent directories touched (omitted when broad/unknown). */
  dirs?: string[];
  /** Relative POSIX file paths touched (capped, omitted when broad/unknown). */
  paths?: string[];
  /** Origin session that triggered the change, when known. */
  sessionId?: string;
}
