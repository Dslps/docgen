'use strict';

/**
 * ONLYOFFICE Docs integration (Community Edition, free): the module's side of the contract.
 *
 *   GET  /editor/:id                  page that opens the template in the editor (config is JWT-signed)
 *   GET  /editor/:id/plugin/*         the "Data" plugin (config.json is generated per template)
 *   POST /editor/:id/callback         the editor reports saves here; we fetch the file and store it
 *
 * Options (createDocgen({ editor })):
 *   documentServerUrl          URL of the Document Server as the BROWSER sees it, e.g. http://localhost:8080
 *   documentServerInternalUrl  same server as the module sees it (default: documentServerUrl)
 *   hostUrlForDocumentServer   URL of the module's mount point as the DOCUMENT SERVER sees it,
 *                              e.g. http://localhost:3020/docgen (default: derived from the request)
 *   jwtSecret                  must equal services.CoAuthoring.token.*.secret in the Document Server config
 *   jwtHeader                  default "Authorization"
 */

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');
const { blankFile } = require('./blank');

const PLUGIN_GUID = 'asc.{8B5F1A2E-6C3D-4E7A-9F10-2D4B6A8C0E13}';
const DOC_TYPE = { docx: 'word', xlsx: 'cell' };
const MIME_PREFIX_OK = [0x50, 0x4b]; // "PK": docx and xlsx are zip containers

const trimSlash = (s) => String(s || '').replace(/\/+$/, '');
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const jsonForHtml = (obj) => JSON.stringify(obj).replace(/</g, '\\u003c').split(String.fromCharCode(0x2028)).join('\\u2028').split(String.fromCharCode(0x2029)).join('\\u2029');

