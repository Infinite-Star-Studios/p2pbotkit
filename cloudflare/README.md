# The bots on Cloudflare (Durable Objects)

This folder runs the kit's bots on Cloudflare instead of on a machine of
your own: a laptop, a VPS, or a container host. One
Cloudflare Durable Object runs every bot listed in your `bots.json`, with the
kit's own runner (the loop of `npm run market`), its config format and every
one of its checks. It needs no server of yours, and costs Cloudflare's
Workers Paid plan: $5 a month.

> **Use at your own risk**, as with the kit itself (`../LICENSE`, and
> "Your keys, your risk" in `../README.md`). Here the bot's keys are Worker
> secrets: Cloudflare runs the code and holds them, as any host you rent
> does. Start on devnet or with small balances, and watch it before you
> trust it.

## What changes on Cloudflare

| On a machine of your own | Here |
|---|---|
| A process that runs for days | Sessions of about 6 minutes, one after the other, each run by the object's alarm (an alarm may run for 15 minutes at most). The end of a session is a pause, not a stop: nothing is cancelled, and the next session resumes from the store a second later, as after any restart. |
| Keys in two 0600 files | The same two files' content in Worker secrets (`MARKET_PHA_KEY`, `MARKET_BASE_KEY`), checked exactly as the files are. |
| The store in `data/` | The same records, rules and checks in the object's own SQLite. A record is durable before anything the bot sends after it goes out (the object's output gate holds every request until its writes are stored). |
| A terminal: Ctrl-C, `--dry-run`, the mainnet "yes" | An HTTP control API behind a token: `dry-run`, `start` (on mainnet with `{"mainnet": true}`, your yes), `stop` (one Ctrl-C), `halt` (two). |
| `market.mainnet.json` | `bots.json`, a file on your machine only: `npm run deploy` uploads it as the Worker's `BOTS_CONFIG` secret, and your prices and limits never enter the repository. A call to the control API can change nothing of it but prices, and each only inside a range you set there (`priceRange`). |
| New prices: the bot reads its config file again while it runs | A call: `POST /bots/<name>/prices` ("New prices by a call", below). |
| Long-polls for heartbeats and trades | Plain polls every 5 s. A Worker holds at most six requests waiting for their answers at once, and a held long-poll would make a chain read wait behind it. |
| Your own IP address | Cloudflare's addresses, shared with other customers. The board counts a bot's limits and its record by its API key, which every mainnet bot needs. The price sources of an entry that tracks SOUL's price count their keyless limits by that shared address too: give the Worker their keys where they take one (step 3 of "Set it up"). |

## What it costs

- **The Workers Paid plan, $5 a month.** The Free plan does not work: it
  allows 10 ms of CPU per call, and a session checks and signs
  transactions for minutes at a time.
- **One object for every bot, always running:** 30 days of 128 MB is about
  332,000 GB-s, inside the 400,000 GB-s the plan includes. Its requests
  (an alarm per session, the 10-minute cron, your calls) are about 12,000
  a month, of the million included; its storage is a few megabytes, and
  moving its alarm on every 10 s is about 260,000 rows written a month, of
  the 50 million included. Entries that track SOUL's price add a few
  writes a minute (the price feed, and what each price step leaves for
  `status`): about 250,000 rows a month for a bot with a tracked sell and a
  tracked bid. Their reads of the price sources are subrequests, which
  Cloudflare does not bill.
- So the bots cost the plan's $5, as long as the account's other Durable
  Objects leave room in what the plan includes (past it, $12.50 per
  million GB-s, and $0.15 per million requests).

## Before you start

- Node 22 or later, and the kit's packages: `npm ci --ignore-scripts` in the
  kit's folder, then again in this folder. `npm ci` installs exactly the
  versions in each `package-lock.json`, and no package runs an install
  script.
- A Cloudflare account on Workers Paid, and `npx wrangler login` (run it in
  this folder).
