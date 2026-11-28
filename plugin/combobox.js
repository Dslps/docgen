/* A dropdown with search: type to narrow the list (searched on the server), pick one record - or several, shown as chips.
 * No dependencies. Used by the editor plugin and by the generate dialog of the demo admin page.
 *
 *   const box = DocgenCombobox.create({
 *     load: (search) => Promise<{ options: [{ value, label }], truncated, total }>,   // e.g. POST /options
 *     multiple: false,            // true: several values, chips with a cross
 *     free: false,                // true: a typed text that is not in the list is accepted as the value
 *     placeholder: 'Начните вводить…',
 *     selected: [{ value, label }],                    // initial selection
 *     onChange: (selected) => {},                      // selected = [{ value, label }] (one item at most when not multiple)
 *   });
 *   parent.append(box.el);   box.get() -> selection   box.set([{ value, label }])
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DocgenCombobox = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const CSS = `
.dgcb{position:relative;margin:3px 0;font:13px/1.35 Arial,sans-serif;color:var(--fg-strong,#222)}
.dgcb *{box-sizing:border-box}
.dgcb-field{display:flex;flex-wrap:wrap;gap:4px;align-items:center;background:var(--bg,#fff);border:1px solid var(--border-ctl,#888);border-radius:3px;padding:2px 4px;min-height:28px}
.dgcb-field:focus-within{border-color:#3a7bd5;box-shadow:0 0 0 1px #3a7bd5}
.dgcb-input{flex:1 1 80px;min-width:60px;border:0;outline:0;background:transparent;padding:3px 2px;font:inherit;color:var(--fg-strong,#222)}
.dgcb-chip{display:inline-flex;align-items:center;gap:4px;background:var(--chip,#e4ecf9);border-radius:10px;padding:1px 4px 1px 8px}
.dgcb-x{border:0;background:transparent;cursor:pointer;color:var(--label,#555);padding:0 3px;font:inherit}
.dgcb-x:hover{color:#c00}
.dgcb-list{position:absolute;z-index:50;left:0;right:0;top:100%;margin-top:2px;background:var(--bg,#fff);border:1px solid var(--border-ctl,#888);border-radius:3px;max-height:230px;overflow-y:auto;box-shadow:0 4px 12px rgba(0,0,0,.25)}
.dgcb-opt{padding:5px 8px;cursor:pointer}
.dgcb-opt.active,.dgcb-opt:hover{background:#3a7bd5;color:#fff}
.dgcb-opt.picked{font-weight:bold}
.dgcb-note{padding:5px 8px;color:var(--muted,#666);font-size:12px;border-top:1px solid var(--border,#eee)}
`;

  function ensureStyle(doc) {
    if (doc.getElementById('dgcb-style')) return;
    const st = doc.createElement('style');
    st.id = 'dgcb-style';
    st.textContent = CSS;
    doc.head.appendChild(st);
  }

  function create(opts) {
    const o = Object.assign({ multiple: false, free: false, placeholder: 'Начните вводить…', selected: [], onChange() {}, delay: 250 }, opts);
    ensureStyle(document);
    let selected = o.selected.slice();
    let results = { options: [], truncated: false, total: 0 };
    let open = false;
    let active = -1;
    let seq = 0;
    let timer = null;
    let status = ''; // '' | 'loading' | 'error'

    const el = document.createElement('div');
    el.className = 'dgcb';
    const field = document.createElement('div');
    field.className = 'dgcb-field';
    const input = document.createElement('input');
    input.className = 'dgcb-input';
    input.type = 'text';
    input.autocomplete = 'off';
    const list = document.createElement('div');
    list.className = 'dgcb-list';
    list.hidden = true;
    field.append(input);
    el.append(field, list);

    const isPicked = (v) => selected.some((s) => String(s.value) === String(v));
    const labelOf = () => (selected[0] ? selected[0].label : '');

    function emit() { o.onChange(selected.slice()); }

    function paintField() {
      [...field.querySelectorAll('.dgcb-chip')].forEach((n) => n.remove());
      if (o.multiple) {
        selected.forEach((s) => {
          const chip = document.createElement('span');
          chip.className = 'dgcb-chip';
          chip.append(document.createTextNode(s.label));
          const x = document.createElement('button');
          x.type = 'button';
          x.className = 'dgcb-x';
          x.title = 'Убрать';
          x.textContent = '×';
          x.addEventListener('mousedown', (e) => e.preventDefault());
          x.addEventListener('click', () => { selected = selected.filter((v) => String(v.value) !== String(s.value)); paintField(); emit(); if (open) paintList(); });
          chip.append(x);
          field.insertBefore(chip, input);
        });
        input.placeholder = selected.length ? '' : o.placeholder;
      } else {
        [...field.querySelectorAll('.dgcb-clear')].forEach((n) => n.remove());
        if (selected.length) {
          const x = document.createElement('button');
          x.type = 'button';
          x.className = 'dgcb-x dgcb-clear';
          x.title = 'Очистить';
          x.textContent = '×';
          x.addEventListener('mousedown', (e) => e.preventDefault());
          x.addEventListener('click', () => { selected = []; input.value = ''; paintField(); emit(); });
          field.append(x);
        }
        input.placeholder = o.placeholder;
      }
    }

    function paintList() {
      list.replaceChildren();
      results.options.forEach((opt, i) => {
        const row = document.createElement('div');
        row.className = `dgcb-opt${i === active ? ' active' : ''}${isPicked(opt.value) ? ' picked' : ''}`;
        row.textContent = opt.label;
        row.addEventListener('mousedown', (e) => { e.preventDefault(); choose(opt); });
        list.append(row);
      });
      const note = document.createElement('div');
      note.className = 'dgcb-note';
      if (status === 'loading') note.textContent = 'Загрузка…';
      else if (status === 'error') note.textContent = 'Не удалось загрузить список';
      else if (!results.options.length) note.textContent = o.free && input.value.trim() ? 'Нет в списке: Enter, чтобы взять как есть' : 'Ничего не найдено';
      else if (results.truncated) note.textContent = `Показано ${results.options.length} из ${results.total || '…'}. Уточните поиск.`;
      if (note.textContent) list.append(note);
    }

    function choose(opt) {
      if (o.multiple) {
        selected = isPicked(opt.value) ? selected.filter((s) => String(s.value) !== String(opt.value)) : [...selected, opt];
        input.value = '';
        paintField();
        emit();
        paintList();
        input.focus();
      } else {
        selected = [opt];
        input.value = opt.label;
        paintField();
        emit();
        close();
      }
    }

    async function run(search) {
      const mine = ++seq;
      status = 'loading';
      paintList();
      try {
        const r = await o.load(search);
        if (mine !== seq) return; // a newer search is already running
        results = { options: r.options || [], truncated: !!r.truncated, total: r.total };
        status = '';
      } catch (e) {
        if (mine !== seq) return;
        results = { options: [], truncated: false, total: 0 };
        status = 'error';
      }
      active = results.options.length ? 0 : -1;
      paintList();
    }

    function openList() {
      if (open) return;
      open = true;
      list.hidden = false;
      // a picked single value is shown in the box; searching starts from an empty query
      run('');
    }
    function close() {
      open = false;
      list.hidden = true;
      clearTimeout(timer);
      seq += 1;
      if (!o.multiple) input.value = labelOf();
      else input.value = '';
    }

    input.addEventListener('focus', () => { if (!o.multiple) input.select(); openList(); });
    input.addEventListener('click', openList);
    input.addEventListener('blur', () => {
      if (o.free && input.value.trim() && !(selected[0] && selected[0].label === input.value && !o.multiple)) {
        const text = input.value.trim();
        if (!o.multiple) { selected = [{ value: text, label: text }]; paintField(); emit(); }
      }
      close();
    });
    input.addEventListener('input', () => {
      openList();
      clearTimeout(timer);
      timer = setTimeout(() => run(input.value.trim()), o.delay);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); openList(); active = Math.min(active + 1, results.options.length - 1); paintList(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(active - 1, 0); paintList(); }
      else if (e.key === 'Enter') {
        e.preventDefault();
        if (open && results.options[active]) choose(results.options[active]);
        else if (o.free && input.value.trim()) { const t = input.value.trim(); choose({ value: t, label: t }); }
      } else if (e.key === 'Escape') { close(); }
      else if (e.key === 'Backspace' && o.multiple && !input.value && selected.length) {
        selected = selected.slice(0, -1); paintField(); emit(); if (open) paintList();
      }
    });

    paintField();
    if (!o.multiple) input.value = labelOf();

    return {
      el,
      get: () => selected.slice(),
      set(next) { selected = (next || []).slice(); if (!o.multiple) input.value = labelOf(); paintField(); },
    };
  }

  return { create };
}));