function mountEditor(router, ctx) {
  const { editor: opts = {}, loadTemplate, saveTemplateFile, HttpError, wrap } = ctx;
  if (!opts.documentServerUrl) return; // editor integration is optional

  const dsPublic = trimSlash(opts.documentServerUrl);
  const dsInternal = trimSlash(opts.documentServerInternalUrl || opts.documentServerUrl);
  const secret = opts.jwtSecret || '';
  const jwtHeader = opts.jwtHeader || 'Authorization';
  const pluginDir = path.join(__dirname, '..', 'plugin');
  const json = express.json({ limit: '1mb' });
  const intParam = (v) => Number.parseInt(v, 10);

  const sign = (payload) => (secret ? jwt.sign(payload, secret, { algorithm: 'HS256', expiresIn: '8h' }) : undefined);
  const originOf = (u) => { try { return new URL(u).origin; } catch { return null; } };
  const allowedDownloadOrigins = new Set([originOf(dsPublic), originOf(dsInternal)].filter(Boolean));

  /** Where the browser reaches this module (used for the plugin) and where the Document Server does. */
  const browserBase = (req) => `${req.protocol}://${req.get('host')}${req.baseUrl}`;
  const serverBase = (req) => trimSlash(opts.hostUrlForDocumentServer) || browserBase(req);

  function buildConfig(req, t) {
    const base = serverBase(req);
    const config = {
      documentType: DOC_TYPE[t.kind],
      document: {
        fileType: t.kind,
        key: `${t.id}-${t.file_rev}-${t.file_key}`.replace(/[^0-9a-zA-Z._=-]/g, '_').slice(0, 120),
        title: `${t.name}.${t.kind}`,
        url: `${base}/templates/${t.id}/file`,
        permissions: { edit: true, download: true, print: true, review: false, comment: false, copy: true },
      },
      editorConfig: {
        mode: 'edit',
        lang: 'ru',
        callbackUrl: `${base}/editor/${t.id}/callback`,
        plugins: {
          autostart: [PLUGIN_GUID],
          pluginsData: [`${browserBase(req)}/editor/${t.id}/plugin/config.json`],
        },
        customization: { autosave: true, forcesave: true, compactHeader: true, hideRightMenu: false },
      },
      width: '100%',
      height: '100%',
    };
    if (secret) config.token = sign(config);
    return config;
  }

  // ---- editor page ----
  router.get('/editor/:id', wrap(async (req, res) => {
    let t = await loadTemplate(intParam(req.params.id));
    if (!t.file_key) {
      t = await saveTemplateFile(t, await blankFile(t.kind));
    }
    const config = buildConfig(req, t);
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><title>${escapeHtml(t.name)}</title>
<style>html,body,#editor{height:100%;margin:0}</style></head>
<body><div id="editor"></div>
<script src="${escapeHtml(dsPublic)}/web-apps/apps/api/documents/api.js"></script>
<script>new DocsAPI.DocEditor("editor", ${jsonForHtml(config)});</script>
</body></html>`);
  }));

  // ---- plugin ----
  // The editor page and the plugin live on different origins (Document Server vs this module),
  // so the browser needs CORS headers to let the editor read the plugin's config.json and files.
  router.use('/editor/:id/plugin', (req, res, next) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.set('Access-Control-Allow-Headers', '*');
    if (req.method === 'OPTIONS') return res.status(204).end();
    return next();
  });

  router.get('/editor/:id/plugin/config.json', (req, res) => {
    const id = intParam(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid template id' });
    res.set('Cache-Control', 'no-store');
    res.json({
      name: 'Данные',
      nameLocale: { ru: 'Данные', en: 'Data' },
      guid: PLUGIN_GUID,
      version: '0.1.0',
      baseUrl: `${browserBase(req)}/editor/${id}/plugin/`,
      variations: [{
        description: 'Insert data keys and tables from the database',
        url: 'index.html',
        icons: ['icon.png', 'icon.png'],
        isViewer: false,
        EditorsSupport: ['word', 'cell'],
        isVisual: true,
        isModal: false,
        isInsideMode: true,
        initDataType: 'none',
        initData: '',
        buttons: [],
      }],
    });
  });
  // index.html needs the address of the Document Server (it loads the plugin SDK from there)
  router.get('/editor/:id/plugin/index.html', (req, res, next) => {
    fs.readFile(path.join(pluginDir, 'index.html'), 'utf8', (err, html) => {
      if (err) return next(err);
      res.set('Content-Type', 'text/html; charset=utf-8');
      res.set('Cache-Control', 'no-store');
      return res.send(html.replace(/__DS_URL__/g, escapeHtml(dsPublic)));
    });
  });
  router.use('/editor/:id/plugin', express.static(pluginDir, { index: false, fallthrough: true }));

  // ---- save callback ----
  function verifyCallback(req) {
    if (!secret) return req.body;
    const header = req.get(jwtHeader);
    try {
      if (header) {
        const decoded = jwt.verify(header.replace(/^Bearer\s+/i, ''), secret, { algorithms: ['HS256'] });
        return decoded.payload || decoded;
      }
      if (req.body && req.body.token) return jwt.verify(req.body.token, secret, { algorithms: ['HS256'] });
    } catch { /* fall through */ }
    return null;
  }

  router.post('/editor/:id/callback', json, async (req, res) => {
    // The Document Server expects {"error":0} on success and treats anything else as a failed save.
    try {
      const body = verifyCallback(req);
      if (!body) return res.status(403).json({ error: 1 });
      // status 2: all editors closed, final file ready; 6: forced save while still editing
      if (body.status === 2 || body.status === 6) {
        const t = await loadTemplate(intParam(req.params.id));
        const origin = originOf(body.url);
        if (!origin || !allowedDownloadOrigins.has(origin)) {
          console.error('[docgen] callback url origin is not the configured Document Server:', origin);
          return res.json({ error: 1 });
        }
        const response = await fetch(body.url);
        if (!response.ok) throw new HttpError(502, `Document Server returned ${response.status}`);
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.length < 4 || buffer[0] !== MIME_PREFIX_OK[0] || buffer[1] !== MIME_PREFIX_OK[1]) {
          throw new HttpError(502, 'Saved file is not a zip container');
        }
        await saveTemplateFile(t, buffer);
      }
      return res.json({ error: 0 });
    } catch (e) {
      console.error('[docgen] editor callback failed:', e);
      return res.json({ error: 1 });
    }
  });
}

module.exports = { mountEditor, PLUGIN_GUID };
