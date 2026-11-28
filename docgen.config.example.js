'use strict';

/**
 * Example of how a host project wires the module in. This is the ONLY thing that changes per project.
 * Copy to the host project, adjust the `schema` section, mount the router.
 */

const express = require('express');
const { Pool } = require('pg');
const { createDocgen } = require('./server');

// Reuse the host's existing pool if it has one.
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const docgen = createDocgen({
  pool,
  storageDir: process.env.DOCGEN_STORAGE_DIR || './data/docgen-templates', // or pass `storage: yourS3Adapter`

  schema: {
    name: 'public',                              // Postgres schema that holds the host tables

    // Tables the module must never see (sessions, audit logs, ...).
    excludeTables: ['sessions', 'migrations'],

    // Columns hidden from pickers and refused in bindings. '*' applies to every table.
    // Columns whose name looks sensitive (password, secret, token, hash, ...) are hidden automatically;
    // use allowColumns to expose one on purpose, or sensitiveColumnPattern: null to turn the default off.
    excludeColumns: { '*': ['deleted_at'], users: ['otp_code'] },
    allowColumns: {},

    // Relations that have no FOREIGN KEY constraint in the database.
    relations: [
      // { from: 'orders.client_id', to: 'clients.id' },
    ],

    // Human-readable names shown in the picker.
    labels: {
      tables: { users: 'Users', products: 'Products' },
      columns: { 'users.first_name': 'First name' },
    },
  },

  // maxRows: 10000,          // hard cap for list bindings
  // maxFileSize: '50mb',
  // carbone: { lang: 'en', timezone: 'Asia/Ashgabat' },
  // libreOfficeDir: '/opt/libreoffice24.2/program',  // only if auto-detection fails (needed for PDF)
});

async function main() {
  await docgen.init(); // module migrations (schema "docgen") + read the host schema
  const app = express();

  // No authentication inside the module: protect this mount point in the host application.
  app.use('/docgen', docgen.router);

  app.listen(process.env.PORT || 3100, () => console.log('docgen listening'));
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });

module.exports = { docgen };
