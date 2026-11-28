'use strict';

/**
 * Document data that arrives in the request instead of being read from the database.
 *
 * The template keeps its sources ("bindings"): they say which tables and which ticked fields the document uses.
 * The JSON of the request mirrors the tables:
 *   - a key per source: the source name ("alias");
 *   - "one record" source -> an object, "list" source -> an array of objects;
 *   - a field of a linked table sits in a nested object named after that table
 *     ("supplier": { "name": ... } for the link purchase.supplierId -> supplier);
 *   - everything the template does not use (not ticked) is ignored.
 * Formulas ("quantity * price") are calculated here from the numbers of the row.
 */

const { resolveCustom, describeCustom, mergeSample } = require('./custom');

class PayloadError extends Error {
  constructor(missing, unsupported = []) {
    const parts = [];
    if (missing.length) parts.push(`missing in data: ${missing.join(', ')}`);
    if (unsupported.length) parts.push(unsupported.join('; '));
    super(parts.join('. '));
    this.name = 'PayloadError';
    this.missing = missing;
    this.unsupported = unsupported;
  }
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function outputName(f) {
  if (f.as) return f.as;
  return f.column;
}

/** Key under which the linked table sits in a row: the name of the table the link leads to. */
const tableKey = (graph, edgeId) => graph.edge(edgeId).to;

function evalExpr(e, row, here, graph, path, missing) {
  if (typeof e === 'number') return e;
  if (e.op) {
    const vals = e.args.map((a) => evalExpr(a, row, here, graph, path, missing));
    if (vals.some((v) => v === null || v === undefined)) return null;
    const [first, ...rest] = vals;
    switch (e.op) {
      case '+': return rest.reduce((a, b) => a + b, first);
      case '-': return rest.reduce((a, b) => a - b, first);
      case '*': return rest.reduce((a, b) => a * b, first);
      case '/': return rest.reduce((a, b) => (b === 0 ? null : (a === null ? null : a / b)), first);
      default: return null;
    }
  }
  const v = readColumn(row, e.path, e.column, graph, here, missing);
  const n = v === null || v === undefined || v === '' ? null : Number(v);
  return n === null || Number.isNaN(n) ? null : n;
}

/** Walks the nested objects of the link path and returns the value of the column; records what is missing. */
function readColumn(row, path, column, graph, here, missing) {
  let cur = row;
  let where = here;
  for (const edgeId of path || []) {
    const key = tableKey(graph, edgeId);
    where = `${where}.${key}`;
    if (!isObj(cur) || !isObj(cur[key])) { missing.push(`${where}.${column}`); return undefined; }
    cur = cur[key];
  }
  if (!isObj(cur) || !(column in cur)) { missing.push(`${where}.${column}`); return undefined; }
  const v = cur[column];
  // a bare day ("2026-05-17") is read at noon UTC, as dates from the database are, so no time zone moves it to another day
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T12:00:00.000Z` : v;
}

function buildRow(graph, binding, row, here, missing, unsupported) {
  const out = {};
  for (const f of binding.fields) {
    if (f.children) {
      const edge = graph.edge(f.children.via);
      const list = isObj(row) ? row[edge.to] : undefined;
      if (!Array.isArray(list)) { missing.push(`${here}.${edge.to}[]`); out[f.as] = []; continue; }
      out[f.as] = list.map((item, i) => {
        const o = {};
        for (const c of f.children.fields) {
          o[outputName(c)] = c.expr !== undefined
            ? evalExpr(c.expr, item, `${here}.${edge.to}[${i}]`, graph, [], missing)
            : readColumn(item, c.path, c.column, graph, `${here}.${edge.to}[${i}]`, missing);
        }
        return o;
      });
      continue;
    }
    if (f.agg) { unsupported.push(`"${binding.alias}": totals (sum, count…) are not calculated from request data`); continue; }
    out[outputName(f)] = f.expr !== undefined
      ? evalExpr(f.expr, row, here, graph, [], missing)
      : readColumn(row, f.path, f.column, graph, here, missing);
  }
  return out;
}

/**
 * Builds the data object for the renderer from the request JSON.
 * @returns {object} { [alias]: object | object[] } with output names as keys, like resolveAll
 * @throws {PayloadError} listing every field that is missing
 */
function resolveFromPayload(graph, bindings, payload) {
  if (!isObj(payload)) throw new PayloadError([], ['"data" must be a JSON object']);
  const missing = [];
  const unsupported = [];
  const result = {};
  for (const b of bindings) {
    // own attribute: reads its key from the request, a missing key is just empty
    if (b.kind === 'custom') { result[b.alias] = resolveCustom(b, payload); continue; }
    const part = payload[b.alias];
    if (part === undefined || part === null) { missing.push(b.alias); continue; }
    if (b.kind === 'list') {
      if (!Array.isArray(part)) { unsupported.push(`"${b.alias}" must be an array`); continue; }
      result[b.alias] = part.map((row, i) => buildRow(graph, b, row, `${b.alias}[${i}]`, missing, unsupported));
    } else {
      if (!isObj(part)) { unsupported.push(`"${b.alias}" must be an object`); continue; }
      result[b.alias] = buildRow(graph, b, part, b.alias, missing, unsupported);
    }
  }
  if (missing.length || unsupported.length) throw new PayloadError([...new Set(missing)], [...new Set(unsupported)]);
  return result;
}

/** What the JSON has to contain for a template: a description plus an example to start from. */
function describePayload(graph, bindings) {
  const example = {};
  const sources = bindings.map((b) => {
    if (b.kind === 'custom') {
      const d = describeCustom(b);
      Object.entries(d.example).forEach(([k, v]) => { example[k] = k in example ? mergeSample(example[k], v) : v; });
      return { alias: d.alias, kind: d.kind, expects: d.expects, fields: d.fields };
    }
    const row = {};
    const fields = [];
    const put = (path, column, sample) => {
      let cur = row;
      const names = [];
      for (const edgeId of path || []) {
        const key = tableKey(graph, edgeId);
        names.push(key);
        cur[key] = isObj(cur[key]) ? cur[key] : {};
        cur = cur[key];
      }
      cur[column] = sample;
      fields.push([...names, column].join('.'));
    };
    for (const f of b.fields) {
      if (f.children) {
        const edge = graph.edge(f.children.via);
        row[edge.to] = [{}];
        f.children.fields.forEach((c) => { if (c.column) { row[edge.to][0][c.column] = null; fields.push(`${edge.to}[].${c.column}`); } });
      } else if (f.expr !== undefined) {
        const collect = (e) => (typeof e === 'number' ? [] : e.op ? e.args.flatMap(collect) : [e]);
        collect(f.expr).forEach((c) => put(c.path, c.column, null));
      } else if (!f.agg) put(f.path, f.column, null);
    }
    example[b.alias] = b.kind === 'list' ? [row] : row;
    return { alias: b.alias, kind: b.kind, expects: b.kind === 'list' ? 'array of objects' : 'object', fields: [...new Set(fields)] };
  });
  return { sources, example };
}

module.exports = { resolveFromPayload, describePayload, PayloadError };
