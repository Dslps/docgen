'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Applies the module's own SQL migrations (server/migrations/*.sql) in order.
 * Applied files are remembered in docgen.migrations, so running it on every start is safe.
 * Only touches the "docgen" schema.
 *
 * @param {import('pg').Pool} pool
 */
async function migrate(pool, dir = path.join(__dirname, 'migrations')) {
  const client = await pool.connect();
  try {
    await client.query('CREATE SCHEMA IF NOT EXISTS docgen');
    await client.query(`
      CREATE TABLE IF NOT EXISTS docgen.migrations (
        name       text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    const done = new Set((await client.query('SELECT name FROM docgen.migrations')).rows.map((r) => r.name));
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    const applied = [];
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = fs.readFileSync(path.join(dir, file), 'utf8');
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO docgen.migrations (name) VALUES ($1)', [file]);
        await client.query('COMMIT');
        applied.push(file);
      } catch (e) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${e.message}`);
      }
    }
    return applied;
  } finally {
    client.release();
  }
}

module.exports = { migrate };
