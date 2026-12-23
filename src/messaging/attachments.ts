import { isUtf8 } from 'node:buffer';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { basename, extname, isAbsolute } from 'node:path';

import type { PostMessageParams } from '../core/gateway.js';

type Attachments = Pick<PostMessageParams, 'images' | 'files'>;
type Image = NonNullable<Attachments['images']>[number];

const MiB = 1024 * 1024;
const imageTypes = new Map<string, Image['mediaType']>([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
]);

function checkLocalPath(path: string): void {
  if (!isAbsolute(path) || /^[/\\]{2}/.test(path) || path.includes('\0')) {
    throw new Error('Attachments must be absolute local file paths, not URLs or base64.');
  }
  const normalized = path.replaceAll('\\', '/').toLowerCase();
  const name = basename(normalized);
  if (
    /^\/(proc|sys|dev|etc)\//.test(normalized) ||
    /\/\.(ssh|aws|gnupg|kube|docker|azure|config\/(gh|gcloud))\//.test(normalized) ||
    /\/\.factory(-dev)?\/(auth\.|config\.json$)/.test(normalized) ||
    /^(\.env(\..*)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.htpasswd|id_(rsa|ed25519|ecdsa|dsa))$/.test(name) ||
    /(\.(pem|key|p12|pfx)|credentials\.json|^service-account.*\.json|^secrets\.(json|ya?ml))$/.test(name)
  ) {
    throw new Error('Cannot attach credential, key or system files.');
  }
}

async function readFileWithinLimit(path: string, limit: number): Promise<Buffer> {
  // A FIFO can block on open, before the descriptor can be checked.
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error('Expected a regular file.');
    if (stat.size > limit) throw new Error(`File exceeds the ${limit}-byte limit.`);
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Error('File changed during read.');
    return bytes.subarray(0, offset);
  } finally {
    await file.close();
  }
}

async function prepareImage(bytes: Buffer, mediaType: Image['mediaType']): Promise<Image> {
  const { default: sharp } = await import('sharp');
  const image = sharp(bytes);
  const { format, width, height } = await image.metadata();
  if (`image/${format}` !== mediaType) throw new Error('Image format does not match its extension.');
  if (bytes.length <= MiB && Math.max(width, height) <= 2048) {
    await image.stats();
    return { type: 'base64', mediaType, data: bytes.toString('base64') };
  }
  const jpeg = await image
    .rotate()
    .resize(2048, 2048, { fit: 'inside', withoutEnlargement: true })
    .jpeg()
    .toBuffer();
  if (jpeg.length > MiB) throw new Error('Compressed image exceeds 1 MiB. Resize it before sending.');
  return { type: 'base64', mediaType: 'image/jpeg', data: jpeg.toString('base64') };
}

async function checkPdf(bytes: Buffer): Promise<void> {
  const { PDFDocument } = await import('pdf-lib');
  if (bytes.toString('latin1', 0, 5) !== '%PDF-') throw new Error('Invalid PDF header.');
  const pdf = await PDFDocument.load(bytes, { throwOnInvalidObject: true });
  if (pdf.getPageCount() > 100) throw new Error('PDF exceeds 100 pages.');
}

export async function prepareAttachments(paths: string[], text: string): Promise<Attachments> {
  const result: Attachments = {};
  let remaining = 16_000_000 - Buffer.byteLength(JSON.stringify(text));
  for (const path of paths) {
    checkLocalPath(path);
    try {
      const resolved = await realpath(path);
      checkLocalPath(resolved);
      const name = basename(resolved);
      const ext = extname(name).toLowerCase();
      const mediaType = imageTypes.get(ext);
      const limit = mediaType ? 20 * MiB : ext === '.pdf' ? 10 * MiB : MiB / 2;
      const bytes = await readFileWithinLimit(resolved, limit);
      if (mediaType) {
        const image = await prepareImage(bytes, mediaType);
        remaining -= image.data.length;
        (result.images ??= []).push(image);
      } else if (ext === '.pdf') {
        await checkPdf(bytes);
        const data = bytes.toString('base64');
        remaining -= data.length;
        (result.files ??= []).push({ type: 'base64', mediaType: 'application/pdf', name, data });
      } else {
        if (bytes.includes(0) || !isUtf8(bytes)) {
          throw new Error('Unsupported file. Expected UTF-8 text, an image or a PDF.');
        }
        const data = bytes.toString('utf8');
        remaining -= Buffer.byteLength(JSON.stringify(data));
        (result.files ??= []).push({ type: 'text', mediaType: 'text/plain', mime: 'text/plain', name, data });
      }
      if (remaining < 0) throw new Error('Message and attachments exceed 16,000,000 bytes.');
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`Cannot attach ${basename(path)}: ${reason}`, { cause: err });
    }
  }
  return result;
}
