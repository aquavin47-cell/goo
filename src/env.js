import { readFileSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
// Loader .env minimal. Key ditulis user sendiri di VPS, tidak masuk repo/chat/log.
export function parseDotEnv(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (!value.startsWith('"') && !value.startsWith("'")) value = value.split(/\s+#/)[0].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    out[key] = value;
  }
  return out;
}
export function loadDotEnv(env = process.env) {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  for (const path of [`${root}/.env`, `${process.cwd()}/.env`]) {
    try {
      if (!existsSync(path)) continue;
      for (const [k, v] of Object.entries(parseDotEnv(readFileSync(path, 'utf8')))) {
        if (env[k] === undefined || env[k] === '') env[k] = v;
      }
    } catch { /* .env tidak terbaca: jalan tanpa key */ }
  }
  return env;
}
