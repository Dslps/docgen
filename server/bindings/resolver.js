'use strict';

/**
 * Binding resolver.
 *
 * A binding describes WHERE a piece of template data comes from, as plain JSON (version 1):
 *
 * {
 *   "version": 1,
 *   "alias": "director",                      // key used in the template: {d.director.first_name}
 *   "kind": "scalar" | "list",                // one row (object) or many rows (array for table loops)
 *   "source": {
 *     "table": "users",
 *     "where": [                              // optional
 *       { "column": "id", "op": "=", "value": 1 },
 *       { "path": ["products.subcategory_id>subcategories.id"], "column": "category_id",
 *         "op": "=", "value": { "param": "category" } }   // ask the user at generation time
 *     ],
 *     "orderBy": [{ "column": "name", "dir": "asc" }],    // optional, may use "path" too
 *     "limit": 100                                         // optional
 *   },
 *   "fields": [
 *     { "column": "first_name" },
 *     { "path": ["users.role_id>roles.id"], "column": "name", "as": "role_name" }
 *   ]
 * }
 *
 * "path" is a chain of many-to-one relation ids taken from the schema graph
 * (that is how a binding "jumps" from users to roles, from products to categories, ...).
 *
 * Safety: every table / column / relation is looked up in the SchemaGraph (which only contains
 * what introspection found, minus excluded and sensitive columns). Values are always bound
 * parameters. Raw SQL never comes from a binding.
 */

const { types: pgTypes } = require('pg');
const { SchemaError } = require('../schema/graph');
const { validateCustom, resolveCustom } = require('./custom');

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const OPS = new Set(['=', '!=', '<', '<=', '>', '>=', 'like', 'ilike', 'in', 'between', 'is null', 'is not null']);
const DEFAULT_MAX_ROWS = 10000;
const AGGS = new Set(['count', 'sum', 'avg', 'min', 'max']);
const ARITH = new Set(['+', '-', '*', '/']);   // formula fields: arithmetic over numeric columns of one row
const EXPR_MAX_NODES = 12;
const EXPR_MAX_DEPTH = 4;
const NUMERIC_TYPE = /^(smallint|integer|bigint|numeric|decimal|real|double precision|money|int\d?)\b/i;
const TIMESTAMP_TYPE = /^timestamp/i;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const ANCHORS = new Set(['today', 'week_start', 'week_end', 'month_start', 'month_end', 'quarter_start', 'quarter_end', 'year_start', 'year_end']);

class BindingError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'BindingError';
    this.details = details;
  }
}

class ParamError extends Error {
  constructor(missing) {
    super(`Missing required parameters: ${missing.join(', ')}`);
    this.name = 'ParamError';
    this.missing = missing;
  }
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

/**
 * A date computed when the document is generated:  { relative: 'month_start', shift: { months: -1 } }
 * = "the reference day (today) moved by `shift`, then snapped to the start of its month". Anchors: see ANCHORS.
 */
const isRelativeDate = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && typeof v.relative === 'string';

function checkRelativeDate(v, where, errors) {
  if (!ANCHORS.has(v.relative)) errors.push(`${where}: unknown relative date "${v.relative}"`);
  const shift = v.shift || {};
  for (const [unit, n] of Object.entries(shift)) {
    if (!['days', 'months', 'years'].includes(unit) || !Number.isInteger(n)) errors.push(`${where}: shift must be integers in days / months / years`);
  }
}

/** Today's calendar date in a time zone, as 'YYYY-MM-DD'. */
function todayIn(timeZone, now) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timeZone || undefined, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now || new Date());
  return parts;
}

