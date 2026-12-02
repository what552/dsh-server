import { ignoredPath, portableName } from './sync/paths.js';

export const MAX_PDF_BYTES = 16 * 1024 * 1024;

export function pageUrl(value: unknown) {
  const url = typeof value === 'string' && value.length <= 4096 ? URL.parse(value) : null;
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) {
    throw new Error('请输入使用默认端口的公开 HTTP 或 HTTPS 网页地址');
  }
  return url;
}

export function pdfFilename(value: unknown) {
  if (typeof value !== 'string' || value !== value.trim() || value.startsWith('.') || !/\.pdf$/i.test(value) ||
      !portableName(value) || ignoredPath(value) || Buffer.byteLength(value) > 220) {
    throw new Error('请输入单个 PDF 文件名，例如 网页.pdf');
  }
  return value;
}

export function validPdf(bytes: Buffer) {
  return bytes.length <= MAX_PDF_BYTES && bytes.subarray(0, 5).toString() === '%PDF-';
}
