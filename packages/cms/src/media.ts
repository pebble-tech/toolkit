import type { CollectionConfig } from 'payload';

import { anyone, isStaff } from './access.js';

export const MEDIA_SLUG = 'media';

/** Raster images only: an SVG can carry script, and media is served as-is from the media domain. */
export const MEDIA_MIME_TYPES = ['image/avif', 'image/gif', 'image/jpeg', 'image/png', 'image/webp'];

/** The only video types a site can opt into. No QuickTime, AVI or other container: MP4 and WebM play in every browser. */
export const MEDIA_VIDEO_MIME_TYPES = ['video/mp4', 'video/webm'];

/** Public images (and, when the site opts in, MP4 and WebM video) with required alt text; staff upload, edit and delete them. */
export function createMediaCollection(options: { video?: boolean } = {}): CollectionConfig {
  return {
    slug: MEDIA_SLUG,
    access: { read: anyone, create: isStaff, update: isStaff, delete: isStaff },
    upload: { mimeTypes: options.video ? [...MEDIA_MIME_TYPES, ...MEDIA_VIDEO_MIME_TYPES] : MEDIA_MIME_TYPES },
    fields: [{ name: 'alt', type: 'text', required: true }],
  };
}