function resolveRelativeDate(spec, options = {}) {
  const [y, m, d] = todayIn(options.timezone, options.now).split('-').map(Number);
  const shift = spec.shift || {};
  // work in UTC so the arithmetic is independent of the server's own time zone
  let date = new Date(Date.UTC(y + (shift.years || 0), m - 1 + (shift.months || 0), d));
  if (shift.days) date = new Date(date.getTime() + shift.days * 86400000);
  const Y = date.getUTCFullYear();
  const M = date.getUTCMonth();
  const D = date.getUTCDate();
  const dow = (date.getUTCDay() + 6) % 7; // Monday = 0
  const make = (yy, mm, dd) => new Date(Date.UTC(yy, mm, dd));
  const out = {
    today: date,
    week_start: make(Y, M, D - dow),
    week_end: make(Y, M, D - dow + 6),
    month_start: make(Y, M, 1),
    month_end: make(Y, M + 1, 0),
    quarter_start: make(Y, M - (M % 3), 1),
    quarter_end: make(Y, M - (M % 3) + 3, 0),
    year_start: make(Y, 0, 1),
    year_end: make(Y, 12, 0),
  }[spec.relative];
  return out.toISOString().slice(0, 10);
}

const isParamRef = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && typeof v.param === 'string';

// ---------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------

/** Name of a field in the data handed to the template: explicit "as", else the column, else "sum_price" for a total. */
function outputName(f) {
  if (f.as) return f.as;
  if (f.expr !== undefined) return f.agg ? `${f.agg}_expr` : undefined;
  if (f.agg) return `${f.agg}_${f.column || 'rows'}`;
  return f.column;
}

function checkPath(graph, startTable, path, where, errors) {
  let current = startTable;
  for (const edgeId of path || []) {
    let edge;
    try {
      edge = graph.edge(edgeId);
    } catch (e) {
      errors.push(`${where}: ${e.message}`);
      return null;
    }
    if (edge.kind !== 'm2o') {
      errors.push(`${where}: relation "${edgeId}" is ${edge.kind}; only many-to-one steps can be used inside a row (use a list binding for the other direction)`);
      return null;
    }
    if (edge.from !== current) {
      errors.push(`${where}: relation "${edgeId}" does not start at table "${current}"`);
      return null;
    }
    current = edge.to;
  }
  return current;
}

/**
 * @returns {{ errors: string[], params: object[] }}
 */
