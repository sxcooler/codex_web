type Box = { type: string; start: number; data: number; end: number };
type Track = { id: number; video: boolean; descriptions: number; hasSamples: boolean };
type FragmentDefaults = { description: number; size: number };

const maxBoxes = 100_000;
const maxTableEntries = 1_000_000;
const topLevelTypes = new Set(['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot', 'uuid', 'styp', 'sidx', 'moof']);

export function looksLikeBmff(data: Buffer): boolean {
  return data.length >= 8 && topLevelTypes.has(data.toString('latin1', 4, 8));
}

function requireBox(condition: unknown): asserts condition {
  if (!condition) throw new RangeError('Invalid MP4 or QuickTime metadata');
}

export function hasBmffVideo(data: Buffer): boolean {
  let boxBudget = maxBoxes;
  let tableBudget = maxTableEntries;

  function u64(offset: number) {
    const value = data.readBigUInt64BE(offset);
    requireBox(value <= BigInt(Number.MAX_SAFE_INTEGER));
    return Number(value);
  }

  function boxes(start: number, end: number) {
    const all: Box[] = [];
    while (start < end) {
      requireBox(--boxBudget >= 0 && end - start >= 8);
      const type = data.toString('latin1', start + 4, start + 8);
      let size = data.readUInt32BE(start);
      let header = 8;
      if (size === 1) {
        requireBox(end - start >= 16);
        size = u64(start + 8);
        header += 8;
      } else if (size === 0) {
        requireBox(end === data.length);
        size = end - start;
      }
      if (type === 'uuid') header += 16;
      requireBox(size >= header && size <= end - start);
      all.push({ type, start, data: start + header, end: start + size });
      start += size;
    }
    return all;
  }

  function one(all: Box[], type: string, required = true) {
    const matches = all.filter(box => box.type === type);
    requireBox(matches.length <= 1 && (!required || matches.length === 1));
    return matches[0];
  }

  const root = boxes(0, data.length);
  const brands = one(root, 'ftyp', false);
  if (brands) requireBox(brands.end - brands.data >= 8 && (brands.end - brands.data) % 4 === 0);
  const movie = one(root, 'moov');
  const ranges = root.filter(box => box.type === 'mdat' && box.data < box.end);
  if (!ranges.length) return false;

  function inMediaData(start: number, size: number) {
    requireBox(Number.isSafeInteger(start) && start >= 0 && start <= data.length);
    if (!size) return;
    let left = 0;
    let right = ranges.length;
    while (left < right) {
      const middle = Math.floor((left + right) / 2);
      if (ranges[middle].data <= start) left = middle + 1;
      else right = middle;
    }
    const range = ranges[left - 1];
    requireBox(range && size <= range.end - start);
  }

  function fullBox(box: Box, minimum: number, versions = [0]) {
    requireBox(box.end - box.data >= minimum && versions.includes(data[box.data]));
    return data.readUInt32BE(box.data) & 0xffffff;
  }

  function table(box: Box, width: number) {
    fullBox(box, 8);
    const count = data.readUInt32BE(box.data + 4);
    requireBox(box.end - box.data === 8 + count * width && (tableBudget -= count) >= 0);
    return { count, start: box.data + 8 };
  }

  function sampleSizes(sizes: Box) {
    fullBox(sizes, 12);
    const count = data.readUInt32BE(sizes.data + 8);
    const start = sizes.data + 12;
    if (sizes.type === 'stsz') {
      const fixedSize = data.readUInt32BE(sizes.data + 4);
      requireBox(sizes.end - start === (fixedSize ? 0 : count * 4));
      return { count, fixedSize, size: (index: number) => data.readUInt32BE(start + index * 4) };
    }
    const bits = data[sizes.data + 7];
    requireBox([4, 8, 16].includes(bits) && sizes.end - start === Math.ceil(count * bits / 8));
    return {
      count,
      fixedSize: 0,
      size: (index: number) => {
        if (bits === 4) return (data[start + (index >> 1)] >> (index % 2 === 0 ? 4 : 0)) & 0x0f;
        if (bits === 8) return data[start + index];
        return data.readUInt16BE(start + index * 2);
      },
    };
  }

  function track(box: Box): Track {
    const children = boxes(box.data, box.end);
    const tkhd = one(children, 'tkhd');
    fullBox(tkhd, 24, [0, 1]);
    const version = data[tkhd.data];
    requireBox(version === 0 || tkhd.end - tkhd.data >= 36);
    const id = data.readUInt32BE(tkhd.data + (version === 0 ? 12 : 20));
    requireBox(id > 0);
    const mdia = one(children, 'mdia');
    const media = boxes(mdia.data, mdia.end);
    const hdlr = one(media, 'hdlr');
    fullBox(hdlr, 24);
    const video = data.toString('latin1', hdlr.data + 8, hdlr.data + 12) === 'vide';
    const minf = one(media, 'minf');
    const information = boxes(minf.data, minf.end);
    const dinf = one(information, 'dinf');
    const dref = one(boxes(dinf.data, dinf.end), 'dref');
    fullBox(dref, 8);
    const references = boxes(dref.data + 8, dref.end);
    requireBox(references.length === data.readUInt32BE(dref.data + 4));
    // A self-contained URL can encode its empty location as a single NUL.
    for (const entry of references) {
      const emptyLocation = entry.end === entry.data + 4 || (entry.type === 'url ' && entry.end === entry.data + 5 && data[entry.end - 1] === 0);
      requireBox((entry.type === 'url ' || entry.type === 'alis') && fullBox(entry, 4) === 1 && emptyLocation);
    }

    const stbl = one(information, 'stbl');
    const sampleTable = boxes(stbl.data, stbl.end);
    const stsd = one(sampleTable, 'stsd');
    fullBox(stsd, 8);
    const descriptions = boxes(stsd.data + 8, stsd.end);
    requireBox(descriptions.length === data.readUInt32BE(stsd.data + 4));
    for (const entry of descriptions) {
      requireBox(entry.end - entry.data >= (video ? 78 : 8));
      const reference = data.readUInt16BE(entry.data + 6);
      requireBox(reference > 0 && reference <= references.length);
      if (video) requireBox(data.readUInt16BE(entry.data + 24) > 0 && data.readUInt16BE(entry.data + 26) > 0);
    }

    const standardSizes = one(sampleTable, 'stsz', false);
    const compactSizes = one(sampleTable, 'stz2', false);
    requireBox(Boolean(standardSizes) !== Boolean(compactSizes));
    const sizes = sampleSizes(standardSizes ?? compactSizes);
    if (!sizes.fixedSize) requireBox((tableBudget -= sizes.count) >= 0);
    const timing = table(one(sampleTable, 'stts'), 8);
    let timedSamples = 0;
    for (let i = 0; i < timing.count; i++) {
      timedSamples += data.readUInt32BE(timing.start + i * 8);
      requireBox(timedSamples <= sizes.count);
    }
    requireBox(timedSamples === sizes.count);

    const offset32 = one(sampleTable, 'stco', false);
    const offset64 = one(sampleTable, 'co64', false);
    requireBox(Boolean(offset32) !== Boolean(offset64));
    const width = offset32 ? 4 : 8;
    const offsets = table(offset32 ?? offset64, width);
    const mapping = table(one(sampleTable, 'stsc'), 12);
    requireBox(mapping.count <= offsets.count && offsets.count <= sizes.count);
    let nextChunk = 1;
    let sampleIndex = 0;
    let hasSamples = false;
    for (let i = 0; i < mapping.count; i++) {
      const row = mapping.start + i * 12;
      const firstChunk = data.readUInt32BE(row);
      const samplesPerChunk = data.readUInt32BE(row + 4);
      const description = data.readUInt32BE(row + 8);
      requireBox(firstChunk === nextChunk && samplesPerChunk > 0 && description > 0 && description <= descriptions.length);
      nextChunk = i + 1 < mapping.count ? data.readUInt32BE(row + 12) : offsets.count + 1;
      requireBox(firstChunk < nextChunk && nextChunk <= offsets.count + 1);

      for (let chunk = firstChunk; chunk < nextChunk; chunk++) {
        const offset = offsets.start + (chunk - 1) * width;
        const start = offset32 ? data.readUInt32BE(offset) : u64(offset);
        const nextSample = sampleIndex + samplesPerChunk;
        requireBox(nextSample <= sizes.count);
        let size = samplesPerChunk * sizes.fixedSize;
        if (!sizes.fixedSize) {
          for (let sample = sampleIndex; sample < nextSample; sample++) {
            size += sizes.size(sample);
            requireBox(size <= data.length);
          }
        }
        sampleIndex = nextSample;
        inMediaData(start, size);
        if (size > 0) hasSamples = true;
      }
    }
    requireBox(sampleIndex === sizes.count);
    return { id, video, descriptions: descriptions.length, hasSamples };
  }

  const movieBoxes = boxes(movie.data, movie.end);
  requireBox(!movieBoxes.some(box => box.type === 'rmra' || box.type === 'cmov'));
  fullBox(one(movieBoxes, 'mvhd'), 20, [0, 1]);
  const tracks = new Map<number, Track>();
  let hasVideo = false;
  for (const trak of movieBoxes.filter(box => box.type === 'trak')) {
    const info = track(trak);
    requireBox(!tracks.has(info.id));
    tracks.set(info.id, info);
    if (info.video && info.hasSamples) hasVideo = true;
  }

  const extensions = one(movieBoxes, 'mvex', false);
  const defaults = new Map<number, FragmentDefaults>();
  if (extensions) {
    for (const trex of boxes(extensions.data, extensions.end).filter(box => box.type === 'trex')) {
      fullBox(trex, 24);
      const id = data.readUInt32BE(trex.data + 4);
      requireBox(tracks.has(id) && !defaults.has(id));
      defaults.set(id, { description: data.readUInt32BE(trex.data + 8), size: data.readUInt32BE(trex.data + 16) });
    }
  }

  for (const fragment of root.filter(box => box.type === 'moof')) {
    const children = boxes(fragment.data, fragment.end);
    fullBox(one(children, 'mfhd'), 8);
    let nextData = fragment.start;
    for (const traf of children.filter(box => box.type === 'traf')) {
      const fragmentBoxes = boxes(traf.data, traf.end);
      const tfhd = one(fragmentBoxes, 'tfhd');
      const flags = fullBox(tfhd, 8);
      requireBox((flags & ~0x03003b) === 0);
      const id = data.readUInt32BE(tfhd.data + 4);
      const track = tracks.get(id);
      const defaultSample = defaults.get(id);
      requireBox(track && defaultSample);
      let nextField = tfhd.data + 8;
      let base = (flags & 0x020000) ? fragment.start : nextData;
      if (flags & 1) {
        requireBox(tfhd.end - nextField >= 8);
        base = u64(nextField);
        nextField += 8;
      }
      function optionalField(flag: number, fallback: number) {
        if (!(flags & flag)) return fallback;
        requireBox(tfhd.end - nextField >= 4);
        const value = data.readUInt32BE(nextField);
        nextField += 4;
        return value;
      }
      const description = optionalField(2, defaultSample.description);
      optionalField(8, 0); // sample duration
      const defaultSize = optionalField(0x10, defaultSample.size);
      optionalField(0x20, 0); // sample flags
      requireBox(nextField === tfhd.end && description > 0 && description <= track.descriptions);

      nextData = base;
      for (const run of fragmentBoxes.filter(box => box.type === 'trun')) {
        const runFlags = fullBox(run, 8, [0, 1]);
        requireBox((runFlags & ~0x000f05) === 0);
        const samples = data.readUInt32BE(run.data + 4);
        requireBox(!(flags & 0x010000) || !samples);
        let row = run.data + 8;
        if (runFlags & 1) {
          requireBox(run.end - row >= 4);
          nextData = base + data.readInt32BE(row);
          row += 4;
        }
        if (runFlags & 4) row += 4;
        const stride = [0x100, 0x200, 0x400, 0x800].filter(flag => runFlags & flag).length * 4;
        requireBox(run.end - row === samples * stride);
        let size = 0;
        if (runFlags & 0x200) {
          requireBox((tableBudget -= samples) >= 0);
          if (runFlags & 0x100) row += 4;
          for (let i = 0; i < samples; i++) {
            size += data.readUInt32BE(row + i * stride);
            requireBox(size <= data.length);
          }
        } else {
          size = samples * defaultSize;
        }
        inMediaData(nextData, size);
        nextData += size;
        if (track.video && size > 0) hasVideo = true;
      }
    }
  }
  return hasVideo;
}
