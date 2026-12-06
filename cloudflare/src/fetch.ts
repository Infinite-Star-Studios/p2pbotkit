/**
 * The fetch of every request the kits send from the Worker: the board's
 * (KitInternals.fetch) and both chains' (KitInternals.rpcFetch).
 *
 * The kit asks every request never to follow a redirect, with
 * `redirect: 'error'`: a redirect must never take a request (and a signed
 * transaction in it) to a host the kit did not check (check 67). The Workers
 * runtime does not implement that value; it throws on it. So here every
 * request is sent with `redirect: 'manual'`, whatever it asked for, and a
 * redirect that comes back fails as Node's fetch fails on one with
 * `redirect: 'error'`: a TypeError "fetch failed" whose cause says
 * "unexpected redirect", its body unread, never followed. The kit reads that
 * cause (fetchCause), so it words the redirect as it does on a machine: the
 * board's NETWORK error is of the kind 'redirect' (BoardError.noAnswer; "The
 * server at ... answered with a redirect, which the kit does not follow:
 * check the api setting."), never 'connect' ("The Worker cannot reach the
 * board", as the fleet's kits name their host), and the two chains' RPCs say
 * "no answer (unexpected redirect)" and "HTTP request failed (unexpected
 * redirect)".
 */

/** The statuses that redirect (the Fetch standard's "redirect status"). */
const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** What Node's fetch throws for a redirect it was asked not to follow: the cause is the words the kit reads (fetchCause). */
const redirectRefused = (): TypeError => new TypeError('fetch failed', { cause: new Error('unexpected redirect') });

/** A fetch that never follows a redirect: each one is a TypeError, as with `redirect: 'error'` on Node. */
export function noRedirectFetch(native: typeof fetch): typeof fetch {
  const strict = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const res = await native(input instanceof Request ? new Request(input, { redirect: 'manual' }) : input, { ...init, redirect: 'manual' });
    if (REDIRECTS.has(res.status) && res.headers.has('location')) {
      await res.body?.cancel().catch(() => undefined);
      throw redirectRefused();
    }
    return res;
  };
  return strict as typeof fetch;
}
