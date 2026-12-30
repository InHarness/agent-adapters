// Recursive secret redactor for adapter_ready payloads.
//
// Two-layer detection:
//
// 1. **Field-name regex** — covers conventional names used by adapter SDKs
//    and MCP configs (`apiKey`, `API_KEY`, `*_TOKEN`, `authorization`,
//    `password`, `secret`, `credential`, `bearer`). Any matching field has
//    its string value replaced with `'[REDACTED]'`.
//
// 2. **Value-prefix regex** — fallback that catches secrets stashed under
//    non-conventional field names (e.g. opencode's `api`). Triggers when a
//    string starts with a known credential prefix: OpenAI/Anthropic/
//    OpenRouter/DeepSeek (`sk-`/`sk_`), Slack (`xox[abprs]-`), GitHub PATs
//    (`gh[opusr]_`), AWS access keys (`AKIA…`), Google API keys (`AIza…`).
//
// Non-string values (numbers, booleans, null) pass through unchanged so the
// payload shape stays intact.
//
// Note: anchored `^` patterns avoid false positives on substrings inside
// long prose.
//
// `redactByOrigin` adds a third layer on top (M14): values the host or the
// consumer supplied — inherited process.env, custom_env, MCP server env and
// headers — are redacted by where they came from, whatever their key or value
// prefix, while their keys stay visible.

const SECRET_KEY_REGEX = /(apikey|api_key|token|secret|password|authorization|credential|bearer)/i;

const SECRET_VALUE_REGEX =
  /^(sk-[a-zA-Z0-9]|sk_[a-zA-Z0-9]|xox[abprs]-[a-zA-Z0-9]|gh[opusr]_[a-zA-Z0-9]|AKIA[A-Z0-9]{16}|AIza[a-zA-Z0-9_-]{35})/;

const REDACTED = '[REDACTED]';

export function redactSecrets<T>(value: T): T {
  return redactValue(value, new WeakSet()) as T;
}

/**
 * Where a value in an `sdkConfig` came from. Every origin except `'adapter'`
 * is a consumer- or host-supplied value and is redacted by origin; `'adapter'`
 * marks a value the adapter set itself (and nothing overrode), which stays in
 * clear so a pinned posture remains observable (M14).
 */
export type ValueOrigin = 'host_env' | 'custom_env' | 'mcp_env' | 'mcp_headers' | 'adapter';

/**
 * One entry of an origin map: the key path from the root of the value handed
 * to {@link redactByOrigin}, and the origin of the value found there. When the
 * value at `path` is an object or array, the origin applies to every value
 * beneath it (keys stay, values go). A later entry for the same path wins.
 */
export interface OriginEntry {
  path: readonly string[];
  origin: ValueOrigin;
}

/**
 * Redaction by origin (M14). Works on a copy: every key is kept, and every
 * value whose origin is the host environment, `custom_env`, an MCP server's
 * `env` or an MCP server's `headers` is replaced with `'[REDACTED]'`, whatever
 * its key or value prefix. Values of origin `'adapter'` and values the map does
 * not name are left to {@link redactSecrets}, which runs on top as well, so the
 * key-name and value-prefix layers still apply everywhere. Paths that do not
 * exist in `value` are ignored. The input is never mutated.
 */
export function redactByOrigin<T>(value: T, origins: Iterable<OriginEntry>): T {
  // Last entry for a path wins, mirroring the merge order that produced it.
  const byPath = new Map<string, OriginEntry>();
  for (const entry of origins) byPath.set(JSON.stringify(entry.path), entry);
  // redactSecrets returns a cycle-safe copy, but it can pass objects through
  // by reference (a non-string value under a secret-looking key, e.g. an MCP
  // server named 'github-token'). The origin pass therefore never writes into
  // a container it did not create itself: it clones every container along the
  // path (copy-on-write) before writing, so the input stays untouched.
  const copy = redactSecrets(value);
  if (!isContainer(copy)) return copy;
  for (const { path, origin } of byPath.values()) {
    if (origin === 'adapter' || path.length === 0) continue;
    // Resolve the path first, so nothing is cloned for a path that is absent.
    let probe: unknown = copy;
    for (const segment of path.slice(0, -1)) {
      probe = isContainer(probe) ? (probe as Record<string, unknown>)[segment] : undefined;
    }
    const last = path[path.length - 1];
    if (!isContainer(probe) || !Object.prototype.hasOwnProperty.call(probe, last)) continue;
    // Copy-on-write along the path: the root copy is fresh (made by
    // redactSecrets), every container below it is shallow-cloned before use.
    let parent = copy as Record<string, unknown>;
    for (const segment of path.slice(0, -1)) {
      const cloned = shallowClone(parent[segment] as object);
      parent[segment] = cloned;
      parent = cloned as Record<string, unknown>;
    }
    parent[last] = redactAll(parent[last]);
  }
  return copy;
}

function isContainer(value: unknown): value is object {
  return value != null && typeof value === 'object';
}

function shallowClone(value: object): object {
  return Array.isArray(value) ? [...value] : { ...(value as Record<string, unknown>) };
}

/** Replace every leaf value with `[REDACTED]`, keeping keys and array lengths. */
function redactAll(value: unknown): unknown {
  if (value == null) return value;
  if (typeof value === 'string') return value.length > 0 ? REDACTED : value;
  if (Array.isArray(value)) return value.map(redactAll);
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = redactAll(v);
    return out;
  }
  return REDACTED;
}

function shouldRedact(key: string, value: unknown): boolean {
  if (SECRET_KEY_REGEX.test(key)) return true;
  if (typeof value === 'string' && SECRET_VALUE_REGEX.test(value)) return true;
  return false;
}

function redactValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value == null || typeof value !== 'object') return value;
  if (seen.has(value as object)) return '[CIRCULAR]';
  seen.add(value as object);
  if (Array.isArray(value)) return value.map((v) => redactValue(v, seen));
  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(source)) {
    if (shouldRedact(key, v)) {
      out[key] = typeof v === 'string' && v.length > 0 ? REDACTED : v;
    } else {
      out[key] = redactValue(v, seen);
    }
  }
  return out;
}
