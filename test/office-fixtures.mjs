import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const namespaces = `xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
  xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"
  xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
  xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"
  xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"`;

const samples = [
  { name: 'preview-word', kind: 'text', suffix: 'fodt', extensions: ['doc', 'docx'],
    body: '<text:h text:outline-level="1">Word document preview</text:h><text:p>Document body</text:p>' },
  { name: 'preview-excel', kind: 'spreadsheet', suffix: 'fods', extensions: ['xls', 'xlsx'],
    body: `<table:table table:name="Preview"><table:table-row>
      <table:table-cell office:value-type="string"><text:p>Excel workbook preview</text:p></table:table-cell>
      <table:table-cell office:value-type="float" office:value="42"><text:p>42</text:p></table:table-cell>
    </table:table-row></table:table>` },
  { name: 'preview-ppt', kind: 'presentation', suffix: 'fodp', extensions: ['ppt', 'pptx'],
    body: ['PowerPoint slide preview', 'Second slide'].map((text, i) => `<draw:page draw:name="Slide ${i + 1}">
      <draw:frame svg:x="1in" svg:y="1in" svg:width="6in" svg:height="1in">
        <draw:text-box><text:p>${text}</text:p></draw:text-box>
      </draw:frame></draw:page>`).join('') },
];

export async function makeOfficeFixtures(temp, output) {
  const executable = process.env.HARNESS_SOFFICE || (process.platform === 'darwin' ? '/Applications/LibreOffice.app/Contents/MacOS/soffice' : 'soffice');
  const source = join(temp, 'office-samples');
  await mkdir(source);
  for (const { name, kind, suffix, body, extensions } of samples) {
    const path = join(source, name + '.' + suffix);
    await writeFile(path, `<?xml version="1.0" encoding="UTF-8"?>
      <office:document ${namespaces} office:version="1.3" office:mimetype="application/vnd.oasis.opendocument.${kind}">
        <office:body><office:${kind}>${body}</office:${kind}></office:body>
      </office:document>`);
    for (const ext of extensions) {
      await run(executable, [`-env:UserInstallation=${pathToFileURL(join(source, 'profile')).href}`, '--headless',
        '--convert-to', ext, '--outdir', output, path], { timeout: 25_000 });
    }
  }
  return samples.flatMap(({ name, extensions }) => extensions.map((extension) => name + '.' + extension));
}