function validateBinding(graph, binding) {
  const errors = [];
  const params = [];
  if (!binding || typeof binding !== 'object') return { errors: ['binding must be an object'], params };
  // own attributes read the request JSON, not the database: they have no table, fields or parameters
  if (binding.kind === 'custom') return validateCustom(binding);

  if (binding.version !== 1) errors.push(`unsupported binding version "${binding.version}"`);
  if (typeof binding.alias !== 'string' || !IDENT.test(binding.alias)) errors.push('alias must match [A-Za-z_][A-Za-z0-9_]*');
  if (!['scalar', 'list'].includes(binding.kind)) errors.push('kind must be "scalar" or "list"');

  const source = binding.source || {};
  let rootOk = true;
  try {
    graph.table(source.table);
  } catch (e) {
    errors.push(`source: ${e.message}`);
    rootOk = false;
  }
  if (!rootOk) return { errors, params };

  const checkColumnRef = (ref, where) => {
    const end = checkPath(graph, source.table, ref.path, where, errors);
    if (end === null) return null;
    try {
      graph.column(end, ref.column);
    } catch (e) {
      errors.push(`${where}: ${e.message}`);
      return null;
    }
    return end;
  };

  (source.where || []).forEach((cond, i) => {
    const where = `where[${i}]`;
    const end = checkColumnRef(cond, where);
    if (!OPS.has(cond.op)) errors.push(`${where}: unsupported operator "${cond.op}"`);
    const needsValue = cond.op !== 'is null' && cond.op !== 'is not null';
    if (needsValue && cond.value === undefined) errors.push(`${where}: value is required`);
    if (cond.op === 'between' && !(Array.isArray(cond.value) && cond.value.length === 2)) {
      errors.push(`${where}: "between" needs a value [from, to]`);
    }
    const refs = cond.op === 'between' && Array.isArray(cond.value) ? cond.value : [cond.value];
    for (const ref of refs) {
      if (isRelativeDate(ref)) checkRelativeDate(ref, where, errors);
      if (isParamRef(ref)) {
        if (!IDENT.test(ref.param)) errors.push(`${where}: invalid parameter name "${ref.param}"`);
        if (end) {
          const col = graph.table(end).columns.find((c) => c.name === cond.column);
          const pk = graph.table(end).primaryKey;
          params.push({
            name: ref.param,
            label: ref.label || ref.param,
            type: col ? col.type : 'text',
            table: end,
            column: cond.column,
            // a picker for the user: either the table this FK points to, or the table itself when filtering by its own key
            refTable: col ? (graph.referencedTable(end, cond.column) || (pk.length === 1 && pk[0] === cond.column ? end : null)) : null,
            multiple: cond.op === 'in',
            optional: !!ref.optional,
            default: ref.default,
          });
        }
      }
    }
  });

  const outputNames = new Set((binding.fields || []).map((f) => outputName(f)));
  (source.orderBy || []).forEach((o, i) => {
    if (o.field !== undefined) { // sort by an output field (needed for totals)
      if (!outputNames.has(o.field)) errors.push(`orderBy[${i}]: unknown output field "${o.field}"`);
    } else checkColumnRef(o, `orderBy[${i}]`);
    if (o.dir !== undefined && !['asc', 'desc'].includes(String(o.dir).toLowerCase())) errors.push(`orderBy[${i}]: dir must be asc or desc`);
  });

  if (source.limit !== undefined && !(Number.isInteger(source.limit) && source.limit > 0)) errors.push('limit must be a positive integer');

  if (!Array.isArray(binding.fields) || binding.fields.length === 0) {
    errors.push('fields must be a non-empty array');
  } else {
    const seen = new Set();
    // formula: a number, a column {column, path?} or {op: + - * /, args: [formula, formula, ...]}
    const checkExpr = (e, where, ctx, depth) => {
      ctx.nodes += 1;
      if (ctx.nodes > EXPR_MAX_NODES) { if (!ctx.tooBig) errors.push(`${where}: the formula is too long (at most ${EXPR_MAX_NODES} parts)`); ctx.tooBig = true; return; }
      if (depth > EXPR_MAX_DEPTH) { errors.push(`${where}: the formula is nested too deeply`); return; }
      if (typeof e === 'number') {
        if (!Number.isFinite(e)) errors.push(`${where}: a number in the formula must be finite`);
      } else if (e && typeof e === 'object' && !Array.isArray(e) && e.op !== undefined) {
        if (!ARITH.has(e.op)) errors.push(`${where}: unsupported operation "${e.op}" (use + - * /)`);
        if (!Array.isArray(e.args) || e.args.length < 2 || e.args.length > 4) errors.push(`${where}: "${e.op}" needs 2 to 4 arguments`);
        else e.args.forEach((arg) => checkExpr(arg, where, ctx, depth + 1));
      } else if (e && typeof e === 'object' && !Array.isArray(e) && typeof e.column === 'string') {
        const end = checkColumnRef(e, where);
        if (end) {
          const col = graph.table(end).columns.find((c) => c.name === e.column);
          if (col && !NUMERIC_TYPE.test(col.type)) errors.push(`${where}: column "${e.column}" is not numeric, a formula works with numbers only`);
        }
      } else errors.push(`${where}: a formula part must be a number, a column or {op, args}`);
    };
    binding.fields.forEach((f, i) => {
      const where = `fields[${i}]`;
      if (f.children !== undefined) {
        // rows nested in a row: each record carries the list of its child records ({d.orders[i].items[i].name})
        const c = f.children || {};
        if (f.column !== undefined || f.expr !== undefined || f.agg !== undefined) errors.push(`${where}: nested rows cannot be combined with column, expr or agg`);
        if (typeof f.as !== 'string') errors.push(`${where}: nested rows need "as" (their name in the document)`);
        let edge = null;
        try { edge = graph.edge(c.via); } catch (e) { errors.push(`${where}: ${e.message}`); }
        if (edge) {
          if (edge.kind !== 'o2m' || edge.from !== source.table) errors.push(`${where}: "${c.via}" must be a one-to-many relation that starts at "${source.table}"`);
          else if (!Array.isArray(c.fields) || c.fields.some((x) => x.agg !== undefined || x.children !== undefined)) errors.push(`${where}: nested rows take plain columns and formulas only`);
          else errors.push(...validateBinding(graph, { version: 1, alias: 'nested', kind: 'list', source: { table: edge.to, where: [], orderBy: c.orderBy }, fields: c.fields }).errors.map((m) => `${where}: nested rows: ${m}`));
        }
      } else if (f.expr !== undefined) {
        if (f.column !== undefined) errors.push(`${where}: give either "column" or "expr", not both`);
        if (f.agg !== undefined && !['sum', 'avg', 'min', 'max'].includes(f.agg)) errors.push(`${where}: "${f.agg}" cannot be applied to a formula (use sum, avg, min or max)`);
        if (f.agg === undefined && f.as === undefined) errors.push(`${where}: a formula field needs "as" (its name in the document)`);
        checkExpr(f.expr, where, { nodes: 0 }, 0);
      } else if (f.agg !== undefined) {
        if (!AGGS.has(f.agg)) errors.push(`${where}: unknown total "${f.agg}"`);
        if (f.column === undefined && f.agg !== 'count') errors.push(`${where}: "${f.agg}" needs a column`);
        if (f.column !== undefined) {
          const end = checkColumnRef(f, where);
          if (end && ['sum', 'avg'].includes(f.agg)) {
            const col = graph.table(end).columns.find((c) => c.name === f.column);
            if (col && !NUMERIC_TYPE.test(col.type)) errors.push(`${where}: "${f.agg}" works with numeric columns only`);
          }
        }
      } else checkColumnRef(f, where);
      const as = outputName(f);
      if (typeof as !== 'string' || !IDENT.test(as)) errors.push(`${where}: output name "${as}" must match [A-Za-z_][A-Za-z0-9_]*`);
      if (seen.has(as)) errors.push(`${where}: duplicate output name "${as}"`);
      seen.add(as);
    });
    if (binding.fields.some((f) => f.children) && binding.fields.some((f) => f.agg)) errors.push('nested rows cannot be used together with totals');
    if (binding.kind === 'scalar' && binding.fields.some((f) => f.agg) && binding.fields.some((f) => !f.agg)) {
      errors.push('a single-record source with totals cannot also have plain fields (use a list: plain fields become the groups)');
    }
  }

  return { errors, params };
}