- The bot's two key files, made as for any bot
  (`npx tsx examples/new-keys.ts --dir keys/mainnet --name market` in the
  kit's folder), or the ones it has.
- An API key for each bot (needed on mainnet, and for instant offers).
  Saturn's key bot in Telegram gives you one for free: write `/newkey` to
  https://t.me/saturncross_bot

## Moving a bot here from another host

A bot's open trades live in its store, and its swap secrets are in that
store alone. So a bot moves only once it has nothing running:

1. **Stop it where it runs now**, cleanly: one Ctrl-C, or SIGTERM (what a
   service stop sends). It cancels its offers and finishes its trades; on
   mainnet that can take hours when the other side never locks. Wait for
   its line `Every trade of this bot is finished, and its offers are
   cancelled. Stopped.`
2. **Back up its `data/` folder and its key files**, and keep them.
3. **Never run the bot in both places at once.** Two bots with the same keys
   keep two stores that know nothing of each other, list the same offers
   twice, and send Base transactions that fight over the address's nonces.
4. Set it up here, below, with the same key files (or new ones, with the
   funds moved over). Its store here starts empty.

With `rebuy`, what the bot keeps starts again from 0 here: it is counted
from the trades in the bot's store, and the store here has none of the old
ones. So before step 1, read what each entry keeps in what the bot says
where it runs now: each look's sentence says it, "Kept for rebuy: ..." (on
another Worker, the last look in `status` says it too; a dry run is for a
stopped bot). Let the bids spend it (or buy those tokens by hand). Here,
set each entry's `since` to the time of the move.

## Set it up

All commands run in this folder (`cloudflare/`).

1. **The config.** Make your `bots.json` from the template:

   ```sh
   cp bots.example.json bots.json
   ```

   It holds one entry per bot, named in lower case (`market`): the same
   config as `market.mainnet.json`, without `keys`, `dataDir` and
   `apiKeyFile`, which name files on a machine (`../examples/README.md`,
   "The config", explains every field). The template lists the market bot
   on mainnet with no offers: add yours, at your own prices.

   An offer or a bid of SOUL can instead follow SOUL's price outside the
   board: `"track"` in place of `"price"`. Its `source` names where the bot
   reads the price (`coinpaprika`, `coinmarketcap`, `coingecko`, `kucoin`,
   `gate`, a list of two to five of them, or `"average"` for all five); a
   sell lists `marginPct` percent over that price and a bid that much under
   it, never under a sell's `limitPrice` and never over a bid's; and the bot
   reprices it in place as the price moves (`../examples/README.md`,
   "Offers that track SOUL's price", has the rules). For example:

   ```json
   "offers": [{ "symbol": "SOUL", "total": "200000", "min": "1000", "max": "50000",
                "track": { "source": "average", "marginPct": 4, "limitPrice": "0.0025" } }],
   "bids": [{ "symbol": "SOUL", "total": "200000", "min": "1000", "max": "50000",
              "track": { "source": ["kucoin", "gate", "coingecko"], "marginPct": 3, "limitPrice": "0.0032" } }]
   ```

   To change a price later without a deploy, give its entry the lowest and
   the highest price it may ever get, beside its `price`: the running bot
   then takes new ones by a call ("New prices by a call", below).

   ```json
   "offers": [{ "symbol": "C", "total": "100", "min": "5", "max": "100",
                "price": "1.05", "priceRange": { "min": "1.00", "max": "1.20" } }]
   ```

   - **Never commit `bots.json`** (`.gitignore` leaves it out): it holds
     your prices and your limits, which the board never shows, and the
     address of your Base RPC.
   - **On mainnet, give the bot a Base RPC of its own** (`"baseRpc"`, https,
     from a provider you would trust with the bot's balance). Cloudflare's
     outbound addresses are shared, and the public Base RPC limits each
     address: a limited RPC slows every step of a trade, and can hold back
     a seller's claim. Most providers put your key in the address, which is
     why the config stays out of the repository.

   Check it:

   ```sh
   npm run check-config
   ```

   It says each bot's offers in words (one with a `priceRange` with what a
   call may set; one that tracks SOUL's price with its sources, its margin
   and its `limitPrice`; a bid also with the lowest price it lists at, where
   its smallest trade is still worth the least one trade may be, 1 USDC) and
   the secrets each bot needs. It refuses a bot whose bid has a `price` at or
   above that of its own sell of the same token (two prices swapped, say), as
   anybody could buy from the bot and sell back to it at a profit.

2. **Deploy.** `npm run deploy` checks `bots.json` again, then deploys the
   Worker with it as the `BOTS_CONFIG` secret, in one version, and prints
   the Worker's address (`https://p2p-bots.<your subdomain>.workers.dev`).
   Until the other secrets are set, no bot can start and every call is
   refused.

   ```sh
   npm run deploy
   ```

