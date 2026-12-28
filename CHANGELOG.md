# Changelog

The kit's releases, newest first. Each release sets `version` in
`package.json` and in `package-lock.json` (the two must agree, or `npm ci`
refuses). While the kit is 0.x, a release that changes only its pins (the
addresses it refuses, the contracts it checks against) is a patch release;
one that changes what the kit does, its checks or its configuration is a
minor release. To upgrade, follow `examples/README.md`, "Upgrading the kit".

## Unreleased

This repository is now the only place the kit is published: the Saturn site no
longer offers `saturn-p2p-bot-kit.tgz`. The READMEs install and upgrade with
`git`, and say how to move over from that file. The kit's type check and tests
run here on every change (`.github/workflows/kit.yml`). `README.md` now says
which offers score for maker rewards from 2026-W51 (it was only in the copy
the site packed).

The bots can run on Cloudflare (`cloudflare/`): one Durable Object runs
every bot of a `bots.json`, in sessions driven by its alarm, with each
bot's keys in Worker secrets and its records in the object's SQLite. On a
machine of your own nothing changes: the files, the checks and every
refusal are the same.

- `cloudflare/`: the Worker, its Durable Object, and a control API behind a
  token (`status`, `logs`, `dry-run`, `start` with `{"mainnet": true}` as
  the mainnet yes, `stop`, `halt`); `cloudflare/README.md` has the setup.
  A session runs the runner's own trading loop for about 6 minutes; its
  end is a pause, never a stop, and the next session resumes from the
  store. What a bot trades is your `bots.json`, which `npm run deploy`
  uploads as the Worker's `BOTS_CONFIG` secret and which is never
  committed; a call can change nothing of it but prices, inside the ranges
  it gives (below). A running bot whose entry leaves `bots.json` (or whose
  config there breaks) stops with the config it last ran with, and needs a
  new start to run again.
- `cloudflare/`: a session cut off in the middle (a deploy, Cloudflare
  restarting the object) is followed by the next within 30 s, while its
  offers are still listed, where it took 7.5 to 15.5 minutes: an alarm at
  work keeps the object's alarm 30 s ahead of itself. Sessions cut off one
  after another, each within its first minute, come further apart, up to
  15.5 minutes. The deploy that brings this in still waits as before: the
  session it cuts off ran the version before it.
- `KitInternals.signGuards` (`newSignGuards()`): the marks of the signing
  flows under way (one per trade, check 27; one USDC claim per hash,
  check 61) can be a host's own instead of the process's. A Durable Object
  that is reset in place keeps its modules' memory, so a signing flow cut
  off with it never removed its mark, and that trade's next step was
  refused (`LOCK_BUSY`, `CLAIM_IN_FLIGHT`) for as long as the Worker's
  process lived. `cloudflare/` gives its kits marks of its own, new with
  each instance of the object. On a machine nothing changes: the process's
  marks end with the process.
- The runner: while the store still holds a listing or a take as sent and
  unanswered (the session that sent it was cut off before the board's
  answer came, or the answer was lost), no new listing, or no new order,
  goes out until `run()` has settled it, two minutes after it was sent at
  the latest. A start right after such a cut listed that offer a second
  time for about a minute, and an order could go out before the take
  before it was counted.
- The store keeps its rules in `KitStore` and its records behind a
  `StoreBackend`: `FileBackend` is the data folder of every earlier
  release, unchanged; `SqlBackend` (`src/store-sql.ts`) keeps the same
  records as rows of a SQLite table, with its lock as a row of its own.
  `openStore({ backend, key })` opens one, with the store key given as
  itself (a host's secret) instead of a key file.
- `createHostedKit`: `createKit` for a host with no file system of its own,
  with the same checks, refusals and order. Its keys are the two key files'
  JSON text (`loadKeys({ secrets })`, checked as the files are, and named by
  their secrets in errors), its records live in a `StoreBackend`, and its
  store key and API key come from the host's secrets.
- `KitInternals.rpcFetch` and `baseClient({ fetch })`: the two chains'
  requests through a host's fetch, for a runtime with no
  `redirect: 'error'` (Cloudflare Workers). The host's fetch must never
  follow a redirect (check 67); `cloudflare/` gives one that fails on every
  redirect as Node's fetch fails on one (`fetch failed`, its cause
  `unexpected redirect`), for the board's requests too, so the kit says a
  redirect there as it does on a machine.
- The runner (`examples/seller-bot.ts`): `parseHostedConfig` (a config
  without `keys`, `dataDir` and `apiKeyFile`), and `trade()` with a
  session (`TradeSession`: an end that pauses rather than stops, a stop
  asked before the session, and the recurring orders' next times kept
  across sessions). Run from the command line, every bot behaves as
  before.
