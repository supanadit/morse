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