3. **The secrets.** Each bot's are named by its name in capitals
   (`market` gives `MARKET_...`). The key files go in as they are, so no key
   is ever typed or shown:

   ```sh
   npx wrangler secret put MARKET_PHA_KEY < ../keys/mainnet/market-pha.json
   ```

   ```sh
   npx wrangler secret put MARKET_BASE_KEY < ../keys/mainnet/market-base.json
   ```

   ```sh
   npx wrangler secret put MARKET_API_KEY
   ```

   A mainnet bot needs the API key, and so does a bot that lists an instant
   offer: its start is refused without it.

   The control token, kept in a 0600 file for your own calls:

   ```sh
   (umask 077; openssl rand -hex 32 > control-token) && npx wrangler secret put CONTROL_TOKEN < control-token
   ```

   Optionally, a store key that seals the bot's control tokens and swap
   secrets at rest (as `KIT_STORE_KEY_FILE` does on a machine). Back it up
   with the key files: a store sealed with it cannot be read without it.

   ```sh
   (umask 077; openssl rand -hex 32 > market-store.key) && npx wrangler secret put MARKET_STORE_KEY < market-store.key
   ```

   Optionally, when an entry tracks SOUL's price on `coinmarketcap` or
   `coingecko` (`"average"` reads both), a key for each, once for the whole
   Worker: every bot reads the price sources through the object's one price
   feed, so one key serves them all, and its quota is counted once.
   `npm run check-config` names the ones your bots' sources take.

   ```sh
   npx wrangler secret put COINMARKETCAP_KEY
   ```

   ```sh
   npx wrangler secret put COINGECKO_KEY
   ```

   Both are free: a CoinMarketCap API key on its Basic plan
   (https://coinmarketcap.com/api/, 15,000 credits a month), and a CoinGecko
   Demo key (https://www.coingecko.com/en/api, 10,000 calls a month; it asks
   you to credit CoinGecko where you show its data). Without its key, each
   of the two is read keyless from Cloudflare's addresses, which every
   Worker shares, and often refuses ("Good to know"). KuCoin, Gate and
   CoinPaprika take no key here. No start waits for these keys: they are
   no bot's own secrets, and `status` says whether each is set, never its
   value.

   Setting a key deploys the Worker anew, and the new instance tries it at
   its next look (a dry run, or a session) when its source's last read was
   made without a key, or was refused: that source is read then, with the
   key, even if it waits after failures. A source whose last read was made
   with a key, and was not refused, keeps its pace or its wait (an hour at
   most): a key put in place of one that was rate limited (its quota used
   up) is first sent once that wait is over. Deleting a key
   (`npx wrangler secret delete COINGECKO_KEY`) deploys the Worker anew
   too: when its source's last read sent the key, the new instance reads
   that source at its next look, once, without a key, rather than wait out
   what the key's failures set. A source whose last read was made without
   a key, and failed, keeps its wait at a new instance without one.

   The dry run and `status` say, of each of these two sources, whether a
   key is set now and whether its last read sent one:

   - `(with its key)`: a key is set, and the last read sent one;
   - `(key set, not yet read with it)`: a key is set, and the last read
     sent none (a key set since; or one the bot never sends, with a space
     or a character other than printable ASCII in it, or longer than 512
     characters: check it);
   - `(no key; its last read sent one)`: no key is set, and the last read
     sent one (a key deleted since, until the next look reads the source
     without it);
   - `(no key)`: no key is set, and the last read sent none.

   Whether the last read sent a key is one fact, whichever key it was: the
   object keeps nothing that comes from a key, so it cannot tell two keys
   apart. After a key is put in place of another, `(with its key)` names
   the old key's read until the new key is first sent: at the next look
   when the old key was refused, else at the source's next read (an hour
   at most after a 429).

4. **Mainnet's second switch.** A mainnet bot starts only with
   `"KIT_ALLOW_MAINNET": "1"` in the `vars` of `wrangler.jsonc`, deployed
   (`npm run deploy`), and with its start's own yes (step 6), as
   `npm run market` needs both `KIT_ALLOW_MAINNET=1` and `--mainnet`.

