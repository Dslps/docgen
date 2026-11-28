-- docgen module tables. They live in their own Postgres schema and have NO foreign keys
-- to the host project's tables, so the module never couples to (or breaks) the host schema.

CREATE SCHEMA IF NOT EXISTS docgen;

CREATE TABLE IF NOT EXISTS docgen.template_categories (
  id         serial PRIMARY KEY,
  parent_id  integer REFERENCES docgen.template_categories(id) ON DELETE SET NULL,
  name       text NOT NULL,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS docgen.templates (
  id          serial PRIMARY KEY,
  category_id integer REFERENCES docgen.template_categories(id) ON DELETE SET NULL,
  name        text NOT NULL,
  description text,
  kind        text NOT NULL CHECK (kind IN ('docx', 'xlsx')),
  file_key    text,                                  -- key in the storage adapter; NULL until a file is uploaded
  file_rev    integer NOT NULL DEFAULT 0,            -- bumped on every file save (editor callbacks, uploads)
  bindings    jsonb NOT NULL DEFAULT '[]'::jsonb,    -- array of binding objects (format version 1)
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS templates_category_idx ON docgen.templates (category_id);
