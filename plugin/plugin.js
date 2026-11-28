/* docgen plugin for ONLYOFFICE Docs: pick data from the database and put keys / tables into the template.
 * Runs inside the editor (iframe). Talks to the docgen API on the same origin as this file:
 *   <mount>/editor/<templateId>/plugin/index.html   ->   API base = <mount>
 */
(function () {
  'use strict';
  const T = window.DocgenTags;
  const m = /^(.*)\/editor\/(\d+)\/plugin\//.exec(location.pathname);
  const API = m ? m[1] : '';
  const TEMPLATE_ID = m ? Number(m[2]) : null;

  const state = {
    tab: 'sources',      // 'sources' (what is created, with its keys) | 'new' (the source form)
    schema: null,
    template: null,
    expanded: {},        // tree node key -> bool (new source form)
    form: null,
    message: null,       // { type: 'error' | 'ok', text }
    preview: null,       // { alias, rows }
    fmtOpen: false,
    editing: null,       // alias of the source being edited (null = creating a new one)
    formats: { ...T.DEFAULT_FORMATS }, // how dates / numbers are written into new keys
    custom: null,        // own attribute being created / edited: { alias, key, type, attrs }
    customEditing: null, // alias of the own attribute being edited (null = creating)
  };

  const $app = () => document.getElementById('app');
  const el = (tag, attrs, ...kids) => {
    const node = document.createElement(tag);
    Object.entries(attrs || {}).forEach(([k, v]) => {
      if (k === 'class') node.className = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else if (v === true) node.setAttribute(k, '');
      else if (v !== false && v != null) node.setAttribute(k, v);
    });
    kids.flat().forEach((k) => { if (k != null) node.append(k.nodeType ? k : document.createTextNode(String(k))); });
    return node;
  };

  async function api(method, url, body) {
    const res = await fetch(`${API}${url}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) {
      const e = new Error((data && data.error) || `HTTP ${res.status}`);
      e.details = (data && (data.errors || data.missing)) || null;
      throw e;
    }
    return data;
  }

  const say = (type, text) => { state.message = text ? { type, text } : null; };
  const fail = (e) => say('error', e.details ? `${e.message}\n${[].concat(e.details).join('\n')}` : e.message);

  const isXlsx = () => state.template && state.template.kind === 'xlsx';
  const tableOf = (name) => state.schema.tables.find((t) => t.name === name);
  const bindings = () => state.template.bindings || [];

  // ---------------------------------------------------------------------------------------------
  // inserting into the document
  // ---------------------------------------------------------------------------------------------
  function insertText(text) {
    window.Asc.plugin.executeMethod('PasteText', [text]);
  }

  const AGG_NAMES = { count: 'Количество', sum: 'Сумма', avg: 'Среднее', min: 'Минимум', max: 'Максимум' };

  /** Metadata (label, type, dictionary) of a binding field, following its relation path through the schema. */
  function fieldMeta(field) {
    if (field.children) return { label: field.label || field.as, type: '' }; // nested rows: a list inside the row
    if (field.expr !== undefined) { // a formula (price * quantity) or a total over a formula
      const base = String(field.as || '').replace(/^(sum|avg|min|max)_/, '');
      // "label" is optional text for people (the simple mode names formulas "Сумма", not "calc1"); the server ignores it
      return { label: field.label || (field.agg ? `${AGG_NAMES[field.agg]}: ${base}` : field.as), type: 'numeric' };
    }
    let table = state.currentBindingTable;
    for (const edgeId of field.path || []) table = edgeId.split('>')[1].split('.')[0];
    const t = tableOf(table);
    const col = t && t.columns.find((c) => c.name === field.column);
    if (field.agg) {
      const base = col ? col.label : field.column;
      return {
        label: field.column ? `${AGG_NAMES[field.agg]}: ${base}` : `${AGG_NAMES[field.agg]} записей`,
        // a sum of whole numbers stays whole; an average and a sum of money have decimals
        type: field.agg === 'count' ? 'integer'
          : (field.agg === 'min' || field.agg === 'max' || (field.agg === 'sum' && col && T.typeClass(col.type) === 'integer')) ? (col ? col.type : '')
            : 'numeric',
      };
    }
    return { label: col ? col.label : field.column, type: col ? col.type : '', dict: col ? col.dict : null };
  }

  function insertTable(binding) {
    if (binding.fields.some((f) => f.children)) { insertPlan(nestedPlan(binding)); return; }
    state.currentBindingTable = binding.source.table;
    insertPlan(T.tablePlan(binding, fieldMeta, { xlsx: isXlsx(), formats: state.formats, header: state.formats.header === 'yes' }));
  }

  /** A table whose rows carry child rows: titles, then per record its own row, its child rows and the two end markers Carbone needs. */
  function nestedPlan(b) {
    const kid = b.fields.find((f) => f.children);
    const parent = { ...b, fields: b.fields.filter((f) => !f.children) };
    state.currentBindingTable = b.source.table;
    const base = T.tablePlan(parent, fieldMeta, { xlsx: false, formats: state.formats, header: true });
    state.currentBindingTable = String(kid.children.via).split('<')[1].split('.')[0];
    const cm = kid.children.fields.map((f) => ({ f, meta: fieldMeta(f) }));
    const keys = (row) => cm.map(({ f, meta }) => `{d.${b.alias}[i].${kid.as}[${row}].${T.fieldName(f)}${meta.dict ? `:convEnum(${meta.dict})` : T.formatSuffix(meta.type, { formats: state.formats })}}`);
    const width = Math.max(parent.fields.length, cm.length + 1);
    const pad = (cells, lead = 0) => [...Array(lead).fill(''), ...cells, ...Array(Math.max(0, width - lead - cells.length)).fill('')];
    return { header: pad(base.header), rows: [pad(cm.map(({ f, meta }) => meta.label || T.fieldName(f)), 1), pad(base.rows[0]), pad(keys('i'), 1), pad(keys('i+1'), 1), pad(base.rows[1])] };
  }

  /** Writes a table plan ({header, rows, footer?}) into the document at the cursor. A footer plan ends with a bold totals row. */
  function insertPlan(plan) {
    if (isXlsx()) {
      window.Asc.scope = window.Asc.scope || {};
      window.Asc.scope.plan = plan;
      window.Asc.plugin.callCommand(function () {
        // Runs inside the editor: only Asc.scope is visible here, so the helpers are written inline.
        var plan = Asc.scope.plan;
        var sel = Api.GetSelection ? Api.GetSelection() : Api.GetActiveSheet().GetActiveCell();
        var m = /^\$?([A-Za-z]{1,3})\$?(\d+)/.exec(String(sel.GetAddress(false, false)).replace(/^.*!/, ''));
        var col0 = 0;
        var row0 = 0;
        if (m) {
          for (var i = 0; i < m[1].length; i++) col0 = col0 * 26 + (m[1].toUpperCase().charCodeAt(i) - 64);
          col0 -= 1;
          row0 = Number(m[2]) - 1;
        }
        var letters = function (index) {
          var s = '';
          for (var n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
          return s;
        };
        var sheet = Api.GetActiveSheet();
        (plan.header.length ? [plan.header] : []).concat(plan.rows).forEach(function (values, r) {
          values.forEach(function (value, c) {
            sheet.GetRange(letters(col0 + c) + (row0 + r + 1)).SetValue(value);
          });
        });
      }, false);
    } else {
      const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const cellCss = 'border:1px solid #000;padding:4px;';
      const html = '<table style="border-collapse:collapse;width:100%">' +
        (plan.header.length ? [plan.header] : []).concat(plan.rows).map((values, r, all) =>
          '<tr>' + values.map((v) => `<td style="${cellCss}">${(plan.header.length && r === 0) || (plan.footer && r === all.length - 1) ? '<b>' + esc(v) + '</b>' : esc(v)}</td>`).join('') + '</tr>').join('') +
        '</table><p></p>';
      window.Asc.plugin.executeMethod('PasteHtml', [html]);
    }
  }

  /** A list without a table: one paragraph per record (all fields on a line) + the marker paragraph Carbone needs to end the loop. */
  function insertList(binding) {
    state.currentBindingTable = binding.source.table;
    const plan = T.tablePlan(binding, fieldMeta, { xlsx: false, formats: state.formats });
    const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const html = `<p>${esc(plan.rows[0].join(' — '))}</p><p>${esc(plan.rows[1][0])}</p>`;
    window.Asc.plugin.executeMethod('PasteHtml', [html]);
  }

  // ---------------------------------------------------------------------------------------------
  // rendering
  // ---------------------------------------------------------------------------------------------
  function render() {
    const root = $app();
    root.replaceChildren(...[
      el('div', { class: 'tabs' },
        el('button', { class: state.tab === 'sources' ? 'active' : '', title: 'Что уже создано и какие ключи можно вставить', onclick: () => { state.tab = 'sources'; render(); } }, 'Источники'),
        el('button', { class: state.tab === 'new' ? 'active' : '', onclick: () => { state.tab = 'new'; if (!state.form || state.editing) { state.form = newForm(); state.editing = null; } render(); } }, state.editing ? `Изменение: ${state.editing}` : '+ Новый'),
        el('button', { class: state.tab === 'custom' ? 'active' : '', title: 'Свой атрибут: значение, которого нет в базе и которое приходит в JSON', onclick: () => { state.tab = 'custom'; if (!state.custom || state.customEditing) { state.custom = newCustom(); state.customEditing = null; } render(); } }, state.customEditing ? `Изменение: ${state.customEditing}` : '+ Свой')),
      state.message ? el('div', { class: state.message.type }, state.message.text) : null,
      state.tab === 'sources' ? renderSources() : state.tab === 'custom' ? renderCustomForm() : renderForm(),
    ].filter(Boolean)); // replaceChildren turns a null argument into the text "null"
  }

  /** Questions the document form will ask: the same question in several sources is asked once. */
  function askedParams() {
    const seen = new Map();
    const visit = (b) => (b.kind === 'custom' ? [] : (b.source.where || [])).forEach((c) => (c.op === 'between' && Array.isArray(c.value) ? c.value : [c.value]).forEach((v) => {
      if (isParamRef(v) && !seen.has(v.param)) seen.set(v.param, { name: v.param, label: v.label || v.param, sources: [] });
      if (isParamRef(v)) seen.get(v.param).sources.push(b.alias);
    }));
    bindings().filter((b) => !isCompanion(b)).forEach(visit);
    return [...seen.values()];
  }

  function renderAsked() {
    const asked = askedParams();
    if (!asked.length) return null;
    return el('div', { class: 'card' },
      el('b', null, 'Что спросим при создании документа'),
      el('ul', { class: 'asked' }, asked.map((p) => el('li', null, `${p.label} — для: ${[...new Set(p.sources)].join(', ')}`))));
  }

  function renderSources() {
    const list = bindings();
    if (!list.length) return el('p', { class: 'muted' }, 'Источников данных пока нет. Создайте первый на вкладке «+ Новый».');
    return el('div', null, renderFormats(), renderAsked(), list.filter((b) => !isCompanion(b)).map((b) => {
      if (b.kind === 'custom') return renderCustomCard(b);
      state.currentBindingTable = b.source.table;
      return el('div', { class: 'card' },
        el('div', { class: 'card-head' },
          el('b', null, b.alias),
          el('span', { class: 'muted' }, `${(tableOf(b.source.table) || {}).label || b.source.table} · ${b.kind === 'list' ? 'список' : 'одна запись'}`)),
        el('div', { class: 'chips' }, b.fields.filter((f) => !f.children).map((f) => {
          const meta = fieldMeta(f);
          const key = () => T.fieldKey(b, f, { xlsx: isXlsx(), numeric: T.isNumericType(meta.type), type: meta.type, dict: meta.dict, formats: state.formats });
          return el('button', { class: 'chip', title: key(), onclick: () => insertText(key()) }, meta.label);
        })),
        el('div', { class: 'actions' },
          b.kind === 'list' ? el('button', { class: 'primary', onclick: () => insertTable(b) }, 'Вставить таблицу') : null,
          b.kind === 'list' && !isXlsx() ? el('button', { class: 'primary', title: 'Каждая запись — отдельная строка текста, без таблицы', onclick: () => insertList(b) }, 'Вставить как список') : null,
          el('span', { class: 'actions-sub' },
            el('button', { onclick: () => editBinding(b) }, 'Изменить'),
            el('button', { onclick: () => doPreview(b) }, 'Данные'),
            el('button', { class: 'danger', onclick: () => removeBinding(b.alias) }, 'Удалить'))),
        state.preview && state.preview.alias === b.alias ? renderPreview(state.preview.rows) : null);
    }));
  }

  /** How dates and numbers are written into keys inserted from now on (keys already in the text are not touched). */
  function renderFormats() {
    const pick = (label, key, options) => el('label', { class: 'fmt' }, `${label} `,
      el('select', { onchange: (e) => { state.formats[key] = e.target.value; render(); } },
        options.map(([value, text]) => el('option', { value, selected: state.formats[key] === value }, text))));
    return el('details', { class: 'card fmts', open: state.fmtOpen, ontoggle: (e) => { state.fmtOpen = e.target.open; } },
      el('summary', null, el('b', null, 'Как писать в документ'), el('span', { class: 'muted' }, ' — даты, числа, шапка таблицы')),
      pick('Дата', 'date', [['DD.MM.YYYY', '29.10.2026'], ['YYYY-MM-DD', '2026-10-29'], ['D MMMM YYYY', '29 октября 2026'], ['', 'как есть']]),
      pick('Дата и время', 'datetime', [['DD.MM.YYYY HH:mm', '29.10.2026 19:30'], ['YYYY-MM-DD HH:mm', '2026-10-29 19:30'], ['', 'как есть']]),
      pick('Дробные числа', 'decimals', [['2', '135 140,00'], ['0', '135 140'], ['', 'как есть']]),
      pick('Строка с названиями колонок в таблице', 'header', [['no', 'не вставлять'], ['yes', 'вставлять']]));
  }

  function renderPreview(rows) {
    const list = Array.isArray(rows) ? rows : [rows];
    if (!list.length || !list[0]) return el('p', { class: 'muted' }, 'Нет данных.');
    const cols = Object.keys(list[0]);
    return el('div', { class: 'scroll' }, el('table', { class: 'preview' },
      el('tr', null, cols.map((c) => el('th', null, c))),
      list.map((r) => el('tr', null, cols.map((c) => el('td', null, r[c] == null ? '' : String(r[c])))))));
  }

  // ---- new source form ----
  function newForm() {
    return { table: state.schema.tables[0] && state.schema.tables[0].name, kind: 'list', alias: '', selected: [], computed: [], where: [], orderBy: '', dir: 'asc', limit: '', record: '', recordLabel: '', recordAsk: true, link: '' };
  }

  const selKey = (path, column) => `${(path || []).join('|')}#${column}`;

  // ---- "Общий итог внизу": tick the columns, the total is a hidden companion source "<alias>_total" ----
  const isCompanion = (b) => b.kind === 'scalar' && /_total$/.test(b.alias) && (b.fields || []).length > 0
    && b.fields.every((x) => x.agg === 'sum' && String(x.as || '').startsWith('sum_'))
    && bindings().some((l) => l.kind === 'list' && `${l.alias}_total` === b.alias);
  const companionOf = (b) => bindings().find((x) => x.alias === `${b.alias}_total` && isCompanion(x)) || null;

  function renderForm() {
    const f = state.form;
    const table = tableOf(f.table);
    return el('div', null,
      el('h4', null, 'Откуда берём данные'),
      el('select', { disabled: !!state.editing, onchange: (e) => { state.form = { ...newForm(), table: e.target.value, kind: f.kind }; state.expanded = {}; render(); } },
        state.schema.tables.map((t) => el('option', { value: t.name, selected: t.name === f.table }, t.label || t.name))),
      el('h4', null, 'Что вставляем'),
      el('label', { class: 'opt' }, el('input', { type: 'radio', name: 'kind', disabled: !!state.editing, checked: f.kind === 'list', onchange: () => { f.kind = 'list'; render(); } }), el('span', null, 'Список: строки таблицы, их число зависит от данных')),
      el('label', { class: 'opt' }, el('input', { type: 'radio', name: 'kind', disabled: !!state.editing, checked: f.kind === 'scalar', onchange: () => { f.kind = 'scalar'; render(); } }), el('span', null, 'Одна запись: например, конкретный сотрудник или клиент')),
      el('h4', null, 'Название источника в шаблоне'),
      el('input', { value: f.alias, disabled: !!state.editing, placeholder: T.makeAlias(f.table, bindings().map((b) => b.alias)), oninput: (e) => { f.alias = e.target.value; } }),
      state.editing ? el('p', { class: 'muted' }, 'Таблицу, тип и название источника менять нельзя: на них опираются ключи в документе. Остальное можно менять.') : null,
      f.warnings && f.warnings.length ? el('div', { class: 'error' }, `Часть настроек источника не удалось показать в форме, при сохранении они пропадут:\n${f.warnings.join('\n')}`) : null,
      el('h4', null, 'Какие поля нужны'),
      el('div', { class: 'scroll' }, renderColumns(f, table, [], 0)),
      renderComputed(f, table),
      f.kind === 'scalar' ? renderRecordPicker(f, table) : null,
      f.kind === 'list' ? renderOwner(f, table) : null,
      el('h4', null, f.kind === 'scalar' ? 'Дополнительные условия' : 'Какие строки брать'),
      f.kind === 'list' && !f.where.length ? el('p', { class: 'muted' }, 'Без условий берутся все строки таблицы.') : null,
      f.where.map((w, i) => renderFilter(f, w, i, table)),
      el('button', { onclick: () => { f.where.push(newCondition(table.columns[0])); render(); } }, '+ добавить условие'),
      f.kind === 'list' ? el('div', null,
        el('h4', null, 'Порядок и количество'),
        el('div', { class: 'row' },
          el('select', { onchange: (e) => { f.orderBy = e.target.value; } },
            el('option', { value: '' }, 'по умолчанию'),
            table.columns.map((c) => el('option', { value: c.name, selected: c.name === f.orderBy }, c.label || c.name)),
            f.computed.filter((c) => c.show !== false).map((c) => el('option', { value: `field:${c.name}`, selected: `field:${c.name}` === f.orderBy }, `Формула: ${c.name}`))),
          el('select', { class: 'fit', onchange: (e) => { f.dir = e.target.value; } }, el('option', { value: 'asc' }, '↑'), el('option', { value: 'desc', selected: f.dir === 'desc' }, '↓')),
          el('input', { class: 'fit limit', placeholder: 'не больше', value: f.limit, oninput: (e) => { f.limit = e.target.value; } }))) : null,
      el('div', { class: 'footer' },
        el('button', { onclick: () => previewForm() }, 'Проверить'),
        el('button', { class: 'primary', onclick: () => saveForm() }, 'Сохранить'),
        state.editing ? el('button', { onclick: () => { state.form = null; state.editing = null; state.tab = 'sources'; state.preview = null; say('ok', null); render(); } }, 'Отмена') : null),
      state.preview && state.preview.alias === '__form__' ? renderPreview(state.preview.rows) : null);
  }

  // ---- formulas ("Вычисляемые поля"): price * quantity ----
  const CALC_OPS = { '*': '×', '+': '+', '-': '−', '/': '÷' };
  const numericCols = (table) => table.columns.filter((c) => T.isNumericType(c.type) && !c.ref && !c.pk);
  function operandExpr(o, name) {
    if (o.num !== undefined) {
      const n = Number(String(o.num).trim().replace(',', '.'));
      if (String(o.num).trim() === '' || !Number.isFinite(n)) throw new Error(`В формуле «${name}» вместо числа стоит «${o.num}»`);
      return n;
    }
    if (!o.col) throw new Error(`В формуле «${name}» не выбрано поле`);
    return { column: o.col };
  }
  const calcExpr = (c) => ({ op: c.op, args: [operandExpr(c.a, c.name), operandExpr(c.b, c.name)] });
  /** The reverse: a stored formula back into the form; null when it is more complex than the form can show. */
  function exprToCalc(e) {
    const operand = (x) => (typeof x === 'number' ? { num: String(x) } : (x && typeof x === 'object' && typeof x.column === 'string' && !(x.path || []).length ? { col: x.column } : null));
    if (!e || typeof e !== 'object' || !CALC_OPS[e.op] || !Array.isArray(e.args) || e.args.length !== 2) return null;
    const a = operand(e.args[0]);
    const b = operand(e.args[1]);
    return a && b ? { a, op: e.op, b } : null;
  }

  /** The usual "quantity x price" pair, if the table has one (a ready one-click column). */
  function guessAmount(cols) {
    const text = (c) => `${c.name} ${c.label || ''}`;
    const qty = cols.find((c) => /кол|qty|quant|count|шт/i.test(text(c)));
    const price = cols.find((c) => c !== qty && /цен|price|cost|стоим|rate|тариф/i.test(text(c)));
    return qty && price ? { a: qty, b: price } : null;
  }

  function renderComputed(f, table) {
    const cols = numericCols(table);
    const amountGuess = guessAmount(cols);
    const operand = (o) => el('div', { class: 'row' },
      el('select', {
        onchange: (e) => {
          if (e.target.value === '#num') { delete o.col; if (o.num === undefined) o.num = '1'; } else { delete o.num; o.col = e.target.value; }
          render();
        },
      }, cols.map((c) => el('option', { value: c.name, selected: o.num === undefined && o.col === c.name }, c.label || c.name)),
      el('option', { value: '#num', selected: o.num !== undefined }, 'число…')),
      o.num !== undefined ? el('input', { class: 'fit limit', value: o.num, oninput: (e) => { o.num = e.target.value; } }) : null);
    return el('div', null,
      el('h4', null, 'Вычисляемые поля (необязательно)'),
      el('p', { class: 'muted' }, 'Новое число из двух других, например «Количество × Цена». Его можно вставить в таблицу.'),
      f.computed.map((c, i) => el('div', { class: 'card' },
        el('div', { class: 'row' },
          el('input', {
            value: c.name, placeholder: 'название латиницей, например amount',
            oninput: (e) => {
              const old = c.name;
              c.name = e.target.value.trim();
              if (f.orderBy === `field:${old}`) f.orderBy = `field:${c.name}`;
            },
          }),
          el('button', {
            class: 'fit danger', title: 'Убрать формулу',
            onclick: () => {
              if (f.orderBy === `field:${c.name}` || f.orderBy.startsWith(`field:sum_${c.name}`)) f.orderBy = '';
              f.computed.splice(i, 1);
              render();
            },
          }, '×')),
        operand(c.a),
        el('select', { onchange: (e) => { c.op = e.target.value; } },
          Object.entries(CALC_OPS).map(([k, v]) => el('option', { value: k, selected: k === c.op }, v))),
        operand(c.b),
        el('label', null, el('input', { type: 'checkbox', checked: c.show !== false, onchange: (e) => { c.show = e.target.checked; render(); } }),
          el('span', null, 'показывать в каждой строке (снимите галочку, если нужен только итог)')))),
      amountGuess && !f.computed.some((c) => c.label === 'Сумма') ? el('button', {
        class: 'primary wide',
        title: 'Новая колонка в таблице: одно число умножается на другое',
        onclick: () => {
          let name = 'amount';
          for (let n = 2; f.computed.some((c) => c.name === name); n += 1) name = `amount${n}`;
          f.computed.push({ name, a: { col: amountGuess.a.name }, op: '*', b: { col: amountGuess.b.name }, show: true, label: 'Сумма' });
          render();
        },
      }, `+ Колонка «Сумма»: ${amountGuess.a.label || amountGuess.a.name} × ${amountGuess.b.label || amountGuess.b.name}`) : null,
      cols.length ? el('button', {
        onclick: () => {
          let name = 'amount';
          for (let n = 2; f.computed.some((c) => c.name === name); n += 1) name = `amount${n}`;
          f.computed.push({ name, a: { col: cols[0].name }, op: '*', b: { col: (cols[1] || cols[0]).name }, show: true });
          render();
        },
      }, '+ добавить формулу') : el('p', { class: 'muted' }, 'В этой таблице нет числовых полей для формулы.'));
  }

  /** "Клиент → поля клиента": the name of the link column plus the table it leads to. */
  function relationTitle(table, relation, target) {
    const col = table.columns.find((c) => c.name === String(relation.id).split('>')[0].split('.')[1]);
    return `${(col && col.label) || relation.label}: данные из «${target.label || target.name}»`;
  }

  function renderColumns(f, table, path, depth) {
    const nodes = table.columns.map((c) => {
      const key = selKey(path, c.name);
      const checked = f.selected.some((s) => s.key === key);
      return el('label', null,
        el('input', {
          type: 'checkbox', checked,
          onchange: (e) => {
            f.selected = f.selected.filter((s) => s.key !== key);
            if (e.target.checked) f.selected.push({ key, path: path.slice(), column: c.name });
          },
        }), el('span', null, c.label || c.name));
    });
    // many-to-one links: jump into the related table (e.g. users.role_id -> roles)
    if (depth < 3) {
      table.relations.filter((r) => r.kind === 'm2o').forEach((r) => {
        const target = tableOf(r.to);
        if (!target) return;
        const nodeKey = [...path, r.id].join('|');
        const open = !!state.expanded[nodeKey];
        nodes.push(el('div', null,
          el('span', { class: 'toggle', onclick: () => { state.expanded[nodeKey] = !open; render(); } }, `${open ? '▾' : '▸'} ${relationTitle(table, r, target)}`),
          open ? el('div', { class: 'tree' }, renderColumns(f, target, [...path, r.id], depth + 1)) : null));
      });
    }
    return nodes;
  }

  // ---- conditions ("which rows") in plain words ----
  const OP_NAMES = {
    '=': 'равно', '!=': 'не равно', '>': 'больше', '>=': 'больше или равно', '<': 'меньше', '<=': 'меньше или равно',
    contains: 'содержит', in: 'одно из', between: 'в диапазоне', 'is null': 'не заполнено', 'is not null': 'заполнено',
  };
  const DATE_OP_NAMES = { '=': 'в этот день', '!=': 'не в этот день', '>': 'позже', '>=': 'не раньше', '<': 'раньше', '<=': 'не позже', between: 'в периоде (от и до)' };

  const columnOf = (table, name) => table.columns.find((c) => c.name === name) || table.columns[0];
  /** 'record' = a link or a key: the user picks a record by name; otherwise by the column type. */
  const kindOf = (col) => (col.ref || col.pk ? 'record' : T.typeClass(col.type));

  function opsFor(col) {
    const k = kindOf(col);
    if (k === 'record') return ['=', '!=', 'in', 'is null', 'is not null'];
    if (k === 'date' || k === 'datetime') return ['between', '=', '>=', '<=', '>', '<', 'is null', 'is not null'];
    if (k === 'integer' || k === 'decimal') return ['=', '!=', '>', '>=', '<', '<=', 'between', 'in', 'is null', 'is not null'];
    return ['=', '!=', 'contains', 'in', 'is null', 'is not null'];
  }
  const opName = (col, op) => (['date', 'datetime'].includes(kindOf(col)) && DATE_OP_NAMES[op]) || OP_NAMES[op] || op;
  const newCondition = (col, path = []) => ({ column: col.name, path, op: opsFor(col)[0], value: '', value2: '', list: [], ask: true, preset: '' });

  /** The table a condition looks at: the source table, or the related table when the field is reached through a link. */
  const condTable = (table, w) => {
    let t = table;
    for (const edgeId of w.path || []) t = tableOf(edgeId.split('>')[1].split('.')[0]) || t;
    return t;
  };
  /** Titles of the links of a table that lead to one record of another table ("Клиент", "Менеджер"). */
  const links = (table) => table.relations.filter((r) => r.kind === 'm2o').map((r) => {
    const target = tableOf(r.to);
    const col = table.columns.find((c) => c.name === String(r.id).split('>')[0].split('.')[1]);
    return target ? { id: r.id, target, title: (col && col.label) || target.label || target.name } : null;
  }).filter(Boolean);
  const fieldKeyOf = (path, column) => `${(path || []).join('|')}#${column}`;

  // periods for date fields: computed when the document is generated, so a template always shows "the last 30 days"
  const PERIODS = [
    ['today', 'сегодня', [{ relative: 'today' }, { relative: 'today' }]],
    ['last7', 'последние 7 дней', [{ relative: 'today', shift: { days: -6 } }, { relative: 'today' }]],
    ['last30', 'последние 30 дней', [{ relative: 'today', shift: { days: -29 } }, { relative: 'today' }]],
    ['week', 'текущая неделя', [{ relative: 'week_start' }, { relative: 'week_end' }]],
    ['month', 'текущий месяц', [{ relative: 'month_start' }, { relative: 'month_end' }]],
    ['prev_month', 'прошлый месяц', [{ relative: 'month_start', shift: { months: -1 } }, { relative: 'month_end', shift: { months: -1 } }]],
    ['quarter', 'текущий квартал', [{ relative: 'quarter_start' }, { relative: 'quarter_end' }]],
    ['year', 'текущий год', [{ relative: 'year_start' }, { relative: 'year_end' }]],
    ['prev_year', 'прошлый год', [{ relative: 'year_start', shift: { years: -1 } }, { relative: 'year_end', shift: { years: -1 } }]],
  ];

  /** A searchable dropdown fed by the server (/options): searches by the name of the record, shows the first 30. */
  function combo(table, col, { multiple, free, selected, onChange, placeholder }) {
    const box = window.DocgenCombobox.create({
      multiple, free, selected, placeholder,
      load: (search) => api('POST', '/options', { table: table.name, column: col.name, search, limit: 30 }),
      onChange,
    });
    return box.el;
  }

  function renderValueInput(table, col, w, field, placeholder) {
    const k = kindOf(col);
    const set = (e) => { w[field] = e.target.value; };
    if (k === 'record' || k === 'other') {
      // pick by name from the database; text columns also accept a typed value
      return combo(table, col, {
        free: k === 'other',
        placeholder: k === 'record' ? 'Начните вводить имя…' : (placeholder || 'Начните вводить…'),
        selected: w[field] !== '' && w[field] != null ? [{ value: w[field], label: (w.labels && w.labels[field]) || String(w[field]) }] : [],
        onChange: (sel) => { w[field] = sel[0] ? String(sel[0].value) : ''; w.labels = { ...(w.labels || {}), [field]: sel[0] ? sel[0].label : '' }; },
      });
    }
    if (k === 'date') return el('input', { type: 'date', value: w[field], onchange: set, oninput: set });
    if (k === 'datetime') return el('input', { type: 'datetime-local', value: w[field], onchange: set, oninput: set });
    return el('input', { type: 'number', step: 'any', value: w[field], placeholder, oninput: set });
  }

  /** "One of": several records, shown as chips. */
  function renderListPicker(table, col, w) {
    return combo(table, col, {
      multiple: true, free: kindOf(col) === 'other', placeholder: 'Начните вводить…',
      selected: w.list,
      onChange: (sel) => { w.list = sel; },
    });
  }

  function renderFilter(f, w, i, table) {
    const ttable = condTable(table, w);
    const col = columnOf(ttable, w.column);
    const noValue = w.op === 'is null' || w.op === 'is not null';
    const ops = opsFor(col);
    if (!ops.includes(w.op)) w.op = ops[0];
    const pickMany = w.op === 'in' && ['record', 'other'].includes(kindOf(col));
    const isDate = ['date', 'datetime'].includes(kindOf(col));
    const usePeriod = w.op === 'between' && isDate && w.preset;
    const choose = (e) => {
      const [pathText, column] = e.target.value.split('#');
      const path = pathText ? pathText.split('|') : [];
      const target = path.length ? tableOf(path[path.length - 1].split('>')[1].split('.')[0]) : table;
      f.where[i] = newCondition(columnOf(target, column), path);
      render();
    };
    return el('div', { class: 'card' },
      el('div', { class: 'row' },
        el('select', { title: 'Поле', onchange: choose },
          el('optgroup', { label: table.label || table.name }, table.columns.map((c) => el('option', { value: fieldKeyOf([], c.name), selected: !(w.path || []).length && c.name === w.column }, c.label || c.name))),
          links(table).map((l) => el('optgroup', { label: `${l.title} → ${l.target.label || l.target.name}` },
            l.target.columns.map((c) => el('option', { value: fieldKeyOf([l.id], c.name), selected: (w.path || [])[0] === l.id && c.name === w.column }, `${l.title}: ${c.label || c.name}`))))),
        el('button', { class: 'fit danger', title: 'Убрать условие', onclick: () => { f.where.splice(i, 1); render(); } }, '×')),
      el('select', { title: 'Условие', onchange: (e) => { w.op = e.target.value; render(); } },
        ops.map((o) => el('option', { value: o, selected: o === w.op }, opName(col, o)))),
      w.op === 'between' && isDate ? el('select', { title: 'Период', onchange: (e) => { w.preset = e.target.value; render(); } },
        el('option', { value: '' }, 'выбрать даты вручную'),
        PERIODS.map(([key, text]) => el('option', { value: key, selected: key === w.preset }, text))) : null,
      noValue ? null
        : usePeriod ? el('p', { class: 'muted' }, 'Даты считаются в момент создания документа: например, «последние 30 дней» всегда отсчитывается от сегодняшнего дня.')
          : pickMany ? renderListPicker(ttable, col, w)
            : w.op === 'between' ? el('div', null,
              el('div', { class: 'muted' }, 'от'), renderValueInput(ttable, col, w, 'value', 'от'),
              el('div', { class: 'muted' }, 'до'), renderValueInput(ttable, col, w, 'value2', 'до'))
              : renderValueInput(ttable, col, w, 'value'),
      noValue || usePeriod || w.op === 'contains' ? null : el('select', { title: 'Откуда значение', onchange: (e) => { w.ask = e.target.value === 'ask'; render(); } },
        el('option', { value: 'ask', selected: w.ask }, 'Выбрать при создании документа'),
        el('option', { value: 'fixed', selected: !w.ask }, 'Всегда это значение')),
      w.ask && !noValue && !usePeriod && w.op !== 'contains' ? el('p', { class: 'muted' }, 'Значение выше можно не заполнять: оно нужно только для проверки.') : null);
  }

  /** Scalar source: "which exact record" - found by name in the table, not by typing an id. */
  function renderRecordPicker(f, table) {
    const pk = table.columns.find((c) => c.pk);
    if (!pk) return null;
    return el('div', null,
      el('h4', null, 'Какую запись брать'),
      el('select', { title: 'Откуда значение', onchange: (e) => { f.recordAsk = e.target.value === 'ask'; render(); } },
        el('option', { value: 'ask', selected: f.recordAsk }, 'Выбрать при создании документа'),
        el('option', { value: 'fixed', selected: !f.recordAsk }, 'Всегда одну и ту же запись')),
      f.recordAsk ? el('p', { class: 'muted' }, 'При создании документа появится вопрос, какую запись взять. Другие источники можно привязать к ней.') : combo(table, pk, {
        placeholder: 'Первая запись таблицы — или найдите по имени',
        selected: f.record ? [{ value: f.record, label: f.recordLabel || String(f.record) }] : [],
        onChange: (sel) => { f.record = sel[0] ? String(sel[0].value) : ''; f.recordLabel = sel[0] ? sel[0].label : ''; },
      }));
  }

  // ---- "Чьи данные?": a list can follow the record chosen in another source (matched through the link between the tables) ----
  const isParamRef = (x) => !!x && typeof x === 'object' && typeof x.param === 'string';
  function linkTargets(table) {
    return bindings().filter((s) => s.kind === 'scalar' && !isCompanion(s)).map((s) => {
      const st = tableOf(s.source.table);
      const spk = st && st.columns.find((c) => c.pk);
      const c0 = (s.source.where || [])[0];
      if (!st || !spk || st.name === table.name || !c0 || c0.column !== spk.name || (c0.path || []).length || c0.op !== '=' || !isParamRef(c0.value)) return null;
      const rel = links(table).find((l) => l.target.name === st.name);
      if (!rel) return null;
      return { alias: s.alias, fk: String(rel.id).split('>')[0].split('.')[1], param: c0.value, source: s, title: rel.title };
    }).filter(Boolean);
  }

  function renderOwner(f, table) {
    const targets = linkTargets(table);
    const chosen = targets.find((t) => t.alias === f.link);
    return el('div', null,
      el('h4', null, 'Чьи данные?'),
      el('label', { class: 'opt' }, el('input', { type: 'radio', name: 'owner', checked: !f.link, onchange: () => { f.link = ''; render(); } }), el('span', null, 'Все строки таблицы (дальше можно сузить условиями)')),
      el('label', { class: 'opt' }, el('input', { type: 'radio', name: 'owner', disabled: !targets.length, checked: !!f.link, onchange: () => { f.link = targets[0].alias; render(); } }),
        el('span', null, 'Только строки записи из другого источника')),
      f.link && targets.length ? el('select', { onchange: (e) => { f.link = e.target.value; render(); } },
        targets.map((t) => el('option', { value: t.alias, selected: t.alias === f.link }, `${t.alias} (связь: ${t.title})`))) : null,
      chosen ? el('p', { class: 'muted' }, `Строки берутся для той записи, которую выберут в источнике «${chosen.alias}». Отдельный вопрос не появится.`) : null,
      !targets.length ? el('p', { class: 'muted' }, 'Чтобы привязать, сначала создайте источник «Одна запись» с выбором при создании документа, на который ссылается эта таблица.') : null);
  }

  // ---------------------------------------------------------------------------------------------
  // actions
  // ---------------------------------------------------------------------------------------------
  /** The conditions of a form ("which rows") as binding conditions + the test values of the ones asked at generation.
   *  `prefix` = relation steps put before every path (the simple mode filters a table reached through a pivot). */
  function buildConditions(f, table, prefix) {
    const params = {};
    const where = [];
    const pre = prefix || [];
    const addParam = (name, label, test) => { params[name] = test; return { param: name, label }; };
    f.where.forEach((w, i) => {
      const ttable = condTable(table, w);
      const col = ttable.columns.find((c) => c.name === w.column);
      const numeric = T.isNumericType(col && col.type);
      const path = w.path || [];
      const linkTitle = path.length ? (links(table).find((l) => l.id === path[0]) || {}).title : '';
      const label = `${linkTitle ? `${linkTitle}: ` : ''}${(col && col.label) || w.column}`;
      const base = () => (path.length || pre.length ? { column: w.column, path: [...pre, ...path] } : { column: w.column });
      if (w.op === 'is null' || w.op === 'is not null') { where.push({ ...base(), op: w.op }); return; }
      const sameBefore = f.where.filter((x, j) => j < i && x.column === w.column && String(x.path || []) === String(path)).length || '';
      const name = `${path.length ? `${ttable.name}_` : ''}${w.column}${sameBefore}`;
      const cond = base();
      if (w.op === 'contains') { // "contains" = a case-insensitive search for the text anywhere in the value
        cond.op = 'ilike';
        cond.value = `%${String(w.value).trim()}%`;
      } else if (w.op === 'between' && w.preset) { // "last 30 days": resolved by the server when the document is generated
        cond.op = 'between';
        cond.value = PERIODS.find((p) => p[0] === w.preset)[2];
      } else if (w.op === 'between') {
        cond.op = 'between';
        const [a, b] = [w.value, w.value2];
        cond.value = w.ask
          ? [addParam(`${name}_from`, `${label}: от`, T.filterValue('=', a, numeric)), addParam(`${name}_to`, `${label}: до`, T.filterValue('=', b, numeric))]
          : [T.filterValue('=', a, numeric), T.filterValue('=', b, numeric)];
      } else if (w.op === 'in') {
        cond.op = 'in';
        const items = ['record', 'other'].includes(kindOf(col)) ? w.list.map((v) => T.filterValue('=', String(v.value), numeric)) : T.filterValue('in', w.value, numeric);
        cond.value = w.ask ? addParam(name, label, items) : items;
      } else {
        cond.op = w.op;
        const v = T.filterValue('=', w.value, numeric);
        cond.value = w.ask ? addParam(name, label, v) : v;
      }
      where.push(cond);
    });
    return { where, params };
  }

  function buildBinding(f) {
    const table = tableOf(f.table);
    if (!f.selected.length && !f.computed.some((c) => c.show !== false)) throw new Error('Выберите хотя бы одно поле');
    const taken = new Set(f.selected.map((x) => T.fieldName(T.toBindingField(x))));
    f.computed.forEach((c) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(c.name)) throw new Error(`Название формулы «${c.name}» пишется латиницей без пробелов, например amount`);
      if (c.show !== false) {
        if (taken.has(c.name)) throw new Error(`Название формулы «${c.name}» совпадает с названием другого поля`);
        taken.add(c.name);
      }
    });
    const alias = (f.alias || T.makeAlias(f.table, bindings().map((b) => b.alias))).trim();
    const params = {};
    const where = [];
    const addParam = (name, label, test) => { params[name] = test; return { param: name, label }; };
    // scalar source: a concrete record (picked by name) or "ask when the document is created"
    if (f.kind === 'scalar' && (f.record || f.recordAsk)) {
      const pk = table.columns.find((c) => c.pk);
      if (pk) {
        const numeric = T.isNumericType(pk.type);
        if (f.recordAsk) {
          where.push({ column: pk.name, op: '=', value: addParam(pk.name, table.label || table.name, f.record ? T.filterValue('=', f.record, numeric) : undefined) });
          if (params[pk.name] === undefined) delete params[pk.name];
        } else {
          where.push({ column: pk.name, op: '=', value: T.filterValue('=', f.record, numeric) });
        }
      }
    }
    if (f.kind === 'list' && f.link) {
      const t = linkTargets(table).find((x) => x.alias === f.link);
      if (!t) throw new Error(`Источник «${f.link}» больше не подходит для привязки`);
      where.push({ column: t.fk, op: '=', value: { ...t.param } });
    }
    const cc = buildConditions(f, table);
    Object.assign(params, cc.params);
    where.push(...cc.where);
    const source = { table: f.table, where };
    if (f.kind === 'list') {
      if (f.orderBy) source.orderBy = [f.orderBy.startsWith('field:') ? { field: f.orderBy.slice(6), dir: f.dir } : { column: f.orderBy, dir: f.dir }];
      if (f.limit) source.limit = Number(f.limit);
    }
    const companion = null; // totals are not part of the logic any more; an old hidden total source is dropped on save
    return { companion, binding: { version: 1, alias, kind: f.kind, source, fields: [...f.selected.map(T.toBindingField), ...f.computed.filter((c) => c.show !== false).map((c) => ({ expr: calcExpr(c), as: c.name, ...(c.label ? { label: c.label } : {}) }))] }, params };
  }

  /** "Check" needs a value for every question asked at generation: take the first record the database has. */
  async function fillSamples(binding, params) {
    for (const cond of binding.source.where || []) {
      let t = binding.source.table;
      for (const edge of cond.path || []) t = String(edge).split('>')[1].split('.')[0];
      const refs = cond.op === 'between' && Array.isArray(cond.value) ? cond.value : [cond.value];
      for (const ref of refs) {
        if (!isParamRef(ref)) continue;
        const have = params[ref.param];
        if (have !== undefined && have !== '' && !(typeof have === 'number' && Number.isNaN(have)) && !(Array.isArray(have) && !have.length)) continue;
        try {
          const first = (await api('POST', '/options', { table: t, column: cond.column, limit: 1 })).options[0];
          if (first) params[ref.param] = cond.op === 'in' ? [first.value] : first.value;
        } catch (e) { /* the server will say which value is missing */ }
      }
    }
    return params;
  }

  async function previewForm() {
    try {
      const { binding, params: given } = buildBinding(state.form);
      const params = await fillSamples(binding, { ...given });
      const rows = await api('POST', '/bindings/preview', { binding, params, limit: 5 });
      state.preview = { alias: '__form__', rows };
      say('ok', null);
    } catch (e) { fail(e); state.preview = null; }
    render();
  }

  async function doPreview(b) {
    try {
      const params = {};
      const rows = await api('POST', '/bindings/preview', { binding: b, params, limit: 5 });
      state.preview = { alias: b.alias, rows };
      say('ok', null);
    } catch (e) { fail(e); state.preview = null; }
    render();
  }

  async function persist(list) {
    const updated = await api('PUT', `/templates/${TEMPLATE_ID}`, { bindings: list });
    state.template.bindings = updated.bindings;
  }

  async function saveForm() {
    try {
      const { binding, companion } = buildBinding(state.form);
      const compAlias = `${binding.alias}_total`;
      if (state.editing) {
        const old = bindings().find((b) => b.alias === state.editing);
        const oldComp = old && companionOf(old);
        if (companion && !oldComp && bindings().some((b) => b.alias === compAlias)) throw new Error(`Имя «${compAlias}» для итога уже занято`);
        await persist(bindings().flatMap((b) => (b.alias === state.editing ? [binding, ...(companion ? [companion] : [])] : b === oldComp ? [] : [b])));
        const gone = ((old && old.fields) || []).map((f) => T.fieldName(f)).filter((n) => !binding.fields.some((f) => T.fieldName(f) === n));
        say('ok', `Источник «${binding.alias}» обновлён.${gone.length ? ` Убраны поля: ${gone.join(', ')}. Их ключи в тексте шаблона остались, удалите их вручную.` : ''}`);
      } else {
        if (bindings().some((b) => b.alias === binding.alias)) throw new Error(`Имя «${binding.alias}» уже занято`);
        if (companion && bindings().some((b) => b.alias === compAlias)) throw new Error(`Имя «${compAlias}» для итога уже занято`);
        await persist([...bindings(), binding, ...(companion ? [companion] : [])]);
        say('ok', `Источник «${binding.alias}» сохранён${companion ? '. Итог готов: кнопки «Итого» на его карточке' : ''}`);
      }
      state.form = null; state.editing = null; state.tab = 'sources'; state.preview = null;
    } catch (e) { fail(e); }
    render();
  }

  // ---- editing a saved source: the binding is turned back into the form ----
  /** Inverse of buildBinding: the form state that would produce this binding. Anything the form cannot show goes to `warnings`. */
  function formFromBinding(b) {
    const table = tableOf(b.source.table);
    const f = { ...newForm(), table: b.source.table, kind: b.kind, alias: b.alias, warnings: [] };
    const warn = (text) => f.warnings.push(text);
    const isParam = (x) => x && typeof x === 'object' && typeof x.param === 'string';
    const isRel = (x) => x && typeof x === 'object' && typeof x.relative === 'string';

    (b.fields || []).forEach((fld) => {
      if (fld.children) { warn(`вложенные строки «${fld.as}» (эта форма их не изменяет, при сохранении они пропадут)`); return; }
      if (fld.expr !== undefined) {
        const parsed = exprToCalc(fld.expr);
        if (!parsed) { warn(`формула «${fld.as}» сложнее, чем умеет форма`); return; }
        if (fld.agg) {
          let c = f.computed.find((x) => { try { return JSON.stringify(calcExpr(x)) === JSON.stringify(fld.expr); } catch { return false; } });
          if (!c) {
            let name = String(fld.as || '').replace(new RegExp(`^${fld.agg}_`), '') || 'amount';
            for (let n = 2; f.computed.some((x) => x.name === name); n += 1) name = `${name}${n}`;
            c = { name, ...parsed, show: false };
            f.computed.push(c);
          }
          if (fld.as !== `${fld.agg}_${c.name}`) warn(`итог «${fld.as}» будет называться «${fld.agg}_${c.name}»`);
          warn(`итог «${fld.as}» (итоги больше не используются)`);
        } else f.computed.push({ name: fld.as, ...parsed, show: true, ...(fld.label ? { label: fld.label } : {}) });
      } else if (fld.agg) warn(`итог «${fld.as || fld.agg}» (итоги больше не используются)`);
      else f.selected.push({ key: selKey(fld.path || [], fld.column), path: (fld.path || []).slice(), column: fld.column });
    });
    // open the branches of the tree that hold selected fields
    f.selected.forEach((sel) => sel.path.forEach((_, i) => { state.expanded[sel.path.slice(0, i + 1).join('|')] = true; }));

    const where = (b.source.where || []).slice();
    f.recordAsk = false;
    const pk = table.columns.find((c) => c.pk);
    if (b.kind === 'scalar' && pk && where.length && where[0].column === pk.name && !(where[0].path || []).length && where[0].op === '=') {
      const c = where.shift(); // "which record" has its own place in the form
      if (isParam(c.value)) f.recordAsk = true; else f.record = String(c.value);
    }
    if (b.kind === 'list') {
      const li = where.findIndex((c) => !(c.path || []).length && c.op === '=' && isParam(c.value)
        && linkTargets(table).some((t) => t.fk === c.column && t.param.param === c.value.param));
      if (li >= 0) {
        const c = where.splice(li, 1)[0];
        f.link = linkTargets(table).find((t) => t.fk === c.column && t.param.param === c.value.param).alias;
      }
    }
    where.forEach((c, i) => {
      const path = c.path || [];
      if (path.length > 1) { warn(`условие ${i + 1}: переход через несколько связей`); return; }
      const ttable = condTable(table, { path });
      const col = ttable && ttable.columns.find((x) => x.name === c.column);
      if (!col) { warn(`условие ${i + 1}: поле «${c.column}» не найдено`); return; }
      const w = newCondition(col, path.slice());
      w.ask = false;
      const v = c.value;
      const kind = kindOf(col);
      if (c.op === 'is null' || c.op === 'is not null') w.op = c.op;
      else if (c.op === 'like' || c.op === 'ilike') {
        const inner = String(v).replace(/^%/, '').replace(/%$/, '');
        if (/[%_]/.test(inner)) warn(`условие ${i + 1}: маска со знаками % или _`);
        w.op = 'contains'; w.value = inner;
      } else if (c.op === 'between') {
        w.op = 'between';
        if (Array.isArray(v) && v.every(isRel)) {
          const hit = PERIODS.find((p) => JSON.stringify(p[2]) === JSON.stringify(v));
          if (hit) w.preset = hit[0]; else warn(`условие ${i + 1}: свой относительный период`);
        } else if (Array.isArray(v) && v.every(isParam)) w.ask = true;
        else if (Array.isArray(v) && !v.some(isRel) && !v.some(isParam)) { w.value = String(v[0]); w.value2 = String(v[1]); }
        else warn(`условие ${i + 1}: период из разных видов значений`);
      } else if (c.op === 'in') {
        w.op = 'in';
        if (isParam(v)) w.ask = true;
        else if (['record', 'other'].includes(kind)) w.list = [].concat(v).map((x) => ({ value: String(x), label: String(x) }));
        else w.value = [].concat(v).join(', ');
      } else {
        w.op = c.op;
        if (isParam(v)) w.ask = true;
        else if (isRel(v)) warn(`условие ${i + 1}: дата относительно сегодняшней вне периода`);
        else w.value = String(v);
      }
      f.where.push(w);
    });

    const o = (b.source.orderBy || [])[0];
    if (o) {
      if (o.field !== undefined) f.orderBy = `field:${o.field}`;
      else if (!(o.path || []).length) f.orderBy = o.column;
      else warn('сортировка по полю связанной таблицы');
      f.dir = String(o.dir || 'asc').toLowerCase();
    }
    if ((b.source.orderBy || []).length > 1) warn('сортировка по нескольким полям');
    if (b.source.limit) f.limit = String(b.source.limit);
    return f;
  }

  /** The form shows names, the binding stores ids and values: look the names up. */
  async function resolveLabels(f) {
    const table = tableOf(f.table);
    const ask = async (t, col, values) => {
      try { return (await api('POST', '/options', { table: t.name, column: col.name, values, limit: 200 })).options; } catch (e) { return []; }
    };
    const nameOf = (options, v) => (options.find((o) => String(o.value) === String(v)) || {}).label || String(v);
    const pk = table.columns.find((c) => c.pk);
    if (f.record && pk) f.recordLabel = nameOf(await ask(table, pk, [f.record]), f.record);
    for (const w of f.where) {
      const t = condTable(table, w);
      const col = columnOf(t, w.column);
      if (!['record', 'other'].includes(kindOf(col))) continue;
      if (w.list.length) {
        const options = await ask(t, col, w.list.map((x) => x.value));
        w.list = w.list.map((x) => ({ value: x.value, label: nameOf(options, x.value) }));
      } else if (w.value !== '') w.labels = { value: nameOf(await ask(t, col, [w.value]), w.value) };
    }
    render();
  }

  function editBinding(b) {
    if (b.kind === 'custom') { editCustom(b); return; }
    state.expanded = {};
    state.form = formFromBinding(b);
    state.editing = b.alias;
    state.tab = 'new';
    state.preview = null;
    say('ok', null);
    render();
    resolveLabels(state.form);
  }

  async function removeBinding(alias) {
    try {
      const base = bindings().find((b) => b.alias === alias);
      const comp = base && base.kind === 'list' ? companionOf(base) : null;
      await persist(bindings().filter((b) => b.alias !== alias && b !== comp));
      say('ok', `Источник «${alias}» удалён. Ключи в тексте шаблона остались — удалите их вручную.`);
    } catch (e) { fail(e); }
    render();
  }

  // ---------------------------------------------------------------------------------------------
  // own attributes: values that are not in the database and arrive in the request JSON
  // ---------------------------------------------------------------------------------------------
  const TYPE_NAMES = { value: 'Значение (текст или число)', object: 'Объект (внутри свои атрибуты)', list: 'Список (строки таблицы)' };
  const TYPE_SHORT = { value: 'значение', object: 'объект', list: 'список' };
  const blankAttr = () => ({ name: '', key: '', type: 'value', attrs: [] });
  const newCustom = () => ({ alias: '', key: '', type: 'value', attrs: [] });

  /** The form state turned into a binding: empty key = the same as the name; inner attributes only for object / list. */
  function customBinding(form) {
    const clean = (a, top) => {
      const out = { ...(top ? {} : { name: String(a.name || '').trim() }), key: String(a.key || '').trim() || String(top ? form.alias : a.name).trim(), type: a.type };
      if (a.type !== 'value') out.attrs = (a.attrs || []).map((c) => clean(c, false));
      return out;
    };
    return { version: 1, alias: String(form.alias || '').trim(), kind: 'custom', ...clean(form, true) };
  }

  /** Mistakes worth telling right away, in plain words; the server checks everything again. */
  function customProblems(b) {
    const out = [];
    if (!T.CUSTOM_NAME.test(b.alias)) out.push('Название в шаблоне: только латинские буквы, цифры и _, не с цифры (оно станет частью ключа, например {d.total}).');
    const walk = (a, where) => {
      if (a.type === 'value') return;
      if (!a.attrs.length) out.push(`«${where}»: добавьте хотя бы один внутренний атрибут или выберите тип «Значение».`);
      const seen = new Set();
      a.attrs.forEach((c) => {
        if (!T.CUSTOM_NAME.test(c.name)) out.push(`«${where}»: название «${c.name}» должно быть латиницей, цифрами и _.`);
        else if (seen.has(c.name)) out.push(`«${where}»: название «${c.name}» повторяется.`);
        seen.add(c.name);
        walk(c, `${where}.${c.name}`);
      });
    };
    walk(b, b.alias);
    return out;
  }

  function renderAttrFields(a, top, onRemove) {
    const typeSelect = el('select', { onchange: (e) => { a.type = e.target.value; if (a.type === 'value') a.attrs = []; else if (!a.attrs.length) a.attrs.push(blankAttr()); render(); } },
      Object.entries(TYPE_NAMES).map(([v, t]) => el('option', { value: v, selected: a.type === v }, t)));
    return [
      el('div', { class: 'row' },
        top
          ? el('input', { value: a.alias, disabled: !!state.customEditing, placeholder: 'Название в шаблоне, например total', oninput: (e) => { a.alias = e.target.value; refreshSample(); } })
          : el('input', { value: a.name, placeholder: 'Название в шаблоне', oninput: (e) => { a.name = e.target.value; refreshSample(); } }),
        el('input', { value: a.key, placeholder: 'Ключ в JSON (пусто = как название)', title: 'Достаточно имени ключа, например total: он ищется во всём JSON на любой глубине (берётся тот, что ближе к началу). Если таких ключей несколько, пишите путь целиком: category.product.total', oninput: (e) => { a.key = e.target.value; refreshSample(); } })),
      el('div', { class: 'row' }, typeSelect, onRemove ? el('button', { class: 'fit danger', title: 'Убрать этот атрибут', onclick: onRemove }, '×') : null),
    ];
  }

  function renderAttrTree(a, top, onRemove) {
    return el('div', { class: top ? null : 'attr' },
      renderAttrFields(a, top, onRemove),
      a.type !== 'value' ? el('div', { class: 'attr-kids' },
        el('p', { class: 'muted' }, a.type === 'list' ? 'Что внутри каждой строки списка:' : 'Что внутри объекта:'),
        a.attrs.map((c, i) => renderAttrTree(c, false, () => { a.attrs.splice(i, 1); render(); })),
        el('button', { onclick: () => { a.attrs.push(blankAttr()); render(); } }, '+ внутренний атрибут')) : null);
  }

  /** The "what do we look for in the JSON" box: rebuilt while typing, so it always matches the form. */
  function sampleBox() {
    let lines = null;
    try { const b = customBinding(state.custom); if (!customProblems(b).length) lines = T.customFields(b); } catch (e) { lines = null; }
    return lines
      ? [el('h4', null, 'Что ищем в JSON'), el('ul', { class: 'asked' }, lines.map((x) => el('li', null, x))),
        el('p', { class: 'muted' }, 'Имя без точек ищется во всём JSON на любой глубине; если таких ключей несколько, берётся тот, что ближе к началу. Нужен конкретный: пишите путь целиком, например category.product.total. Нет ключа в JSON — в документе пустое место. Значение подставляется как пришло, без форматирования.')]
      : [el('p', { class: 'muted' }, 'Заполните названия (латиницей), и здесь появится, что именно ищем в JSON.')];
  }
  function refreshSample() {
    const box = document.getElementById('sample-box');
    if (box && state.custom) box.replaceChildren(...sampleBox());
  }

  function renderCustomForm() {
    const f = state.custom;
    return el('div', null,
      el('h4', null, 'Свой атрибут'),
      el('p', { class: 'muted' }, 'Для данных, которых нет в базе: итог, посчитанный в программе, комментарий и т. п. Название — как атрибут будет называться в шаблоне. Ключ — как он называется в приходящем JSON: достаточно имени (например total), оно ищется в любом месте большого JSON, или путь через точку (category.product.total).'),
      renderAttrTree(f, true, null),
      state.customEditing ? el('p', { class: 'muted' }, 'Название атрибута менять нельзя: на него опираются ключи в документе. Остальное можно менять.') : null,
      el('div', { id: 'sample-box' }, sampleBox()),
      el('div', { class: 'footer' },
        el('button', { class: 'primary', onclick: () => saveCustom() }, 'Сохранить'),
        el('button', { onclick: () => { state.custom = null; state.customEditing = null; state.tab = 'sources'; say('ok', null); render(); } }, 'Отмена')));
  }

  async function saveCustom() {
    try {
      const binding = customBinding(state.custom);
      const problems = customProblems(binding);
      if (problems.length) throw new Error(problems.join('\n'));
      if (state.customEditing) {
        await persist(bindings().map((b) => (b.alias === state.customEditing ? binding : b)));
        say('ok', `Атрибут «${binding.alias}» обновлён. Ключи, которых больше нет, остались в тексте шаблона, удалите их вручную.`);
      } else {
        if (bindings().some((b) => b.alias === binding.alias)) throw new Error(`Имя «${binding.alias}» уже занято`);
        await persist([...bindings(), binding]);
        say('ok', `Атрибут «${binding.alias}» сохранён. Его ключи на вкладке «Источники».`);
      }
      state.custom = null; state.customEditing = null; state.tab = 'sources';
    } catch (e) { fail(e); }
    render();
  }

  function editCustom(b) {
    const back = (a) => ({ name: a.name || '', key: a.key, type: a.type, attrs: (a.attrs || []).map(back) });
    state.custom = { alias: b.alias, ...back({ key: b.key, type: b.type, attrs: b.attrs }) };
    state.customEditing = b.alias;
    state.tab = 'custom';
    say('ok', null);
    render();
  }

  function renderCustomCard(b) {
    const k = T.customKeys(b);
    const fields = T.customFields(b);
    return el('div', { class: 'card' },
      el('div', { class: 'card-head' },
        el('b', null, b.alias),
        el('span', { class: 'muted' }, `свой атрибут · ${TYPE_SHORT[b.type]} · из JSON`)),
      k.values.length ? el('div', { class: 'chips' }, k.values.map((v) => el('button', { class: 'chip', title: v.key, onclick: () => insertText(v.key) }, v.label))) : null,
      k.lists.map((l) => el('div', { class: 'actions' },
        el('button', { class: 'primary', title: `${l.first.join('  ')}`, onclick: () => insertPlan({ header: state.formats.header === 'yes' ? l.header : [], rows: [l.first, l.second] }) }, `Вставить таблицу: ${l.label}`))),
      k.manual.length ? el('p', { class: 'muted' }, k.manual.join('; ')) : null,
      el('details', null, el('summary', { class: 'muted' }, 'Ключи в JSON'), el('ul', { class: 'asked' }, fields.map((x) => el('li', null, x)))),
      el('div', { class: 'actions' }, el('span', { class: 'actions-sub' },
        el('button', { onclick: () => editCustom(b) }, 'Изменить'),
        el('button', { class: 'danger', onclick: () => removeBinding(b.alias) }, 'Удалить'))));
  }

  async function load() {
    try {
      [state.schema, state.template] = await Promise.all([api('GET', '/schema'), api('GET', `/templates/${TEMPLATE_ID}`)]);
      state.form = newForm();
    } catch (e) { fail(e); }
    if (state.schema && state.template) render();
    else $app().replaceChildren(el('div', { class: 'error' }, state.message ? state.message.text : 'Ошибка загрузки'));
  }

  // ---- ONLYOFFICE plugin entry points ----
  window.Asc = window.Asc || {};
  window.Asc.plugin = window.Asc.plugin || {};
  // follow the editor theme: dark editor -> light text on a dark panel
  function applyTheme(theme) {
    let dark = !!theme && typeof theme.type === 'string' && /dark/i.test(theme.type);
    const bg = theme && /^#([0-9a-f]{6})$/i.exec(String(theme['background-normal'] || '')); // no explicit type: judge by the background colour
    if (!dark && bg && !(theme && theme.type)) { const n = parseInt(bg[1], 16); dark = (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) < 128; }
    document.documentElement.classList.toggle('dark', dark);
  }
  window.Asc.plugin.onThemeChanged = function (theme) {
    if (window.Asc.plugin.onThemeChangedBase) window.Asc.plugin.onThemeChangedBase(theme);
    applyTheme(theme);
  };
  window.Asc.plugin.init = function () { applyTheme(window.Asc.plugin.theme); load(); };
  window.Asc.plugin.button = function () { /* no buttons: the panel is the UI */ };
  window.DocgenPlugin = { state, render, load }; // for tests
}());
