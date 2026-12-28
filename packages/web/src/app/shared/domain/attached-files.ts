import type { PromptAttachment, SessionMessage } from '@morse/protocol';

export interface ParsedFileChip {
  id: string;
  name: string;
  mimeType: string;
  textContent?: string;
}

export interface ParsedPinChip {
  id: string;
  path: string;
  kind?: 'file' | 'dir';
  range?: string;
  lang?: string;
  code?: string;
  note?: string;
}

export interface ParsedUserMessage {
  text: string;
  images: PromptAttachment[];
  files: ParsedFileChip[];
  pins: ParsedPinChip[];
}

const ATTACHED_FILE_BLOCK_RE =
  /<attached_file\s+([^>]*?)(?:\/>|>([\s\S]*?)<\/attached_file>)/gi;
const ATTACHED_PIN_OPEN_RE = /<attached_pin\b([^>]*?)(\/?)>/gi;
const ATTACHED_PIN_CLOSE_TAG = '</attached_pin>';
const WORKING_DIR_PREFIX_RE =
  /^\s*\[Working directory:[^\]]*\](?:(?:\r?\n)+|[ \t]*$)/i;
const WORKING_DIR_INLINE_PREFIX_RE = /^\s*\[Working directory:[^\]]*\]\s*/i;

function unescapeXmlAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function readAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`${name}="([^"]*)"`, 'i');
  const match = re.exec(attrs);
  return match?.[1] !== undefined ? unescapeXmlAttr(match[1]) : undefined;
}

function parsePinBody(rawBody: string): Pick<ParsedPinChip, 'lang' | 'code' | 'note'> {
  const trimmed = rawBody.replace(/^\r?\n+|\r?\n+$/g, '');
  if (!trimmed) return {};

  const lines = trimmed.replace(/\r\n?/g, '\n').split('\n');
  let lang: string | undefined;
  let code: string | undefined;
  let rest = trimmed;

  const openMatch = /^(`{3,})(.*)$/.exec(lines[0]!);
  if (openMatch) {
    const ticks = openMatch[1]!;
    const rawLang = openMatch[2]!.trim();
    let closeIdx = -1;
    for (let i = 1; i < lines.length; i += 1) {
      if (lines[i]!.trim() === ticks) {
        closeIdx = i;
        break;
      }
    }
    if (closeIdx !== -1) {
      lang = rawLang || undefined;
      code = lines.slice(1, closeIdx).join('\n');
      rest = lines.slice(closeIdx + 1).join('\n').trim();
    }
  }

  let note: string | undefined;
  if (rest.length > 0) {
    if (/^Note:\n/.test(rest)) {
      note = rest.slice('Note:\n'.length).trim() || undefined;
    } else if (/^Note:\s*/.test(rest)) {
      note = rest.replace(/^Note:\s*/, '').trim() || undefined;
    } else {
      note = rest;
    }
  }

  return {
    ...(lang ? { lang } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(note ? { note } : {}),
  };
}

/**
 * Find the matching `</attached_pin>` outside any active backtick code fence so
 * snippets that literally contain `</attached_pin>` never terminate the block early.
 */
function findPinCloseTag(source: string, startIndex: number): number {
  let pos = startIndex;
  let activeFence: string | null = null;
  while (pos < source.length) {
    const nl = source.indexOf('\n', pos);
    const lineEnd = nl === -1 ? source.length : nl;
    const line = source.slice(pos, lineEnd).replace(/\r$/, '');
    if (activeFence === null) {
      if (line.trim() === ATTACHED_PIN_CLOSE_TAG) {
        return pos + line.indexOf(ATTACHED_PIN_CLOSE_TAG);
      }
      const fenceMatch = /^(`{3,})/.exec(line.trimStart());
      if (fenceMatch) {
        activeFence = fenceMatch[1]!;
      }
    } else if (line.trim() === activeFence) {
      activeFence = null;
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  return source.indexOf(ATTACHED_PIN_CLOSE_TAG, startIndex);
}

