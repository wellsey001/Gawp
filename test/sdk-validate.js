// Checks a JSON response the way the Jellyfin Kotlin SDK (and so Findroid) would read it:
// required fields present and non-null, numbers/strings/booleans of the right kind,
// enum values spelt exactly, UUIDs and dates parseable. Unknown keys are ignored, like the SDK.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const schema = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'jellyfin-sdk-schema.json'), 'utf8'));
export const returnsOf = (op) => schema.returns[op];

const UUID_RE = /^([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
// java.time.ZonedDateTime.parse needs an offset or Z
const DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

function clean(t) {
  return t.replace(/@\w+(\([^)]*\))?\s*/g, '').replace(/^kotlinx\.serialization\.json\./, '').trim();
}

function split(args) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of args) {
    if (ch === '<') depth++;
    if (ch === '>') depth--;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

export function validate(type, value, where = '$', errors = []) {
  const t = clean(type);
  const err = (m) => errors.push(`${where}: ${m}`);
  if (value === null || value === undefined) { err(`null where ${t} is needed`); return errors; }
  let m;
  if ((m = t.match(/^(List|Collection|Set)<(.+)>$/))) {
    if (!Array.isArray(value)) return err(`expected a list of ${m[2]}`), errors;
    value.forEach((v, i) => validate(m[2], v, `${where}[${i}]`, errors));
    return errors;
  }
  if ((m = t.match(/^Map<(.+)>$/))) {
    const [k, v] = split(m[1]);
    if (typeof value !== 'object' || Array.isArray(value)) return err('expected an object (map)'), errors;
    for (const [key, val] of Object.entries(value)) {
      if (schema.enums[clean(k)] && !schema.enums[clean(k)].includes(key)) err(`map key "${key}" isn’t a ${clean(k)}`);
      // Map values are nullable in the SDK when declared V?; treat null as fine there
      if (val !== null) validate(v.replace(/\?$/, ''), val, `${where}.${key}`, errors);
    }
    return errors;
  }
  switch (t) {
    case 'String': if (typeof value !== 'string') err(`expected a string, got ${JSON.stringify(value)}`); return errors;
    case 'Int': case 'Long': if (!Number.isInteger(value)) err(`expected a whole number, got ${JSON.stringify(value)}`); return errors;
    case 'Double': case 'Float': if (typeof value !== 'number') err(`expected a number, got ${JSON.stringify(value)}`); return errors;
    case 'Boolean': if (typeof value !== 'boolean') err(`expected true/false, got ${JSON.stringify(value)}`); return errors;
    case 'UUID': if (typeof value !== 'string' || !UUID_RE.test(value)) err(`not a UUID: ${JSON.stringify(value)}`); return errors;
    case 'DateTime': if (typeof value !== 'string' || !DATE_RE.test(value)) err(`not a date the SDK can read: ${JSON.stringify(value)}`); return errors;
    case 'JsonElement': case 'Any': return errors;
    default:
  }
  if (schema.enums[t]) {
    if (!schema.enums[t].includes(value)) err(`"${value}" isn’t a ${t} (expected one of ${schema.enums[t].slice(0, 8).join(', ')}…)`);
    return errors;
  }
  const cls = schema.classes[t];
  if (!cls) return errors; // a type we didn't keep: not checked
  if (typeof value !== 'object' || Array.isArray(value)) return err(`expected a ${t} object`), errors;
  for (const [name, f] of Object.entries(cls)) {
    const v = value[name];
    if (v === undefined || v === null) {
      if (f.required) err(`missing required ${t}.${name}`);
      continue;
    }
    validate(f.type, v, `${where}.${name}`, errors);
  }
  return errors;
}
