// Чтение тегов и обложек прямо из файла, без внешних библиотек.
// Поддержаны: ID3v2 (MP3), Vorbis comments (FLAC, OGG/Opus), MP4 (M4A/ALAC), RIFF INFO (WAV).

const utf8 = new TextDecoder('utf-8');
const utf16le = new TextDecoder('utf-16le');
const utf16be = new TextDecoder('utf-16be');
const cp1252 = new TextDecoder('windows-1252');

const HEAD_BYTES = 2 * 1024 * 1024; // хватает на теги и обложку у подавляющего большинства файлов

export function ascii(bytes, start, length) {
  let out = '';
  for (let i = start; i < start + length && i < bytes.length; i += 1) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

function readU32be(bytes, at) {
  return ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
}

function readU32le(bytes, at) {
  return (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;
}

function findAscii(bytes, needle, from = 0) {
  const first = needle.charCodeAt(0);
  for (let i = from; i <= bytes.length - needle.length; i += 1) {
    if (bytes[i] !== first) continue;
    let match = true;
    for (let j = 1; j < needle.length; j += 1) {
      if (bytes[i + j] !== needle.charCodeAt(j)) {
        match = false;
        break;
      }
    }
    if (match) return i;
  }
  return -1;
}

function clean(value) {
  return (value || '')
    .replace(/\u0000+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeBytes(src, encoding) {
  const bytes = src instanceof Uint8Array ? src : new Uint8Array(src);
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end -= 1;
  const body = bytes.subarray(0, end);
  if (!body.length) return '';

  switch (encoding) {
    case 0:
      return clean(cp1252.decode(body));
    case 1:
      if (body[0] === 0xff && body[1] === 0xfe) return clean(utf16le.decode(body.subarray(2)));
      if (body[0] === 0xfe && body[1] === 0xff) return clean(utf16be.decode(body.subarray(2)));
      return clean(utf16le.decode(body));
    case 2:
      return clean(utf16be.decode(body));
    default:
      return clean(utf8.decode(body));
  }
}

/**
 * Определяет формат по сигнатуре. Возвращает ключ, по которому строятся подписи в интерфейсе.
 */
export function detectFormat(bytes, filename = '') {
  if (bytes.length > 4) {
    if (ascii(bytes, 0, 4) === 'fLaC') return 'flac';
    if (ascii(bytes, 0, 4) === 'OggS') return 'ogg';
    if (ascii(bytes, 0, 4) === 'RIFF') return 'wav';
    if (ascii(bytes, 4, 4) === 'ftyp') return 'm4a';
    if (ascii(bytes, 0, 3) === 'ID3') return 'mp3';
    if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return 'mp3';
  }

  const ext = (filename.split('.').pop() || '').toLowerCase();
  if (ext === 'mp3' || ext === 'mp2') return 'mp3';
  if (ext === 'flac') return 'flac';
  if (ext === 'ogg' || ext === 'oga' || ext === 'opus') return 'ogg';
  if (ext === 'wav' || ext === 'wave') return 'wav';
  if (ext === 'm4a' || ext === 'm4b' || ext === 'mp4' || ext === 'alac' || ext === 'aac') return 'm4a';
  if (ext === 'aiff' || ext === 'aif') return 'aiff';
  return 'audio';
}

export function formatLabel(format, filename = '') {
  switch (format) {
    case 'mp3':
      return 'MP3';
    case 'flac':
      return 'FLAC';
    case 'ogg':
      return /\.opus$/i.test(filename) ? 'OPUS' : 'OGG';
    case 'wav':
      return 'WAV';
    case 'm4a':
      return /\.(aac)$/i.test(filename) ? 'AAC' : 'ALAC/AAC';
    case 'aiff':
      return 'AIFF';
    default:
      return 'AUDIO';
  }
}

/** Разбирает имя файла вида "01. Исполнитель - Название" на части. */
export function guessFromFilename(filename = '') {
  const base = filename.replace(/\.[^.]+$/, '').replace(/_/g, ' ').trim();
  const withoutNumber = base.replace(/^\s*\d{1,3}\s*[-.)]\s*/, '').trim();
  const separator = withoutNumber.includes(' - ') ? ' - ' : withoutNumber.includes(' — ') ? ' — ' : null;

  if (separator) {
    const [left, ...rest] = withoutNumber.split(separator);
    const right = rest.join(separator).trim();
    if (left.trim() && right) return { artist: left.trim(), title: right };
  }
  return { artist: '', title: withoutNumber || base };
}

/* ------------------------------- ID3v2 ------------------------------- */

function deunsync(bytes) {
  const out = new Uint8Array(bytes.length);
  let written = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    out[written] = bytes[i];
    written += 1;
    if (bytes[i] === 0xff && bytes[i + 1] === 0x00) i += 1;
  }
  return out.subarray(0, written);
}

function parseApic(frame) {
  if (frame.length < 4) return null;
  const encoding = frame[0];
  let p = 1;

  let mimeEnd = p;
  while (mimeEnd < frame.length && frame[mimeEnd] !== 0) mimeEnd += 1;
  const mime = ascii(frame, p, mimeEnd - p) || 'image/jpeg';
  p = mimeEnd + 1;
  p += 1; // тип картинки

  if (encoding === 1 || encoding === 2) {
    while (p + 1 < frame.length && !(frame[p] === 0 && frame[p + 1] === 0)) p += 2;
    p += 2;
  } else {
    while (p < frame.length && frame[p] !== 0) p += 1;
    p += 1;
  }

  if (p >= frame.length) return null;
  const data = frame.subarray(p);
  if (!data.length) return null;
  return new Blob([data], { type: mime.toLowerCase().startsWith('image/') ? mime : 'image/jpeg' });
}

function parseID3(head) {
  if (ascii(head, 0, 3) !== 'ID3') return null;

  const version = head[3];
  const flags = head[5];
  const size =
    ((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) | ((head[8] & 0x7f) << 7) | (head[9] & 0x7f);

  let data = head.subarray(10, Math.min(head.length, 10 + size));
  if (flags & 0x80) data = deunsync(data);

  const out = {};
  const fields = {
    TIT2: 'title',
    TPE1: 'artist',
    TALB: 'album',
    TPE2: 'albumArtist',
    TCON: 'genre',
    TYER: 'year',
    TDRC: 'year',
    TRCK: 'track',
    TPOS: 'disc',
    TCOM: 'composer',
  };

  let offset = 0;
  while (offset + 10 <= data.length) {
    const id = ascii(data, offset, 4);
    if (!id || id.charCodeAt(0) === 0) break;

    let frameSize;
    if (version >= 4) {
      frameSize =
        ((data[offset + 4] & 0x7f) << 21) |
        ((data[offset + 5] & 0x7f) << 14) |
        ((data[offset + 6] & 0x7f) << 7) |
        (data[offset + 7] & 0x7f);
    } else {
      frameSize = readU32be(data, offset + 4);
    }
    if (frameSize <= 0) break;

    const start = offset + 10;
    const end = Math.min(data.length, start + frameSize);
    const frame = data.subarray(start, end);

    if (id === 'APIC') {
      const picture = parseApic(frame);
      if (picture) out.picture = picture;
    } else if (fields[id] && !out[fields[id]]) {
      out[fields[id]] = decodeBytes(frame.subarray(1), frame[0]);
    }

    offset = end;
  }

  if (typeof out.genre === 'string') {
    out.genre = out.genre.replace(/^\(\d+\)\s*/, '');
  }
  return out;
}

/* ------------------------------ Vorbis/FLAC ------------------------------ */

function parseVorbisComment(body) {
  const out = {};
  if (body.length < 8) return out;

  let p = 0;
  const vendorLength = readU32le(body, p);
  p += 4 + vendorLength;
  if (p + 4 > body.length) return out;

  const count = readU32le(body, p);
  p += 4;

  const map = {
    TITLE: 'title',
    ARTIST: 'artist',
    ALBUM: 'album',
    ALBUMARTIST: 'albumArtist',
    'ALBUM ARTIST': 'albumArtist',
    DATE: 'year',
    YEAR: 'year',
    TRACKNUMBER: 'track',
    TRACKTOTAL: 'trackTotal',
    GENRE: 'genre',
    COMPOSER: 'composer',
    DESCRIPTION: 'comment',
    COMMENT: 'comment',
  };

  for (let i = 0; i < count && p + 4 <= body.length; i += 1) {
    const length = readU32le(body, p);
    p += 4;
    if (!length || p + length > body.length) break;
    const entry = utf8.decode(body.subarray(p, p + length));
    p += length;

    const eq = entry.indexOf('=');
    if (eq < 0) continue;
    const key = entry.slice(0, eq).trim().toUpperCase();
    const value = entry.slice(eq + 1).trim();
    const field = map[key];
    if (field && value && !out[field]) out[field] = value;
  }

  if (out.year) out.year = (out.year.match(/\d{4}/) || [out.year])[0];
  return out;
}

function parseFlacPicture(body) {
  if (body.length < 32) return null;
  let p = 4; // тип картинки

  const mimeLength = readU32be(body, p);
  p += 4;
  if (p + mimeLength > body.length) return null;
  const mime = ascii(body, p, mimeLength) || 'image/jpeg';
  p += mimeLength;

  const descriptionLength = readU32be(body, p);
  p += 4 + descriptionLength;
  p += 16; // ширина, высота, глубина, цвета

  if (p + 4 > body.length) return null;
  const dataLength = readU32be(body, p);
  p += 4;
  if (!dataLength) return null;

  const data = body.subarray(p, Math.min(body.length, p + dataLength));
  return new Blob([data], { type: mime.toLowerCase().startsWith('image/') ? mime : 'image/jpeg' });
}

function parseFlac(head) {
  if (ascii(head, 0, 4) !== 'fLaC') return null;

  const out = {};
  let offset = 4;

  while (offset + 4 <= head.length) {
    const header = head[offset];
    const isLast = (header & 0x80) !== 0;
    const type = header & 0x7f;
    const length = (head[offset + 1] << 16) | (head[offset + 2] << 8) | head[offset + 3];
    const body = head.subarray(offset + 4, Math.min(head.length, offset + 4 + length));

    if (type === 4) Object.assign(out, parseVorbisComment(body));
    else if (type === 6) {
      const picture = parseFlacPicture(body);
      if (picture) out.picture = picture;
    }

    offset += 4 + length;
    if (isLast) break;
  }

  return out;
}

function parseOgg(head) {
  const opusTags = findAscii(head, 'OpusTags', 0);
  if (opusTags >= 0) return parseVorbisComment(head.subarray(opusTags + 8));

  const vorbis = findAscii(head, 'vorbis', 0);
  if (vorbis > 0 && head[vorbis - 1] === 0x03) {
    return parseVorbisComment(head.subarray(vorbis + 6));
  }
  return null;
}

/* -------------------------------- WAV -------------------------------- */

function parseWav(head) {
  if (ascii(head, 0, 4) !== 'RIFF') return null;

  const out = {};
  const map = {
    INAM: 'title',
    IART: 'artist',
    IPRD: 'album',
    IGNB: 'albumArtist',
    IGNR: 'genre',
    ICRD: 'year',
    ITRK: 'track',
    ISBJ: 'comment',
  };

  let offset = 12;
  while (offset + 8 <= head.length) {
    const id = ascii(head, offset, 4);
    const size = readU32le(head, offset + 4);
    const bodyStart = offset + 8;
    const bodyEnd = Math.min(head.length, bodyStart + size);

    if (id === 'LIST' && ascii(head, bodyStart, 4) === 'INFO') {
      let p = bodyStart + 4;
      while (p + 8 <= bodyEnd) {
        const subId = ascii(head, p, 4);
        const subSize = readU32le(head, p + 4);
        const value = decodeBytes(head.subarray(p + 8, Math.min(head.length, p + 8 + subSize)), 0);
        const field = map[subId];
        if (field && value && !out[field]) out[field] = value;
        p += 8 + subSize + (subSize % 2);
      }
    }

    if (id === 'data') break;
    offset = bodyEnd + (size % 2);
  }

  if (out.year) out.year = (out.year.match(/\d{4}/) || [out.year])[0];
  return out;
}

/* -------------------------------- MP4 -------------------------------- */

function walkBoxes(bytes, start, end, visit) {
  let offset = start;
  while (offset + 8 <= end) {
    let size = readU32be(bytes, offset);
    const type = ascii(bytes, offset + 4, 4);
    let headerLength = 8;

    if (size === 1) {
      if (offset + 16 > end) break;
      try {
        size = Number(new DataView(bytes.buffer, bytes.byteOffset).getBigUint64(offset + 8));
      } catch {
        break;
      }
      headerLength = 16;
    } else if (size === 0) {
      size = end - offset;
    }

    if (size < headerLength || offset + size > end) break;
    visit(type, offset + headerLength, offset + size);
    offset += size;
  }
}

function findIlst(bytes, start, end, depth = 0) {
  let found = null;

  walkBoxes(bytes, start, end, (type, bodyStart, bodyEnd) => {
    if (found) return;
    if (type === 'ilst') {
      found = { start: bodyStart, end: bodyEnd };
      return;
    }
    if (depth >= 4) return;
    if (type === 'moov' || type === 'udta' || type === 'trak' || type === 'mdia') {
      found = findIlst(bytes, bodyStart, bodyEnd, depth + 1);
    } else if (type === 'meta') {
      found = findIlst(bytes, bodyStart + 4, bodyEnd, depth + 1);
    }
  });

  return found;
}

function imageType(bytes) {
  if (bytes.length > 3 && bytes[0] === 0x89 && bytes[1] === 0x50) return 'image/png';
  return 'image/jpeg';
}

function parseMp4(head) {
  const ilst = findIlst(head, 0, head.length);
  if (!ilst) return null;

  const out = {};
  const map = {
    '\u00a9nam': 'title',
    '\u00a9ART': 'artist',
    '\u00a9alb': 'album',
    'aART': 'albumArtist',
    '\u00a9gen': 'genre',
    '\u00a9day': 'year',
    '\u00a9wrt': 'composer',
    '\u00a9cmt': 'comment',
  };

  walkBoxes(head, ilst.start, ilst.end, (type, bodyStart, bodyEnd) => {
    let dataStart = -1;
    let dataEnd = -1;

    walkBoxes(head, bodyStart, bodyEnd, (inner, innerStart, innerEnd) => {
      if (inner === 'data') {
        dataStart = innerStart;
        dataEnd = innerEnd;
      }
    });

    if (dataStart < 0) return;
    const payload = head.subarray(dataStart + 8, dataEnd); // 4 байта тип + 4 байта локаль

    if (type === 'covr') {
      if (!out.picture && payload.length) {
        out.picture = new Blob([payload], { type: imageType(payload) });
      }
      return;
    }

    const field = map[type];
    if (!field || out[field] || !payload.length) return;
    out[field] = clean(utf8.decode(payload));
  });

  if (out.year) out.year = (out.year.match(/\d{4}/) || [out.year])[0];
  return out;
}

/* ------------------------------ Публичный API ------------------------------ */

/**
 * Читает метаданные из файла. Ошибки разбора не критичны: остаётся имя файла.
 */
export async function readTags(file) {
  let head = new Uint8Array(0);
  try {
    head = new Uint8Array(await file.slice(0, Math.min(file.size, HEAD_BYTES)).arrayBuffer());
  } catch {
    head = new Uint8Array(0);
  }

  const format = detectFormat(head, file.name);
  let tags = {};

  try {
    if (format === 'mp3') tags = parseID3(head) || {};
    else if (format === 'flac') tags = parseFlac(head) || {};
    else if (format === 'ogg') tags = parseOgg(head) || {};
    else if (format === 'm4a') tags = parseMp4(head) || {};
    else if (format === 'wav') tags = parseWav(head) || {};
  } catch {
    tags = {};
  }

  const guessed = guessFromFilename(file.name);
  const trackNumber = parseInt(tags.track, 10);

  return {
    title: tags.title || guessed.title,
    artist: tags.artist || guessed.artist || '',
    album: tags.album || '',
    albumArtist: tags.albumArtist || tags.artist || '',
    genre: tags.genre || '',
    year: tags.year || '',
    trackNo: Number.isFinite(trackNumber) ? trackNumber : 0,
    format,
    formatLabel: formatLabel(format, file.name),
    picture: tags.picture || null,
  };
}
