'use strict';

/**
 * docgen: document templates with data bindings.
 *
 * Usage inside a host Express app:
 *
 *   const { createDocgen } = require('./docgen/server');
 *   const docgen = createDocgen({ pool, storageDir: './data/templates', schema: { excludeTables: ['sessions'] } });
 *   await docgen.init();                    // runs the module's own migrations, reads the host schema
 *   app.use('/docgen', docgen.router);      // mount anywhere
 *
 * The module has no authentication on purpose: protect the mount point in the host app.
 */

const path = require('node:path');
const express = require('express');
const { introspect } = require('./schema/introspect');
const { SchemaGraph, SchemaError } = require('./schema/graph');
const { validateBinding, describeParams, resolveAll, BindingError, ParamError } = require('./bindings/resolver');
const { listOptions, OptionsError } = require('./bindings/options');
const { resolveFromPayload, describePayload, PayloadError } = require('./bindings/payload');
const { createCarboneRenderer, allowedFormats, RenderError } = require('./render/renderer');
const { createLocalStorage } = require('./storage/localFs');
const { migrate } = require('./migrate');
const { mountEditor } = require('./editor');

const KINDS = ['docx', 'xlsx'];

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function safeFileName(name, ext) {
  const base = String(name || 'document').replace(/[^\p{L}\p{N}._ -]+/gu, '_').trim().slice(0, 120) || 'document';
  return `${base}.${ext}`;
}