function extractAttachedPins(
  source: string,
  messageId: string,
): { text: string; pins: ParsedPinChip[] } {
  if (!source.includes('<attached_pin')) {
    return { text: source, pins: [] };
  }
  const pins: ParsedPinChip[] = [];
  let out = '';
  let cursor = 0;
  let seq = 0;

  while (cursor < source.length) {
    ATTACHED_PIN_OPEN_RE.lastIndex = cursor;
    const match = ATTACHED_PIN_OPEN_RE.exec(source);
    if (!match) {
      out += source.slice(cursor);
      break;
    }
    const openStart = match.index;
    const openEnd = openStart + match[0].length;
    const rawAttrs = match[1] ?? '';
    const selfClosing = match[2] === '/';

    out += source.slice(cursor, openStart);

    const path = readAttr(rawAttrs, 'path')?.trim() || `pin-${++seq}`;
    const rawKind = readAttr(rawAttrs, 'kind')?.trim().toLowerCase();
    const kind: 'file' | 'dir' | undefined =
      rawKind === 'file' || rawKind === 'dir' ? rawKind : undefined;
    const range = readAttr(rawAttrs, 'range')?.trim() || undefined;

    if (selfClosing) {
      pins.push({
        id: `pin-${messageId}-${++seq}`,
        path,
        ...(kind ? { kind } : {}),
        ...(range ? { range } : {}),
      });
      cursor = openEnd;
      continue;
    }

    const closeIdx = findPinCloseTag(source, openEnd);
    if (closeIdx === -1) {
      out += source.slice(openStart);
      break;
    }
    const body = source.slice(openEnd, closeIdx);
    const parsed = parsePinBody(body);
    pins.push({
      id: `pin-${messageId}-${++seq}`,
      path,
      ...(kind ? { kind } : {}),
      ...(range ? { range } : {}),
      ...parsed,
    });
    cursor = closeIdx + ATTACHED_PIN_CLOSE_TAG.length;
  }

  return { text: out, pins };
}

const parsedUserMessageCache = new WeakMap<SessionMessage, ParsedUserMessage>();

/**
 * Splits a user message into clean prompt text, image attachments, file chips,
 * and pinned code chips — working identically for optimistic in-flight messages
 * (`message.attachments`) and reloaded engine history (`<attached_file>` and
 * `<attached_pin>` tags). Memoized per immutable `SessionMessage` object.
 */
export function parseUserMessage(message: SessionMessage): ParsedUserMessage {
  const cached = parsedUserMessageCache.get(message);
  if (cached) {
    return cached;
  }
  const images: PromptAttachment[] = [];
  const files: ParsedFileChip[] = [];
  const seenNames = new Set<string>();

  for (const att of message.attachments ?? []) {
    if (att.dataUrl && att.mimeType.startsWith('image/')) {
      images.push(att);
      continue;
    }
    if (!seenNames.has(att.name)) {
      seenNames.add(att.name);
      files.push({
        id: att.id,
        name: att.name,
        mimeType: att.mimeType,
        textContent: att.textContent,
      });
    }
  }

  let seq = 0;
  const withoutFiles = (message.text ?? '').replace(
    ATTACHED_FILE_BLOCK_RE,
    (_full, rawAttrs: string, body?: string) => {
      const name = readAttr(rawAttrs, 'name') || `attachment-${++seq}`;
      const mimeType = readAttr(rawAttrs, 'mime') || 'text/plain';
      const content = typeof body === 'string' ? body.trim() : undefined;
      if (!seenNames.has(name)) {
        seenNames.add(name);
        files.push({
          id: `parsed-${message.id}-${++seq}`,
          name,
          mimeType,
          textContent: content || undefined,
        });
      }
      return '';
    },
  );

  const { text: withoutPins, pins } = extractAttachedPins(
    withoutFiles,
    message.id,
  );
  const cleaned = withoutPins
    .replace(WORKING_DIR_PREFIX_RE, '')
    .replace(/^\s+|\s+$/g, '');

  const parsed: ParsedUserMessage = { text: cleaned, images, files, pins };
  parsedUserMessageCache.set(message, parsed);
  return parsed;
}

