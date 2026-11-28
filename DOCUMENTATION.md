# docgen: full documentation

A document-template module. You draw a docx/xlsx template in the ONLYOFFICE editor, insert data keys into it,
and get docx / xlsx / pdf back (csv too for xlsx). Data comes from the project database (Postgres) or in the JSON of the request.

This document covers: design, running, settings, source format, API, editor, plugin, integration and extending.
Short introduction: [README.md](README.md), server installation: [INSTALL.md](INSTALL.md).
Russian version: [docs/ru](docs/ru/DOCUMENTATION.md).

Contents

1. [How it works](#1-how-it-works)
2. [Project layout](#2-project-layout)
3. [Running and integration](#3-running-and-integration)
4. [Settings](#4-settings)
5. [Module database and file storage](#5-module-database-and-file-storage)
6. [Data source (binding)](#6-data-source-binding)
7. [Keys in the template](#7-keys-in-the-template)
8. [JSON mode](#8-json-mode)
9. [API reference](#9-api-reference)
10. [ONLYOFFICE editor](#10-onlyoffice-editor)
11. [The "Data" plugin](#11-the-data-plugin)
12. [Generation and PDF](#12-generation-and-pdf)
13. [Security](#13-security)
14. [Extending](#14-extending)
15. [Limits, what is not verified, licenses](#15-limits-what-is-not-verified-licenses)

---

## 1. How it works

```
 browser ── ONLYOFFICE editor (Document Server) ── "Data" panel (plugin/)
                │ opens the file, sends back saves                    │ creates sources and inserts keys
                ▼                                                     ▼
        docgen module (Express router) ──────────────  template = docx/xlsx file + list of sources (JSON)
                │
   POST /templates/:id/generate
                │
   ┌────────────┴─────────────┐
   │ body without "data"      │ body with "data" (JSON)
   ▼                          ▼
 resolveAll: SQL over the     resolveFromPayload: data from the request,
 Postgres schema graph        only the ticked fields are taken
   └────────────┬─────────────┘
                ▼
   data object { source: object | array }
                ▼
   Carbone fills {d.source.field} → docx/xlsx → LibreOffice if needed → pdf/csv
```

Main concepts:

- **Template**: a docx/xlsx file with `{d.…}` keys plus a list of **sources** (`bindings` in code), stored in the table `docgen.templates`.
- **Source** (`binding`): a description of where to take data from: a table, ticked fields, hops along relations, conditions. A source has a name (`alias`) and a type: "One record" (`scalar`, an object) or "List" (`list`, an array for table rows).
- **Schema graph**: the module reads the Postgres schema (tables, columns, foreign keys) and works only with what it found there. Every table and column in a query is checked against the graph.
- **Questions when creating a document** (`params`): condition values that are not fixed in the template but asked at generation time (for example "which purchase").

## 2. Project layout

| Path | Purpose |
|---|---|
| `app.js` | ready-to-run server configured by `.env` (`npm start`) |
| `server/index.js` | `createDocgen(options)`: builds the router, all API requests, error handling |
| `server/schema/introspect.js` | reads the Postgres schema (tables, columns, FKs, enums, primary keys) |
| `server/schema/graph.js` | schema graph: many-to-one relations, many-to-many through a link table, hidden columns, names |
| `server/bindings/resolver.js` | source validation (`validateBinding`), questions (`describeParams`), reading from the DB (`resolveAll`) |
| `server/bindings/payload.js` | the same from the request JSON (`resolveFromPayload`) and the description of the expected JSON (`describePayload`) |
| `server/bindings/custom.js` | own attributes (`kind: "custom"`): validation, key search in the JSON, description |
| `server/bindings/options.js` | value lists for dropdown fields ("pick from a table") |
| `server/render/renderer.js` | Carbone + LibreOffice, protection against corrupt docx (`sanitizeDocx`) |
| `server/editor.js` | editor page, JWT signing, receiving saves, serving the plugin |
| `server/blank.js` | an empty docx/xlsx for a new template |
| `server/storage/localFs.js` | storing template files on disk (replaceable adapter) |
| `server/migrate.js`, `server/migrations/` | the module's own migrations (schema `docgen`) |
| `plugin/plugin.js`, `tags.js`, `combobox.js`, `index.html`, `style.css` | the "Data" panel inside the editor |
| `docgen.config.example.js` | example of mounting the module into your own Express project |

## 3. Running and integration

### 3.1. Standalone

```
npm install
cp .env.example .env
npm start
```

Fill in `DATABASE_URL` and the editor addresses (section 4). The module answers on `http://localhost:3020/docgen`.
Check: `GET /docgen/health` → `{"ok":true}` (it also checks the database connection).

At start `app.js` reads `.env`, connects to the existing database through `DATABASE_URL`, reads the structure of the schema `DB_SCHEMA`
(tables, columns, foreign keys), and creates its own schema `docgen`. Your data is not changed. The structure is read **at start**: after adding
a table or column restart the server (or call `POST /schema/refresh`).

### 3.2. Embedding in an existing Express project

Install the module from GitHub: `npm install github:Dslps/docgen#v1.0.0` (use it with `require('docgen')`). Or copy the module folder into the project and add the dependencies from `package.json` (`carbone`, `express`, `jsonwebtoken`, `jszip`, `pg`). In the server code:

```js
const { createDocgen } = require('docgen');   // if you copied the folder: require('./docgen/server')

const docgen = createDocgen({
  pool,                                   // the project's existing pg Pool
  storageDir: './data/docgen-templates',  // or storage: your adapter (S3 etc.)
  schema: { name: 'public', excludeTables: ['sessions', 'migrations'] },
  editor: {                               // can be omitted if the editor is not needed
    documentServerUrl: 'http://localhost:8080',
    hostUrlForDocumentServer: 'http://localhost:3020/docgen',
    jwtSecret: process.env.DOCGEN_JWT_SECRET,
  },
});
await docgen.init();                      // module migrations + reading the project schema
app.use('/docgen', requireAdmin, docgen.router);   // PROTECT the mount point (the module has no authentication)
// when the application stops: await docgen.close();
```

What the project needs:

- Postgres; a DB user allowed to create the schema `docgen` (it is created on the first `init()`); read-only rights on the project tables are enough.
- If the DB user cannot create schemas, create the schema `docgen` in advance and grant rights on it.
- Node 20 or newer. PDF/csv need LibreOffice (Carbone calls it).
- ONLYOFFICE Docs Community (a separate server) for the template editor. Generating documents does **not** need the editor.
- The folder with template files must survive updates and be included in backups.
- If the project needs a user interface (template list, generation form, an "Editor" button), the project builds it on top of the API in section 9. The module has no page of its own. The editor opens by a link/iframe to `/docgen/editor/<id>`.
- The "Data" panel inside the editor is in Russian.

## 4. Settings

### 4.1. Environment variables (`app.js`)

| Variable | Default | Description |
|---|---|---|
| `DATABASE_URL` | none, required | connection string of the project database |
| `DB_SCHEMA` | `public` | Postgres schema with the project tables |
| `EXCLUDE_TABLES` | empty | tables the module does not see (comma separated) |
| `LABELS_FILE` | none | path to a JSON with names: `{ "tables": {}, "columns": {}, "values": {}, "display": {} }` (see 4.3) |
| `PORT` | `3020` | port |
| `MOUNT_PATH` | `/docgen` | path the module answers under |
| `STORAGE_DIR` | `./data/templates` | folder of template files |
| `DOCS_URL` | none | ONLYOFFICE address for the browser; if not set the editor is disabled |
| `DOCS_INTERNAL_URL` | `DOCS_URL` | the same server as the module sees it |
| `HOST_URL_FOR_DOCS` | `http://localhost:PORT/docgen` | address of the module as ONLYOFFICE sees it |
| `JWT_SECRET` | empty | signing secret; must equal the secret in the Document Server settings. Empty = no signing (for testing only) |
| `DOCGEN_LIBREOFFICE_DIR` | none | folder with `soffice.bin` if LibreOffice is not in PATH |

The real `.env` is not committed (it is in `.gitignore`).

### 4.2. `createDocgen(options)` parameters

| Parameter | Description |
|---|---|
| `pool` | **required**, a pg Pool |
| `storageDir` or `storage` | **one of the two is required**: a folder or your own adapter (section 14.1) |
| `schema.name` | Postgres schema, `public` by default |
| `schema.excludeTables` | tables that do not exist for the module |
| `schema.excludeColumns` | hidden columns: `{ '*': ['deleted_at'], users: ['otp_code'] }` |
| `schema.allowColumns` | columns to show despite the automatic hiding |
| `schema.sensitiveColumnPattern` | regular expression of "sensitive" columns (password, secret, token, hash and similar are hidden automatically); `null` turns it off |
| `schema.relations` | relations without a FOREIGN KEY in the DB: `[{ from: 'orders.client_id', to: 'clients.id' }]` |
| `schema.labels` | names (4.3) |
| `editor` | ONLYOFFICE integration (section 10): `documentServerUrl`, `documentServerInternalUrl`, `hostUrlForDocumentServer`, `jwtSecret`, `jwtHeader` |
| `maxRows` | ceiling of rows in a list, 10000 by default |
| `timezone` | default time zone for dates and "relative dates" |
| `carbone` | Carbone settings (`lang`, `timezone`, …) |
| `renderer` | your own generation engine (section 14.2) |

Returns `{ router, init, close, refreshSchema, getGraph, checkBindings }`.

Note: `relations` and `excludeColumns` can only be set through `createDocgen` (code), not through `.env`. With `app.js` and `.env` the `.env` settings are used.

### 4.3. Names (`labels`)

```json
{
  "tables":  { "purchase": "Purchases" },
  "columns": { "purchase.number": "Number" },
  "values":  { "orders.status": { "new": "New", "paid": "Paid" } },
  "display": { "supplier": "{name}" }
}
```

`tables`/`columns` are shown in the panel instead of the DB names. `values` give readable values (`:convEnum(...)` is added to the key).
`display` defines how a record is named in a dropdown (only columns of the same table). Without `display` the name is chosen automatically
(`last_name first_name`, otherwise the column `name`, `title`, `number`, `code`, `sku`, `email`).

## 5. Module database and file storage

The module creates a **separate schema `docgen`** in the project database and has no foreign keys to the project tables.

- `docgen.template_categories`: `id`, `parent_id`, `name`, `sort_order`, dates.
- `docgen.templates`: `id`, `category_id`, `name`, `description`, `kind` (`docx` | `xlsx`), `file_key` (key in the storage, `NULL` while there is no file), `file_rev` (grows on every file save), `bindings` (jsonb, the list of sources), dates.

The template file lives in the storage under the key `file_key`. Migrations run in `init()`; running again is safe. The project schema is read in `init()`;
if the project gets a new table, call `POST /schema/refresh` or restart the module.

## 6. Data source (binding)

A source is a JSON (format `version: 1`) in the array `templates.bindings`:

```json
{
  "version": 1,
  "alias": "purchaseitem",
  "kind": "list",
  "source": {
    "table": "purchaseItem",
    "where": [
      { "column": "purchaseId", "op": "=", "value": { "param": "id", "label": "Purchase" } }
    ],
    "orderBy": [{ "column": "id", "dir": "asc" }],
    "limit": 100
  },
  "fields": [
    { "column": "quantity" },
    { "column": "unitPrice" },
    { "path": ["purchaseItem.productId>product.id"], "column": "name", "as": "product_name" },
    { "expr": { "op": "*", "args": [{ "column": "quantity" }, { "column": "unitPrice" }] }, "as": "amount" }
  ]
}
```

### 6.1. Top level

| Field | Description |
|---|---|
| `version` | always `1` |
| `alias` | source name: Latin letters, digits, `_`; in the template `{d.alias…}`; unique within a template |
| `kind` | `scalar` (one record, an object) or `list` (an array) |
| `source.table` | a table from the schema graph |
| `source.where` | conditions (6.3), optional |
| `source.orderBy` | sorting: `[{ column, path?, dir: 'asc'\|'desc' }]` or by a ready result field `[{ field: 'field_name', dir }]` (for example by a formula) |
| `source.limit` | maximum rows (not more than `maxRows`) |
| `fields` | result fields (6.2) |

`scalar` without conditions takes the first record of the table. `list` without conditions takes all rows (up to the limit).

### 6.2. Fields

| Kind | Example | Result |
|---|---|---|
| Column | `{ "column": "number" }` | key `number` |
| Through a relation | `{ "path": ["purchase.supplierId>supplier.id"], "column": "name", "as": "supplier_name" }` | the value of a column of the related table under the name `as` |
| Formula | `{ "expr": { "op": "*", "args": [{ "column": "quantity" }, { "column": "unitPrice" }] }, "as": "amount" }` | a number; operations `+ - * /`, up to 12 nodes and 4 levels of nesting, numeric columns only |
| Nested rows (Word) | `{ "as": "items", "children": { "via": "<o2m relation>", "fields": [ … ] } }` | an array of child records inside a row; a one-to-many (`o2m`) relation that starts in the source table; only columns and formulas inside |
| Total (obsolete) | `{ "agg": "sum", "column": "x", "as": "sum_x" }` | `count/sum/avg/min/max`; the panel no longer creates them, and JSON mode does not support them |

- `path` is a chain of many-to-one relations (`table.column>target.column`) from the graph. Relation identifiers are returned by `GET /schema`. The graph knows relations of three kinds: `m2o`, `o2m`, `m2m` (through a link table); `path` and the panel use only `m2o`.
- For a field through a relation the panel sets `as` by the rule "target table name_column" (for example `supplier_name`); names of nested relations are joined.
- The `label` property of a field is ignored by the server (only the panel reads it).

### 6.3. Conditions (`where`)

A condition: `{ "column", "path"?, "op", "value" }`. Operations: `=`, `!=`, `<`, `<=`, `>`, `>=`, `like`, `ilike`, `in`, `between`, `is null`, `is not null`.

The value:

- a plain number/string/array (for `in`; a pair for `between`);
- a question at creation: `{ "param": "name", "label": "What to ask", "optional": false, "default": … }`;
- a relative date: `{ "relative": "month_start", "shift": { "months": -1 } }`. Anchors: `today`, `week_start`, `week_end`, `month_start`, `month_end`, `quarter_start`, `quarter_end`, `year_start`, `year_end`; the shift is in `days`, `months`, `years`.

Questions with the same name in all sources of a template are merged into one (the first description found wins). A required question that is not given causes the error 422 `Missing required parameters`.
`optional: true` removes the condition if the value did not come. If the column is a timestamp and the condition gives a day, the whole day in the generation time zone is taken.

### 6.4. Own attributes (`kind: "custom"`)

For data that is not in the database: a total computed in the application, a comment, a number from another system. Such an attribute is not tied to a table: the template author creates it by hand (tab "+ Свой" in the panel) and writes which key of the incoming JSON it reads. The JSON arrives whole, big and nested; the attribute only has to say which key to take from it.

```json
{ "version": 1, "alias": "total", "kind": "custom", "key": "ammount", "type": "value" }
```

- `alias` is the name in the template (`{d.total}`), `key` says where in the JSON the value lies. Two ways:
  - a **name** (no dots), for example `total`: the key is searched in the whole JSON at any depth, in objects and in arrays. The search goes by levels: the one closest to the start of the JSON wins; on one level the first in order. A key with an unsuitable value is skipped (a list needs an array, an object needs an object, a value needs a non-object). For example from `{"category":{"product":{"total":42}}}` the key `total` gives 42;
  - a **dotted path**, for example `category.product.total`: exactly that place, counted from the start of the JSON. The path is exact, there is no search: if nothing is at the path the place is empty. If the JSON has several equal names (`total` for one product and for another), write the path.
- The key of a top-level attribute is searched in the whole JSON; the key of an inner attribute only inside its parent (inside the object or one list row), and its path is counted from the parent too.
- `type`: `value` (text, number or true/false), `object` (`attrs` inside: its own attributes), `list` (an array of objects, `attrs` inside: what to take from each row). Attributes can be nested inside attributes (up to 8 levels).
- An inner attribute is described the same way: `{ "name": "city", "key": "address.city", "type": "value" }`, the key in the template is `{d.customer.city}`.

```json
{ "version": 1, "alias": "customer", "kind": "custom", "key": "customer", "type": "object",
  "attrs": [ { "name": "name", "key": "name", "type": "value" },
             { "name": "city", "key": "address.city", "type": "value" } ] }
```

Rules:

- A key missing in the JSON: an empty place (an empty value, an empty object, an empty list). No error.
- The value is inserted as it came, with no formatting (`1500.5` stays `1500.5`, a string stays a string).
- A `value` that arrives as an object or an array counts as empty.
- Database data never reaches such attributes: when generating from the database (without `data`) they are empty.
- The path key of a top-level attribute must not start with the name of a table source (both would read the same piece of JSON): the server returns an error on save. A name key is searched everywhere, including inside the blocks of table sources: a name like `number` may be found in `purchase.number`, so for common names write the path.
- A list in the document table is written as usual: `{d.rows[i].title}` and `{d.rows[i+1].title}` (two rows). A list inside an object: `{d.customer.items[i].x}`. The panel's "Insert table" button ("Вставить таблицу") makes a table for lists that are not inside another list; the server builds a list inside a list, but the panel does not insert keys for it by a button.
- Code: `server/bindings/custom.js` (validation, reading from the JSON, description), wired into `resolver.js` and `payload.js`.

### 6.5. Validation and safety

A source is validated when a template is saved (`PUT /templates/:id`) and separately (`POST /bindings/validate`): all tables, columns and relations must be in the graph. Values always go as query parameters,
raw SQL is never built from a source. Hidden and "sensitive" columns cannot get into a source.

## 7. Keys in the template

Carbone does the substitution. The data is available under the name `d`.

| What | How to write |
|---|---|
| A field of one record | `{d.purchase.number}` |
| A field through a relation | `{d.purchase.supplier_name}` (the name from `as`) |
| A table row | `{d.purchaseitem[i].product_name}` and in the **next** table row `{d.purchaseitem[i+1].product_name}` |
| A date | `{d.purchase.date:formatD(DD.MM.YYYY)}` |
| A number | `{d.purchaseitem[i].unitPrice:formatN(2)}` |
| A dictionary value | `{d.orders.status:convEnum(ORDERS_STATUS)}` |

Rules:

- **List keys (`[i]`) are written only inside a table row.** Take the header and any text outside a table from a "One record" source. A list key outside a table corrupts the document: Carbone inserts table rows into text. The server does not return such a document; it answers with a 500 error and an explanation (section 12).
- The table grows by the number of rows: the row with `[i]` is repeated, the second row with `[i+1]` is needed to recognise the loop.
- **Excel:** write numbers with `:formatN()` without parameters (otherwise Carbone writes the number as text); the cell format sets the look.
- The panel inserts all keys itself by column type (dates, numbers, dictionaries); you do not need to write them by hand.

## 8. JSON mode

`POST /templates/:id/generate` with the field `data` generates the document from the request and does not read the database. The template's sources then describe **which data is expected and which fields to use** (the ticks in the panel work as a filter).

Rules:

- the key in `data` = the source's `alias`; "One record" is an object, "List" is an array of objects;
- a field through a relation lies in a nested object **named after the target table**: `supplier: { name: … }` for the relation `purchase.supplierId>supplier.id`; a chain of two relations is two levels of nesting;
- nested rows (`children`) lie as an array under the name of the target table;
- only the fields ticked in the source are taken; the rest is ignored;
- formulas are calculated on the server from the row's numbers (division by zero or an empty value gives empty);
- a day without time (`2026-11-17`) is read as noon UTC so the time zone does not shift the date;
- conditions (`where`) and questions are not used in this mode;
- own attributes (6.4) read values from anywhere in `data` (by key name or by a dotted path), not from a block named like the attribute; a missing key gives an empty place, not an error;
- totals (`agg`) are not calculated: answer 422 `unsupported`.

Errors: 422 with the field `missing` (a list of missing paths like `purchase.supplier.name`, `purchaseitem[0].quantity`) and `unsupported` (unsupported or wrong type, for example "a list must be an array").
The exact set of fields and an example for a template come from `GET /templates/:id/payload`.

Example:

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

## 9. API reference

All paths are relative to the mount point (`/docgen`). Bodies and responses are JSON unless stated otherwise. The module has no authentication.

### Health and schema

| Request | Description |
|---|---|
| `GET /health` | `{ "ok": true }` if the module is alive and the database answers |
| `GET /schema` | schema description for the panel: `{ schema, tables, warnings }`; a table has `name`, `label`, `primaryKey`, `columns` (`name`, `label`, `type`, `ref`, `pk`, `dict`) and `relations` (`id`, `kind`: `m2o`/`o2m`/`m2m`, `to`, `label`) |
| `POST /schema/refresh` | re-read the project schema, the response is like `GET /schema` |

### Categories

| Request | Description |
|---|---|
| `GET /categories` | list of `{ id, parent_id, name, sort_order }` |
| `POST /categories` | body `{ name, parent_id?, sort_order? }` → 201 |
| `PUT /categories/:id` | change `name`, `parent_id`, `sort_order`; a category cannot be its own parent |
| `DELETE /categories/:id` | → 204; the category's templates are left without a category |

### Templates

| Request | Description |
|---|---|
| `GET /templates?category_id=` | list: `id, category_id, name, description, kind, file_rev, has_file, updated_at, formats` |
| `POST /templates` | body `{ name, kind: 'docx'|'xlsx', category_id?, description? }` → 201, the template object |
| `GET /templates/:id` | the template: fields as above + `bindings` and `params` (questions at creation: `name`, `label`, `type`, `table`, `column`, `refTable`, `multiple`, `optional`, `default`) |
| `PUT /templates/:id` | change `name`, `description`, `category_id`, `bindings`; sources are validated, on error 400 `{ error, errors: [...] }` |
| `DELETE /templates/:id` | delete the template and its file → 204 |
| `PUT /templates/:id/file` | body: the file itself (`Content-Type: application/octet-stream`); it is checked to be a zip → `{ file_rev }` |
| `GET /templates/:id/file` | download the template file; 404 if there is no file yet |
| `GET /templates/:id/payload` | what JSON mode expects: `{ id, name, kind, formats, sources: [{ alias, kind, expects, fields }], example }` |

### Generating a document

`POST /templates/:id/generate`

```json
{
  "format": "docx",
  "params": { "id": 1 },
  "data": { },
  "lang": "en",
  "timezone": "Asia/Ashgabat"
}
```

| Field | Description |
|---|---|
| `format` | the template's format by default. Allowed: for docx `docx`, `pdf`; for xlsx `xlsx`, `pdf`, `csv` |
| `params` | answers to the template's questions (database mode) |
| `data` | if present, JSON mode (section 8), `params` are not needed |
| `lang`, `timezone` | language and time zone of formats (`en` and the module setting by default) |

Response: a file with the format's `Content-Type` and `Content-Disposition` (the name comes from the template name, non-Latin names are supported).

### Sources

| Request | Description |
|---|---|
| `POST /bindings/validate` | body: an array of sources or `{ binding }` → `{ errors, params }` |
| `POST /bindings/preview` | body `{ binding, params?, limit? }` → rows for checking (not more than 50) |
| `POST /options` | body `{ table, column, search?, values?, limit? }` → `{ kind: 'record'|'distinct', table, options: [{ value, label }], truncated }`; up to 200 options, for dropdowns |
| `GET /assets/combobox.js` | the panel's dropdown script, can be included on your own pages |

### Editor

| Request | Description |
|---|---|
| `GET /editor/:id` | the editor page (if there is no file an empty document is created); works if `editor.documentServerUrl` is set |
| `GET /editor/:id/plugin/config.json`, `…/index.html`, other plugin files | serves the plugin (with CORS headers) |
| `POST /editor/:id/callback` | the editor sends saves here; the response is `{ "error": 0 }` or `{ "error": 1 }` |

### Error codes

The error body: `{ "error": "text" }` plus extra fields.

| Code | When |
|---|---|
| 400 | wrong body, the format does not fit the template, invalid sources (`errors`), wrong value, invalid JSON |
| 404 | template/category/file not found |
| 409 | the template has no file yet |
| 413 | body too large |
| 422 | the template's questions are missing (`missing`) or data is missing in the JSON (`missing`, `unsupported`) |
| 500 | generation error (`RenderError`, including a corrupt document) or an internal error |

## 10. ONLYOFFICE editor

It is enabled if `editor.documentServerUrl` (`DOCS_URL`) is set.

- **Opening.** `GET /editor/:id` returns a page that loads the Document Server `api.js` and starts the editor. The configuration is signed with a JWT (`jwtSecret`, the header is `Authorization` by default).
  The editor downloads the document from `hostUrlForDocumentServer + /templates/:id/file` (so it must be reachable **from** the Document Server).
- **Saving.** The editor sends statuses to `POST /editor/:id/callback`; on `2` (everyone closed) and `6` (forced save) the module downloads the file and saves it as a new version (`file_rev + 1`).
  The request signature is checked, the download address must belong to the configured Document Server (otherwise an error), and the file must be a zip.
  The Document Server pushes the file only about 30–40 seconds after the editor is closed; generating right after editing may still use the old file.
- **Plugin.** The plugin with GUID `asc.{8B5F1A2E-6C3D-4E7A-9F10-2D4B6A8C0E13}` starts automatically; `config.json` is built for each template. The editor and the plugin are on different addresses, so the module serves the plugin files with CORS.
- **Secret.** `JWT_SECRET` in the module must equal the secret in the Document Server's `local.json` (`browser`, `inbox`, `outbox`, `session`), see INSTALL.md (step 4).
- **Private addresses.** If the module and the Document Server are on a local network, the Document Server settings must allow `allowPrivateIPAddress` and `allowMetaIPAddress`, otherwise the document will not open or save.

## 11. The "Data" plugin

A panel on the right in the editor; it runs in the editor's iframe and calls the module API. The interface language is Russian (button names below are given in Russian with a translation).

Files: `plugin.js` (interface and logic), `tags.js` (pure functions without DOM: formats, key names), `combobox.js` (a dropdown with search), `index.html`, `style.css`.

What it can do:

- Tab **"Источники" (Sources)**: the block "what we ask when creating a document" (all template questions, equal ones merged), the date and number format setting for inserted keys, source cards. A card has: buttons with fields (they insert a key at the cursor), "Вставить таблицу" (insert table: a table with a growing row; in Excel with numeric formats), "Вставить как список" (insert as list, Word), "Изменить" (edit), "Данные" (data: preview), "Удалить" (delete). For sources with nested rows a special table is inserted.
- Tab **"+ Новый" (+ New)**: the source form. Table, type ("Список" list / "Одна запись" one record), name, fields (a tree with hops along many-to-one relations), calculated fields (the button "Колонка «Сумма»: Количество × Цена" adds one in a click), the block **"Чьи данные?" (whose data?)** (a list takes the rows of a record of another "One record" source, finding the relation between the tables itself; a shared question is put into both), conditions (each can be "choose when creating the document" or "always this value"; the default is choosing at creation), order and limit, "Проверить" (check: shows real rows), "Сохранить" (save).
- Editing a saved source restores the form (conditions, relations, formulas); the type of a saved source cannot be changed, recreate it. The form can neither create nor edit nested rows (if a source contains them they disappear on save; the panel warns).
- The question "which record" for a "One record" is by default chosen at document creation.
- Tab **"+ Свой" (+ Own)**: an own attribute (6.4). Fields: name in the template, key in the JSON (a name searched in the whole JSON, or a dotted path; empty = the same as the name), type (value / object / list). For an object and a list, inner attributes are added by the same principle and can be nested further. Under the form it shows exactly what is searched in the JSON (by name or by path), updated as you type. On the "Источники" tab such an attribute has its own card: key buttons, "Вставить таблицу" for a list, "Ключи в JSON" (keys in JSON), "Изменить" (the name cannot be changed), "Удалить". No format is applied: the value is inserted as it came.

Insertion into the document goes through the ONLYOFFICE plugin API (`PasteText`, `PasteHtml`, `callCommand` for xlsx). After an insert ONLYOFFICE may swallow the trailing line break.

Totals computed by your program: pass them in the JSON and take them with an own attribute: the server does not calculate totals.

Obsolete: totals (sum, count) were removed from the panel; totals saved earlier disappear with a warning when the source is opened.

## 12. Generation and PDF

1. The data is collected (database or JSON), `renderer.render({ template, kind, data, format, lang, timezone, enums })`.
2. Carbone fills in the keys; value dictionaries are passed as `enum` for `:convEnum`.
3. For `pdf` and `csv` Carbone uses LibreOffice (it looks for `soffice.bin` in PATH and typical folders, or `DOCGEN_LIBREOFFICE_DIR`/`libreOfficeDir`). docx and xlsx work without it.
4. For docx the result goes through `sanitizeDocx`: tables without rows and "orphaned" service relations are removed, then `assertSound` checks it. If table rows ended up inside text or the table tags are not balanced, generation ends with a 500 error and an explanation (list keys `[i]` outside a table), instead of returning a file that will not open in Word.
5. The server returns the file as an attachment.

## 13. Security

- **No authentication.** Protect the mount point in the host project (especially requests to `/templates`, `/generate`, `/options`, `/bindings/preview`: they read data).
- **SQL.** Identifiers only from the schema graph, values only as parameters, raw SQL is not accepted. Hidden and "sensitive" columns (password, secret, token, hash…) are unavailable, excluded tables are invisible.
- **Files.** Storage keys are checked (no escaping the folder), upload requires a zip container, writing goes to a temporary file followed by a rename.
- **Editor.** JWT signing, callback signature check, downloading only from the address of the configured Document Server.
- **DB errors** do not reveal internals (`Invalid value`).
- **The project is responsible for:** the `JWT_SECRET` secret, DB access, access to the template folder, backups.

## 14. Extending

### 14.1. Your own file storage

Pass `storage` with four methods:

```js
{
  newKey: (ext) => 'unique-key.' + ext,   // keys: Latin letters, digits, . _ -
  put: async (key, buffer) => {},
  get: async (key) => Buffer,
  remove: async (key) => {},
}
```

A model: `server/storage/localFs.js`.

### 14.2. Your own generation engine

Pass `renderer` with the methods `render({ template, kind, data, format, lang, timezone, enums })` → `{ buffer, mime, ext }` and, optionally, `close()`. The rest of the code does not use the engine. This is needed, for example, to replace Carbone (see the license in section 15).

### 14.3. A new kind of field or condition

1. Validation: `server/bindings/resolver.js` (`validateBinding`, `OPS`, `AGGS`).
2. Execution in the DB: the same file (`resolveAll`, SQL building).
3. JSON mode: `server/bindings/payload.js` (`buildRow`, `describePayload`).
4. The panel: `plugin/plugin.js` (the form, `buildBinding`, `formFromBinding`) and `plugin/tags.js` (key names and formats).

### 14.4. Relations without foreign keys

Describe them in `schema.relations`; the graph adds them as ordinary relations.

## 15. Limits, what is not verified, licenses

Limits:

- The module has no authentication and no template management interface (list, upload, generation); the host project builds them.
- A source in the panel can be changed, but its type ("One record"/"List") cannot: recreate it.
- Hops along relations inside a row are only many-to-one. Many-to-many is not supported in sources. Nested rows (one-to-many, Word) are supported by the server and by table insertion, but cannot be created in the panel form (only through the API).
- `numeric`/`bigint` types are returned as numbers (very high-precision money needs a string mode).
- Composite foreign keys are not supported.
- Totals (sum, count) are not supported; a formula in a row (quantity × price) is calculated.
- A list key outside a table gives a generation error.

What was verified by hand on a live ONLYOFFICE (on Windows): opening a template, the panel, inserting keys and a table, saving, generating docx and PDF, generating from JSON.
What is **not verified**: running on a Linux server with ONLYOFFICE, and the finished docx in Microsoft Word itself (the structure was checked by XML).

Licenses (not legal advice):

- **Carbone Community** (CCL): free as part of a larger product. You must not offer "a document generator as a service" or make derivative works of Carbone. The engine is moved out to `server/render/renderer.js` and can be replaced (14.2).
- **ONLYOFFICE Docs Community**: AGPL v3 plus additional terms; for closed commercial projects the license question is not settled and must be clarified with ONLYOFFICE or a lawyer.
