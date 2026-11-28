'use strict';

/**
 * Turns raw introspection data into a traversable graph.
 *
 * Tables  -> nodes (with columns, minus anything hidden by config / the safety deny-list)
 * Foreign keys -> edges in both directions:
 *    many-to-one  "orders.client_id>clients.id"       (follow a FK column)
 *    one-to-many  "clients.id<orders.client_id"       (reverse of the above)
 *    many-to-many "m2m:users.id~projects.id@user_projects"  (through a pivot table)
 *
 * Every table / column name that ever ends up in generated SQL must come from this graph.
 * That is the SQL-injection boundary of the module.
 */

const DEFAULT_SENSITIVE_COLUMN = /(pass(word|wd)?|secret|token|api[_-]?key|private[_-]?key|hash|salt|otp)/i;

class SchemaError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SchemaError';
  }
}

function m2oId(fromTable, fromCol, toTable, toCol) {
  return `${fromTable}.${fromCol}>${toTable}.${toCol}`;
}
function o2mId(fromTable, fromCol, toTable, toCol) {
  return `${fromTable}.${fromCol}<${toTable}.${toCol}`;
}
function m2mId(a, aCol, b, bCol, pivot) {
  return `m2m:${a}.${aCol}~${b}.${bCol}@${pivot}`;
}

const AUDIT_COLUMNS = new Set(['id', 'created_at', 'updated_at', 'deleted_at', 'createdat', 'updatedat']);

class SchemaGraph {
  /**
   * @param {object} raw     result of introspect()
   * @param {object} config  see docgen.config.example.js (the `schema` section)
   */
  constructor(raw, config = {}) {
    this.schema = raw.schema;
    this.config = config;
    this.excludeTables = new Set(config.excludeTables || []);
    this.excludeColumns = config.excludeColumns || {}; // { table: [col, ...], '*': [col, ...] }
    this.sensitive = config.sensitiveColumnPattern === undefined
      ? DEFAULT_SENSITIVE_COLUMN
      : config.sensitiveColumnPattern; // pass null to disable the default deny-list
    this.labels = config.labels || {};

    this.tables = new Map();
    this.edges = new Map(); // id -> edge
    this.outgoing = new Map(); // table -> [edge]
    this.warnings = [];

    this._build(raw);
  }

  isColumnHidden(table, column) {
    const perTable = this.excludeColumns[table] || [];
    const global = this.excludeColumns['*'] || [];
    if (perTable.includes(column) || global.includes(column)) return true;
    if (this.sensitive && this.sensitive.test(column)) {
      // an explicit allow-list entry wins over the deny-list
      const allow = (this.config.allowColumns || {})[table] || [];
      return !allow.includes(column);
    }
    return false;
  }

  _build(raw) {
    for (const t of raw.tables) {
      if (this.excludeTables.has(t.name)) continue;
      const columns = t.columns.map((c) => ({
        ...c,
        hidden: this.isColumnHidden(t.name, c.name),
        label: (this.labels.columns || {})[`${t.name}.${c.name}`] || c.name,
      }));
      this.tables.set(t.name, {
        name: t.name,
        label: (this.labels.tables || {})[t.name] || t.name,
        isView: t.isView,
        primaryKey: t.primaryKey,
        columns,
        isPivot: false,
      });
    }

    // collect FKs: introspected + manually declared (for databases without FK constraints)
    const fks = [];
    for (const fk of raw.foreignKeys) {
      if (fk.columns.length !== 1) {
        this.warnings.push(`composite foreign key ${fk.table}.${fk.name} skipped (not supported yet)`);
        continue;
      }
      fks.push({ table: fk.table, column: fk.columns[0], refTable: fk.refTable, refColumn: fk.refColumns[0], declared: false });
    }
    for (const rel of this.config.relations || []) {
      const [from, to] = [rel.from, rel.to].map((s) => String(s).split('.'));
      if (from.length !== 2 || to.length !== 2) {
        this.warnings.push(`manual relation ${JSON.stringify(rel)} ignored (use "table.column")`);
        continue;
      }
      fks.push({ table: from[0], column: from[1], refTable: to[0], refColumn: to[1], declared: true });
    }

    const validFks = [];
    for (const fk of fks) {
      const a = this.tables.get(fk.table);
      const b = this.tables.get(fk.refTable);
      if (!a || !b) continue; // one side excluded or missing
      if (!a.columns.some((c) => c.name === fk.column)) {
        this.warnings.push(`relation ${fk.table}.${fk.column} ignored: column not found`);
        continue;
      }
      if (!b.columns.some((c) => c.name === fk.refColumn)) {
        this.warnings.push(`relation to ${fk.refTable}.${fk.refColumn} ignored: column not found`);
        continue;
      }
      if (validFks.some((x) => x.table === fk.table && x.column === fk.column && x.refTable === fk.refTable && x.refColumn === fk.refColumn)) continue;
      validFks.push(fk);
    }

    for (const fk of validFks) {
      this._addEdge({
        id: m2oId(fk.table, fk.column, fk.refTable, fk.refColumn),
        kind: 'm2o',
        from: fk.table,
        fromColumn: fk.column,
        to: fk.refTable,
        toColumn: fk.refColumn,
        label: `${fk.table}.${fk.column} → ${fk.refTable}`,
      });
      this._addEdge({
        id: o2mId(fk.refTable, fk.refColumn, fk.table, fk.column),
        kind: 'o2m',
        from: fk.refTable,
        fromColumn: fk.refColumn,
        to: fk.table,
        toColumn: fk.column,
        label: `${fk.refTable} → ${fk.table} (${fk.column})`,
      });
    }

    this._detectPivots(validFks);
  }

