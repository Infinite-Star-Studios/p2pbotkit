/**
 * Log redaction (build spec section 6.5): every line the kit logs, and every
 * error message it builds, goes through redact() first, so a key, a control
 * token, an API key or a swap secret never reaches a log, a terminal or an
 * error report.
 *
 * What is scrubbed:
 *   - WIF-shaped base58 (a Phantasma private key as `{"wif": ...}` holds it);
 *   - 64 or more hex digits in a row, with or without 0x: a Base private key,
 *     a swap secret, a control token (64 lowercase hex) or a Phantasma key in
 *     hex. Lock hashes and transaction hashes look the same and are scrubbed
 *     too; log them with shortHex() when a line needs one;
 *   - 30 or more decimal digits in a row: a secret or a hash as Phantasma
 *     takes it (a decimal number below 2^256). Raw token amounts stay
 *     readable: the largest the board takes has 19 digits;
 *   - `sat_…` API keys, `Bearer …` values, and the values of `X-API-Key:` and
 *     `Authorization:` headers whatever their scheme (Basic too);
 *   - the value of any field named like a secret (wif, privateKey, secret,
 *     token, makerToken, takerToken, apiKey, …) in JSON or `name=value` text;
 *   - in every URL, the user part, the query and every path segment longer
 *     than 15 characters (RPC providers put their API key there); the scheme,
 *     the host and short segments stay, so `/v1/p2p/offers/42/take` is still
 *     readable.
 *
 * Addresses (P2K…, 0x + 40 hex), amounts, ids, codes and words stay.
 *
 * fetchCause() says why a request got no answer (Node's code and message
 * under fetch's "fetch failed", redacted and cut short), so a message names
 * the cause instead of dropping it; errorText() adds it to an error's words.
 *
 * No imports: the error classes and every other module use this one.
 */

const B58 = '1-9A-HJ-NP-Za-km-z';

/** WIF: base58, 51 characters from '5' (uncompressed) or 52 from 'K'/'L' (compressed), alone. */
const WIF = new RegExp(`(?<![${B58}])(?:5[${B58}]{50}|[KL][${B58}]{51})(?![${B58}])`, 'g');
/** 64 or more hex digits, optionally after 0x: keys, secrets, control tokens (and public hashes, which look the same). */
const HEX64 = /(?:0x)?[0-9a-fA-F]{64,}/g;
/** A 256-bit number written in decimal (how Phantasma takes a secret or h). */
const LONG_DECIMAL = /\d{30,}/g;
/** An API key: sat_ + base64url. */
const SAT_KEY = /\bsat_[A-Za-z0-9_-]{4,}/g;
/** `Bearer <anything>` (control tokens, the admin secret). */
const BEARER = /\b(Bearer)\s+[^\s"',;)}\]]+/gi;
/** An X-API-Key header written out. */
const API_KEY_HEADER = /(x-api-key["']?\s*[:=]\s*["']?)[^\s"',;)}\]]+/gi;
/**
 * An (Proxy-)Authorization header written out, whatever its scheme: a known
 * scheme word stays, the credential after it goes; without a known scheme the
 * first token after the colon is the credential.
 */
