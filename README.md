# docgen

A document-template module for Node.js. You draw a docx/xlsx template in the ONLYOFFICE editor, insert data keys into it
(taken from your project's Postgres database or from the JSON of a request), and get docx / xlsx / pdf back.

Documentation in Russian: [docs/ru](docs/ru/README.md).

## Quick start

```
npm install
cp .env.example .env        # fill in DATABASE_URL, JWT_SECRET and the editor addresses
npm start
```

The module starts on `http://localhost:3020/docgen`. Check: `GET /docgen/health` → `{"ok":true}`.
Template editor: `http://localhost:3020/docgen/editor/<template id>`.
Server installation (Linux, no Docker, step by step): [INSTALL.md](INSTALL.md).

Mounting the module into your own app takes one line: `app.use('/docgen', docgen.router)` (example: `docgen.config.example.js`).
The module has no authentication: the host project must protect the mount point.

## Using it as a module

Install from GitHub (git and access to GitHub are needed in the project):

```
npm install github:Dslps/docgen#v1.0.0
```

Mount it in your Express application:

```js
const { createDocgen } = require('docgen');

const docgen = createDocgen({
  pool,                                    // the project's existing pg Pool
  storageDir: './data/docgen-templates',   // where template files are stored
  schema: { name: 'public', excludeTables: ['sessions', 'migrations'] },
  editor: {                                // omit if the template editor is not used
    documentServerUrl: 'http://localhost:8080',
    hostUrlForDocumentServer: 'http://localhost:3020/docgen',
    jwtSecret: process.env.DOCGEN_JWT_SECRET,
  },
});
await docgen.init();                       // module migrations + reading the project schema
app.use('/docgen', requireAdmin, docgen.router);   // no auth inside the module: protect it yourself
// on shutdown: await docgen.close();
```

All `createDocgen` options, custom storage adapters and custom render engines: [DOCUMENTATION.md](DOCUMENTATION.md), sections 3.2 and 14.
If the server has no internet access: run `npm install` on a machine that has it and copy `node_modules` together with the project.

## Versions and license

Changes by version: [CHANGELOG.md](CHANGELOG.md). License: [MIT](LICENSE).

## Settings (.env)

| Variable | What it is |
|---|---|
| `DATABASE_URL` | the project database the data comes from (required) |
| `DB_SCHEMA`, `EXCLUDE_TABLES` | Postgres schema, and tables the module must not show or read |
| `LABELS_FILE` | optional JSON with human-readable names of tables/columns |
| `PORT`, `MOUNT_PATH` | port (3020) and path (`/docgen`) |
| `STORAGE_DIR` | where template files are stored; keep and back it up |
| `DOCS_URL`, `DOCS_INTERNAL_URL` | ONLYOFFICE address for the browser and for the module |
| `HOST_URL_FOR_DOCS` | address of this module as ONLYOFFICE sees it |
| `JWT_SECRET` | secret shared by the module and ONLYOFFICE |
| `DOCGEN_LIBREOFFICE_DIR` | LibreOffice folder if it is not in PATH (needed for PDF) |

A real `.env` with passwords is never committed (it is in `.gitignore`).
The module's own tables live in a separate `docgen` schema, are created on first start and have no foreign keys to the project's tables.

## How a template is made

1. Create a template (`POST /templates`), open the editor.
2. In the "Data" panel (Russian UI), tab "+ Новый" (new): pick a table and tick the fields you need. Source type:
   - **One record**: the document header (number, date, buyer). Key like `{d.purchase.number}`.
   - **List**: a table (item rows). Keys like `{d.purchaseitem[i].name}` go **only inside a table row**.
3. The "Whose data?" block: a list can be bound to a record of another source (items are taken for the chosen purchase);
   no separate question appears in that case. Filter values can be chosen when the document is created, or fixed.
4. Buttons on a source card insert keys; "Insert table" inserts a growing table.

Important: list keys (`[i]`) outside a table produce a corrupt document. For the header use "One record".
The server never returns such a document; it answers with a clear error.

## API (prefix `/docgen`)

| Request | What it does |
|---|---|
| `GET /templates` | list of templates: id, name, type, allowed formats |
| `GET /templates/:id/payload` | what JSON the template expects, plus an example to copy |
| `POST /templates/:id/generate` | generates the document |
| `GET /health` | checks that the module works and reaches the database |

Everything else: categories, creating and changing templates, the template file, source preview (`/bindings/preview`), the schema (`/schema`).
Full documentation (design, source format, all requests, the plugin, extending): [DOCUMENTATION.md](DOCUMENTATION.md).

### Generating from JSON (without reading the database)

`POST /templates/:id/generate`, body:

```json
{
  "format": "docx",
  "data": {
    "purchase": { "number": "PO-001", "date": "2026-09-25", "supplier": { "name": "TechSupply LLC" } },
    "purchaseitem": [
      { "quantity": 15, "unitPrice": 70000, "product": { "name": "Laptop" } }
    ]
  }
}
```

- key = source name; "One record" is an object, "List" is an array;
- fields of a related table sit in a nested object named after the table (`supplier.name`);
- only the fields ticked in the template are used, extras are ignored, formulas are calculated from the row's numbers;
- a needed field is missing: answer 422 with the list of missing ones (`missing`);
- without `data` the document is built from the database (`params` for the template's questions).

The exact list of fields and an example for a given template come from `GET /templates/:id/payload`.

**Own attributes** (tab "+ Свой" / "+ Own" in the panel) take a value that is not in the database straight from the JSON: for example a total computed in the application. The template author creates an attribute `total` with the key `total`, puts `{d.total}` into the document, and the request carries one big nested JSON: the key is searched by name at any depth. If several keys share a name, write the full path: `category.product.total`. Attributes are a value, an object (with attributes inside) or a list (table rows), and can be nested. A key missing in the JSON gives an empty place, not an error. The value is inserted as it came. Details: DOCUMENTATION.md, section 6.4.

## Contents

- `app.js`: ready-to-run server configured by `.env`.
- `server/`: the module (DB schema, sources, generation, editor, migrations); `plugin/`: the "Data" panel for ONLYOFFICE.

## Limits and licenses

- **Carbone Community** (CCL) is free as part of a larger product. You must not offer "a document generator as a service"
  or make derivative works of Carbone. The engine sits behind `server/render/renderer.js` and can be replaced.
- **ONLYOFFICE Docs Community**: AGPL v3 plus additional terms. For closed commercial projects the license question
  is not settled; ask ONLYOFFICE / a lawyer (this is not legal advice).
- Totals (sum, count) in sources are no longer supported; a row calculation (quantity × price) exists.
- Relations inside a row are only many-to-one; many-to-many is not supported. The server can do nested rows (Word), but the panel form does not create them.
- `numeric` and `bigint` types are returned as numbers (very high-precision money needs a string mode).
- Excel: numeric keys with `:formatN()`, the panel inserts it itself.
