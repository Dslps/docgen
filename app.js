'use strict';

/**
 * Ready-to-run server of the module: everything is configured in .env (copy .env.example), nothing in the code.
 *   npm start
 * A host project does not need this file: it mounts `docgen.router` into its own Express app
 * (see docgen.config.example.js).
 */
const fs = require('node:fs');
const path = require('node:path');
try { process.loadEnvFile(path.join(__dirname, '.env')); } catch { /* .env is optional, real environment variables work too */ }

const express = require('express');
const { Pool } = require('pg');
const { createDocgen } = require('./server');

const env = process.env;
const port = Number(env.PORT || 3020);
const mount = env.MOUNT_PATH || '/docgen';

if (!env.DATABASE_URL) {
  console.error('DATABASE_URL is not set. Copy .env.example to .env and fill it in.');
  process.exit(1);
}

/** Optional human-readable names of tables, columns and values (JSON: { tables, columns, values, display }). */
function readLabels() {
  if (!env.LABELS_FILE) return {};
  const file = path.resolve(__dirname, env.LABELS_FILE);
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    console.error(`LABELS_FILE ${file} cannot be read: ${e.message}`);
    process.exit(1);
  }
  return {};
}

const pool = new Pool({ connectionString: env.DATABASE_URL });
const docgen = createDocgen({
  pool,
  storageDir: path.resolve(__dirname, env.STORAGE_DIR || 'data/templates'),
  schema: {
    name: env.DB_SCHEMA || 'public',
    excludeTables: (env.EXCLUDE_TABLES || '').split(',').map((s) => s.trim()).filter(Boolean),
    labels: readLabels(),
  },
  editor: env.DOCS_URL ? {
    documentServerUrl: env.DOCS_URL,
    documentServerInternalUrl: env.DOCS_INTERNAL_URL || env.DOCS_URL,
    hostUrlForDocumentServer: env.HOST_URL_FOR_DOCS || `http://localhost:${port}${mount}`,
    jwtSecret: env.JWT_SECRET || '',
  } : undefined,
});

async function main() {
  const { migrationsApplied } = await docgen.init();
  if (migrationsApplied.length) console.log('Applied migrations:', migrationsApplied.join(', '));
  const app = express();
  app.use(mount, docgen.router);
  const server = app.listen(port, () => console.log(`docgen: http://localhost:${port}${mount}`));
  const stop = async () => {
    server.close();
    await docgen.close();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((e) => { console.error(e); process.exit(1); });
