import { open } from 'node:fs/promises';
import { sanitizeFileName, telegramMediaBatches } from '../utils/media.js';
import type { ZaloMediaContent } from './types.js';

function metadata(media: ZaloMediaContent): Record<string, unknown> {
  try {
    return JSON.parse(media.params ?? '{}') ?? {};
  } catch {
    return {};
  }
}

export function photoCandidates(media: ZaloMediaContent): string[] {
  const p = metadata(media);
  return [
    ...new Set(
      [p.hd, p.hdUrl, p.oriUrl, media.href, p.normalUrl, p.rawUrl, media.thumb, p.thumbUrl]
        .filter((url): url is string => typeof url === 'string' && /^https?:\/\//i.test(url.trim()))
        .map((url) => url.trim()),
    ),
  ];
}

// Zalo also delivers videos as share.file. Do not rename ordinary binary
// documents or other ISO base media formats (HEIC, QuickTime, M4A).
export async function attachmentName(media: ZaloMediaContent, file: string, video: boolean): Promise<string> {
  const p = metadata(media);
  const names = [media.title, p.fileName, media.href?.split(/[?#]/)[0].split('/').pop()].filter(
    (s): s is string => typeof s === 'string' && !!s.trim(),
  );
  const name = sanitizeFileName(names[0] || 'file');
  const named = names.find((n) => /\.mp4$/i.test(n));
  const ext = String(p.fileExt || p.extention || '')
    .replace(/^\./, '')
    .toLowerCase();
  if (!video && !named && ext !== 'mp4') {
    if (/\.[a-z0-9]+$/i.test(name) && !/\.bin$/i.test(name)) return name;
    const handle = await open(file, 'r');
    try {
      const { buffer } = await handle.read(Buffer.alloc(12), 0, 12, 0);
      if (!/^ftyp(isom|iso[2-9]|mp4[12]|avc1|M4V )$/.test(buffer.toString('latin1', 4))) return name;
    } finally {
      await handle.close();
    }
  }
  if (video && !named && /\.(mov|mkv|webm|avi)$/i.test(name)) return name;
  const stem = sanitizeFileName(named || names[0] || 'video').replace(/\.(bin|mp4)$/i, '');
  return stem.slice(0, 176) + '.mp4';
}

// Retry only explicit rejections. A timeout may mean Telegram already posted.
export function mediaRejected(error: unknown): boolean {
  const response = (error as { response?: { error_code?: number; description?: string } })?.response;
  return (
    response?.error_code === 413 ||
    (response?.error_code === 400 &&
      /photo|video|image_process|media_invalid|failed to send message #|file (is )?too (big|large)|wrong file|media_empty/i.test(
        response.description ?? '',
      ))
  );
}

type Sent = { message_id: number };
export async function deliverPhotos<T>(
  items: T[],
  ops: {
    album: (batch: T[], caption: boolean) => Promise<Sent[]>;
    single: (item: T, caption: boolean, document: boolean) => Promise<Sent>;
    save: (item: T, sent: Sent) => void;
    failed: (error: unknown) => void;
  },
): Promise<number> {
  let delivered = 0;
  for (const batch of telegramMediaBatches(items)) {
    if (batch.length > 1) {
      let messages: Sent[] | undefined;
      try {
        messages = await ops.album(batch, delivered === 0);
      } catch (err) {
        if (!mediaRejected(err)) {
          ops.failed(err);
          continue;
        }
      }
      if (messages) {
        messages.forEach((sent, i) => ops.save(batch[i], sent));
        delivered += messages.length;
        continue;
      }
    }
    for (const item of batch) {
      let sent: Sent;
      try {
        try {
          sent = await ops.single(item, delivered === 0, false);
        } catch (err) {
          if (!mediaRejected(err)) throw err;
          sent = await ops.single(item, delivered === 0, true);
        }
      } catch (err) {
        ops.failed(err);
        continue;
      }
      ops.save(item, sent);
      delivered++;
    }
  }
  return items.length - delivered;
}
