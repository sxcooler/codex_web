export const UPLOAD_FORMATS = [
  { extensions: ['.png'], mime: 'image/png', label: 'PNG', kind: 'image' },
  { extensions: ['.jpg', '.jpeg'], mime: 'image/jpeg', label: 'JPEG', kind: 'image' },
  { extensions: ['.webp'], mime: 'image/webp', label: 'WebP', kind: 'image' },
  { extensions: ['.txt'], mime: 'text/plain', label: 'TXT', kind: 'file' },
  { extensions: ['.md', '.markdown'], mime: 'text/markdown', label: 'Markdown', kind: 'file' },
  { extensions: ['.csv'], mime: 'text/csv', label: 'CSV', kind: 'file' },
  { extensions: ['.json'], mime: 'application/json', label: 'JSON', kind: 'file' },
  { extensions: ['.pdf'], mime: 'application/pdf', label: 'PDF', kind: 'file' },
  { extensions: ['.mp4'], mime: 'video/mp4', label: 'MP4', kind: 'video' },
  { extensions: ['.mov'], mime: 'video/quicktime', label: 'MOV', kind: 'video' },
  { extensions: ['.webm'], mime: 'video/webm', label: 'WebM', kind: 'video' },
] satisfies ReadonlyArray<{ extensions: readonly string[]; mime: string; label: string; kind: 'image' | 'file' | 'video' }>;

export const UPLOAD_VALIDATION_CODES = new Set([
  'UPLOAD_TYPE_UNSUPPORTED', 'UPLOAD_TYPE_MISMATCH', 'UPLOAD_IMAGE_PIXEL_LIMIT', 'UPLOAD_VIDEO_INVALID', 'UPLOAD_TOO_MANY_FILES',
]);
