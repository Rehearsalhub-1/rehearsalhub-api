export type NormalizedMediaType = 'video' | 'audio' | 'image' | 'document';

export function extractYouTubeId(url?: string | null): string | null {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  const match = trimmed.match(
    /(?:youtu\.be\/|youtube(?:-nocookie)?\.com\/(?:embed\/|v\/|shorts\/|live\/|watch\?v=|watch\?.+&v=))([\w-]{11})/i
  );
  return match ? match[1] : null;
}

export function deriveYouTubeThumbnail(url?: string | null): string | null {
  const id = extractYouTubeId(url);
  return id ? `https://img.youtube.com/vi/${id}/hqdefault.jpg` : null;
}

function stripQueryAndHash(url: string): string {
  return url.split(/[?#]/)[0].trim().toLowerCase();
}

export function inferEffectiveMediaType(row: {
  type?: string | null;
  folder?: string | null;
  url?: string | null;
  videoUrl?: string | null;
  mimeType?: string | null;
  format?: string | null;
  title?: string | null;
  name?: string | null;
}): NormalizedMediaType {
  const rawUrl = String(row.url || row.videoUrl || '').trim();
  const cleanUrlPath = stripQueryAndHash(rawUrl);
  const rawMime = String(row.mimeType || row.format || '').trim().toLowerCase();
  const rawType = String(row.type || '').trim().toLowerCase();
  const rawFolder = String(row.folder || '').trim().toLowerCase();
  const rawTitle = String(row.title || row.name || '').trim().toLowerCase();

  // 1. Hosted video platforms (YouTube / Vimeo)
  if (extractYouTubeId(rawUrl) || /(?:^|\/\/|\.)vimeo\.com\//i.test(rawUrl)) {
    return 'video';
  }

  // 2. Explicit audio formats & MIME types (never leak audio files into Videos)
  if (
    rawMime.startsWith('audio/') ||
    /^(mp3|wav|m4a|aac|ogg|opus|flac)$/i.test(rawMime) ||
    /\.(mp3|wav|m4a|aac|ogg|opus|flac)$/i.test(cleanUrlPath) ||
    /\.(mp3|wav|m4a|aac|ogg|opus|flac)$/i.test(rawTitle)
  ) {
    return 'audio';
  }

  // 3. Explicit image formats & MIME types
  if (
    rawMime.startsWith('image/') ||
    /^(jpg|jpeg|png|webp|gif|heic|heif|svg|avif)$/i.test(rawMime) ||
    /\.(jpg|jpeg|png|webp|gif|heic|heif|svg|avif)$/i.test(cleanUrlPath)
  ) {
    return 'image';
  }

  // 4. Explicit document / score formats & MIME types
  if (
    rawMime.includes('pdf') ||
    rawMime.includes('msword') ||
    rawMime.includes('officedocument') ||
    /^(pdf|doc|docx|ppt|pptx|xls|xlsx|txt)$/i.test(rawMime) ||
    /\.(pdf|doc|docx|ppt|pptx|xls|xlsx)$/i.test(cleanUrlPath)
  ) {
    return 'document';
  }

  // 5. Video formats, MIME types, or explicit video folder/type
  if (
    rawMime.startsWith('video/') ||
    /^(mp4|mov|m4v|mkv|avi|webm|m3u8)$/i.test(rawMime) ||
    /\.(mp4|mov|m4v|mkv|avi|m3u8)$/i.test(cleanUrlPath) ||
    rawType === 'video' ||
    rawFolder === 'video' ||
    rawFolder === 'videos'
  ) {
    return 'video';
  }

  if (rawType === 'image') return 'image';
  if (rawType === 'document') return 'document';
  return 'audio';
}

export function cleanMediaDisplayTitle(
  rawTitle?: string | null,
  createdAt?: Date | string | null,
  fallbackPrefix = 'Rehearsal Video'
): string {
  let title = String(rawTitle || '').trim();

  // Strip common file extensions at the end (.mp4, .mov, .mp3, .pdf, etc.)
  title = title.replace(/\.(mp4|mov|m4v|webm|mkv|mp3|wav|m4a|pdf|jpg|jpeg|png|webp)$/i, '').trim();

  // Replace random storage hash titles (e.g. "hes0zigzjvyoixt6hkam" or "cld_16b3fe9f8a7f45617b63")
  // without wiping underscore-separated human titles like "ENTHRONED_TO_REIGN_audio"
  const isStorageHash =
    !title ||
    (/^[a-z0-9]{15,40}$/i.test(title) && /\d/.test(title)) ||
    /^cld_[a-f0-9]{12,40}$/i.test(title);

  if (isStorageHash) {
    const d = createdAt ? new Date(createdAt) : null;
    const dateStr =
      d && !Number.isNaN(d.getTime())
        ? d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
        : '';
    return `${fallbackPrefix} ${dateStr}`.trim();
  }

  // Strip trailing "_audio" artifact from legacy mp4 filenames and normalize underscores
  title = title
    .replace(/_audio$/i, '')
    .replace(/_/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  return title || fallbackPrefix;
}