const TURN_ATTACHED_TAG_RE =
  /<attached_[a-z_]+\b([^>]*?)(?:\/>|>([\s\S]*?)<\/attached_[a-z_]+>)/gi;
const TURN_TRUNCATED_ATTACHED_TAG_RE = /<attached_[a-z_]+\b[^>]*$/i;
const TURN_DISPLAY_BADGE_RE = /`📎\s+([^`]+)`/g;
const TURN_LEADING_BADGES_RE = /^(?:`📎\s+[^`]+`\s*)+/;

function shortAttachmentLabel(name: string): string {
  const normalized = name.replace(/\\/g, '/').trim();
  const isDir = normalized.endsWith('/');
  const trimmed = isDir ? normalized.replace(/\/+$/, '') : normalized;
  const slash = trimmed.lastIndexOf('/');
  const base = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  return isDir && base ? `${base}/` : base;
}

function readAttachedTagLabel(rawAttrs: string): string | undefined {
  const name = readAttr(rawAttrs, 'name')?.trim();
  if (name) return name;
  const path = readAttr(rawAttrs, 'path')?.trim();
  if (!path) return undefined;
  const kind = readAttr(rawAttrs, 'kind')?.trim().toLowerCase();
  const range = readAttr(rawAttrs, 'range')?.trim();
  if (range) return `${path} (${range})`;
  return kind === 'dir' ? `${path.replace(/\/+$/, '')}/` : path;
}

/**
 * Produces a clean, human-readable single-line preview for the turn minimap
 * and session titles, stripping `<attached_*>` XML tags and leading `📎`
 * display badges while providing a concise fallback for attachment-only turns.
 */
export function formatTurnPreview(
  rawText: string,
  attachments?: readonly PromptAttachment[],
): string {
  const fileNames: string[] = [];
  const seenFiles = new Set<string>();
  let imageCount = 0;

  for (const att of attachments ?? []) {
    if (att.mimeType.startsWith('image/')) {
      imageCount += 1;
    } else if (att.name && !seenFiles.has(att.name)) {
      seenFiles.add(att.name);
      fileNames.push(att.name);
    }
  }

  let cleaned = (rawText ?? '').replace(
    TURN_ATTACHED_TAG_RE,
    (_full, rawAttrs: string) => {
      const name = readAttachedTagLabel(rawAttrs);
      if (name && !seenFiles.has(name)) {
        seenFiles.add(name);
        fileNames.push(name);
      }
      return ' ';
    },
  );

  cleaned = cleaned.replace(TURN_TRUNCATED_ATTACHED_TAG_RE, ' ');

  const trimmedStart = cleaned.trimStart();
  const leadingBadges = TURN_LEADING_BADGES_RE.exec(trimmedStart);
  if (leadingBadges) {
    for (const match of leadingBadges[0].matchAll(TURN_DISPLAY_BADGE_RE)) {
      const name = match[1]?.trim();
      if (name && !seenFiles.has(name)) {
        seenFiles.add(name);
        fileNames.push(name);
      }
    }
    cleaned = trimmedStart.slice(leadingBadges[0].length);
  }

  cleaned = cleaned
    .replace(WORKING_DIR_INLINE_PREFIX_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned) {
    return cleaned.slice(0, 160);
  }

  const parts: string[] = [];
  if (imageCount > 0) {
    parts.push(imageCount === 1 ? '1 image' : `${imageCount} images`);
  }
  if (fileNames.length === 1 && imageCount === 0) {
    parts.push(shortAttachmentLabel(fileNames[0]!));
  } else if (fileNames.length > 1 && imageCount === 0) {
    parts.push(
      `${shortAttachmentLabel(fileNames[0]!)} +${fileNames.length - 1}`,
    );
  } else if (fileNames.length > 0) {
    parts.push(
      fileNames.length === 1 ? '1 file' : `${fileNames.length} files`,
    );
  }

  return parts.join(', ').slice(0, 160);
}
