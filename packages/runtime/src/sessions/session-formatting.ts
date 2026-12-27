import type { EnginePromptMedia } from '@morse/core';
import type { PromptAttachment } from '@morse/protocol';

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
      const nameMatch = /name="([^"]*)"/i.exec(rawAttrs);
      const pathMatch = /path="([^"]*)"/i.exec(rawAttrs);
      const rangeMatch = /range="([^"]*)"/i.exec(rawAttrs);
      const path = pathMatch?.[1]?.trim();
      const range = rangeMatch?.[1]?.trim();
      const name =
        nameMatch?.[1]?.trim() ||
        (path ? (range ? `${path} (${range})` : path) : undefined);
      if (name && !seenFiles.has(name)) {
        seenFiles.add(name);
        fileNames.push(name);
      }
      return ' ';
    },
  );

  cleaned = cleaned.replace(TURN_TRUNCATED_ATTACHED_TAG_RE, ' ');

  const leadingBadges = TURN_LEADING_BADGES_RE.exec(cleaned.trimStart());
  if (leadingBadges) {
    for (const match of leadingBadges[0].matchAll(TURN_DISPLAY_BADGE_RE)) {
      const name = match[1]?.trim();
      if (name && !seenFiles.has(name)) {
        seenFiles.add(name);
        fileNames.push(name);
      }
    }
    cleaned = cleaned.trimStart().slice(leadingBadges[0].length);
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

export function formatDisplayPrompt(
  rawText: string,
  attachments: readonly PromptAttachment[],
): string {
  const nonPreviewable = attachments.filter(
    (a) => !(a.mimeType.startsWith('image/') && a.dataUrl),
  );
  if (nonPreviewable.length === 0) return rawText;
  const badges = nonPreviewable.map((a) => `\`📎 ${a.name}\``).join(' ');
  return rawText ? `${badges}\n\n${rawText}` : badges;
}

export function extractEnginePromptMedia(
  attachments: readonly PromptAttachment[],
): EnginePromptMedia[] {
  const media: EnginePromptMedia[] = [];
  for (const att of attachments) {
    if (!att.dataUrl) continue;
    const kind = att.mimeType.startsWith('image/')
      ? 'image'
      : att.mimeType.startsWith('audio/')
        ? 'audio'
        : att.mimeType.startsWith('video/')
          ? 'video'
          : undefined;
    if (!kind) continue;
    const match = /^data:([^;,]+);base64,(.+)$/s.exec(att.dataUrl);
    if (match) {
      media.push({
        kind,
        mimeType: match[1] || att.mimeType,
        data: match[2]!,
        name: att.name,
      });
    }
  }
  return media;
}

export function formatEnginePrompt(
  rawText: string,
  attachments: readonly PromptAttachment[],
): string {
  if (attachments.length === 0) return rawText;
  const sections: string[] = [];
  for (const att of attachments) {
    if (
      (att.mimeType.startsWith('image/') ||
        att.mimeType.startsWith('audio/') ||
        att.mimeType.startsWith('video/')) &&
      att.dataUrl
    ) {
      continue;
    }
    if (att.textContent) {
      sections.push(
        `<attached_file name="${att.name}" mime="${att.mimeType}">\n${att.textContent}\n</attached_file>`,
      );
    } else {
      sections.push(
        `<attached_file name="${att.name}" mime="${att.mimeType}" size="${att.size}" />`,
      );
    }
  }
  if (rawText) {
    sections.push(rawText);
  }
  return sections.join('\n\n');
}

export function normalizeDisplayCwd(cwd: string | undefined): string {
  if (!cwd) return '';
  let value = cwd.trim();
  if (!value) return '';
  value = value.replace(/^\/+([a-zA-Z]:(?:[\\/]|$))/, '$1');
  if (/^[a-zA-Z]:(?:[\\/]|$)/.test(value)) {
    const drive = value[0]!.toUpperCase();
    const rest = value.slice(2).replace(/\//g, '\\').replace(/\\+$/, '');
    return rest ? `${drive}:${rest}` : `${drive}:\\`;
  }
  return value.length > 1 ? value.replace(/\/+$/, '') : value;
}

export function canonicalCwdKey(cwd: string | undefined): string {
  if (!cwd) return '';
  let value = cwd.trim();
  if (!value) return '';
  value = value.replace(/^\/+([a-zA-Z]:(?:[\\/]|$))/, '$1');
  value = value.replace(/\\/g, '/');
  if (value.length > 1) {
    value = value.replace(/\/+$/, '');
  }
  return /^[a-zA-Z]:/.test(value) ? value.toLowerCase() : value;
}

export function stripSegmentIdPrefix(messageId: string): string {
  return messageId.replace(/^seg\d+:/, '');
}
