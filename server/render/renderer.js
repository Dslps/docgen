'use strict';

/**
 * Template renderer: fills a docx/xlsx template with data and optionally converts the result.
 *
 * The rest of the module only talks to this small interface:
 *    render({ template: Buffer, kind: 'docx'|'xlsx', data, format, lang, timezone }) -> { buffer, mime, ext }
 * so the engine behind it (Carbone today) can be swapped without touching anything else.
 *
 * Allowed output formats depend on the template kind:
 *    docx -> docx, pdf        xlsx -> xlsx, pdf, csv
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const MIME = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
  csv: 'text/csv',
};

const OUTPUTS = {
  docx: ['docx', 'pdf'],
  xlsx: ['xlsx', 'pdf', 'csv'],
};

class RenderError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'RenderError';
    this.cause = cause;
  }
}

function allowedFormats(kind) {
  return OUTPUTS[kind] || [];
}

/**
 * Carbone looks for `soffice.bin` on PATH (and in /opt/libreoffice*; on Windows in Program Files). Distro packages (Debian/Ubuntu/RHEL)
 * keep it in a directory that is not on PATH, so find it and make it visible BEFORE carbone is loaded
 * (carbone detects LibreOffice once, when it is first required).
 */
function ensureLibreOfficeOnPath(explicitDir) {
  const candidates = [
    explicitDir,
    process.env.DOCGEN_LIBREOFFICE_DIR,
    '/usr/lib/libreoffice/program',
    '/usr/lib64/libreoffice/program',
    '/usr/local/lib/libreoffice/program',
    '/Applications/LibreOffice.app/Contents/MacOS',
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'LibreOffice', 'program'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'LibreOffice', 'program'),
  ].filter(Boolean);
  const dir = candidates.find((d) => ['soffice.bin', 'soffice', 'soffice.exe'].some((n) => fs.existsSync(path.join(d, n))));
  if (dir && !(process.env.PATH || '').split(path.delimiter).includes(dir)) {
    process.env.PATH = `${process.env.PATH || ''}${path.delimiter}${dir}`;
  }
  return dir || null;
}


/**
 * Word refuses a .docx with a table that has no rows (Carbone leaves one when every row of a repeated table
 * disappears because its list is empty or the keys do not match the data) and a relationships file for a missing part.
 * Drops both so the generated document always opens.
 */
/** A document with table rows inside text or unbalanced table tags cannot be opened in Word: say why instead of returning it. */
function assertSound(xml) {
  const count = (re) => (xml.match(re) || []).length;
  const insideText = /<w:t(?:\s[^>]*)?>[^<]*<w:(?:tr|tc|tbl)[\s>]/.test(xml);
  const unbalanced = count(/<w:tbl[\s>]/g) !== count(/<\/w:tbl>/g) || count(/<w:tr[\s>]/g) !== count(/<\/w:tr>/g);
  if (insideText || unbalanced) {
    throw new RenderError('The document came out damaged: keys of a list ([i]) are used outside a table row, so rows of the table landed in the text. '
      + 'Use a source of the kind "Одна запись" for header fields, or put the list keys into the table.');
  }
}

async function sanitizeDocx(buffer) {
  const JSZip = require('jszip');
  const zip = await JSZip.loadAsync(buffer);
  let changed = false;
  const doc = zip.file('word/document.xml');
  if (doc) {
    let xml = await doc.async('string');
    const innermost = /<w:tbl>(?:(?!<w:tbl>)[\s\S])*?<\/w:tbl>/g;
    let removed = false;
    for (let guard = 0; guard < 20; guard += 1) {
      let hit = false;
      xml = xml.replace(innermost, (tbl) => { if (/<w:tr[\s>]/.test(tbl)) return tbl.replace(/<w:tbl>/, '<w:tbl >'); hit = true; return ''; });
      if (!hit) break;
      removed = true;
    }
    xml = xml.replace(/<w:tbl >/g, '<w:tbl>');
    if (removed) {
      // a cell has to end with a paragraph
      xml = xml.replace(/<w:tc>((?:(?!<\/w:tc>)[\s\S])*)<\/w:tc>/g, (m, inner) => (/(<\/w:p>|<w:p\s*\/>)\s*$/.test(inner) ? m : `<w:tc>${inner}<w:p/></w:tc>`));
      zip.file('word/document.xml', xml);
      changed = true;
    }
  }
  if (doc) assertSound(zip.file('word/document.xml') ? await zip.file('word/document.xml').async('string') : '');
  for (const name of Object.keys(zip.files)) {
    const m = /^(.*)\/_rels\/([^/]+)\.rels$/.exec(name);
    if (m && !zip.file(`${m[1]}/${m[2]}`)) { zip.remove(name); changed = true; }
  }
  return changed ? zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }) : buffer;
}

function createCarboneRenderer(options = {}) {
  ensureLibreOfficeOnPath(options.libreOfficeDir);
  // required lazily so the module can be loaded (and tests for other parts run) without it
  const carbone = require('carbone');
  if (options.carbone) carbone.set(options.carbone);

  async function render({ template, kind, data, format, lang = 'en', timezone = 'UTC', enums }) {
    if (!OUTPUTS[kind]) throw new RenderError(`Unsupported template kind "${kind}"`);
    const target = format || kind;
    if (!OUTPUTS[kind].includes(target)) {
      throw new RenderError(`Template of type ${kind} cannot be exported as ${target} (allowed: ${OUTPUTS[kind].join(', ')})`);
    }

    // Carbone works with files; keep them in a private temp dir and always clean up
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docgen-'));
    const file = path.join(dir, `${randomUUID()}.${kind}`);
    try {
      fs.writeFileSync(file, template);
      const renderOptions = { lang, timezone };
      if (enums && Object.keys(enums).length) renderOptions.enum = enums; // value dictionaries for :convEnum(NAME)
      if (target !== kind) renderOptions.convertTo = target;

      const buffer = await new Promise((resolve, reject) => {
        carbone.render(file, data, renderOptions, (err, result) => (err ? reject(err) : resolve(result)));
      });
      return { buffer: kind === 'docx' && target === 'docx' ? await sanitizeDocx(buffer) : buffer, mime: MIME[target], ext: target };
    } catch (e) {
      throw new RenderError(`Failed to render template: ${e.message || e}`, e);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Stops the background LibreOffice workers Carbone keeps for conversions. Call on host shutdown. */
  function close() {
    return new Promise((resolve) => {
      try {
        require('carbone/lib/converter').exit(resolve);
      } catch {
        resolve();
      }
    });
  }

  return { render, allowedFormats, close };
}

module.exports = { createCarboneRenderer, allowedFormats, RenderError, MIME, sanitizeDocx };
