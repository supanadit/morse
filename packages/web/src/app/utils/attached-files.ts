import type { PromptAttachment, SessionMessage } from '@morse/protocol';

export interface ParsedFileChip {
  id: string;
  name: string;
  mimeType: string;
  textContent?: string;
}

export interface ParsedUserMessage {
  text: string;
  images: PromptAttachment[];
  files: ParsedFileChip[];
}

const ATTACHED_FILE_BLOCK_RE =
  /<attached_file\s+([^>]*?)(?:\/>|>([\s\S]*?)<\/attached_file>)/gi;

function readAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`${name}="([^"]*)"`, 'i');
  const match = re.exec(attrs);
  return match?.[1];
}

/**
 * Splits a user message into clean prompt text, image attachments, and
 * file/selection chips — working identically for optimistic in-flight messages
 * (`message.attachments`) and reloaded engine history (`<attached_file>` tags).
 */
export function parseUserMessage(message: SessionMessage): ParsedUserMessage {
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
  const cleaned = (message.text ?? '')
    .replace(ATTACHED_FILE_BLOCK_RE, (_full, rawAttrs: string, body?: string) => {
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
    })
    .replace(/^\s+|\s+$/g, '');

  return { text: cleaned, images, files };
}

const TURN_ATTACHED_TAG_RE =
  /<attached_[a-z_]+\b([^>]*?)(?:\/>|>([\s\S]*?)<\/attached_[a-z_]+>)/gi;
const TURN_TRUNCATED_ATTACHED_TAG_RE = /<attached_[a-z_]+\b[^>]*$/i;
const TURN_DISPLAY_BADGE_RE = /`📎\s+([^`]+)`/g;
const TURN_LEADING_BADGES_RE = /^(?:`📎\s+[^`]+`\s*)+/;

function shortAttachmentLabel(name: string): string {
  const normalized = name.replace(/\\/g, '/').trim();
  const slash = normalized.lastIndexOf('/');
  return slash >= 0 ? normalized.slice(slash + 1) : normalized;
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
      const name = readAttr(rawAttrs, 'name')?.trim();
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

  cleaned = cleaned.replace(/\s+/g, ' ').trim();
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
