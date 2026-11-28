'use strict';

/**
 * "Own attributes": values that are NOT in the database (a total counted by the front end, a note, a number
 * from another system). The template author creates an attribute by hand and says which key of the request
 * JSON it reads; the attribute is then placed in the document like any other key.
 *
 * Binding (kind "custom", version 1):
 *
 *   { "version": 1, "alias": "total",    "kind": "custom", "key": "ammount", "type": "value" }
 *      -> {d.total}                         reads data.ammount
 *
 *   { "version": 1, "alias": "customer", "kind": "custom", "key": "customer", "type": "object",
 *     "attrs": [ { "name": "name", "key": "name", "type": "value" },
 *                { "name": "city", "key": "address.city", "type": "value" } ] }
 *      -> {d.customer.name}, {d.customer.city}
 *
 *   { "version": 1, "alias": "rows", "kind": "custom", "key": "items", "type": "list",
 *     "attrs": [ { "name": "title", "key": "product", "type": "value" }, ... ] }
 *      -> table row: {d.rows[i].title}  /  {d.rows[i+1].title}
 *
 * - "alias" / "name" are the names used in the template; "key" says where in the JSON the value is:
 *     "total"                  just a name: the key is searched in the whole JSON, at any depth; the one closest
 *                              to the top wins (several at one depth: the first in the JSON); a key whose value
 *                              has the wrong kind (a text where a list is needed) is skipped
 *     "category.product.total" a path with dots: exactly that place, counted from the top of the JSON
 *                              (an exact key that itself contains a dot is tried first)
 * - The key of the top attribute is looked for in the whole request "data"; the key of an inner attribute
 *   is looked for inside its parent (the object, or one item of the list).
 * - Types: value (text, number, true/false; kept exactly as it came, no formatting), object, list.
 * - A key that is missing in the JSON gives an empty place (empty value, empty object, empty list); nothing fails.
 * - Data from the database never goes into these attributes; when a document is made from the database
 *   (no "data" in the request), they are empty.
 */

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TYPES = new Set(['value', 'object', 'list']);
const MAX_DEPTH = 8;
const MAX_KEY = 200;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function checkAttr(a, where, depth, errors) {
  if (!isObj(a)) { errors.push(`${where}: must be an object`); return; }
  if (!TYPES.has(a.type)) errors.push(`${where}: type must be "value", "object" or "list"`);
  if (typeof a.key !== 'string' || !a.key.trim() || a.key.length > MAX_KEY) errors.push(`${where}: key (the name in the JSON) must be a non-empty string`);
  if (a.type === 'object' || a.type === 'list') {
    if (!Array.isArray(a.attrs) || !a.attrs.length) { errors.push(`${where}: ${a.type} needs at least one inner attribute`); return; }
    if (depth >= MAX_DEPTH) { errors.push(`${where}: too deeply nested (max ${MAX_DEPTH} levels)`); return; }
    const seen = new Set();
    a.attrs.forEach((c, i) => {
      const w = `${where}.${c && c.name ? c.name : `#${i}`}`;
      if (!c || typeof c.name !== 'string' || !IDENT.test(c.name)) errors.push(`${w}: name must match [A-Za-z_][A-Za-z0-9_]*`);
      else if (seen.has(c.name)) errors.push(`${w}: duplicate name`);
      else seen.add(c.name);
      checkAttr(c, w, depth + 1, errors);
    });
  } else if (a.attrs !== undefined && !(Array.isArray(a.attrs) && !a.attrs.length)) {
    errors.push(`${where}: a value cannot have inner attributes`);
  }
}

/** Errors of a custom binding (same shape as validateBinding returns). */
function validateCustom(binding) {
  const errors = [];
  if (binding.version !== 1) errors.push(`unsupported binding version "${binding.version}"`);
  if (typeof binding.alias !== 'string' || !IDENT.test(binding.alias)) errors.push('alias must match [A-Za-z_][A-Za-z0-9_]*');
  checkAttr(binding, binding.alias || 'attribute', 0, errors);
  return { errors, params: [] };
}

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const SEARCH_LIMIT = 100000; // nodes looked at; a request is far smaller than that

/** What kind of value suits an attribute type (a name found with another kind of value is skipped). */
const fits = (type) => (v) => (type === 'object' ? isObj(v) : type === 'list' ? Array.isArray(v) : v === null || typeof v !== 'object');