5. **A dry run.** It runs the preflight and reads the board, then shows what
   the bot would list and take. It sends nothing.

   ```sh
   curl -s -X POST -H "Authorization: Bearer $(cat control-token)" "https://p2p-bots.<your subdomain>.workers.dev/bots/market/dry-run?text"
   ```

   With an entry that tracks SOUL's price, it also looks at each of the
   entry's sources through the object's one price feed (GETs only). A
   source that is due (not read within its pace, by a session or a dry
   run, and not waiting after failures) is read now, from the Worker
   itself, and shown as read: its price, or why it gave none and what to
   do (set its key, check it, or leave it out of `track.source`). Any
   other is shown as the feed keeps it: `not read now`, when its next read
   is due, and its last price with its time, or its failure and since
   when. A look has 20 s for all its reads: when slow sources, or other
   bots' looks at the one feed, use them up, a source that was due says
   `not read now (due, but this look had no time left for it)`. A kept
   429 or refusal of a source that takes a key ends with what comes next
   when its key changed since: `its next read is made without a key`
   (its key deleted), or `its next read is made with its key` (a key set
   since a read made without one; a key the bot cannot send gives
   `check its key` instead). Then each entry's price now, how far its
   `limitPrice` is from SOUL's price, and what a start would list or
   reprice. This is where you see which sources answer Cloudflare's
   addresses: to see whether a source shown as `not read now` answers now,
   run the dry run again once its next read is due. What it reads is kept:
   the first session after the start reads no source again before its
   time.

