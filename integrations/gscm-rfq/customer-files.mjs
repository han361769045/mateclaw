import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, open, unlink } from 'node:fs/promises';
import { extname, join } from 'node:path';

const storageOrigin = 'https://scoss.foxconn.com';

class DownloadFailure extends Error {}

function allowedLink(input, base) {
  const url = URL.parse(input, base);
  if (!url || url.origin !== storageOrigin || url.username || url.password) {
    throw new DownloadFailure('UNRECOGNIZED_FILE_LINK');
  }
  return url;
}

function localName(name) {
  if (typeof name !== 'string' || !name.trim()) throw new DownloadFailure('MISSING_FILE_NAME');
  // Treat the customer-provided name as a label, including on macOS Finder.
  const label = name.normalize('NFC').replace(/[\\/:*?"<>|\p{Cc}\p{Cf}]/gu, '_')
    .trim().replace(/^\.+/u, '_');
  if (!label) throw new DownloadFailure('MISSING_FILE_NAME');
  const suffix = extname(label);
  if (Buffer.byteLength(suffix) > 32) throw new DownloadFailure('INVALID_FILE_NAME');
  let stem = '';
  for (const char of label.slice(0, label.length - suffix.length)) {
    if (Buffer.byteLength(stem + char) > 190) break;
    stem += char;
  }
  return (stem || '_') + suffix;
}

async function fetchFile(input, fetchImpl) {
  let url = allowedLink(input);
  const visited = new Set();
  // The portal's download dialog uses an ordinary link to this file server.
  // Keep the same scope at every redirect and let signed links remain opaque.
  const signal = AbortSignal.timeout(180_000);
  for (;;) {
    if (visited.has(url.href) || visited.size >= 6) throw new DownloadFailure('REDIRECT_FAILED');
    visited.add(url.href);
    const response = await fetchImpl(url, { method: 'GET', redirect: 'manual', credentials: 'omit', signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (!location) throw new DownloadFailure('REDIRECT_FAILED');
      url = allowedLink(location, url);
      continue;
    }
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw new DownloadFailure(response.status === 401 || response.status === 403 ? 'FILE_ACCESS_REQUIRED' : 'DOWNLOAD_FAILED');
    }
    return response;
  }
}

function verifyFile(name, headers, sample, size) {
  const media = headers.get('content-type')?.split(';')[0].trim().toLowerCase() ?? '';
  const expected = headers.get('content-length');
  if (size === 0 || (!headers.get('content-encoding') && expected !== null && Number(expected) !== size)) {
    throw new DownloadFailure('INCOMPLETE_FILE');
  }
  const extension = extname(name).toLowerCase();
  const prefix = sample.toString('utf8').trimStart();
  if (media === 'text/html' || media === 'application/xhtml+xml' ||
      /^(?:<!doctype\s+html|<html\b|<head\b|<body\b)|<html[\s>]/iu.test(prefix.slice(0, 512)) ||
      (media === 'application/json' && extension !== '.json') ||
      /^(?:<\?xml[^>]*>\s*)?<Error[\s>]/u.test(prefix)) throw new DownloadFailure('NOT_A_FILE_RESPONSE');
  const signature = sample.subarray(0, 8).toString('hex');
  const zip = /^(504b0304|504b0506|504b0708)/u.test(signature);
  const compoundDocument = signature === 'd0cf11e0a1b11ae1';
  if ((extension === '.pdf' && !sample.includes(Buffer.from('%PDF-'))) ||
      (extension === '.zip' && !zip) ||
      (['.xlsx', '.xlsm', '.docx', '.pptx'].includes(extension) && !zip && !compoundDocument)) {
    throw new DownloadFailure('FILE_FORMAT_MISMATCH');
  }
}

async function saveFile(descriptor, directory, fetchImpl) {
  const name = localName(descriptor.name);
  const temp = join(directory, '.' + randomUUID() + '.part');
  const handle = await open(temp, 'wx', 0o600);
  try {
    let response;
    let sample = Buffer.alloc(0);
    let bytes = 0;
    const hash = createHash('sha256');
    try {
      response = await fetchFile(descriptor.url, fetchImpl);
      for await (const chunk of response.body) {
        const data = Buffer.from(chunk);
        bytes += data.length;
        hash.update(data);
        if (sample.length < 1024) sample = Buffer.concat([sample, data.subarray(0, 1024 - sample.length)]);
        await handle.writeFile(data);
      }
    } finally {
      await handle.close();
    }
    verifyFile(name, response.headers, sample, bytes);
    const suffix = extname(name);
    const stem = name.slice(0, name.length - suffix.length);
    for (let copy = 1; ; copy++) {
      const path = join(directory, copy === 1 ? name : stem + ' (' + copy + ')' + suffix);
      try {
        // Install the verified payload atomically; another process may use the same name.
        await link(temp, path);
        return { path, bytes, sha256: hash.digest('hex') };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
  } finally {
    await unlink(temp);
  }
}

// descriptors come only from customer-owned fields of the verified inquiry detail.
export async function downloadCustomerAttachments(descriptors, directory, { fetchImpl = fetch } = {}) {
  if (!Array.isArray(descriptors)) throw new TypeError('Expected customer attachment records');
  const files = [];
  const failures = [];
  const saved = new Map();
  if (descriptors.length) await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const descriptor of descriptors) {
    const ref = { name: descriptor.name, line: descriptor.line ?? null, scope: descriptor.scope };
    try {
      const key = JSON.stringify([descriptor.name, descriptor.url]);
      if (!saved.has(key)) saved.set(key, await saveFile(descriptor, directory, fetchImpl));
      files.push({ ...ref, ...saved.get(key) });
    } catch (error) {
      failures.push({ ...ref, reason: error instanceof DownloadFailure ? error.message : 'DOWNLOAD_FAILED' });
    }
  }
  return { files, failures };
}
