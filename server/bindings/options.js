'use strict';

/**
 * "Value options": the lists a user picks from instead of typing ids.
 *
 *   listOptions(db, graph, { table, column, search, values, limit })
 *     -> { kind: 'record' | 'distinct', table, options: [{ value, label }], truncated }
 *
 * - the column is the "many" side of a foreign key (orders.client_id)  -> the records of the related table
 *   (value = the referenced column, label = a readable name of the record: "Орлов Иван")
 * - the column is the single primary key of its table (employees.id)    -> the records of the table itself
 * - any other column (orders.status)                                    -> its distinct values
 *
 * How a record is named: `schema.labels.display[table]` ("{last_name} {first_name}"), otherwise guessed from the columns.
 * Only identifiers known to the schema graph are used (never raw input), values are bound parameters.
 */

const { quoteIdent, makeTypeParsers } = require('./resolver');

const MAX_LIMIT = 200;
const NAME_LIKE = ['name', 'title', 'label', 'full_name', 'number', 'code', 'sku', 'email'];
const TEXT = /^(text|character|varchar|citext|name|uuid)/i;

class OptionsError extends Error {}

/** Columns used in a display template: "{last_name} {first_name}" -> ['last_name', 'first_name'] */
const templateColumns = (tpl) => [...String(tpl).matchAll(/\{(\w+)\}/g)].map((m) => m[1]);

/** The display template of a table: configured, or guessed (never uses hidden columns). */
function displayTemplate(graph, table) {
  const configured = ((graph.labels || {}).display || {})[table];
  const t = graph.table(table);
  const usable = (name) => t.columns.some((c) => c.name === name && !c.hidden);
  if (configured) {
    const cols = templateColumns(configured);
    if (cols.length && cols.every(usable)) return configured;
  }
  if (usable('last_name') && usable('first_name')) return '{last_name} {first_name}';
  const byName = NAME_LIKE.find(usable);
  if (byName) return `{${byName}}`;
  const text = t.columns.find((c) => !c.hidden && TEXT.test(c.type) && !t.primaryKey.includes(c.name));
  if (text) return `{${text.name}}`;
  return `{${t.primaryKey[0] || t.columns.find((c) => !c.hidden).name}}`;
}

const renderLabel = (tpl, row) => tpl.replace(/\{(\w+)\}/g, (_, c) => (row[c] == null ? '' : String(row[c]))).replace(/\s+/g, ' ').trim();

/** Where the options of table.column come from. */
function sourceOf(graph, table, column) {
  const t = graph.table(table);
  const col = t.columns.find((c) => c.name === column);
  if (!col || col.hidden) throw new OptionsError(`Unknown column "${table}.${column}"`);
  const edge = (graph.outgoing.get(table) || []).find((e) => e.kind === 'm2o' && e.fromColumn === column);
  if (edge) return { kind: 'record', table: edge.to, valueColumn: edge.toColumn };
  if (t.primaryKey.length === 1 && t.primaryKey[0] === column) return { kind: 'record', table, valueColumn: column };
  return { kind: 'distinct', table, valueColumn: column };
}

async function listOptions(db, graph, { table, column, search, values, limit } = {}) {
  if (!table || !column) throw new OptionsError('table and column are required');
  if (!graph.tables.has(table) || graph.table(table).isPivot) throw new OptionsError(`Unknown table "${table}"`);
  const src = sourceOf(graph, table, column);
  const max = Math.min(Math.max(Number(limit) || 50, 1), MAX_LIMIT);
  const types = makeTypeParsers({ numericAsNumber: true });
  const params = [];
  const bind = (v) => { params.push(v); return `$${params.length}`; };
  const q = (s) => quoteIdent(s);

  let sql;
  let countSql;
  let render;
  if (src.kind === 'record') {
    const tpl = displayTemplate(graph, src.table);
    const cols = [...new Set(templateColumns(tpl))];
    const select = [`${q(src.valueColumn)} AS __value`, ...cols.map((c) => `${q(c)} AS ${q(c)}`)];
    const where = [`${q(src.valueColumn)} IS NOT NULL`];
    if (Array.isArray(values) && values.length) where.push(`${q(src.valueColumn)}::text = ANY(${bind(values.map(String))}::text[])`);
    if (search) where.push(`(${cols.map((c) => `${q(c)}::text ILIKE ${bind(`%${String(search).replace(/[\\%_]/g, '\\$&')}%`)}`).join(' OR ')})`);
    sql = `SELECT ${select.join(', ')} FROM ${q(src.table)} WHERE ${where.join(' AND ')} ORDER BY ${cols.map((c) => q(c)).join(', ')} LIMIT ${max + 1}`;
    countSql = `SELECT count(*)::int AS n FROM ${q(src.table)} WHERE ${where.join(' AND ')}`;
    render = (row) => ({ value: row.__value, label: renderLabel(tpl, row) || String(row.__value) });
  } else {
    const where = [`${q(src.valueColumn)} IS NOT NULL`];
    if (Array.isArray(values) && values.length) where.push(`${q(src.valueColumn)}::text = ANY(${bind(values.map(String))}::text[])`);
    const dictMap = graph.valueLabels(src.table, src.valueColumn) || {};
    if (search) {
      const needle = String(search).toLowerCase();
      const byName = Object.keys(dictMap).filter((k) => String(dictMap[k]).toLowerCase().includes(needle));
      const like = `${q(src.valueColumn)}::text ILIKE ${bind(`%${String(search).replace(/[\\%_]/g, '\\$&')}%`)}`;
      where.push(byName.length ? `(${like} OR ${q(src.valueColumn)}::text = ANY(${bind(byName)}::text[]))` : like);
    }
    sql = `SELECT DISTINCT ${q(src.valueColumn)} AS __value FROM ${q(src.table)} WHERE ${where.join(' AND ')} ORDER BY 1 LIMIT ${max + 1}`;
    countSql = `SELECT count(DISTINCT ${q(src.valueColumn)})::int AS n FROM ${q(src.table)} WHERE ${where.join(' AND ')}`;
    const dict = graph.valueLabels(src.table, src.valueColumn) || {};
    render = (row) => ({ value: row.__value, label: dict[row.__value] || (row.__value instanceof Date ? row.__value.toISOString() : String(row.__value)) });
  }

  const { rows } = await db.query({ text: sql, values: params, types });
  const truncated = rows.length > max;
  const result = { kind: src.kind, table: src.table, options: rows.slice(0, max).map(render), truncated };
  // when the list is cut, say how many there are in total ("shown 30 of 412")
  if (truncated) result.total = (await db.query({ text: countSql, values: params })).rows[0].n;
  return result;
}

module.exports = { listOptions, displayTemplate, OptionsError };
