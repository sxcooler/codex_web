type Element = { id: number; data: number; end: number; unknown: boolean };

const EBML = 0x1a45dfa3;
const DOC_TYPE = 0x4282;
const SEGMENT = 0x18538067;
const INFO = 0x1549a966;
const TRACKS = 0x1654ae6b;
const CLUSTER = 0x1f43b675;
const TRACK_ENTRY = 0xae;
const TRACK_NUMBER = 0xd7;
const TRACK_TYPE = 0x83;
const CODEC_ID = 0x86;
const VIDEO = 0xe0;
const PIXEL_WIDTH = 0xb0;
const PIXEL_HEIGHT = 0xba;
const SIMPLE_BLOCK = 0xa3;
const BLOCK_GROUP = 0xa0;
const BLOCK = 0xa1;
const TIMESTAMP = 0xe7;
const VOID = 0xec;
const CRC32 = 0xbf;
const segmentChildren = new Set([INFO, TRACKS, CLUSTER, 0x114d9b74, 0x1c53bb6b, 0x1941a469, 0x1043a770, 0x1254c367]);
const videoCodecs = new Set(['V_VP8', 'V_VP9', 'V_AV1']);

function requireElement(condition: unknown): asserts condition {
  if (!condition) throw new RangeError('Invalid WebM metadata');
}

function vint(data: Buffer, offset: number, end: number, limit = 8) {
  requireElement(offset < end && data[offset] !== 0);
  let width = 1;
  let marker = 0x80;
  while (!(data[offset] & marker)) {
    marker >>= 1;
    width++;
  }
  requireElement(width <= limit && width <= end - offset);
  let value = BigInt(data[offset] & (marker - 1));
  for (let i = 1; i < width; i++) value = value * 256n + BigInt(data[offset + i]);
  const markerValue = 1n << BigInt(width * 7);
  return { value, id: Number(value + markerValue), width, unknown: value === markerValue - 1n };
}

function element(data: Buffer, start: number, parentEnd: number): Element {
  const id = vint(data, start, parentEnd, 4);
  const size = vint(data, start + id.width, parentEnd);
  const payload = start + id.width + size.width;
  requireElement(!id.unknown && (size.unknown || size.value <= BigInt(parentEnd - payload)));
  return { id: id.id, data: payload, end: size.unknown ? parentEnd : payload + Number(size.value), unknown: size.unknown };
}

function header(data: Buffer) {
  const ebml = element(data, 0, data.length);
  requireElement(ebml.id === EBML && !ebml.unknown && ebml.end - ebml.data <= 4_096);
  return ebml;
}

export function readEbmlDocType(data: Buffer) {
  const ebml = header(data);
  let docType = '';
  for (let cursor = ebml.data; cursor < ebml.end;) {
    const child = element(data, cursor, ebml.end);
    requireElement(!child.unknown);
    if (child.id === DOC_TYPE) {
      requireElement(!docType && child.end > child.data && child.end - child.data <= 32);
      docType = data.toString('latin1', child.data, child.end);
    }
    cursor = child.end;
  }
  return docType;
}

