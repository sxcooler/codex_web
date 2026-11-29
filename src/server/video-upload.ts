import { hasBmffVideo, looksLikeBmff } from './video-bmff.ts';
import { hasWebmVideo, readEbmlDocType } from './video-webm.ts';

export function inspectVideoContainer(data: Buffer): { family: 'iso-bmff' | 'webm' | 'other' | null; valid: boolean } {
  if (data.length >= 4 && data.readUInt32BE() === 0x1a45dfa3) {
    let family: 'webm' | 'other' | null = null;
    try {
      const docType = readEbmlDocType(data);
      family = docType === 'webm' ? 'webm' : docType ? 'other' : null;
      return { family, valid: family === 'webm' && hasWebmVideo(data) };
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      return { family, valid: false };
    }
  }
  if (!looksLikeBmff(data)) return { family: null, valid: false };
  try {
    return { family: 'iso-bmff', valid: hasBmffVideo(data) };
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { family: 'iso-bmff', valid: false };
  }
}
