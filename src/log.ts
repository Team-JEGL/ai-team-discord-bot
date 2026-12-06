/**
 * Structured JSON logging to stdout (journald picks it up under systemd).
 * Every line passes through `redact`, so a secret that slips into a message or
 * a field is masked before it is written.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const SECRET_PATTERNS: RegExp[] = [
  // Discord bot tokens: three base64url segments separated by dots.
  /[MNO][A-Za-z\d_-]{23,27}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,40}/g,
  // GitHub tokens.
  /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/g,
  // Bearer / Bot authorization values.
  /\b(Bearer|Bot)\s+[A-Za-z0-9._~+/=-]{16,}/g,
];

const secrets = new Set<string>();

/** Register an exact secret value (e.g. the configured token) so it is always masked. */
export function registerSecret(value: string | undefined): void {
  if (value && value.length >= 8) secrets.add(value);
}

export function redact(text: string): string {
  let out = text;
  for (const secret of secrets) out = out.split(secret).join('[REDACTED]');
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, (m, p1: unknown) => (typeof p1 === 'string' && (p1 === 'Bearer' || p1 === 'Bot') ? `${p1} [REDACTED]` : '[REDACTED]'));
  return out;
}

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
}

export function redactField(_key: string, value: unknown): unknown {
  if (typeof value === 'string') return redact(value);
  if (value instanceof String) return redact(String.prototype.valueOf.call(value));
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;

  const keys = Object.keys(value);
  const cleanKeys = keys.map(redact);
  if (keys.every((key, i) => key === cleanKeys[i])) return value;
  const fields = value as Record<string, unknown>;
  return Object.fromEntries(keys.map((key, i) => [cleanKeys[i]!, fields[key]]));
}

export function createLogger(
  level: LogLevel = 'info',
  base: Record<string, unknown> = {},
  write: (line: string) => void = (line) => process.stdout.write(line + '\n'),
): Logger {
  const emit = (lvl: LogLevel, msg: string, fields?: Record<string, unknown>) => {
    if (ORDER[lvl] < ORDER[level]) return;
    const record: Record<string, unknown> = { time: new Date().toISOString(), level: lvl, msg, ...base };
    write(JSON.stringify({ ...record, ...fields }, redactField));
  };
  return {
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
    child: (fields) => createLogger(level, { ...base, ...fields }, write),
  };
}

export const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLogger,
};
