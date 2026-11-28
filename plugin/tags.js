/* Pure helpers of the docgen plugin: no DOM, no editor API, so they can be unit-tested in Node. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DocgenTags = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const NUMERIC = /^(smallint|integer|bigint|numeric|decimal|real|double precision|money|int\d?)\b/i;
  const isNumericType = (type) => NUMERIC.test(String(type || ''));
  const INTEGER = /^(smallint|integer|bigint|int\d?)\b/i;
  const DATE = /^date\b/i;
  const TIMESTAMP = /^timestamp/i;

  /** 'date' | 'datetime' | 'integer' | 'decimal' | 'other' - what a column type means for formatting. */
  function typeClass(type) {
    const t = String(type || '');
    if (DATE.test(t)) return 'date';
    if (TIMESTAMP.test(t)) return 'datetime';
    if (INTEGER.test(t)) return 'integer';
    if (NUMERIC.test(t)) return 'decimal';
    return 'other';
  }

  /** Default output formats (the panel lets the user change them). */
  const DEFAULT_FORMATS = { date: 'DD.MM.YYYY', datetime: 'DD.MM.YYYY HH:mm', decimals: '2', header: 'no' };

  /** The Carbone formatter chain for a column type, e.g. ':formatD(DD.MM.YYYY)'. Empty = print as is. */
  function formatSuffix(type, opts) {
    const o = opts || {};
    const f = { ...DEFAULT_FORMATS, ...(o.formats || {}) };
    const cls = typeClass(type);
    if (cls === 'date') return f.date ? `:formatD(${f.date})` : '';
    if (cls === 'datetime') return f.datetime ? `:formatD(${f.datetime})` : '';
    // spreadsheets keep numbers numeric (the cell's own number format decides the look)
    if (cls === 'decimal') return o.xlsx ? ':formatN()' : (f.decimals === '' ? '' : `:formatN(${f.decimals})`);
    if (cls === 'integer') return o.xlsx ? ':formatN()' : '';
    return '';
  }

  /** "users.role_id>roles.id" -> "roles" */
  const edgeTarget = (edgeId) => String(edgeId).split('>')[1].split('.')[0];

  /** Name of the key inside the data object: explicit "as", else the column (prefixed by the path). */
  function fieldName(field) {
    if (field.as) return field.as;
    const prefix = (field.path || []).map(edgeTarget).join('_');
    return prefix ? `${prefix}_${field.column}` : field.column;
  }

  /** A selected column becomes a binding field; related columns get a unique prefixed name. */
  function toBindingField(sel) {
    const field = { column: sel.column };
    if (sel.path && sel.path.length) {
      field.path = sel.path.slice();
      field.as = fieldName(field);
    }
    return field;
  }

  function makeAlias(table, taken) {
    let base = String(table).toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/^(\d)/, '_$1') || 'src';
    let alias = base;
    for (let n = 2; taken.includes(alias); n += 1) alias = `${base}_${n}`;
    return alias;
  }

  /**
   * The text inserted into the document for one field.
   * scalar:       {d.alias.name}
   * list, row 0:  {d.alias[i].name}      row 1: {d.alias[i+1].name}
   * In spreadsheets numeric values get :formatN(), which makes Carbone write real numeric cells.
   */
  function fieldKey(binding, field, opts) {
    const o = opts || {};
    const name = fieldName(field);
    // a value dictionary (paid -> "Оплачен") wins over type formatting
    const suffix = o.dict ? `:convEnum(${o.dict})` : (o.type != null ? formatSuffix(o.type, o) : (o.xlsx && o.numeric ? ':formatN()' : ''));
    if (binding.kind === 'list') return `{d.${binding.alias}[${o.row === 1 ? 'i+1' : 'i'}].${name}${suffix}}`;
    return `{d.${binding.alias}.${name}${suffix}}`;
  }

  /**
   * Layout of a repeating table: header labels plus the two template rows Carbone needs
   * ([i] is the row that repeats, [i+1] marks where the loop ends).
   * `meta(field)` returns { label, type } for a field.
   */
  function tablePlan(binding, meta, opts) {
    const xlsx = !!(opts && opts.xlsx);
    const header = [];
    const first = [];
    const second = [];
    for (const field of binding.fields) {
      const m = meta(field) || {};
      const numeric = isNumericType(m.type);
      const common = { xlsx, numeric, type: m.type || '', dict: m.dict || null, formats: opts && opts.formats };
      header.push(m.label || fieldName(field));
      first.push(fieldKey(binding, field, { ...common, row: 0 }));
      second.push(fieldKey(binding, field, { ...common, row: 1 }));
    }
    // header: false -> only the two key rows (no titles row)
    return { header: opts && opts.header === false ? [] : header, rows: [first, second] };
  }

  function columnLetters(index) { // 0 -> A
    let s = '';
    for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
    return s;
  }
  function columnIndex(letters) {
    let n = 0;
    for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n - 1;
  }
  /** "$B$3" or "B3:C4" -> { col: 1, row: 2 } (zero based, first cell of a range) */
  function parseAddress(address) {
    const m = /^\$?([A-Za-z]{1,3})\$?(\d+)/.exec(String(address).replace(/^.*!/, ''));
    return m ? { col: columnIndex(m[1]), row: Number(m[2]) - 1 } : null;
  }

  /** Cells to write for a table starting at `origin` in a sheet: [{ address, value }]. */
  function sheetCells(plan, origin) {
    const cells = [];
    const all = [...(plan.header.length ? [plan.header] : []), ...plan.rows];
    all.forEach((rowValues, r) => rowValues.forEach((value, c) => {
      cells.push({ address: `${columnLetters(origin.col + c)}${origin.row + r + 1}`, value });
    }));
    return cells;
  }

  /** Converts the value typed into a filter row to what the binding format expects. */
  function filterValue(op, raw, numeric) {
    const conv = (v) => (numeric && v.trim() !== '' && !Number.isNaN(Number(v)) ? Number(v) : v.trim());
    const text = String(raw == null ? '' : raw);
    if (op === 'in' || op === 'between') return text.split(',').map(conv);
    return conv(text);
  }


  // ---- own attributes (binding kind "custom"): values that arrive in the request JSON, not from the database ----
  const CUSTOM_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

  /**
   * What can be put into the document for an own attribute:
   *   values: [{ label, key }]   single keys ({d.customer.name}) outside any list
   *   lists:  [{ label, header, first, second }]   one entry per list: the two table rows Carbone needs ([i] and [i+1])
   *   manual: [text]             what the buttons cannot do (a list inside a list)
   */
  function customKeys(b) {
    const values = [];
    const lists = [];
    const manual = [];
    const leaves = (attrs, prefix, out) => {
      attrs.forEach((c) => {
        const rel = prefix ? `${prefix}.${c.name}` : c.name;
        if (c.type === 'value') out.push(rel);
        else if (c.type === 'object') leaves(c.attrs || [], rel, out);
        else manual.push(`список «${rel}» внутри списка кнопками не вставляется`);
      });
      return out;
    };
    const walk = (node, doc, inList) => {
      if (node.type === 'value') { if (!inList) values.push({ label: doc === b.alias ? doc : doc.slice(b.alias.length + 1), key: `{d.${doc}}` }); return; }
      if (node.type === 'object') { (node.attrs || []).forEach((c) => walk(c, `${doc}.${c.name}`, inList)); return; }
      if (inList) return; // reported by `leaves`
      const names = leaves(node.attrs || [], '', []);
      lists.push({
        label: doc === b.alias ? doc : doc.slice(b.alias.length + 1),
        header: names,
        first: names.map((n) => `{d.${doc}[i].${n}}`),
        second: names.map((n) => `{d.${doc}[i+1].${n}}`),
      });
    };
    walk(b, b.alias, false);
    return { values, lists, manual: [...new Set(manual)] };
  }

  /**
   * What an own attribute looks for in the request JSON, one line per key:
   * "total — ищем по имени" (a name: searched at any depth) or "category.product.total — по пути" (a path with dots).
   */
  function customFields(b) {
    const out = [];
    const walk = (a, prefix) => {
      const label = prefix ? `${prefix}.${a.key}` : a.key;
      const how = a.key.includes('.') ? 'по пути' : (prefix ? 'ищем по имени внутри' : 'ищем по имени');
      const kind = a.type === 'object' ? ' (объект)' : a.type === 'list' ? ' (список)' : '';
      out.push(`${label}${kind} — ${how}`);
      (a.attrs || []).forEach((c) => walk(c, a.type === 'list' ? `${label}[]` : label));
    };
    walk(b, '');
    return [...new Set(out)];
  }

  return { CUSTOM_NAME, customKeys, customFields, typeClass, formatSuffix, DEFAULT_FORMATS, isNumericType, edgeTarget, fieldName, toBindingField, makeAlias, fieldKey, tablePlan, columnLetters, columnIndex, parseAddress, sheetCells, filterValue };
}));