export function hasWebmVideo(data: Buffer): boolean {
  let elements = 100_000;
  let laceBytes = 100_000;
  const declaredTracks = new Set<bigint>();
  const videoTracks = new Set<bigint>();
  const sampleTracks = new Set<bigint>();

  function readElement(start: number, parentEnd: number) {
    requireElement(--elements >= 0);
    return element(data, start, parentEnd);
  }

  function* children(parent: Element) {
    for (let cursor = parent.data; cursor < parent.end;) {
      const child = readElement(cursor, parent.end);
      requireElement(!child.unknown);
      yield child;
      cursor = child.end;
    }
  }

  function uint(child: Element) {
    requireElement(child.end > child.data && child.end - child.data <= 8);
    let value = 0n;
    for (let cursor = child.data; cursor < child.end; cursor++) value = value * 256n + BigInt(data[cursor]);
    return value;
  }

  function track(entry: Element) {
    let number: bigint | undefined;
    let type: bigint | undefined;
    let codec = '';
    let width: bigint | undefined;
    let height: bigint | undefined;
    for (const child of children(entry)) {
      if (child.id === TRACK_NUMBER) {
        requireElement(number === undefined);
        number = uint(child);
      } else if (child.id === TRACK_TYPE) {
        requireElement(type === undefined);
        type = uint(child);
      } else if (child.id === CODEC_ID) {
        requireElement(!codec && child.end > child.data && child.end - child.data <= 64);
        codec = data.toString('latin1', child.data, child.end);
      } else if (child.id === VIDEO) {
        requireElement(width === undefined && height === undefined);
        for (const field of children(child)) {
          if (field.id === PIXEL_WIDTH) { requireElement(width === undefined); width = uint(field); }
          if (field.id === PIXEL_HEIGHT) { requireElement(height === undefined); height = uint(field); }
        }
        requireElement(width && height);
      }
    }
    requireElement(number && type && codec && !declaredTracks.has(number));
    declaredTracks.add(number);
    if (type === 1n) {
      requireElement(videoCodecs.has(codec) && width && height);
      videoTracks.add(number);
    }
  }

  function block(element: Element) {
    const track = vint(data, element.data, element.end);
    let cursor = element.data + track.width;
    requireElement(track.value > 0n && element.end - cursor >= 4);
    const mode = (data[cursor + 2] & 0x06) >> 1;
    cursor += 3;
    if (mode === 0) {
      sampleTracks.add(track.value);
      return;
    }

    const frames = data[cursor++] + 1;
    requireElement(frames >= 2 && element.end - cursor >= frames);
    if (mode === 2) {
      requireElement((element.end - cursor) % frames === 0);
    } else {
      let total = 0;
      let previous = 0;
      for (let i = 0; i < frames - 1; i++) {
        let size = 0;
        if (mode === 1) {
          let byte: number;
          do {
            requireElement(cursor < element.end && --laceBytes >= 0);
            byte = data[cursor++];
            size += byte;
          } while (byte === 255);
        } else {
          const frame = vint(data, cursor, element.end);
          const bias = (1n << BigInt(7 * frame.width - 1)) - 1n;
          const value = i === 0 ? frame.value : BigInt(previous) + frame.value - bias;
          requireElement(value > 0n && value <= BigInt(element.end - cursor));
          size = Number(value);
          cursor += frame.width;
        }
        previous = size;
        total += size;
        requireElement(size > 0 && total < element.end - cursor);
      }
    }
    sampleTracks.add(track.value);
  }

  function cluster(cluster: Element) {
    let cursor = cluster.data;
    let timestamp = false;
    while (cursor < cluster.end) {
      const child = readElement(cursor, cluster.end);
      if (segmentChildren.has(child.id)) {
        requireElement(cluster.unknown);
        break;
      }
      requireElement(!child.unknown);
      if (child.id === TIMESTAMP) {
        requireElement(!timestamp);
        uint(child);
        timestamp = true;
      } else if (child.id === SIMPLE_BLOCK) {
        block(child);
      } else if (child.id === BLOCK_GROUP) {
        let found = false;
        for (const member of children(child)) {
          if (member.id !== BLOCK) continue;
          requireElement(!found);
          block(member);
          found = true;
        }
        requireElement(found);
      }
      cursor = child.end;
    }
    requireElement(timestamp);
    return cursor;
  }

  let position = header(data).end;
  let segment = readElement(position, data.length);
  while (segment.id === VOID || segment.id === CRC32) {
    requireElement(!segment.unknown);
    position = segment.end;
    segment = readElement(position, data.length);
  }
  requireElement(segment.id === SEGMENT && segment.end === data.length);

  let info = false;
  let tracks = false;
  for (let cursor = segment.data; cursor < segment.end;) {
    const child = readElement(cursor, segment.end);
    if (child.id === CLUSTER) {
      cursor = cluster(child);
      continue;
    }
    requireElement(!child.unknown);
    if (child.id === INFO) {
      requireElement(!info);
      for (const field of children(child)) {
        // WebM accepts self-contained segments only.
        requireElement(![0x7384, 0x3cb923, 0x3c83ab, 0x3eb923, 0x3e83bb].includes(field.id));
      }
      info = true;
    } else if (child.id === TRACKS) {
      requireElement(!tracks);
      for (const entry of children(child)) if (entry.id === TRACK_ENTRY) track(entry);
      tracks = true;
    }
    cursor = child.end;
  }
  requireElement(info && tracks);
  for (const number of sampleTracks) requireElement(declaredTracks.has(number));
  return [...videoTracks].some(number => sampleTracks.has(number));
}