/** Parameters the generation form has to ask for, merged across all bindings of a template. */
function describeParams(graph, bindings) {
  const byName = new Map();
  for (const b of bindings || []) {
    const { params } = validateBinding(graph, b);
    for (const p of params) {
      if (!byName.has(p.name)) byName.set(p.name, p);
    }
  }
  return [...byName.values()];
}

// ---------------------------------------------------------------------------------------------
// Compilation to SQL
// ---------------------------------------------------------------------------------------------

function compile(graph, binding, paramValues = {}, options = {}) {
  const { errors } = validateBinding(graph, binding);
  if (errors.length) throw new BindingError(`Invalid binding "${binding && binding.alias}": ${errors.join('; ')}`, errors);

  const maxRows = options.maxRows || DEFAULT_MAX_ROWS;
  const source = binding.source;
  const values = [];
  const missing = [];
  const joins = new Map(); // path key -> { alias, table }
  const joinSql = [];
  let aliasCounter = 0;

  const bind = (v) => {
    values.push(v);
    return `$${values.length}`;
  };

  /** Resolve a path to the SQL alias of its last table, adding LEFT JOINs as needed. */
  const aliasFor = (path) => {
    let alias = 't0';
    let key = '';
    for (const edgeId of path || []) {
      key = key ? `${key}|${edgeId}` : edgeId;
      if (!joins.has(key)) {
        const edge = graph.edge(edgeId);
        const next = `j${++aliasCounter}`;
        joinSql.push(`LEFT JOIN ${quoteIdent(edge.to)} AS ${next} ON ${next}.${quoteIdent(edge.toColumn)} = ${alias}.${quoteIdent(edge.fromColumn)}`);
        joins.set(key, next);
      }
      alias = joins.get(key);
    }
    return alias;
  };

  /** Table at the end of a path (the one the column belongs to). */
  const endTable = (path) => (path && path.length ? graph.edge(path[path.length - 1]).to : source.table);

  const resolveValue = (ref) => {
    if (isRelativeDate(ref)) return { value: resolveRelativeDate(ref, options), skip: false };
    if (!isParamRef(ref)) return { value: ref, skip: false };
    let v = paramValues[ref.param];
    if (v === undefined || v === null || v === '') v = ref.default;
    if (v === undefined || v === null || v === '') {
      if (ref.optional) return { skip: true };
      missing.push(ref.param);
      return { skip: true };
    }
    return { value: v, skip: false };
  };

  const whereSql = [];
  for (const cond of source.where || []) {
    const col = `${aliasFor(cond.path)}.${quoteIdent(cond.column)}`;
    // a day typed against a timestamp column means the whole day: "<= 31.10" must include 31.10 at 15:00.
    // For timestamptz the day starts in the generation time zone (not the database session's one).
    const colType = (graph.table(endTable(cond.path)).columns.find((c) => c.name === cond.column) || {}).type || '';
    const isTs = TIMESTAMP_TYPE.test(colType);
    const withTz = /with time zone/i.test(colType);
    const zone = options.timezone || 'UTC';
    const wholeDay = (v) => isTs && typeof v === 'string' && DATE_ONLY.test(v);
    const dayStart = (v) => (withTz ? `(${bind(v)}::date::timestamp AT TIME ZONE ${bind(zone)})` : `${bind(v)}::date`);
    const dayEnd = (v) => (withTz ? `((${bind(v)}::date + 1)::timestamp AT TIME ZONE ${bind(zone)})` : `(${bind(v)}::date + 1)`);
    switch (cond.op) {
      case 'is null':
        whereSql.push(`${col} IS NULL`);
        break;
      case 'is not null':
        whereSql.push(`${col} IS NOT NULL`);
        break;
      case 'in': {
        const r = resolveValue(cond.value);
        if (r.skip) break;
        const list = Array.isArray(r.value) ? r.value : String(r.value).split(',').map((s) => s.trim()).filter(Boolean);
        whereSql.push(`${col} = ANY(${bind(list)})`);
        break;
      }
      case 'between': {
        const lo = resolveValue(cond.value[0]);
        const hi = resolveValue(cond.value[1]);
        if (lo.skip || hi.skip) break;
        if (wholeDay(lo.value) || wholeDay(hi.value)) {
          const from = wholeDay(lo.value) ? dayStart(lo.value) : bind(lo.value);
          const to = wholeDay(hi.value) ? `${col} < ${dayEnd(hi.value)}` : `${col} <= ${bind(hi.value)}`;
          whereSql.push(`(${col} >= ${from} AND ${to})`);
        } else whereSql.push(`${col} BETWEEN ${bind(lo.value)} AND ${bind(hi.value)}`);
        break;
      }
      default: {
        const r = resolveValue(cond.value);
        if (r.skip) break;
        if (wholeDay(r.value) && ['=', '!=', '<', '<=', '>', '>='].includes(cond.op)) {
          if (cond.op === '=') whereSql.push(`(${col} >= ${dayStart(r.value)} AND ${col} < ${dayEnd(r.value)})`);
          else if (cond.op === '!=') whereSql.push(`(${col} < ${dayStart(r.value)} OR ${col} >= ${dayEnd(r.value)})`);
          else if (cond.op === '<') whereSql.push(`${col} < ${dayStart(r.value)}`);
          else if (cond.op === '<=') whereSql.push(`${col} < ${dayEnd(r.value)}`);
          else if (cond.op === '>') whereSql.push(`${col} >= ${dayEnd(r.value)}`);
          else whereSql.push(`${col} >= ${dayStart(r.value)}`);
          break;
        }
        const sqlOp = cond.op === '!=' ? '<>' : cond.op.toUpperCase();
        whereSql.push(`${col} ${sqlOp} ${bind(r.value)}`);
      }
    }
  }
  if (missing.length) throw new ParamError([...new Set(missing)]);

  // totals: plain fields become GROUP BY, totals are computed per group
  const kids = binding.fields.filter((f) => f.children);
  const plain = binding.fields.filter((f) => !f.children);
  const hasTotals = plain.some((f) => f.agg);
  const exprSql = (e) => {
    if (typeof e === 'number') return `(${String(e)})`;
    if (e.op) {
      const parts = e.args.map(exprSql);
      // division: cast so that whole numbers do not truncate, and a zero divisor gives an empty value instead of an error
      if (e.op === '/') return parts.slice(1).reduce((acc, p) => `(${acc} / NULLIF(${p}, 0))`, `(${parts[0]})::numeric`);
      return `(${parts.join(` ${e.op} `)})`;
    }
    return `${aliasFor(e.path)}.${quoteIdent(e.column)}`;
  };
  const exprOf = (f) => {
    if (f.expr !== undefined) {
      const sql = exprSql(f.expr);
      return f.agg ? `${f.agg.toUpperCase()}(${sql})` : sql;
    }
    const ref = f.column !== undefined ? `${aliasFor(f.path)}.${quoteIdent(f.column)}` : null;
    return f.agg ? (f.agg === 'count' && !ref ? 'COUNT(*)' : `${f.agg.toUpperCase()}(${ref})`) : ref;
  };
  const selectSql = [
    ...plain.map((f) => `${exprOf(f)} AS ${quoteIdent(outputName(f))}`),
    // the key the nested rows are matched on (removed again before the data is returned)
    ...kids.map((f) => `t0.${quoteIdent(graph.edge(f.children.via).fromColumn)} AS ${quoteIdent(`__k_${f.as}`)}`),
  ];
  const groupSql = hasTotals ? plain.filter((f) => !f.agg).map(exprOf) : [];

  let orderBy = (source.orderBy || []).map((o) => {
    const target = o.field !== undefined ? quoteIdent(o.field) : `${aliasFor(o.path)}.${quoteIdent(o.column)}`;
    return `${target} ${String(o.dir || 'asc').toUpperCase()}`;
  });
  if (orderBy.length === 0) {
    // deterministic output: the groups for totals, otherwise the primary key of the root table
    orderBy = hasTotals ? groupSql.map((g) => `${g} ASC`) : graph.table(source.table).primaryKey.map((c) => `t0.${quoteIdent(c)} ASC`);
  }

  const limit = binding.kind === 'scalar' ? 1 : Math.min(source.limit || maxRows, maxRows);

  const text = [
    `SELECT ${selectSql.join(', ')}`,
    `FROM ${quoteIdent(source.table)} AS t0`,
    ...joinSql,
    whereSql.length ? `WHERE ${whereSql.join(' AND ')}` : '',
    groupSql.length ? `GROUP BY ${groupSql.join(', ')}` : '',
    orderBy.length ? `ORDER BY ${orderBy.join(', ')}` : '',
    `LIMIT ${limit}`,
  ].filter(Boolean).join('\n');

  return { text, values, children: kids.map((f) => ({ as: f.as, edge: graph.edge(f.children.via), spec: f.children })) };
}