6. **Start it.** The preflight runs again, and a failed item stops the
   start, as on a machine. On mainnet, the body `{"mainnet": true}` is your
   yes; a devnet bot needs no body.

   ```sh
   curl -s -X POST -H "Authorization: Bearer $(cat control-token)" -d '{"mainnet": true}' "https://p2p-bots.<your subdomain>.workers.dev/bots/market/start?text"
   ```

   Its first session starts within seconds. Watch it with `status` (below),
   in the Cloudflare dashboard (Workers, `p2p-bots`, Logs), with
   `npx wrangler tail`, and on the P2P page (https://ops.saturnx.cc/p2p) with
   mainnet picked in the Network menu at the top of the page.

## The control API

Every call needs `Authorization: Bearer <CONTROL_TOKEN>`; `?text` answers in
lines rather than JSON. Replace `<url>` with the Worker's address.

| Call | What it does |
|---|---|
| `GET <url>/status` | Every bot: stopped, running or stopping; its addresses, open offers, each fixed price (the one that counts now, whether it comes from `bots.json` or from a call and when, and what a call may set it to), the last and the next look at its balances (with `sizeFromBalances`; with `rebuy`, what it keeps), its tracked prices (with an entry that tracks SOUL's price: each source's last price and its time, whether its key is set and whether its last read sent it, a failure and since when, and its next read, never before now; then each such entry's price now, the offer it is listed as and at what price, or why it has no price, and after a stop no price and no offer), running trades, last failure and latest lines. |
| `GET <url>/bots/market/logs?n=200` | The bot's latest lines (the ones since the object last started; Cloudflare's logs keep them all). |
| `POST <url>/bots/market/dry-run` | What it would list and take now; sends nothing. A stopped bot only (it opens the bot's store). |
| `POST <url>/bots/market/start` | The preflight, then it runs. Mainnet: the body `{"mainnet": true}`. |
| `POST <url>/bots/market/prices` | New prices for its entries, at once and with no deploy: the body `{"offers": {"C": "1.08"}, "bids": {"C": "1.00"}}`. Only for entries with a `priceRange`, and only inside it (below). |
| `POST <url>/bots/market/stop` | One Ctrl-C: no new offers or takes; it cancels its offers, finishes its trades (on mainnet that can take hours), then stops. |
| `POST <url>/bots/market/halt` | Two Ctrl-C: it stops at once and cancels nothing. Its offers lapse within 90 s and its trades wait in its store: a stopped bot sends no lock, claim or refund, so a lock it owes and does not send in time is its no-show (3 in 24 hours pause it). Start it again soon. |

A stop or a halt sent while a start's preflight runs cancels that start:
the bot stays stopped.

The token can start, stop and halt the bots, read their lines, and set
prices inside the ranges `bots.json` gives; without a `priceRange` there, it
sets none. It can change nothing else of what they trade, and never read a
key. If it leaks, put a new one in place
(`npx wrangler secret put CONTROL_TOKEN`, as in step 3). For a second gate in
front of the API, Cloudflare Access can protect the Worker's address.

## New prices by a call

A call gives a running bot new prices with no deploy, for every token. The
session that runs has them at once, and reprices the listed offers in place
within seconds: they keep their numbers, their trades and their amounts
(`../examples/README.md`, "New prices while the bot runs", has the rules,
also for a take made at the moment of the change, and names the three new
prices that take a new listing).

1. **Once: the ranges.** In `bots.json`, give each entry whose price calls
   may change a `priceRange` (step 1 of "Set it up"). `npm run check-config`
   says each range; then `npm run deploy`.
2. **Then, for new prices, a call.** `offers` names the sells and `bids` the
   buys, by token, in USDC per whole token, written as text:

   ```sh
   curl -s -X POST -H "Authorization: Bearer $(cat control-token)" -d '{"offers": {"C": "1.08", "RA": "2.10"}, "bids": {"C": "1.00"}}' "https://p2p-bots.<your subdomain>.workers.dev/bots/market/prices?text"
   ```

   It answers with every fixed price of the bot, and `logs` says each offer
   it reprices.

- An entry the call does not name keeps its price. `null` in place of a price
  takes a given one back: the price in `bots.json` counts again.
- Where a bot has several entries of one token on one side, give a list with
  a price for each, in the order of `bots.json`:
  `{"offers": {"C": ["1.08", "1.12", null]}}`.
- **A call counts whole or not at all.** It is refused, and no price changes,
  when one of its prices is outside its range, or names an entry without one;
  when an entry's price comes from another one (`track`, `follow`); and when a
  bid would stand at or above the bot's own sell of that token, by their fixed
  prices. So when both sides of a token move, give both in one call. The bot's
  lines say what was refused, and why.
- **How long a given price counts:** across sessions, a stop and a start, and
  deploys that change no price of that bot (a new kit version, other amounts,
  one more entry), until a call takes it back. A deploy that changes any price
  of the bot puts all its prices back to those in `bots.json`, and the bot's
  lines say so: before you deploy a new price, write the ones you gave by
  calls into the file too. A given price also ends when its entry leaves
  `bots.json`, or when a new range there leaves it out.
- A stopped bot takes new prices too: they count from its next start, whose
  lines, like its dry run's, name them.
- **Choose the ranges with a leaked token in mind.** Whoever gets hold of the
  control token can set any price inside them, and trade with the bot at it.
  Keep them as narrow as you can, and the `max` of a token's bid under the
  `min` of its sell: where the two overlap, they could have the bot sell low
  and buy back high, again and again. `npm run check-config` names the tokens
  whose ranges overlap. When the market leaves a range, deploy a new one.
- **The other side of a token may have a price no call sets:** an entry that
  follows the reference price or tracks SOUL's, or an order in `take`. Keep the
  range clear of its limit too: a bid's `max` under it, a sell's `min` over it.
  No call is compared with an entry that follows, as the bot does not know what
  it stands at. One that tracks SOUL's price is not listed while it would meet
  a fixed price of the bot's, but one call after the other could still have the
  bot sell low and buy back high. `npm run check-config` names a range that
  reaches such a limit.
- A kit version from before this call refuses a config with a `priceRange`:
  take it out of `bots.json` before you go back to one.

## Day to day

- **New prices:** a call, with no deploy ("New prices by a call", above).
- **A new config:** edit your `bots.json`, then `npm run deploy`. A deploy
  restarts the object at once (`code_update_strategy` in `wrangler.jsonc`:
  without it, Cloudflare may let the old one go on for up to 5 minutes); the
  running session is cut off, and the next one starts within half a minute,
  with the new config. It cancels what the config no longer lists, sets new
  prices on the offers that stay, in place, and lists what is new, as a
  restart does on a machine. To add an entry that tracks SOUL's price, or to
  change one's `source`, `marginPct` or `limitPrice`, stop the bot first,
  then deploy, look at its dry run, and start it again: a dry run is for a
  stopped bot, and a deploy alone puts such a change live at the next
  session, with no dry run before it.
- **A new kit version:** `git pull` in the kit's folder, `npm ci
  --ignore-scripts` in both folders, then `npm run deploy` here. The deploy
  is the whole upgrade: the next session runs the new version, with no new
  start (and so no preflight; `dry-run` shows one for a stopped bot). When
  a version changes what the kit locks (0.3.1: C's bounds), deploy it
  without delay: a bot on the old version still accepts such a take and
  then refuses to lock it, which counts as its no-show.
- **Offers sized from the balances** (the bot lists an offer again, at
  another size, when its balance has changed): in the bot's entry of
  `bots.json` set `"sizeFromBalances": true`, and set each offer's `total`
  to the most it should ever list and its `max` to the most one trade may
  take (`../examples/README.md`, "Offers sized from the balances", has the
  rules and the limits). Then
  `npm run check-config`, which now says `lists at most:` for each offer,
  and `npm run deploy`. The first session after a start, and after a deploy
  that changed an offer, `holdBack` or `rebuy`, looks at the balances at
  once. After that the bot looks every `sizeEveryS` seconds (an hour unless
  you set it): the object keeps the time of the last look, so a new session
  every 6 minutes does not look again. `status` shows the last look, what
  it said, the next one, and each open offer with the amount it was listed
  at. An offer whose size changes is cancelled and listed under a new
  number. With `rebuy` (`../examples/README.md`, "Keeping a sale's USDC for
  chosen bids (rebuy)"), `npm run check-config` says what it keeps for
  which bids, the last look in `status` says what it keeps now, and the
  bot's lines name each sale whose USDC it keeps; a take on a bid that
  would spend USDC kept for other tokens waits, and has that bid looked at
  at the next sync, as on a machine. While a sale's USDC is on its way,
  the 10 minutes that hold the bids count from the trade records, so a new
  session ends them when one run on a machine would. `npm run check-config`
  also says when two entries of `rebuy` buy the same token.
  Each session also takes in a sale that ended in the 3 minutes before it
  started, so a sale near the end of a session can be named by two
  sessions, and its bids looked at by both; one that ended while no
  session ran, longer before, reaches its bids at the next timed look.
  Before you set the option back to `false`, put each `total` back to an
  amount the bot holds: without the option every offer is listed at its
  `total` as written.
- **Offers that track SOUL's price** (`track`, in step 1): each session
  prices them on its first turn, once run() has started, then every minute.
  The object has one price feed for all its bots: it reads each source at
  the source's own pace (KuCoin and Gate every minute, the others every
  five), however many bots track it, and keeps what it reads in the object's
  storage, so a new session, or the object after a cut, carries on from it
  and reads nothing before its time. An offer whose price now is 0.5% or
  more from its price on the board is repriced in place, under the same
  number; while the board's list cannot be read, or does not show the offer,
  the bot compares with the price it last set. A reprice that failed is
  sent again within its session only: while the list cannot be read, or
  does not show the offer, a later step of the same session reprices it to
  its price now. Each session is a run of its own and does not know of a
  failure in the one before: it compares with the price the bot last set
  (the failed reprice's) until the board's list shows the offer again,
  then with the board's price, as always. An offer whose entry has no
  price now is cancelled, and listed again, under a new number, once its
  price is back: its sources stale or refusing, more than 5% apart
  (several fresh sources must all be within 5% of each other), after a
  swing of more than 10% within the hour, or at a price that would meet
  the bot's own other side of SOUL (a bid at or over one of its sells, a
  sell at or under one of its bids; an entry that follows the reference
  price is left out: the bot does not know its price).

  The bot matches its open offers to its entries by their terms, and judges
  a take on a tracked offer by the entry that has it. Within a session each
  entry keeps the offer it had, and a take on an offer that the board has
  closed, fully taken, while the take waits is judged by the entry that
  listed it. A new session does not know which entry listed an offer: it
  gives each entry the open offer nearest its price now, and judges a take
  on an offer closed before it by the entry with its terms whose price now
  is nearest the offer's price. So in a ladder of entries with the same
  terms, once SOUL has moved more than about half the gap between two of
  their prices, a take that waited across a session's start is judged by
  the neighbouring entry, not the one that listed its offer: it is then
  accepted at most 0.5% worse than that entry's price now, a price the
  config itself lists those terms at. A take is accepted only near its
  entry's price now and within its `limitPrice`; when the entry reads an
  exchange, only once that exchange has been read after the take came (the
  bot reads it within seconds). An offer the bot repriced is never taken for
  the offer of an entry with a fixed price on the side of SOUL that another
  entry tracks, even once its price is that entry's. A take on any other
  fixed entry's offer is accepted at the offer's price, or at the one before
  when it was made before the change; one on a following entry's offer keeps
  the kit's rule. In a bot with an entry that tracks a price, any offer that
  no entry of its config lists as it is listed now (the amounts of its entry
  changed by a deploy, say) is cancelled as each session starts, before
  run(), and the takes on it are held.
  `status` shows each source's last price, whether its key is set and
  whether its last read sent it, a failure and since when, and its next
  read; then each entry's price now and the offer it is listed as (after a
  stop: no price, and no offer). The lines of every bot that reads a source
  say when it starts to fail (once, not at every session, and again at most
  once an hour while it stays so) and when it is read again, whichever
  bot's session or dry run made the read.
- **A failed session** (an RPC that does not answer, a secret not set yet)
  is tried again after 1 minute, then after 2, 4 and 8, and every
  15 minutes after that, until one runs. `status` shows the failure. Fix
  the cause; nothing else needs doing.
- **More bots:** add their entries to `bots.json` and their secrets; they
  share the one object, and its cost.
- **A bot that leaves `bots.json`**, or whose config there can no longer be
  used, is never left with its trades unattended: it stops with the config
  it last ran with (it cancels its offers and finishes its trades), and
  `status` says so. It does not run again on its own when its entry comes
  back: put the entry back, deploy, then dry-run and start it again.

## Good to know

- **A session's end** waits for the step the bot is in to finish: usually
  seconds, but a Base transaction can take up to 3 minutes to be mined, or
  twice that with `usePermit: false`. Meanwhile that bot's offers get no
  heartbeat, and an offer whose heartbeats lapse (90 s) is listed again by
  the next session. The fleet's other bots do not wait for it: a bot whose
  session has ended goes on in a short extra session meanwhile.
- **A cut session** (a deploy, a Cloudflare runtime update, an eviction) is
  a restart. While its sessions run, the object keeps its alarm 30 s ahead
  of itself, moving it on every 10 s, so the next session starts within
  30 s of the cut, while the offers are still listed (an offer stays listed
  for 90 s without a heartbeat). It says that the object was cut off in the
  middle of a session, takes the store's lock over (its log says so),
  settles every open request and send from the board and the chains, and
  sends nothing blindly twice. A listing or an order whose answer the cut
  took is not sent again until the board has said whether it was made: that
  offer is then not listed for up to two minutes. Cuts in a row come
  further apart. A row is a cut followed by more, each within a minute of
  the start of the session it cuts: its first three cuts are followed as
  above, the fourth within a minute, and each further one twice as late, up
  to 15.5 minutes. A session that has run for a minute ends the row, so
  deploys a few minutes apart are each followed within 30 s.
- **A board the Worker cannot reach.** When the Worker finds no connection
  to the board, the dry run and a start's preflight say so in one sentence,
  with the board's address and why: `The Worker cannot reach the board at
  https://apiops.saturnx.cc (Network connection lost): check the api
  setting, and try again in a few minutes.` (`api` in the bot's entry of
  `bots.json`: the board's own address unless you set one). A wait that
  ran out says that the board did not answer in time (it may be busy, or
  the Worker's network may be slow), and a redirect says to check the api
  setting, as on a machine. The advice of `../README.md` about this
  machine's internet connection and "Behind a proxy" is for a bot on a
  machine of your own: a Worker reaches the board through Cloudflare's
  network, with no proxy of yours to set.
- **The lines** are redacted as on a machine: never a key, a control token
  or a swap secret. The Worker's logs (Workers Logs) keep them for a few
  days. The price keys travel only in their own headers, to their own
  source: never in an address, a line, a reply or the object's storage.
- **The price sources from Cloudflare** (entries that track SOUL's price).
  Their keyless limits count by address, and every Worker reaches them
  from the same few Cloudflare addresses: expect keyless CoinMarketCap and
  CoinGecko to answer 429 (rate limited) often, and set their keys
  (step 3), or leave them out of `track.source`. KuCoin's and Gate's limits
  per address are generous; CoinPaprika's month of keyless calls is counted
  for that shared address too. A source that fails is read again only
  after a wait that doubles with each failure in a row, up to an hour, and
  is at least as long as the source asks for (within that hour), so a
  refusal costs few reads. A read forced for a take (an exchange read
  again within seconds of its last read) that fails leaves that wait as it
  was, unless the source answers 429 or refuses the bot: that counts as at
  any read, and never shortens the wait. A source that answers with no
  price it can use (a book too thin, an aggregator price too old) is read
  again at its pace. None of the five has yet been checked from a deployed
  Worker: look at a dry run before you start (it reads each source that is
  due from the Worker, and shows the others as the feed keeps them), and
  at `status` while the bot runs.
- **Reads a month**, for the whole fleet (one read serves every bot), at
  each source's pace, against its free plan:

  | Source | Read every | Reads a month | Free plan |
  |---|---|---|---|
  | `coinpaprika` | 300 s | 8,928 | 20,000 calls a month per address, no key: Cloudflare's address is shared |
  | `coinmarketcap` | 300 s | 8,928 | with a Basic key, 15,000 credits a month; keyless, about one a minute per address, shared |
  | `coingecko` | 300 s | 8,928 | with a Demo key, 10,000 calls a month; keyless, about five a minute per address, shared |
  | `kucoin` | 60 s | 44,640 | no monthly quota and no key: about 1,000 reads per 30 s per address |
  | `gate` | 60 s | 44,640 | no monthly quota and no key: 200 reads per 10 s per address |

  A source read every 300 s is read 12 times an hour, 8,928 times in a
  31-day month: most of a CoinGecko Demo key's 10,000, so give one key to
  one Worker only. A dry run reads each source at most once more (one that
  is due), and a read that fails counts too.
- **The sources' terms:** CoinPaprika's free plan is for personal use;
  CoinMarketCap calls its keyless API not for production; CoinGecko's
  keyless API is not for scheduled polling, and its Demo plan asks you to
  credit CoinGecko where you show its data. KuCoin and Gate quote SOUL in
  USDT, which the bot treats as equal to USD (and to USDC).
- **Prune** (`../examples/prune.ts`) works on a data folder on a machine,
  not on this store; the swap secrets here stay in the object's storage.

## Tests

```sh
npm run check
```

```sh
npm test
```

```sh
npm run test:workerd
```

`npm test` runs the fleet, the control API, `npm run check-config` and the
redirect rule on Node with fakes, and checks that a board that gets no
answer is said of the Worker, never of this machine. Its offers that track
SOUL's price read a fake fetch that answers the five sources at their
exact addresses and
refuses any other (no test reaches the network): an entry listed at its
price now, a take held until its exchange is read again, a reprice in
place, a pull once the price is stale; the one feed shared by two bots
(each source read once per its pace), kept across sessions and a cut; a
refusing source said once across three sessions, and to every bot that
reads it, whichever bot's session or dry run read it; the price keys in
their headers alone; a key set after a refusal, or while its source read
well without one, tried at once, and a source rate limited with its key
waiting at a new instance; a key deleted after it was refused or rate
limited, its source read at once without one, and a source that failed
without a key waiting at a new instance without one; and status in JSON
and in lines (a source's key in the dry run's four words), its next reads
never before now, and its entries after a clean stop. New prices by a call
are tested in the middle of a session, between two, and with a cut in the
middle of the change: offers repriced in place, also when they are sized from
the balances; a take made just before the change and one made just after it;
the board's ten seconds; everything a call is refused for; and what a deploy
does to a given price.
`npm run test:workerd` runs the fleet on a real Durable Object in workerd
(`wrangler dev`, local only, about a minute): a start, sessions that
follow one another, a call for a new price that wakes the running session, a
reset in the middle of a session (the next instance takes the store's lock
over, still has that price and lists nothing twice), a stop and a halt,
and a bot whose offer tracks SOUL's price on KuCoin and Gate (their
answers served inside the test Worker, which counts the reads: none again
within a source's minute). The kit's own tests (`npm test` in the kit's
folder) cover the SQLite store and `createHostedKit`, including a hosted
bot that trades a whole swap across a restart of its host, and the
runner's offers that track SOUL's price.

## Files

| File | What it holds |
|---|---|
| `bots.example.json` | The template of your `bots.json` (your bots and their configs; never committed): `npm run deploy` uploads that as the `BOTS_CONFIG` secret. |
| `wrangler.jsonc` | The Worker: its object (a deploy takes effect in it at once), its cron, its CPU limit, `KIT_ALLOW_MAINNET`, and the secrets it reads (with the two optional price keys). |
| `src/worker.ts` | The Worker and its Durable Object (`BotFleet`). |
| `src/fleet.ts` | The sessions, the bots' states, the control calls, and the fleet's one feed of SOUL's price (read by `../examples/soul-price.ts`). |
| `src/prices.ts` | The prices given by a call: which entries take one and inside which range, and when a deploy ends them. |
| `src/http.ts` | The control API and its token. |
| `src/fetch.ts` | The fetch of every request, the price sources' included: never follows a redirect (the runtime has no redirect "error"), and fails on one as Node's fetch does (`unexpected redirect`), so the kit says it as it does on a machine. |
| `scripts/check-config.ts`, `scripts/deploy.ts` | `npm run check-config`; `npm run deploy` (the Worker, with `bots.json` as its `BOTS_CONFIG` secret). |
| `test/` | The tests above; `test/workerd/` is a test Worker, never deployed. |