const AUTH_HEADER = /(authorization["']?\s*[:=]\s*["']?)(?:(Bearer|Basic|Digest|Token|ApiKey|Negotiate|NTLM)\s+)?[^\s"',;)}\]]+/gi;
/** A field named like a secret, in JSON (`"wif": "…"`) or as `name=value`. */
const SECRET_FIELD = /(["']?)\b(wif|privateKey|private_key|secret|seed|mnemonic|password|passphrase|token|makerToken|takerToken|subToken|apiKey|api_key|storeKey)\b\1(\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;)}\]]+)/gi;
/** A URL: scheme, optional user part, host, then path, query and fragment. */
const URL_RE = /\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s/@"'`<>]*@)?([^\s/?#"'`<>]+)([^\s"'`<>)\]]*)/gi;

/** A URL's path with key-like segments (over 15 characters) blanked and its query hidden; no fragment. */
function urlRest(rest: string): string {
  const m = /^([^?#]*)(\?[^#]*)?/.exec(rest);
  const path = (m?.[1] ?? '').split('/').map((seg) => (seg.length > 15 ? '…' : seg)).join('/');
  return path + (m?.[2] ? '?…' : '');
}

/** The longest line redact() returns. */
export const REDACT_MAX = 1000;

/**
 * `text` with every secret-shaped part replaced and whitespace folded to one
 * line, at most `max` characters. Safe on anything: a non-string is turned
 * into text first.
 */
export function redact(text: unknown, max: number = REDACT_MAX): string {
  let s = typeof text === 'string' ? text : text instanceof Error ? text.message : String(text ?? '');
  s = s
    .replace(URL_RE, (_m, scheme: string, host: string, rest: string) => `${scheme}${host}${urlRest(rest)}`)
    .replace(BEARER, '$1 <redacted>')
    .replace(AUTH_HEADER, (_m, pre: string, scheme: string | undefined) => `${pre}${scheme ? `${scheme} ` : ''}<redacted>`)
    .replace(API_KEY_HEADER, '$1<redacted>')
    .replace(SECRET_FIELD, (_m, q: string, name: string, sep: string) => `${q}${name}${q}${sep}"<redacted>"`)
    .replace(SAT_KEY, 'sat_<redacted>')
    .replace(WIF, '<wif>')
    .replace(HEX64, '<hex>')
    .replace(LONG_DECIMAL, '<number>')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s;
}

// ── Why a request got no answer ─────────────────────────────────────────────

/** The longest message a cause keeps (fetchCause), characters. */
export const CAUSE_MAX = 120;
/** An error code as Node, undici and OpenSSL write it: ENOTFOUND, ECONNREFUSED, UND_ERR_CONNECT_TIMEOUT, CERT_HAS_EXPIRED. */
const NODE_CODE = /^[A-Z][A-Z0-9_]{1,63}$/;
/** Certificate codes that mean "not valid at this machine's time": this machine's clock may be what is wrong. */
const CLOCK_CODES: ReadonlySet<string> = new Set(['CERT_NOT_YET_VALID', 'CERT_HAS_EXPIRED']);
/** fetch's own words when it puts the reason in `cause`: "fetch failed", or "terminated" for an answer cut off. */
const FETCH_WRAPPER = /^(fetch failed|terminated)$/i;

type ErrorLike = { code?: unknown; message?: unknown; shortMessage?: unknown; cause?: unknown; errors?: unknown };

/**
 * An error's code as Node, undici and OpenSSL write it, or ''. Never a viem
 * error's (one with a short message): viem copies a server's own error code
 * onto its error, and that server's words are not Node's cause.
 */
function nodeCode(x: ErrorLike): string {
  return typeof x.shortMessage !== 'string' && typeof x.code === 'string' && NODE_CODE.test(x.code) ? x.code : '';
}

/** An error's own words: viem's short message, else the first line of its message; for an AggregateError, the errors it holds. */
function ownWords(x: ErrorLike, inner = false): string {
  const short = typeof x.shortMessage === 'string' ? x.shortMessage.trim() : '';
  const first = typeof x.message === 'string' ? (x.message.split('\n')[0] ?? '').trim() : '';
  if (short || first) return short || first;
  if (inner || !Array.isArray(x.errors)) return '';
  // A connection refused at every address of a host: Node's AggregateError has no message of its own.
  const words = x.errors.map((y) => (y instanceof Error ? ownWords(y, true) : '')).filter(Boolean);
  return [...new Set(words)].slice(0, 3).join('; ');
}

/**
 * The cause of an error (e, then e.cause, at most 8 deep, real errors only:
 * a server's own JSON error object, which viem keeps as `cause`, is never
 * read): the deepest one with a code as Node writes it; else the reason under
 * fetch's own "fetch failed" (a redirect refused, a port fetch does not use);
 * else the error's own words, unless they are only fetch's. Its code, its
 * words (redacted, cut to CAUSE_MAX) and whether it lies under `e` rather
 * than being `e` itself; null when there is nothing to add, and for a value
 * whose properties throw when read (a getter, a revoked Proxy).
 */
function causeOf(e: unknown): { code: string; words: string; under: boolean } | null {
  try {
    if (typeof e === 'string') {
      const words = redact(e, CAUSE_MAX).replace(/\.$/, '');
      return words ? { code: '', words, under: false } : null;
    }
    const chain: ErrorLike[] = [];
    for (let x: unknown = e; x instanceof Error && chain.length < 8 && !chain.includes(x); x = (x as ErrorLike).cause) chain.push(x);
    if (!chain.length) return null;
    let at = -1;
    for (let i = chain.length - 1; i >= 0 && at < 0; i--) if (nodeCode(chain[i]!)) at = i;
    if (at < 0) {
      const wrapper = chain.findIndex((x) => typeof x.message === 'string' && FETCH_WRAPPER.test(x.message.trim()));
      if (wrapper >= 0 && wrapper < chain.length - 1) at = chain.length - 1;
      else if (wrapper !== 0) at = 0;
      else return null;
    }
    const x = chain[at]!;
    const code = redact(nodeCode(x), 64);
    let words = ownWords(x);
    if (code && (words === code || words.startsWith(`${code}:`))) words = words.slice(code.length + 1).trim();
    words = redact(words, CAUSE_MAX).replace(/\.$/, '');
    return code || words ? { code, words, under: at > 0 } : null;
  } catch {
    // A getter or a Proxy that throws: there is nothing to add, and the caller's own words stand.
    return null;
  }
}

/** A cause as text: "CODE: words", and the clock hint for a certificate that is not valid at this machine's time. */
function causeLine(c: { code: string; words: string }): string {
  const text = c.code && c.words ? `${c.code}: ${c.words}` : c.code || c.words;
  return CLOCK_CODES.has(c.code) ? `${text}; this machine's clock may be wrong, check it with date -u` : text;
}

/**
 * Why a request got no answer, as Node tells it, in a few words for a log
 * line or a message: the code and the message of the error under fetch's
 * "fetch failed", such as `ENOTFOUND: getaddrinfo ENOTFOUND apiops.saturnx.cc`
 * (an error without one: its own words). The message is cut to about 120
 * characters and redacted, so no URL query, header, API key or token gets
 * through. A certificate that is not valid at this machine's time
 * (CERT_NOT_YET_VALID, CERT_HAS_EXPIRED) adds that the clock may be wrong.
 * Empty when the error says no more than "fetch failed".
 */
export function fetchCause(e: unknown): string {
  const c = causeOf(e);
  return c ? causeLine(c) : '';
}

/**
 * `text`, an error's own short words, with the cause of a request that got
 * no answer when the error holds one under it and `text` does not say it
 * already: "HTTP request failed (ECONNREFUSED: connect ECONNREFUSED
 * 127.0.0.1:8545)". Otherwise `text` as it is.
 */
export function withCause(text: string, e: unknown): string {
  const c = causeOf(e);
  if (!c || !c.under || text.includes(c.words || c.code)) return text;
  return `${text.replace(/\.$/, '')} (${causeLine(c)})`;
}

/** "timed out after 15 s": a wait of `ms` that ran out, for a message. */
export function timedOutText(ms: number): string {
  const s = ms / 1000;
  return `timed out after ${ms >= 1000 ? `${Number.isInteger(s) ? s : s.toFixed(1)} s` : `${Math.max(0, Math.round(ms))} ms`}`;
}

/**
 * The safest short text of an error from viem, the Phantasma SDK, node or
 * anything else: viem's short message when there is one (its long message
 * carries the request, and a claim's request carries the secret), with the
 * cause of a request that got no answer (withCause), then redact().
 */
export function errorText(e: unknown, max: number = 300): string {
  if (e && typeof e === 'object') {
    const o = e as { shortMessage?: unknown; message?: unknown; name?: unknown };
    const own = typeof o.shortMessage === 'string' && o.shortMessage ? o.shortMessage
      : typeof o.message === 'string' && o.message ? o.message
      : typeof o.name === 'string' ? o.name : null;
    if (own !== null) return redact(withCause(redact(own, max), e), max);
  }
  return redact(e, max);
}

/**
 * A public hash for a log line, shortened so redact() leaves it alone:
 * "0x1a2b3c…7f8e" (or "1A2B3C…7F8E" without 0x). Only for values that are
 * public anyway (transaction hashes, lock hashes once on chain): never for a
 * key, a token or a secret that has not been published.
 */
export function shortHex(h: unknown): string {
  if (typeof h !== 'string') return '—';
  const m = /^(0x)?([0-9a-fA-F]+)$/.exec(h.trim());
  if (!m) return '—';
  const body = m[2]!;
  return body.length <= 10 ? `${m[1] ?? ''}${body}` : `${m[1] ?? ''}${body.slice(0, 6)}…${body.slice(-4)}`;
}

/** A log function that only ever receives redacted lines. */
export type LogFn = (line: string) => void;

/** Wrap a log function so every line it gets is redacted first; no function logs nothing. */
export function redactedLog(log: LogFn | undefined | null): LogFn {
  if (!log) return () => {};
  return (line: string) => {
    try { log(redact(line)); } catch { /* a failing logger never stops the kit */ }
  };
}