// ---------------------------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------------------------

/** Parsers so the JSON handed to the template engine is clean: ISO dates, real numbers. */
function makeTypeParsers({ numericAsNumber = true, dateAtNoonUtc = false } = {}) {
  return {
    getTypeParser(oid, format) {
      switch (oid) {
        case 1082: // date -> 'YYYY-MM-DD' (no timezone shifting)
          // For rendering, a bare date is sent as noon UTC: Carbone parses a bare date in the SERVER's time zone,
          // which would shift it by a day against the render time zone; noon UTC is the same calendar day in every zone.
          return dateAtNoonUtc ? (v) => `${v}T12:00:00.000Z` : (v) => v;
        case 1114: // timestamp (no tz) -> treated as UTC
          return (v) => new Date(`${v.replace(' ', 'T')}Z`).toISOString();
        case 1184: // timestamptz
          return (v) => new Date(v).toISOString();
        case 20: // int8
        case 1700: // numeric
          return numericAsNumber ? (v) => Number(v) : (v) => v;
        default:
          return pgTypes.getTypeParser(oid, format);
      }
    },
  };
}

/**
 * Runs all bindings and returns the data object handed to the template engine:
 *   { director: { first_name, ... }, products: [ { code, name, ... }, ... ] }
 */
async function resolveAll(db, graph, allBindings, paramValues = {}, options = {}) {
  // own attributes never come from the database; without a request JSON they are empty
  const customs = allBindings.filter((b) => b.kind === 'custom');
  const bindings = allBindings.filter((b) => b.kind !== 'custom');
  const aliases = new Set();
  for (const b of bindings) {
    if (aliases.has(b.alias)) throw new BindingError(`Duplicate alias "${b.alias}"`);
    aliases.add(b.alias);
  }

  const types = makeTypeParsers(options);
  // compile everything first so every missing parameter is reported at once
  const missing = [];
  const compiled = bindings.map((b) => {
    try {
      return { binding: b, ...compile(graph, b, paramValues, options) };
    } catch (e) {
      if (e instanceof ParamError) {
        missing.push(...e.missing);
        return null;
      }
      throw e;
    }
  });
  if (missing.length) throw new ParamError([...new Set(missing)]);

  const results = await Promise.all(compiled.map((c) => db.query({ text: c.text, values: c.values, types })));
  // nested rows: one more query per nested field for all parent rows at once, then handed to their parents
  for (let i = 0; i < compiled.length; i += 1) {
    const { rows } = results[i];
    for (const kid of compiled[i].children || []) {
      const marker = `__k_${kid.as}`;
      const keys = [...new Set(rows.map((r) => r[marker]).filter((k) => k !== null && k !== undefined))];
      const byParent = new Map();
      if (keys.length) {
        const sub = {
          version: 1, alias: 'nested', kind: 'list',
          source: { table: kid.edge.to, where: [{ column: kid.edge.toColumn, op: 'in', value: keys }], orderBy: kid.spec.orderBy },
          fields: [...kid.spec.fields, { column: kid.edge.toColumn, as: '__fk' }],
        };
        const q = compile(graph, sub, paramValues, options);
        for (const row of (await db.query({ text: q.text, values: q.values, types })).rows) {
          const k = String(row.__fk);
          delete row.__fk;
          if (!byParent.has(k)) byParent.set(k, []);
          byParent.get(k).push(row);
        }
      }
      for (const r of rows) {
        r[kid.as] = byParent.get(String(r[marker])) || [];
        delete r[marker];
      }
    }
  }
  const data = {};
  compiled.forEach((c, i) => {
    const rows = results[i].rows;
    data[c.binding.alias] = c.binding.kind === 'scalar' ? (rows[0] || null) : rows;
  });
  customs.forEach((b) => { data[b.alias] = resolveCustom(b, {}); });
  return data;
}

module.exports = {
  validateBinding,
  describeParams,
  resolveRelativeDate,
  compile,
  resolveAll,
  makeTypeParsers,
  BindingError,
  ParamError,
  SchemaError,
  quoteIdent,
};
