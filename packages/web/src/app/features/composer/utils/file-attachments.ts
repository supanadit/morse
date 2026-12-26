import type { EditorSelectionPayload, PromptAttachment } from '@morse/protocol';
import { pinRangeLabel } from '@features/workspace/utils/pin';

export const MAX_TEXT_FILE_BYTES = 256 * 1024;
export const MAX_IMAGE_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_MEDIA_FILE_BYTES = 25 * 1024 * 1024;

const IMAGE_EXTENSION_MIME_TYPES: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jpe: 'image/jpeg',
  jfif: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  heic: 'image/heic',
  heif: 'image/heif',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  ico: 'image/x-icon',
};

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function resolveAttachmentMimeType(file: File): string {
  const raw = file.type.trim().toLowerCase();
  if (raw === 'image/jpg' || raw === 'image/pjpeg') {
    return 'image/jpeg';
  }
  if (raw && raw !== 'application/octet-stream') {
    return raw;
  }
  const match = /\.([a-z0-9]+)$/i.exec(file.name);
  const ext = match?.[1]?.toLowerCase();
  if (ext && ext in IMAGE_EXTENSION_MIME_TYPES) {
    return IMAGE_EXTENSION_MIME_TYPES[ext]!;
  }
  return raw || 'application/octet-stream';
}

export function normalizeDataUrlMimeType(
  dataUrl: string,
  mimeType: string,
): string {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) return dataUrl;
  const header = dataUrl.slice(0, commaIdx);
  if (!header.startsWith('data:') || !header.endsWith(';base64')) {
    return dataUrl;
  }
  const currentMime = header.slice(5, -7);
  if (currentMime === mimeType) return dataUrl;
  return `data:${mimeType};base64${dataUrl.slice(commaIdx)}`;
}

export function isLikelyTextFile(file: File): boolean {
  if (file.type.startsWith('text/')) return true;
  if (
    file.type === 'application/json' ||
    file.type === 'application/xml' ||
    file.type === 'application/javascript'
  ) {
    return true;
  }
  return /\.(ts|tsx|js|jsx|mjs|cjs|json|md|txt|yaml|yml|toml|ini|env|sh|bash|py|go|rs|java|kt|dart|css|scss|html|xml|sql|csv|log|dockerfile)$/i.test(
    file.name,
  );
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export async function readDataUrlWithFallback(
  file: File,
  mimeType: string,
): Promise<string> {
  try {
    return await readAsDataUrl(file);
  } catch {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const chunkSize = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return `data:${mimeType};base64,${btoa(binary)}`;
  }
}

export function readAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

export function formatReadFailureNotice(name: string, error: unknown): string {
  const errName = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : String(error);
  if (
    errName === 'NotReadableError' ||
    /NotReadableError|could not be read|ERR_UPLOAD_FILE_CHANGED/i.test(message)
  ) {
    return `Could not read ${name}. On Android, this often happens with cloud-synced/recent screenshots. Try picking it from "Device storage" or "Downloads" instead.`;
  }
  return `Failed to read ${name}: ${message}`;
}

export function selectionToAttachment(
  selection: EditorSelectionPayload,
): PromptAttachment {
  const span = pinRangeLabel(selection);
  const name = `${selection.relativePath}:${span}`;
  return {
    id: `sel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name,
    mimeType: 'text/plain',
    size: 0,
  };
}

export async function readPromptAttachments(
  files: readonly File[],
): Promise<{ added: PromptAttachment[]; notices: string[] }> {
  const results = await Promise.all(
    files.map(
      async (file): Promise<{ att?: PromptAttachment; notice?: string }> => {
        const mimeType = resolveAttachmentMimeType(file);
        const att: PromptAttachment = {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          name: file.name || 'attachment',
          mimeType,
          size: file.size,
        };
        try {
          if (mimeType.startsWith('image/')) {
            if (file.size <= MAX_IMAGE_FILE_BYTES) {
              const rawDataUrl = await readDataUrlWithFallback(file, mimeType);
              att.dataUrl = normalizeDataUrlMimeType(rawDataUrl, mimeType);
            } else {
              return {
                notice: `${att.name} (${formatFileSize(file.size)}) exceeds the ${formatFileSize(MAX_IMAGE_FILE_BYTES)} image limit and was not attached.`,
              };
            }
          } else if (
            mimeType.startsWith('audio/') ||
            mimeType.startsWith('video/')
          ) {
            if (file.size <= MAX_MEDIA_FILE_BYTES) {
              const rawDataUrl = await readDataUrlWithFallback(file, mimeType);
              att.dataUrl = normalizeDataUrlMimeType(rawDataUrl, mimeType);
            } else {
              return {
                notice: `${att.name} (${formatFileSize(file.size)}) exceeds the ${formatFileSize(MAX_MEDIA_FILE_BYTES)} media limit and was not attached.`,
              };
            }
          } else if (
            isLikelyTextFile(file) &&
            file.size <= MAX_TEXT_FILE_BYTES
          ) {
            att.textContent = await readAsText(file);
          }
        } catch (error) {
          return {
            notice: formatReadFailureNotice(att.name, error),
          };
        }
        return { att };
      },
    ),
  );

  return {
    added: results
      .map((r) => r.att)
      .filter((att): att is PromptAttachment => Boolean(att)),
    notices: results
      .map((r) => r.notice)
      .filter((n): n is string => Boolean(n)),
  };
}