function contentDisposition(fileName) {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

function createDocgen(options) {
  const { pool } = options;
  if (!pool || typeof pool.query !== 'function') throw new Error('docgen: options.pool (a pg Pool) is required');
  const storage = options.storage || (options.storageDir ? createLocalStorage(options.storageDir) : null);
  if (!storage) throw new Error('docgen: provide options.storage or options.storageDir');
  const renderer = options.renderer || createCarboneRenderer(options.carbone ? { carbone: options.carbone } : {});
  const schemaConfig = options.schema || {};
  const maxRows = options.maxRows;

  let graph = null;

  async function refreshSchema() {
    const raw = await introspect(pool, schemaConfig.name || 'public');
    graph = new SchemaGraph(raw, schemaConfig);
    return graph;
  }

  const getGraph = () => {
    if (!graph) throw new HttpError(503, 'docgen is not initialised: call await docgen.init() first');
    return graph;
  };

  async function init() {
    const applied = await migrate(pool);
    await refreshSchema();
    return { migrationsApplied: applied };
  }

  /** Validates a list of bindings; returns { errors, params }. */
  function checkBindings(bindings) {
    const g = getGraph();
    const errors = [];
    if (!Array.isArray(bindings)) return { errors: ['bindings must be an array'], params: [] };
    const aliases = new Set();
    bindings.forEach((b, i) => {
      const label = (b && b.alias) || `#${i}`;
      if (b && aliases.has(b.alias)) errors.push(`${label}: duplicate alias`);
      if (b) aliases.add(b.alias);
      validateBinding(g, b).errors.forEach((e) => errors.push(`${label}: ${e}`));
    });
    // the key of an own attribute is read from the root of the request; a table source is read from its alias, so the two must differ
    const tableAliases = new Set(bindings.filter((b) => b && b.kind !== 'custom').map((b) => b.alias));
    bindings.forEach((b) => {
      if (b && b.kind === 'custom' && typeof b.key === 'string' && tableAliases.has(b.key.split('.')[0])) {
        errors.push(`${b.alias}: key "${b.key}" starts with the name of a table source; use another key or rename that source`);
      }
    });
    return { errors, params: errors.length ? [] : describeParams(g, bindings) };
  }

  async function loadTemplate(id) {
    if (!Number.isInteger(id)) throw new HttpError(400, 'Invalid template id');
    const { rows } = await pool.query('SELECT * FROM docgen.templates WHERE id = $1', [id]);
    if (!rows[0]) throw new HttpError(404, 'Template not found');
    return rows[0];
  }

  /** Stores a new version of a template's file; returns the updated template row. */
  async function saveTemplateFile(t, buffer) {
    const key = storage.newKey(t.kind);
    await storage.put(key, buffer);
    const { rows } = await pool.query(
      'UPDATE docgen.templates SET file_key = $2, file_rev = file_rev + 1, updated_at = now() WHERE id = $1 RETURNING *',
      [t.id, key],
    );
    if (t.file_key) await storage.remove(t.file_key);
    return rows[0];
  }

  // -------------------------------------------------------------------------------------------
  // HTTP API
  // -------------------------------------------------------------------------------------------
  const router = express.Router();
  const json = express.json({ limit: '2mb' });
  const rawFile = express.raw({ type: () => true, limit: options.maxFileSize || '50mb' });
  const intParam = (v) => Number.parseInt(v, 10);

  // ---- schema ----
  router.get('/schema', wrap(async (req, res) => res.json(getGraph().describe())));
  router.post('/schema/refresh', wrap(async (req, res) => {
    await refreshSchema();
    res.json(getGraph().describe());
  }));

  // ---- categories ----
  router.get('/categories', wrap(async (req, res) => {
    const { rows } = await pool.query('SELECT id, parent_id, name, sort_order FROM docgen.template_categories ORDER BY sort_order, name');
    res.json(rows);
  }));
  router.post('/categories', json, wrap(async (req, res) => {
    const { name, parent_id = null, sort_order = 0 } = req.body || {};
    if (!name || typeof name !== 'string') throw new HttpError(400, 'name is required');
    const { rows } = await pool.query(
      'INSERT INTO docgen.template_categories (name, parent_id, sort_order) VALUES ($1, $2, $3) RETURNING id, parent_id, name, sort_order',
      [name.trim(), parent_id, sort_order],
    );
    res.status(201).json(rows[0]);
  }));
  router.put('/categories/:id', json, wrap(async (req, res) => {
    const id = intParam(req.params.id);
    const { name, parent_id, sort_order } = req.body || {};
    if (parent_id === id) throw new HttpError(400, 'A category cannot be its own parent');
    const { rows } = await pool.query(
      `UPDATE docgen.template_categories
          SET name = COALESCE($2, name),
              parent_id = CASE WHEN $3::boolean THEN $4::int ELSE parent_id END,
              sort_order = COALESCE($5, sort_order),
              updated_at = now()
        WHERE id = $1
        RETURNING id, parent_id, name, sort_order`,
      [id, name ?? null, parent_id !== undefined, parent_id ?? null, sort_order ?? null],
    );
    if (!rows[0]) throw new HttpError(404, 'Category not found');
    res.json(rows[0]);
  }));
  router.delete('/categories/:id', wrap(async (req, res) => {
    const { rowCount } = await pool.query('DELETE FROM docgen.template_categories WHERE id = $1', [intParam(req.params.id)]);
    if (!rowCount) throw new HttpError(404, 'Category not found');
    res.status(204).end();
  }));

  // ---- templates ----
  router.get('/templates', wrap(async (req, res) => {
    const cat = req.query.category_id ? intParam(req.query.category_id) : null;
    const { rows } = await pool.query(
      `SELECT id, category_id, name, description, kind, file_rev, (file_key IS NOT NULL) AS has_file, updated_at
         FROM docgen.templates
        WHERE ($1::int IS NULL OR category_id = $1)
        ORDER BY name`,
      [cat],
    );
    res.json(rows.map((r) => ({ ...r, formats: allowedFormats(r.kind) })));
  }));

  /** For container health checks and monitoring: the module is up and reaches its database. */
  router.get('/health', wrap(async (req, res) => {
    await pool.query('SELECT 1');
    res.json({ ok: true });
  }));

  /** What the JSON of a generate request has to contain for this template, with an example to start from. */
  router.get('/templates/:id/payload', wrap(async (req, res) => {
    const t = await loadTemplate(intParam(req.params.id));
    const described = describePayload(getGraph(), t.bindings || []);
    res.json({ id: t.id, name: t.name, kind: t.kind, formats: allowedFormats(t.kind), ...described });
  }));

  router.post('/templates', json, wrap(async (req, res) => {
    const { name, kind, category_id = null, description = null } = req.body || {};
    if (!name || typeof name !== 'string') throw new HttpError(400, 'name is required');
    if (!KINDS.includes(kind)) throw new HttpError(400, `kind must be one of: ${KINDS.join(', ')}`);
    const { rows } = await pool.query(
      `INSERT INTO docgen.templates (name, kind, category_id, description)
       VALUES ($1, $2, $3, $4)
       RETURNING id, category_id, name, description, kind, file_rev, bindings, updated_at`,
      [name.trim(), kind, category_id, description],
    );
    res.status(201).json(rows[0]);
  }));

  router.get('/templates/:id', wrap(async (req, res) => {
    const t = await loadTemplate(intParam(req.params.id));
    const { params } = checkBindings(t.bindings);
    res.json({ ...t, file_key: undefined, has_file: !!t.file_key, formats: allowedFormats(t.kind), params });
  }));

  router.put('/templates/:id', json, wrap(async (req, res) => {
    const id = intParam(req.params.id);
    await loadTemplate(id);
    const { name, description, category_id, bindings } = req.body || {};
    if (bindings !== undefined) {
      const { errors } = checkBindings(bindings);
      if (errors.length) throw new HttpError(400, 'Invalid bindings', { errors });
    }
    const { rows } = await pool.query(
      `UPDATE docgen.templates
          SET name = COALESCE($2, name),
              description = CASE WHEN $3::boolean THEN $4::text ELSE description END,
              category_id = CASE WHEN $5::boolean THEN $6::int ELSE category_id END,
              bindings = COALESCE($7::jsonb, bindings),
              updated_at = now()
        WHERE id = $1
        RETURNING id, category_id, name, description, kind, file_rev, bindings, updated_at`,
      [id, name ?? null, description !== undefined, description ?? null, category_id !== undefined, category_id ?? null,
        bindings === undefined ? null : JSON.stringify(bindings)],
    );
    res.json(rows[0]);
  }));

  router.delete('/templates/:id', wrap(async (req, res) => {
    const t = await loadTemplate(intParam(req.params.id));
    await pool.query('DELETE FROM docgen.templates WHERE id = $1', [t.id]);
    if (t.file_key) await storage.remove(t.file_key);
    res.status(204).end();
  }));

  // template file: upload / download (also what an editor integration reads and writes)
  router.put('/templates/:id/file', rawFile, wrap(async (req, res) => {
    const t = await loadTemplate(intParam(req.params.id));
    const body = req.body;
    // docx and xlsx are zip containers: refuse anything else early
    if (!Buffer.isBuffer(body) || body.length < 4 || body[0] !== 0x50 || body[1] !== 0x4b) {
      throw new HttpError(400, `Body must be a ${t.kind} file`);
    }
    const updated = await saveTemplateFile(t, body);
    res.json({ file_rev: updated.file_rev });
  }));

  router.get('/templates/:id/file', wrap(async (req, res) => {
    const t = await loadTemplate(intParam(req.params.id));
    if (!t.file_key) throw new HttpError(404, 'Template has no file yet');
    const buffer = await storage.get(t.file_key);
    res.set('Content-Type', require('./render/renderer').MIME[t.kind]);
    res.set('Content-Disposition', contentDisposition(safeFileName(t.name, t.kind)));
    res.send(buffer);
  }));

  // ---- bindings ----
  router.post('/bindings/validate', json, wrap(async (req, res) => {
    const list = Array.isArray(req.body) ? req.body : [req.body && req.body.binding].filter(Boolean);
    res.json(checkBindings(list));
  }));

  // the pick-from-list widget, for host pages that want to reuse it (the editor plugin loads the same file)
  router.get('/assets/combobox.js', (req, res) => res.type('application/javascript').sendFile(path.join(__dirname, '..', 'plugin', 'combobox.js')));

  // lists to pick a value from instead of typing an id: records of the related table, or the distinct values of a column
  router.post('/options', json, wrap(async (req, res) => {
    try {
      res.json(await listOptions(pool, getGraph(), req.body || {}));
    } catch (e) {
      if (e instanceof OptionsError) throw new HttpError(400, e.message);
      throw e;
    }
  }));

  // live preview for the picker modal: a few real rows for one binding
  router.post('/bindings/preview', json, wrap(async (req, res) => {
    const { binding, params = {}, limit = 10 } = req.body || {};
    const g = getGraph();
    const { errors } = validateBinding(g, binding);
    if (errors.length) throw new HttpError(400, 'Invalid binding', { errors });
    if (binding.kind === 'custom') throw new HttpError(400, 'Own attributes have no preview: their values come with the request');
    const capped = { ...binding, source: { ...binding.source, limit: Math.min(binding.source.limit || limit, Math.min(limit, 50)) } };
    const data = await resolveAll(pool, g, [capped], params, { maxRows: 50 });
    res.json(data[binding.alias]);
  }));

  // ---- generation ----
  router.post('/templates/:id/generate', json, wrap(async (req, res) => {
    const t = await loadTemplate(intParam(req.params.id));
    if (!t.file_key) throw new HttpError(409, 'Template has no file yet');
    const { params = {}, data: payload, format = t.kind, lang, timezone } = req.body || {};
    if (!allowedFormats(t.kind).includes(format)) {
      throw new HttpError(400, `Format "${format}" is not available for ${t.kind} templates (allowed: ${allowedFormats(t.kind).join(', ')})`);
    }
    const g = getGraph();
    // "data" in the request = the document is filled from it; without "data" everything is read from the database
    const data = payload !== undefined
      ? resolveFromPayload(g, t.bindings || [], payload)
      : await resolveAll(pool, g, t.bindings, params, { maxRows, dateAtNoonUtc: true, timezone: timezone || options.timezone });
    const template = await storage.get(t.file_key);
    const out = await renderer.render({ template, kind: t.kind, data, format, lang, timezone: timezone || options.timezone, enums: g.enums() });
    res.set('Content-Type', out.mime);
    res.set('Content-Disposition', contentDisposition(safeFileName(t.name, out.ext)));
    res.send(out.buffer);
  }));

  mountEditor(router, { editor: options.editor, loadTemplate, saveTemplateFile, HttpError, wrap });

  // ---- errors ----
  // eslint-disable-next-line no-unused-vars
  router.use((err, req, res, next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, ...(err.extra || {}) });
    if (err instanceof PayloadError) return res.status(422).json({ error: err.message, missing: err.missing, unsupported: err.unsupported });
    if (err instanceof ParamError) return res.status(422).json({ error: err.message, missing: err.missing });
    if (err instanceof BindingError) return res.status(400).json({ error: err.message, errors: err.details });
    if (err instanceof SchemaError) return res.status(400).json({ error: err.message });
    if (err instanceof RenderError) return res.status(500).json({ error: err.message });
    if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'Payload too large' });
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
    // database errors from invalid ids / values: do not leak internals
    if (err && err.code && /^22|^23/.test(String(err.code))) return res.status(400).json({ error: 'Invalid value' });
    console.error('[docgen]', err);
    return res.status(500).json({ error: 'Internal error' });
  });

  /** Releases background resources (LibreOffice workers). Call from the host's shutdown hook. */
  async function close() {
    if (typeof renderer.close === 'function') await renderer.close();
  }

  return { router, init, close, refreshSchema, getGraph, checkBindings };
}

module.exports = { createDocgen };