- The runner: `sizeFromBalances` (off by default) lists each offer at what
  the bot holds, at most its `total`, and looks at the balances again every
  `sizeEveryS` seconds (an hour); `holdBack` holds amounts back. The board
  cannot change the amounts of an open offer, so another size is a cancel
  and a new listing. On Cloudflare the object keeps the time of the last
  look across sessions (`TradeSession.sized`), and `status` shows it.
  `examples/README.md`, "Offers sized from the balances", has the rules.
  With the option off every bot behaves as before.
- The runner: `rebuy` (with `sizeFromBalances`) keeps a percent of the USDC
  each sale of a token brings in, after the fee, for the bids of the tokens
  it names, from a time it names: with
  `{"SOUL": {"buy": {"SOUL": 100}, "since": "..."}}` the USDC of SOUL sales
  is listed only by the SOUL bid, and with
  `{"C": {"buy": {"C": 50, "RA": 50}, "since": "..."}}` half of the USDC of
  C sales goes to the C bid and half to the RA bid. What is not kept is
  shared by every bid, as before. The bot works it out at each look from
  its own trade records (nothing new is stored), looks at those bids within
  a minute after such a sale's USDC comes in, and lowers a recurring buy
  order of another token to what is not kept, holding back no more than
  that for it at a look. Only the trades made with the bot's current keys
  count. A move to another host, or a new data folder, starts what it keeps
  again from 0. A bid listed again keeps what its old listing held, and a
  buy whose USDC lock never landed (the trade's journal says so) is given
  back. A recurring buy order lowered under one trade takes nothing. A dry
  run, and `npm run check-config` on Cloudflare, also say when two entries
  buy the same token: a buy is charged to them in the order of `rebuy`. A
  take on a bid that would spend USDC kept for other tokens is held, never
  declined (the board cancels a take left unanswered for 2 minutes). Such a
  take has its bid looked at at the next sync. In one run, a listed bid
  gets these looks at most once every 5 minutes. Each look's sentence, and
  so `status` on Cloudflare, says what is kept; on Cloudflare a deploy that
  changes `rebuy` looks at the balances at once. `examples/README.md`,
  "Keeping a sale's USDC for chosen bids (rebuy)", has the rules. Without
  `rebuy` every bot behaves as before.
- The runner: a SOUL offer or bid can track SOUL's price on sources
  outside the board, with a `track` in place of its `price` (the board
  publishes no reference price for SOUL, so a `follow` cannot price it).
  It reads CoinPaprika, CoinMarketCap, CoinGecko, KuCoin or Gate, a list of
  two to five of them, or `"average"` for all five
  (`examples/soul-price.ts`), and lists the entry `marginPct` percent over
  that price (a sell) or under it (a bid), never past its `limitPrice`,
  which is checked as a following offer's limit is. Several sources give
  the mean of their fresh readings, only while the highest is at most 5%
  over the lowest. It reprices the offer in place once that price is 0.5%
  from the board's price for it (or from the price the bot last set, while
  the board's list does not show it); cancels it while there is no price
  (no fresh reading, fresh readings more than 5% apart, SOUL moving more
  than 10% within the hour, or a price that would meet the bot's own other
  side of SOUL, leaving out an entry that follows the reference price,
  whose price the bot does not know); and holds a take on it past the
  limit, or more than 0.5% worse for the bot than the price now, read
  after the take came when the entry tracks an exchange. With an entry
  that tracks a price, the offers no entry lists are cancelled before
  `run()` starts, and the takes on them are held. Within a run (on
  Cloudflare, a session) entries with the same terms each keep the offer
  they had, and a take on an offer the board has closed is judged by the
  entry that listed it. A new run gives each entry the open offer nearest
  its price now, and judges a take on a closed one by the entry with its
  terms whose price now is nearest the offer's price: in a ladder of such
  entries, once SOUL has moved more than about half the gap between two of
  their prices, that is the neighbouring one, and a take that waited from
  the run before is accepted at most 0.5% worse than that entry's price
  now. An offer the bot repriced is never taken for an entry with a fixed
  price on the side of SOUL that another entry tracks.
  A source that fails waits longer before its next read, up to an hour;
  one that answers without a price now (a book too thin, a price too old)
  is read again at its pace, and a read made early for a take never makes
  the wait longer unless it is answered 429 or refused. Keys for
  CoinMarketCap and CoinGecko are optional, in 0600 files named by
  `priceKeyFiles`. `examples/README.md`, "Offers that track SOUL's
  price", has the rules. A config without `track` behaves as before.
- The runner (`examples/seller-bot.ts`): `BotKit` includes `repriceOffer`,
  and its `board` includes `api`, which the dry run names when the board
  gets no answer (`createKit`'s kit has both; a fake kit of your own needs
  them too).
  `trade()` takes the reader of SOUL's price as `TradeOptions.prices` (a
  host makes one and shares it among its bots) and hands each price step's
  outcome to `TradeSession.tracked`, and, once a stop has cancelled every
  offer, entries with no price and none listed. `runBot` reads prices only
  through `RunBotOptions.priceFetch`, which only `mainOf` passes (the
  process's own `fetch`), so a caller that passes none reads no price at
  all. `pricesNow` gives every entry's price now, `lowestListed` the
  lowest price a bid still lists at, `trackedSources` the sources a
  config's entries track, and `usdText` a price in USD as the lines print
  it. The reader (`PriceReader`) takes an `onLine` that receives each line
  about a source as it is made, so that a host can say it to every bot
  that reads that source, keeps whether each source's last read sent a
  key (`SourceState.keyed`), and says whether the key set for a source is
  one a read can send (`PriceReader.keySendable`: printable ASCII with no
  space, at most 512 characters; any other is never sent). A config
  without `track` reads no price and behaves as before.
- The runner: a running bot takes new prices with no restart, for every
  token. It reads its config file again every few seconds, and a change of
  `offers`, `bids` or `take` counts at once, on mainnet too, with no dry run
  and no question in between: until now a file you edited waited for the next
  start. Any other setting still needs a restart: the bot names it, and takes
  nothing of such a file. An offer whose entry has another `price` is
  repriced in place, where that used to cancel it and list it again: it keeps
  its number, its trades and what is left of it, also with
  `sizeFromBalances`, and also when the bot is started with a changed config.
  The change that is better for the bot goes first, so that its two sides
  never meet; one that comes within the board's 10 seconds (`TOO_SOON`), or
  gets no answer, leaves the offer listed and is tried again. A take made
  before a change is accepted at the price its taker saw; one made after it
  at the old price is held where that is worse for the bot, though the kit's
  own checks would allow it. A take on an offer that no entry of the config
  lists any more is held for every bot now, until that offer is cancelled. An
  offer that tracks SOUL's price is repriced at once when a new fixed price
  of the bot's other side would meet it, and its takes at a price that meets
  that side are held. A changed file in which a bid stands at or above the
  bot's own sell of that token is not taken up. The offers a config no longer
  lists are now cancelled before anything is listed, not after. An entry with
  a `price` may name the lowest and the highest price it may get
  (`priceRange`), which catches a typing error. For a host, `trade()` takes
  newer configs as `TradeOptions.config` (`ConfigFeed`,
  `examples/live-prices.ts`). `examples/README.md`, "New prices while the bot
  runs", has the rules.
- `cloudflare/`: `POST /bots/<name>/prices` gives a running bot new prices
  with no deploy: the session that runs reprices its offers in place within
  seconds, and the sessions after it know the prices. A call can set the
  price of an entry only inside the `priceRange` that `bots.json` gives it,
  and none without one, so a control token in the wrong hands moves prices
  inside those ranges at most. It counts whole or not at all, and is refused
  for an entry that tracks SOUL's price or follows the reference price, and
  for a bid at or above the bot's own sell. A given price lasts until a call
  takes it back or a deploy changes a price of that bot. `status` shows each
  fixed price, where it comes from and what a call may set it to, and
  `npm run check-config` shows the ranges, and names the tokens whose sell
  and bid ranges overlap, and a range that reaches the limit of the bot's
  other side where no call sets its price (an entry that follows or tracks
  another price, an order in `take`). `cloudflare/README.md`, "New prices by a
  call", has the rules.
- `cloudflare/`: `npm run check-config` and `npm run deploy` refuse a
  `bots.json` in which a bot's bid has a `price` at or above that of its own
  sell of the same token.
- The store: a price set again on an offer joins its price history once, not
  each time (`patchOffer`). The runner now writes a new price into its
  records before it asks the board for it.
- `cloudflare/`: a deploy takes effect in the running object at once
  (`code_update_strategy` in `wrangler.jsonc`). Cloudflare's default lets the
  old one go on for up to 5 minutes, with the old code and the old
  `bots.json`.
- `cloudflare/`: one reader of SOUL's price per object, shared by all its
  bots and their dry runs, so each source is read once per pace for the
  whole fleet; what it read, its waits after failures and its hour of
  prices are kept in the object across sessions. A dry run reads the
  sources that are due and shows the others as the feed keeps them, with
  their times (a due one that the look had no time left for says so), and
  for a source that takes a key, whether one is set now and whether the
  read shown sent one. The optional Worker-wide secrets
  `COINMARKETCAP_KEY` and `COINGECKO_KEY` hold the keys. A key set (which
  deploys the Worker anew) is tried at the next look when its source's
  last read was made without one, or was refused; a source rate limited
  with its key keeps its wait; a source whose key was deleted after its
  last read sent it is read at the next look, without a key. Each line
  about a source goes to every bot that reads that source. `status` shows
  each source (whether its key is set and whether its last read sent one,
  its price, time, failure and next read, never a time past) and each
  tracked entry's price and listing; after a stop, its entries show no
  price and no listing. `npm run check-config` gives a tracked bid's
  lowest price. A fleet whose configs have no `track` behaves as before.

A request that gets no answer now says why. No trade, check, retry or
setting changes.

- The board's `NETWORK` error keeps its code and its retries, and its
  message now ends with the cause Node gave: its code and its message, cut
  to about 120 characters and redacted (never a URL query, a header, an API
  key or a token), for example `NETWORK: Could not reach the board
  (ENOTFOUND: getaddrinfo ENOTFOUND apiops.saturnx.cc)`, or the wait that
  ran out (`The board did not answer in time (timed out after 15 s)`). A
  certificate that is not valid yet, or no longer (`CERT_NOT_YET_VALID`,
  `CERT_HAS_EXPIRED`), adds that this machine's clock may be wrong
  (`date -u` shows it). The new `BoardError.causeText` holds the cause
  alone.
- The board's retry log line carries the same cause: `board: GET
  /v1/prices/reference failed (NETWORK, ENOTFOUND: getaddrinfo ENOTFOUND
  apiops.saturnx.cc); sending it again in 1.0 s (retry 1 of 5)`.
- The Phantasma RPC says why the same way (`Phantasma getAccount: no answer
  (ENOTFOUND: ...)`, where it named only `TypeError`), and an answer cut off
  half way now counts as no answer instead of "not JSON". So do the Base
  RPC (`HTTP request failed (ECONNREFUSED: ...)`, also in the chain id
  check at start and in the read right before a send) and the devnet
  faucet's "asking again" line. The cause is only ever Node's own error:
  an RPC's own error answer, which may echo its URL or key, adds nothing.
- `preflight()`'s `board` item, the example bots' dry run and the faucet
  script say a request that got no answer in one sentence, with the board's
  address and the cause; the new export `unreachableText()` words it, and
  the new `BoardError.noAnswer` says what kind of no answer it was. Only no
  connection (DNS, a connection refused or reset, a certificate) says that
  this machine cannot reach the board and points to "Behind a proxy" in
  `README.md`. A wait that ran out says that the board did not answer in
  time (it may be busy), a redirect the kit refused says to check the `api`
  setting, and an answer cut off part way says so. The preflight then does
  not ask `/me` (its `api key` item points to the `board` item), and the dry
  run does not read the feed or the reference price once the offers got no
  answer.
- On a host, these sentences name the host in place of this machine:
  `unreachableText(e, api, { host })`, and `createHostedKit`'s new option
  `host` ("the host" by default) for its preflight's `board` and `api key`
  items; the runner's `dryRunRest` takes the same `host`. `cloudflare/`
  gives "the Worker": `The Worker cannot reach the board at ...: check the
  api setting, and try again in a few minutes.`, and a wait that ran out
  names the Worker's network, with no advice about a machine's internet
  connection or "Behind a proxy", which a Worker's owner has no way to set.
  On a machine nothing changes.
- A sale ends again with the default settings. Before its first claim the
  kit looks up when the buyer's USDC lock was mined. It searched the logs
  for that, and `mainnet.base.org` answers no log search, so a seller bot
  with `claimMode: self` never claimed and both sides got their coins back.
  Now it starts from the transaction the board names, and proves it by its
  receipt on Base. The logs are searched only when that receipt does not
  hold this very lock.
- A trade the board does not know (one of the old service, for example),
  for which the kit locked nothing, is asked for every ten minutes instead
  of every 2.5 s, and let go a day after it began. `close()` no longer
  waits for it.
- A mainnet bot needs an API key for its offers, takes and orders, wherever
  it runs: the board refuses them without one. Saturn's key bot in Telegram,
  https://t.me/saturncross_bot, gives you a key for free (`README.md`, "API
  keys and limits"). Without a key the market bot starts nothing new, and
  says where to get one; it only finishes the offers and trades it still has
  under way, and stops. The market bot's example config looks for the key in
  `keys/mainnet/api-key`, and `preflight()` has a failed `api key` item on
  mainnet (code `NO_API_KEY`) when there is none. On Cloudflare the `start`
  of such a bot is refused until its secret `<NAME>_API_KEY` is set, and one
  that runs already goes on to finish its trades.
- `README.md` says that the test network is closed for now.

## 0.3.1 (21 November 2026)

C's per-lock maximum and mainnet's USDC bound in the pins, raised by the
owner's decision of 20 November 2026, and one more price basis read from
the public feed. No trade, check or setting changes.

- C, one lock: 1 to 100,000 C (raw 1,000,000 to 100,000,000,000; it was 1
  to 10,000 C). One offer still holds at most 100,000 C (raw
  100,000,000,000), so one lock may now take a whole offer.
- Mainnet, one trade of any token: 1 to 100,000 USDC (raw 1,000,000 to
  100,000,000,000; it was 1 to 10,000), as on devnet.
- The public feed's price basis `unit` (C, which Saturn counts as exactly
  1 USD, as its unit of account) is read as given in the prices the feed
  saves with a trade (`ref.basis`), where 0.3.0 as published in the kit's
  repository read it as null. The site's download has carried this since
  14 November 2026.
- The kit locks C only while the escrow's bounds for C equal its table, so
  0.3.1 trades C only once the escrow's admin has set them to 1 to 100,000
  C, and 0.3.0 can no longer lock C from then on. While they differ, a C
  lock is refused, and `preflight()` fails its `escrow C` item ("The
  escrow's bounds are not the ones this kit checks for.") for every bot,
  whatever it trades. The example bots and the sample in "Write your own
  bot" (`README.md`) read the preflight at their start only, so a running
  bot trades every other token as before with either version. At a start,
  the example bots skip a failed escrow item of a token their config does
  not trade, so they stop only when their config trades C; a bot that
  stops on any failed item, as that sample does, does not start, whatever
  it trades.

Upgrading a bot whose config trades C: stop it on 0.3.0 before the escrow's
admin sets C's new bounds (Saturn announces when; one Ctrl-C cancels its
offers and finishes its running trades, `examples/README.md`, "Stopping,
restarting"), and start it on 0.3.1 right after, once the board lists C
ready with the new bounds (`/v1/p2p/config?network=mainnet`: C's `max`
`100000000000` and `ready` true). Do not leave such a bot running on 0.3.0
past that moment: it checks C's bounds only when it locks, so it still
accepts a C take (or takes a C buy offer as the seller), then refuses to
lock it, and the trade counts as its no-show; three no-shows within 24
hours pause its identity for 24 hours, for every token. Every other bot
needs no stop: move it to 0.3.1 before its next start after that moment.
Before that moment, a bot of your own on 0.3.1 that stops on any failed
item, as the sample in "Write your own bot" does, stops at its start on
`escrow C`.

## 0.3.0 (13 November 2026)

Token C (Credits) joins the token table; Base log searches follow Base's
200 ms blocks; a rate limit is no longer read as a range refusal. The two
fixes change the kit's checks, so this is a minor release: upgrade for them
even if you do not trade C.

- C, 6 decimals: one lock is 1 to 10,000 C (raw 1,000,000 to
  10,000,000,000, the escrow's own limits for C), one offer at most
  100,000 C (raw 100,000,000,000), and a price at most 1,000,000 USDC per
  C, as for every token. C pays no gas and is not staked. The table's order
  is now C, RA, TAZ, SOUL, KCAL, the site's order, and the refusals that
  list the tokens follow it ("Pick one of the tokens this site trades: C,
  RA, TAZ, SOUL or KCAL.").
- A 0.2.x kit keeps working once the board lists C: it leaves C offers and
  trades alone (its offer list logs `board: N offer(s) the kit cannot read
  were left out`) and cannot post or take C. Upgrade to trade C.
- The board has no reference price for C on mainnet until a DEX pool for it
  exists: there an offer of C that follows the reference price is refused,
  and offers at a fixed price work.
- Base makes a block every 200 ms, but 0.2.4 and earlier counted 2 s a
  block when they turned a time span into blocks, so a log search reached
  back only a tenth of the time it meant to. It matters when the fast reads
  are not at hand (the lock's receipt, `getPreimage`, `getSwap`, which are
  still read first): the seller could fail to find the buyer's USDC lock and
  keep refusing to share the secret until both sides refunded; the buyer
  could fail to find the public secret; and the seller's Phantasma refund
  (check 64), on a trade with no buyer Base address on record, could miss a
  USDC claim made earlier in the trade and refund tokens the buyer was owed.
  A search now guesses its first block at 200 ms a block, reads that block,
  and while its timestamp is after the time the search must reach, doubles
  the span, at most 6 times; past that, or when the block cannot be read,
  the check refuses and tries again, as for any failed read.
- A correct search covers ten times the blocks: a 12 hour search is about
  219,000 blocks.
- Log requests start at 5,000 blocks (500 before). When one fails, the
  search steps down a ladder of round sizes (5,000, 2,000, 1,000, 500, 200,
  100, 50, 20, 10, 5, 2, 1) inside itself, instead of halving, and nothing is
  kept between searches: every search starts at 5,000 again. A rate limit
  told by its code (HTTP 429, -32007, -32029) is thrown at once, at any
  size: the search stops and the check tries again later. Above 500 blocks
  any other failure steps down, an error that reads like a rate limit only
  by its words too (a refusal of a size 0.2.4 never asked for may be worded
  in a way nobody has seen); at 500 or fewer a rate limit by code or by
  words is thrown, only a range refusal steps down, and anything else is
  thrown, as before. A failure at 1 block is thrown.
- The refund check right after the lock ends searches about 12 hours back,
  and further back when the refund runs later. A 12 hour search makes 44
  requests on an RPC that takes 5,000 blocks or more, and 1,096 on one that
  takes 200, plus 4 refused requests at the start of each such search.
- A rate limit (HTTP 429, codes -32007 and -32029, or words such as "rate
  limit", "too many requests", "compute units", "quota") is looked for first,
  through the whole error chain, and at 500 blocks or fewer is never taken
  for a range refusal. 0.2.4 read most of them as range refusals and halved
  its requests down to one block against an RPC that was throttling it; now
  a search asks such an RPC at most 3 smaller requests, and none when the
  answer carries a rate limit code. A range refusal is HTTP 413, code -32614
  or -32005, or words about a range, a limit or a size.
- `preflight()` no longer fails for a token the escrow does not take on a
  network yet (its largest lock reads 0, the admin has not allowed it): that
  item passes with `code: 'TOKEN_OFF'`, so `if (!report.ok)` does not stop a
  bot that never trades it. Paused locks and bounds other than the kit's
  table still fail. The example bots print such an item as `preflight off`
  and do not start when their config trades that token.

## 0.2.4 (11 November 2026)

`start.sh`, the bots' process guard (`examples/seller-bot.ts`) and the
READMEs. No trade, check, pin or setting of the kit changes.

- A bot's lines are best effort: a log pipe that closed, or a terminal that
  is gone, no longer cuts its clean stop short. With 0.2.3,
  `sh start.sh mainnet | tee market.log` and then Ctrl-C (which ends `tee`
  too) ended the market bot at the first stop line it could not write,
  before it had cancelled its offers and finished its trades. The README
  now names `tee -i`, which also keeps the stop's lines.
- A hangup (the terminal closed, an SSH connection dropped) no longer kills
  a bot mid-trade. Started with no terminal on its input (`</dev/null`, a
  service), it carries on; started at a terminal, it stops cleanly, as on
  Ctrl-C once. Node undoes the ignored hangup that `nohup` leaves, so
  `nohup` alone never kept a bot running. `kill` with its process id stops
  a bot cleanly.
- `sh start.sh seller` and `sh start.sh buyer` refuse `--mainnet`, and no
  devnet command passes `KIT_ALLOW_MAINNET` on to a bot, so a devnet command
  can never start one on mainnet. With that variable exported, 0.2.0 to
  0.2.3 let `sh start.sh seller --config market.mainnet.json --mainnet`
  trade on mainnet with no dry run and no yes.
- The `--config` commands in the notes and refusals quote a file name that
  holds shell characters (a space, a quote, `$`, `;`), so that it can be
  pasted back as it is.
- When the output goes to a pipe or a file, the answer to a question is read
  from the terminal that shows the question.
- `sh start.sh mainnet setup` stops with the reason when the key files its
  config names cannot be read, instead of ending with "Set up."
- examples/README: a kit cloned from the repository (which has had
  `start.sh` since 0.1.1) upgrades with `git pull`.

## 0.2.3 (11 November 2026)

`start.sh` and the READMEs only. No trade, check, pin or setting of the kit
changes.

- A mainnet start typed at a terminal always shows the dry run and asks you
  to type yes, now also when its output goes to a pipe or a file
  (`| tee market.log`, `> market.log`): the dry run and the question appear
  on the terminal itself, and the bot's lines go where you sent them. 0.2.2
  asked only when both its input and its output were the terminal, so such a
  start with `KIT_ALLOW_MAINNET=1` exported began trading at once, as in
  0.2.1. `KIT_ALLOW_MAINNET=1` stands in for the yes only when there is no
  terminal on the input (a service, cron, or `</dev/null`), and where the
  question cannot be shown at all, the start is refused. The network
  question is asked on the terminal the same way.
- With a config that lists nothing, a start also goes on when the saved
  state holds a request to the board with no recorded answer (an offer or a
  take whose answer was lost): the bot settles it with the board first.
- After a dry run of another config (`sh start.sh market --config <file>
  --dry-run`), the note and the refusals name that config's own commands,
  not `sh start.sh mainnet`.
- The store's one-time notices (a stale lock taken over, a file made
  private, sealing begun) reach the terminal during the saved-state check
  instead of being dropped.
- `sh start.sh mainnet setup` shows the market bot's addresses every time,
  read from the key files its config names, offline and also while the bot
  runs, and the mainnet faucet's refusal points to it again. The dry run's
  `Addresses` line that 0.2.2 pointed to is not reached while the bot runs
  (its saved state is in use) or without a network.
- `sh start.sh dry-run devnet` and `sh start.sh setup mainnet` name the right
  form (`sh start.sh devnet dry-run`, `sh start.sh mainnet setup`).
- README and examples/README: what "at a terminal" means for the yes, an
  unattended start from a shell (`</dev/null`), and that a kit from this
  repository upgrades with `git pull`, not with the site's 0.1.4 file.

## 0.2.2 (11 November 2026)

`start.sh` and the READMEs only. No trade, check, pin or setting of the kit
changes.

- In a terminal, a mainnet start always shows the dry run and asks you to
  type yes, even with `KIT_ALLOW_MAINNET=1` set, as the README says. That
  variable stands in for the yes only without a terminal (a service). 0.2.0
  and 0.2.1 also took it in a terminal, and then started the bot at once.
- When `market.mainnet.json` lists nothing but the market bot's saved state
  still holds open offers or unfinished trades, a mainnet start no longer
  stops after the dry run. It goes on (the dry run, then your yes; or
  `KIT_ALLOW_MAINNET=1` without a terminal), and the bot cancels those offers
  and finishes those trades. `sh start.sh mainnet dry-run` names them, or
  says why the saved state could not be read (sealed, or in use by a running
  bot).
- `dry-run`, `setup` and `faucet` refuse anything after them instead of
  ignoring it: the network goes first (`sh start.sh mainnet dry-run`), and
  the market bot's options after `market`
  (`sh start.sh market --config <file> --dry-run`).
- On mainnet the faucet's refusal, and `sh start.sh mainnet setup` once the
  config is there, point to the market bot's addresses on the `Addresses`
  line of `sh start.sh mainnet dry-run`. Setup showed them only the first
  time.
- `start.sh` makes `market.mainnet.json` only where nothing is there yet. A
  folder at that name, or a link to a folder or to nothing, is refused;
  0.2.0 tried to copy the example config into it.
- README: the Saturn site's file is still version 0.1.4, without `start.sh`
  or the market bot; a start in a terminal waits at the network question,
  so a script or a terminal nobody answers names the network
  (`sh start.sh devnet`); and the tests skipped outside Saturn's source tree
  are 16, plus one that only a release without mainnet's pins runs.

## 0.2.1 (11 November 2026)

`start.sh` only: the Node it downloads is now 22.23.5, the November 2026
Node.js security release (nodejs.org/en/blog/vulnerability/november-2026-security-releases).
No trade, check, pin or setting of the kit changes.

- A `./.node` from an earlier start (22.23.4) is replaced by 22.23.5 on the
  next start, checked against nodejs.org's SHA-256 list like a first
  download; if the download fails, the old one stays in use.
- With your own Node 22 older than 22.23.5, `start.sh` says that 22.23.5 has
  security fixes for it; it still runs.

## 0.2.0 (6 November 2026)

`start.sh` runs on mainnet too, with a market bot of your own. No trade,
check, pin or setting of the kit changes.

- `sh start.sh` asks where to run: devnet (the two example bots, test
  tokens; Enter alone picks it) or mainnet (your own market bot, real
  funds). `sh start.sh devnet` and `sh start.sh mainnet`, `--network`, or
  `KIT_NETWORK` choose without the question. Without a terminal and without
  any of them it stays on devnet, as before.
- On mainnet `start.sh` makes the market bot's own key pair in
  `keys/mainnet/` and its config `market.mainnet.json` from
  `examples/market.mainnet.example.json`, which lists no offers, bids or
  orders: the bot lists and takes nothing until you add yours. It never asks
  a faucet, shows a dry run first, and starts the bot only once you type yes,
  or with `KIT_ALLOW_MAINNET=1` already set for a start without a terminal;
  then it gives `--mainnet` and `KIT_ALLOW_MAINNET=1` to that bot alone.
- `examples/market-bot.ts` (`npm run market`): the example bots' runner with
  your own config, `market.mainnet.json` in the kit's folder unless
  `--config` names another; its lines say `[market]`.
- The example seller and buyer and the faucet stay devnet's: `start.sh`
  refuses them on mainnet, where the examples' devnet prices would trade for
  real.

## 0.1.4 (6 November 2026)

Pins only: mainnet's escrow and SaturnSwap (P2P/LAUNCH.md step 9). No
trade, check or setting changes.

- Mainnet's escrow, `saturnescrow`:
  - code SHA-256 `ca1521581d1632dac9c0579817044e76253977f685c95240343ce76358e4fd99`
    (the tested build, the same as devnet's);
  - admin `P2KBH6mEVXiXgaGqUjafg49oviuXvpTLhskWprpzq1BkYph`, the operating admin after
    the launch hand-off.
- SaturnSwap on Base: `0x32A77cfC4B3c1F99378Bf5CCcca1531D3A1392A7`, deployed at block
  53707008.
- The kit no longer refuses mainnet for want of pins. It still runs there
  only with `allowMainnet: true` and `KIT_ALLOW_MAINNET=1`, and posts no
  instant offer there (`INSTANT_NETWORKS` is devnet only).

## 0.1.3 (3 November 2026)

Dependencies only: no trade, check or setting changes.

- `viem` 2.57.2 to 2.57.4, the version Saturn's backend and P2P service
  already run, and the site from this release on, so every part of Saturn
  builds its Base transactions with the same library. Its `ox` moves from
  0.14.45 to 0.14.54 with it; no other package changes. Both are the very
  packages the backend and the P2P service install (the same integrity
  hashes), and neither has a known advisory.

## 0.1.2 (3 November 2026)

Dependencies only: no trade, check or setting changes.

- `phantasma-sdk-ts` 0.4.0 to 0.20.0, its current release. It signs with
  `tweetnacl` instead of `elliptic`, for which `npm audit` reported a
  low-severity advisory (GHSA-848j-6mx2-7j84, a flaw in `elliptic`'s ECDSA
  signing; the kit's Ed25519 signatures were never affected), and it no
  longer brings the Ledger hardware-wallet modules the kit never used. The
  lockfile falls from 165 packages to 65, none of them with a known
  advisory; only `tsx`'s `esbuild` and `fsevents` keep install scripts,
  which `npm ci --ignore-scripts` skips.
- The kit signs exactly what it signed before: `test/sdk-vectors.test.ts`
  holds the new SDK to 0.4.0's keys, escrow transactions and view scripts,
  byte for byte (`test/fixtures/sdk-vectors.json`), and checks each
  signature with Node's own Ed25519.
- Answers from a Phantasma node read exactly as before: the same test
  replays the devnet node's answers to the kit's reads, recorded with
  0.4.0, and gets 0.4.0's results. Only answers the escrow never gives the
  kit (malformed ones, or values of another type) read differently, and the
  vectors file records each one:
  - a value of a type the SDK does not decode (a timestamp, bytes), a
    struct that does not decode, or a read past the end of the answer reads
    as no answer, where 0.4.0 read the text "unsupported type N" or part of
    the struct;
  - a number whose last byte has its top bit set reads as negative, which
    the kit refuses (a node never sends one for a value of 0 or more: it
    adds a 00 sign byte, so secrets and hashes of 2^255 or more read as
    before);
  - a value whose length or data is missing entirely reads as 0 or empty,
    where 0.4.0 refused it, exactly as a well-formed 0 or empty value
    reads, so a node could send the same reading anyway.
- Saturn's repository now runs the kit's type check and tests on every
  change to the kit (`.github/workflows/kit.yml` there).

## 0.1.1 (26 October 2026)

Pins only: no trade, check or setting changes.

- Check 68 (a bot's key never holds an admin, owner or keeper role) refuses
  the devnet keeper's new keys, K1, which the board runs on since
  26 October 2026, at the addresses its `/v1/p2p/config?network=devnet`
  shows under `keeper`:
  - `P2KKFuFZNpiFdtgWQ68DHuTtwqnjBMgTv2hArZrmQYmf4gx`, the devnet keeper
    (Phantasma claims and refunds), `phaAddress`;
  - `0xa93Bc149Ff1DE9f20Fa1198e2edB4FFb69ECE58A`, the devnet keeper (refunds
    and withdrawOwed), `baseAddress`;
  - `0x8701a821221266800a6dF354701E79Fdb5Ab80A6`, the devnet keeper (claims),
    `claimAddress`.

  The kit already refused the keeper addresses the board's `/config` shows
  when it starts; now they are pinned, so a board that shows none, or other
  ones, cannot let them through.
- The previous devnet keeper's keys, K0 (`P2KJBzzwGWLkDz5HUtuHQ7ydUWmbyAtFukwytu8qFtbRkuX`,
  `0xe16fE62e009961682F3a7F42642F36F5E46962F8` and
  `0x6EC2A535685D5cE5f143B8C0d9bF5F612295b703`), stay refused, now named
  "the retired devnet keeper": they leaked and were retired.
- A bot whose key is one of these addresses stops at start with `KEY_ROLE`;
  give it a key of its own (`npx tsx examples/new-keys.ts`).
- Still to come: SaturnSwap's new `gasKeeper`, the owner's cold address, is
  added to the same list in the release after it is set.

## 0.1.0

The first release: maker and taker bots for the devnet P2P board, with
their own keys on their own machine (`README.md`).
