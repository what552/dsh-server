import { resolve, win32 } from 'node:path';

const systemFiles = new Set([
  'node_modules',
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',
  'Icon\r',
  '.localized',
  '.Trashes',
  '.fseventsd',
  '.Spotlight-V100',
  '.TemporaryItems',
  '.DocumentRevisions-V100',
  '$RECYCLE.BIN',
]);

export function ignoredPath(path: string) {
  return path
    .split('/')
    .some(
      (part) =>
        /^(?:\.company-os|\.git$|\.env(?:\.|$))/i.test(part) ||
        systemFiles.has(part) ||
        /^\..+\.icloud$/.test(part) ||
        /\.(tmp|part|swp|crdownload)$/.test(part) ||
        part.startsWith('~$'),
    );
}

/** Names shared by all clients must also be representable by Win32 file APIs (no device names or ADS). */
export function portableName(name: string) {
  return (
    Boolean(name) &&
    name !== '.' &&
    name !== '..' &&
    !/[\x00-\x1f<>:"|?*\\/]/.test(name) &&
    !/[. ]$/.test(name) &&
    !/^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(name)
  );
}

/** Only Windows folds case; do not change case-sensitive Linux or Mac folders. */
export function localPathKey(path: string, platform: NodeJS.Platform = process.platform) {
  return platform === 'win32'
    ? win32
        .resolve(path)
        .replace(/^\\\\\?\\/, '')
        .toLowerCase()
    : resolve(path);
}
