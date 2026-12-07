// Minimal leveled logger: timestamped lines to stderr, so stdout stays clean.
// LOG_LEVEL=debug|info|warn|error (default info).
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = LEVELS[(process.env.LOG_LEVEL || 'info').toLowerCase()] ?? LEVELS.info;

export function logger(component) {
  const emit = (level, msg, extra) => {
    if (LEVELS[level] < threshold) return;
    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${component}] ${msg}`;
    process.stderr.write(extra === undefined ? `${line}\n` : `${line} ${typeof extra === 'string' ? extra : JSON.stringify(extra)}\n`);
  };
  return {
    debug: (m, x) => emit('debug', m, x),
    info: (m, x) => emit('info', m, x),
    warn: (m, x) => emit('warn', m, x),
    error: (m, x) => emit('error', m, x),
  };
}

export async function withRetry(fn, { tries = 3, delayMs = 2000, log, what = 'request' } = {}) {
  let err;
  for (let i = 1; i <= tries; i++) {
    try { return await fn(); } catch (e) {
      err = e;
      log?.warn(`${what} failed (attempt ${i}/${tries}): ${e.message}`);
      if (i < tries) await new Promise(r => setTimeout(r, delayMs * i));
    }
  }
  throw err;
}

export const csvEscape = v => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));

export function parseCsvLine(line) {
  const out = []; let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; }
    else if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out;
}