/** Searches a key by its name in the whole JSON, level by level: the one closest to the top wins. */
function findByName(root, name, accept) {
  const queue = [root];
  for (let i = 0; i < queue.length && i < SEARCH_LIMIT; i += 1) {
    const node = queue[i];
    if (isObj(node) && hasOwn(node, name) && accept(node[name])) return { found: true, value: node[name] };
    const kids = Array.isArray(node) ? node : isObj(node) ? Object.values(node) : [];
    for (const k of kids) if (k !== null && typeof k === 'object') queue.push(k);
  }
  return { found: false };
}

/** Where a key points: a name is searched everywhere, a path with dots is followed exactly. undefined = not there. */
function readKey(obj, key, type) {
  if (!isObj(obj)) return undefined;
  if (hasOwn(obj, key) && (key.includes('.') || fits(type)(obj[key]))) return obj[key];
  if (!key.includes('.')) {
    const hit = findByName(obj, key, fits(type));
    return hit.found ? hit.value : undefined;
  }
  let cur = obj;
  for (const part of key.split('.')) {
    if (!isObj(cur) || !hasOwn(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

/** The value of one attribute inside `parent` (the whole request for a top attribute). */
function resolveAttr(a, parent) {
  const raw = readKey(parent, a.key, a.type);
  if (a.type === 'object') {
    const inner = isObj(raw) ? raw : {};
    const out = {};
    for (const c of a.attrs) out[c.name] = resolveAttr(c, inner);
    return out;
  }
  if (a.type === 'list') {
    const items = Array.isArray(raw) ? raw : [];
    return items.map((item) => {
      const inner = isObj(item) ? item : {};
      const out = {};
      for (const c of a.attrs) out[c.name] = resolveAttr(c, inner);
      return out;
    });
  }
  // value: text, number or true/false exactly as it came; anything else (a whole object, a list) is not a value
  return raw === null || raw === undefined || typeof raw === 'object' ? null : raw;
}

/** Data for the template: what {d.<alias>...} reads. `payload` is the request "data" ({} when there is none). */
function resolveCustom(binding, payload) {
  return resolveAttr(binding, isObj(payload) ? payload : {});
}

/** Merges two sample shapes (two attributes may read different parts of the same JSON object or list). */
function mergeSample(a, b) {
  if (isObj(a) && isObj(b)) {
    const out = { ...a };
    for (const [k, v] of Object.entries(b)) out[k] = k in out ? mergeSample(out[k], v) : v;
    return out;
  }
  if (Array.isArray(a) && Array.isArray(b)) return [mergeSample(a[0], b[0])];
  return a === null || a === undefined ? b : a;
}

/** Puts `value` at the dotted `key` of `target` ("address.city" -> { address: { city } }). */
const putPath = (target, key, value) => {
  const parts = key.split('.');
  let cur = target;
  parts.slice(0, -1).forEach((p) => { cur[p] = isObj(cur[p]) ? cur[p] : {}; cur = cur[p]; });
  const last = parts[parts.length - 1];
  cur[last] = last in cur ? mergeSample(cur[last], value) : value;
};

/** For the "what must the JSON contain" description: the sample shape and the list of expected keys. */
function describeCustom(binding) {
  const fields = [];
  const sample = (a, prefix) => {
    const label = prefix ? `${prefix}.${a.key}` : a.key;
    if (a.type === 'value') { fields.push(a.key.includes('.') ? label : `${label} (searched by name)`); return null; }
    const inner = {};
    for (const c of a.attrs) putPath(inner, c.key, sample(c, a.type === 'list' ? `${label}[]` : label));
    return a.type === 'list' ? [inner] : inner;
  };
  const example = {};
  putPath(example, binding.key, sample(binding, ''));
  const expects = { value: 'a text, a number or true/false', object: 'an object', list: 'an array of objects' }[binding.type];
  return { alias: binding.alias, kind: 'custom', expects: `${expects}, ${binding.key.includes('.') ? `at the path "${binding.key}"` : `found by the name "${binding.key}" anywhere in the JSON`} (missing = empty)`, fields: [...new Set(fields)], example };
}

module.exports = { validateCustom, resolveCustom, describeCustom, mergeSample };