  _addEdge(edge) {
    this.edges.set(edge.id, edge);
    if (!this.outgoing.has(edge.from)) this.outgoing.set(edge.from, []);
    this.outgoing.get(edge.from).push(edge);
  }

  /**
   * A pivot table has exactly two single-column FKs and nothing else of substance
   * (besides a surrogate id and audit timestamps). It is hidden from the traversal UI
   * and replaced by a direct many-to-many edge.
   */
  _detectPivots(fks) {
    const byTable = new Map();
    for (const fk of fks) {
      if (!byTable.has(fk.table)) byTable.set(fk.table, []);
      byTable.get(fk.table).push(fk);
    }
    for (const [name, list] of byTable) {
      if (list.length !== 2) continue;
      const table = this.tables.get(name);
      const fkCols = new Set(list.map((f) => f.column));
      const extra = table.columns.filter((c) => !fkCols.has(c.name) && !AUDIT_COLUMNS.has(c.name.toLowerCase()));
      if (extra.length > 0) continue;
      const [x, y] = list;
      table.isPivot = true;
      this._addEdge({
        id: m2mId(x.refTable, x.refColumn, y.refTable, y.refColumn, name),
        kind: 'm2m',
        from: x.refTable,
        fromColumn: x.refColumn,
        to: y.refTable,
        toColumn: y.refColumn,
        pivot: name,
        pivotFromColumn: x.column,
        pivotToColumn: y.column,
        label: `${x.refTable} ⇄ ${y.refTable} (via ${name})`,
      });
      if (x.refTable !== y.refTable || x.refColumn !== y.refColumn) {
        this._addEdge({
          id: m2mId(y.refTable, y.refColumn, x.refTable, x.refColumn, name),
          kind: 'm2m',
          from: y.refTable,
          fromColumn: y.refColumn,
          to: x.refTable,
          toColumn: x.refColumn,
          pivot: name,
          pivotFromColumn: y.column,
          pivotToColumn: x.column,
          label: `${y.refTable} ⇄ ${x.refTable} (via ${name})`,
        });
      }
    }
  }

  // ---- lookups used by the resolver (they throw on anything unknown / hidden) ----

  table(name) {
    const t = this.tables.get(name);
    if (!t) throw new SchemaError(`Unknown or excluded table "${name}"`);
    return t;
  }

  column(tableName, columnName) {
    const t = this.table(tableName);
    const c = t.columns.find((x) => x.name === columnName);
    if (!c) throw new SchemaError(`Unknown column "${tableName}.${columnName}"`);
    if (c.hidden) throw new SchemaError(`Column "${tableName}.${columnName}" is not available`);
    return c;
  }

  edge(id) {
    const e = this.edges.get(id);
    if (!e) throw new SchemaError(`Unknown relation "${id}"`);
    return e;
  }

  /** Readable names for the values of a column, e.g. { paid: 'Оплачен' } (schema.labels.values['orders.status']). */
  valueLabels(table, column) {
    return ((this.labels.values || {})[`${table}.${column}`]) || null;
  }

  /** Name of the dictionary of a column as the template engine knows it: 'orders.status' -> 'ORDERS_STATUS'. */
  static dictName(table, column) {
    return `${table}_${column}`.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
  }

  /** All dictionaries by name, handed to the template engine so keys can use :convEnum(NAME). */
  enums() {
    const out = {};
    for (const key of Object.keys(this.labels.values || {})) {
      const [table, column] = key.split('.');
      if (this.tables.has(table)) out[SchemaGraph.dictName(table, column)] = this.labels.values[key];
    }
    return out;
  }

  /** Table a column points to, if it is the "many" side of a foreign key (used for parameter pickers). */
  referencedTable(tableName, columnName) {
    const e = (this.outgoing.get(tableName) || []).find((x) => x.kind === 'm2o' && x.fromColumn === columnName);
    return e ? e.to : null;
  }

  /** Serializable description for the picker UI (no hidden columns, no pivot tables). */
  describe() {
    const tables = [];
    for (const t of this.tables.values()) {
      if (t.isPivot) continue;
      tables.push({
        name: t.name,
        label: t.label,
        isView: t.isView,
        primaryKey: t.primaryKey,
        columns: t.columns.filter((c) => !c.hidden).map((c) => ({
          name: c.name,
          label: c.label,
          type: c.type,
          // the table a column points to (for pick-from-list filters); null for plain columns
          ref: this.referencedTable(t.name, c.name),
          pk: t.primaryKey.length === 1 && t.primaryKey[0] === c.name,
          // name of the value dictionary (paid -> "Оплачен"), if the config defines one for this column
          dict: this.valueLabels(t.name, c.name) ? SchemaGraph.dictName(t.name, c.name) : null,
        })),
        relations: (this.outgoing.get(t.name) || [])
          .filter((e) => !(this.tables.get(e.to) || {}).isPivot)
          .map((e) => (e.kind === 'm2m'
            // a pivot is not a table of the picker, but a list through it is built from the pivot: the UI needs its columns
            ? { id: e.id, kind: e.kind, to: e.to, label: e.label, pivot: e.pivot, pivotFromColumn: e.pivotFromColumn, pivotToColumn: e.pivotToColumn, toColumn: e.toColumn }
            : { id: e.id, kind: e.kind, to: e.to, label: e.label })),
      });
    }
    return { schema: this.schema, tables, warnings: this.warnings };
  }
}

module.exports = { SchemaGraph, SchemaError };
