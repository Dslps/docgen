'use strict';

/**
 * Reads the structure of a Postgres schema straight from the catalogs.
 * Nothing in the host project has to be migrated or annotated for this to work.
 *
 * Returns plain data: { tables, foreignKeys }.
 */

const TABLES_SQL = `
  SELECT c.relname AS name, c.relkind AS kind
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = $1
    AND c.relkind IN ('r', 'p', 'v', 'm')
  ORDER BY c.relname
`;

const COLUMNS_SQL = `
  SELECT c.relname AS table_name,
         a.attname AS name,
         format_type(a.atttypid, a.atttypmod) AS type,
         t.typname AS type_name,
         NOT a.attnotnull AS nullable,
         a.attnum AS position
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_type t ON t.oid = a.atttypid
  WHERE n.nspname = $1
    AND c.relkind IN ('r', 'p', 'v', 'm')
    AND a.attnum > 0
    AND NOT a.attisdropped
  ORDER BY c.relname, a.attnum
`;

const PRIMARY_KEYS_SQL = `
  SELECT c.relname AS table_name,
         array_agg(a.attname::text ORDER BY k.ord) AS columns
  FROM pg_index i
  JOIN pg_class c ON c.oid = i.indrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
  JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
  WHERE i.indisprimary AND n.nspname = $1
  GROUP BY c.relname
`;

const FOREIGN_KEYS_SQL = `
  SELECT con.conname AS name,
         cl.relname AS table_name,
         rcl.relname AS ref_table,
         rns.nspname AS ref_schema,
         array_agg(a.attname::text ORDER BY k.ord) AS columns,
         array_agg(ra.attname::text ORDER BY k.ord) AS ref_columns
  FROM pg_constraint con
  JOIN pg_class cl ON cl.oid = con.conrelid
  JOIN pg_namespace ns ON ns.oid = cl.relnamespace
  JOIN pg_class rcl ON rcl.oid = con.confrelid
  JOIN pg_namespace rns ON rns.oid = rcl.relnamespace
  CROSS JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY AS k(attnum, refattnum, ord)
  JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
  JOIN pg_attribute ra ON ra.attrelid = con.confrelid AND ra.attnum = k.refattnum
  WHERE con.contype = 'f' AND ns.nspname = $1
  GROUP BY con.conname, cl.relname, rcl.relname, rns.nspname
  ORDER BY cl.relname, con.conname
`;

/**
 * @param {{ query: Function }} db  a pg Pool or Client
 * @param {string} schema           Postgres schema to read (default "public")
 */
async function introspect(db, schema = 'public') {
  const [tables, columns, pks, fks] = await Promise.all([
    db.query(TABLES_SQL, [schema]),
    db.query(COLUMNS_SQL, [schema]),
    db.query(PRIMARY_KEYS_SQL, [schema]),
    db.query(FOREIGN_KEYS_SQL, [schema]),
  ]);

  const pkByTable = new Map(pks.rows.map((r) => [r.table_name, r.columns]));

  const result = new Map();
  for (const t of tables.rows) {
    result.set(t.name, {
      name: t.name,
      isView: t.kind === 'v' || t.kind === 'm',
      primaryKey: pkByTable.get(t.name) || [],
      columns: [],
    });
  }
  for (const c of columns.rows) {
    const table = result.get(c.table_name);
    if (!table) continue;
    table.columns.push({
      name: c.name,
      type: c.type,
      typeName: c.type_name,
      nullable: c.nullable,
    });
  }

  const foreignKeys = fks.rows
    // foreign keys pointing outside the scanned schema cannot be traversed
    .filter((r) => r.ref_schema === schema)
    .map((r) => ({
      name: r.name,
      table: r.table_name,
      columns: r.columns,
      refTable: r.ref_table,
      refColumns: r.ref_columns,
    }));

  return { schema, tables: [...result.values()], foreignKeys };
}

module.exports = { introspect };
