# The example bots

Two small bots that trade with each other on devnet, built on the kit
(`../README.md`): a **seller** that keeps sell offers listed and sells into
bids, and a **buyer** that keeps buy offers listed and buys from asks. Start
both and they trade in both directions, through the public P2P board, with
locks and claims on Phantasma devnet and Base Sepolia. On mainnet a third
one, the **market bot**, runs alone, with your own config and prices
("Mainnet" below).

Their trades with each other are real trades, but they never raise a maker's
accept rate: started on one machine, one network address, each take counts
as the maker's own, whatever API keys the two bots use. Like any completed
trade, a trade between them does prove the address pair of the offer it
filled and makes the maker's Base address eligible for maker rewards (see
"API keys and limits" in `../README.md`).

They are examples to read, copy and change. They run on your machine with
keys made on your machine; Saturn never holds a key, never trades for you and
runs no bot of its own. Your keys, your risk: start on devnet, keep small
balances on a bot's addresses, and watch it before you trust it.

## Quick start on devnet

You need Node 22 or later. Run these one at a time, in order. For the two
faucet lines, copy the commands `new-keys.ts` prints: it fills in each bot's
addresses. The last two lines keep running until Ctrl-C, so start
`npm run seller` and `npm run buyer` each in its own terminal, in the kit's
folder:

```sh
git clone https://github.com/Infinite-Star-Studios/p2pbotkit.git
cd p2pbotkit
npm ci --ignore-scripts
npx tsx examples/new-keys.ts
npm run faucet -- --pha <seller P2K address> --base <seller 0x address>
npm run faucet -- --pha <buyer P2K address> --base <buyer 0x address>
npm run seller
npm run buyer
```

1. **Get the kit.** Clone its repository, the only place it is published,
   and install its dependencies.
   `npm ci --ignore-scripts` installs exactly the versions pinned in the
   kit's `package-lock.json` and lets no package run its own install script,
   which matters on a machine that holds your keys; `../README.md` ("Get the
   kit") says what gets installed.
2. **Make keys.** `new-keys.ts` writes a key pair for each bot into `keys/`
   (`seller-pha.json`, `seller-base.json`, `buyer-pha.json`,
   `buyer-base.json`), each file mode 0600, and prints only the addresses. It
   never replaces a file that is already there. `--name mybot` makes a pair
   for a bot of your own (`keys/mybot-pha.json`, `keys/mybot-base.json`).
3. **Fund both bots.** `new-keys.ts` prints the two faucet commands with the
   addresses filled in. One claim sends test TAZ, RA, SOUL and KCAL on
   Phantasma devnet, and MockUSDC (mUSDC) and a little ETH on Base Sepolia.
4. **Run the bots**, each in its own terminal: `npm run seller` in one,
   `npm run buyer` in the other.
5. **Watch them trade** on the site's P2P page, https://ops.saturnx.cc/p2p,
   with devnet picked in the Network menu at the top of the page.

Before a real start, `npm run seller -- --dry-run` (or `buyer`) shows
everything the bot would do and sends nothing (see "Dry run" below).

## What the two bots do

Both run the same runner (`seller-bot.ts`; `buyer-bot.ts` starts it with the
buyer's config). On start a bot reads its config, runs the kit's preflight
(pins, the escrow's code, both chains, its balances, the clock), and stops if
a check that its trading needs fails, or if the escrow does not take a token
its config trades on this network yet (`preflight off escrow C: ...`; such a
token does not stop a bot that does not trade it). Then:

| | Seller (`seller.devnet.example.json`) | Buyer (`buyer.devnet.example.json`) |
|---|---|---|
| Keeps listed | sells 30 TAZ at 1.08 mUSDC (1 to 5 a trade); sells 6 RA following the reference price +2%, never below 1.90 | buys 20 TAZ at 1.06 (1 to 5 a trade); buys 4 RA at 1.89 (1 to 2 a trade) |
| Every 120 s | sells up to 2 TAZ into bids at 1.05 or more (`sellDownTo`): the buyer's TAZ bid | buys up to 2 TAZ from asks at 1.10 or less (`buyUpTo`): the seller's TAZ ask |
| Takes on its offers | accepted at once when their checks pass (`acceptAfterS: 0`) | the same |
| Its claim | claims its USDC itself; its secret never goes to the board (`claimMode: "self"`) | claims the tokens itself when Saturn's keeper has not within 60 s (`claimWatchS: null`, the devnet default) |

For now the board lets only an offer of C follow the reference price. It
refuses the seller's RA offer (`FOLLOW_PAUSED`, reason `no_line`); the bot
says so, tries again every minute, and trades TAZ meanwhile. To list RA too,
copy the config and give that offer a `"price"`, such as `"2.00"`, in place
of its `follow`: you can change it while the bot runs ("New prices while the
bot runs", below).

Everything else is the kit's `run()`: it keeps the offers listed with one
long-poll heartbeat, accepts takes, locks, claims, refunds after the time
limits, and resumes every trade after a crash or a restart. Each lock, claim
and refund runs every check of `../docs/CHECKS.md` first and signs only when
all of them pass.

A bot lists an offer only while it holds what that offer's smallest trade
needs (the token for a sell, USDC for a buy), and lists it again when the
board closes or fills it. Accepting checks its funds again, take by take: a
bot never accepts a take its balance cannot cover. One faucet claim covers
a few example trades; the totals in the example offers are larger than that.
With `sizeFromBalances` a bot lists what it holds instead, and looks at its
balances again every hour ("Offers sized from the balances", below).

## The config

A bot reads one JSON file (`--config <file>`; the default is its example).
Relative paths in it resolve against the folder you run the command in (the
kit's folder under `npm run`). An unknown key, an amount written as a number
instead of text, or an offer outside the kit's token table stops the bot
before anything is read or sent.

| Key | Default | Meaning |
|---|---|---|
| `network` | (required) | `"devnet"` or `"mainnet"` (mainnet also needs `--mainnet` and `KIT_ALLOW_MAINNET=1`, see "Mainnet"). |
| `api` | `https://apiops.saturnx.cc` | The board. |
| `apiKeyFile` | `null` | A file holding an API key (mode 0600). Needed on mainnet, optional on devnet (`../README.md`, "API keys and limits"). |
| `keys` | (required) | `{"pha": "<file>", "base": "<file>"}`: the two key files, mode 0600. |
| `dataDir` | (required) | The bot's crash-safe state. One running bot per folder. To encrypt it on disk, see `KIT_STORE_KEY_FILE` in `../README.md` ("Encrypting the store"), and back that key up with `keys/`. |
| `phaRpc`, `baseRpc` | the kit's pinned RPCs | Your own RPCs; the Phantasma host must be the network's own, and the Base RPC must serve the pinned chain. |
| `offers` | `[]` | Sell offers to keep listed. |
| `bids` | `[]` | Buy offers to keep listed. |
| `take` | none | One recurring order, or a list of them. |
| `acceptOnTheirOwn` | `true` | Accept takes once their checks pass (accepting signs nothing). With `false` the bot never accepts; use the kit directly to answer takes yourself. |
| `acceptAfterS` | `null` (15 s) | How long a take is seen before it is accepted. |
| `claimWatchS` | `null` (60 s on devnet) | How long a buyer waits for the keeper to claim its tokens before it claims them itself. |
| `claimMode` | `"self"` | `"self"`: the seller claims its USDC itself and never sends its secret to the board. `"reveal-then-self"`: it gives the secret to Saturn's keeper, and claims itself if the keeper has not. |
| `usePermit` | `true` | Lock USDC with a permit in one transaction; `false` approves exactly the amount, then locks. |
| `sizeFromBalances` | `false` | `true`: the bot lists each offer at what it holds, never more than the offer's `total`, and looks at its balances again every `sizeEveryS` seconds ("Offers sized from the balances", below). `false`: every offer is listed at its `total` as written, whatever the bot holds. |
| `sizeEveryS` | `null` (3600 s, an hour) | With `sizeFromBalances`: the seconds between two looks at the balances, a whole number from 300 to 86400. Without it, it does nothing. |
| `holdBack` | `{}` | With `sizeFromBalances`: amounts the bot holds back from its offers, by token, as text: `{"KCAL": "100", "USDC": "20"}` (`C`, `RA`, `TAZ`, `SOUL`, `KCAL`; `USDC` is for the buy offers; `"0"` is none). On KCAL and SOUL it comes besides what a seller's lock needs on top. Without `sizeFromBalances`, it does nothing. |
| `rebuy` | `{}` | With `sizeFromBalances`: by token sold, the percent of each sale's USDC kept to buy each token, and the time its sales count from: `{"SOUL": {"buy": {"SOUL": 100}, "since": "2026-12-07T00:00:00Z"}}` ("Keeping a sale's USDC for chosen bids", below). Each token in `buy` needs a bid or a buy order; without `sizeFromBalances` the config is refused. |
| `priceKeyFiles` | none | For the entries that track SOUL's price: the key files of the price sources that take a key, `{"coinmarketcap": "<file>", "coingecko": "<file>"}`, each mode 0600 and holding the key alone. Optional: a source without a key is read on its keyless API ("Offers that track SOUL's price", below). |

An offer (in `offers` or `bids`):
`{"symbol": "TAZ", "total": "30", "min": "1", "max": "5", "price": "1.08"}`,
or, to follow the reference price (offers of C only, for now),
`{"symbol": "C", "total": "100", "min": "5", "max": "50", "follow": {"offsetBps": 200, "limitPrice": "1.00"}}`,
or, for SOUL, to track SOUL's price on sources outside the board,
`{"symbol": "SOUL", "total": "200000", "min": "1000", "max": "50000", "track": {"source": "average", "marginPct": 4, "limitPrice": "0.0025"}}`.
Each has a `price`, a `follow` or a `track`, exactly one. Amounts are whole
tokens and prices are USDC per whole token, both written as text.
`offsetBps` is the offset from the reference price in basis points (200 is
+2%); `limitPrice` is the lowest price of a sell and the highest of a buy;
an optional `dailyMax` caps what the offer fills in 24 hours. Beside a
`price`, an optional `"priceRange": {"min": "1.00", "max": "1.20"}` names
the lowest and the highest price the entry may get ("New prices while the
bot runs", below). In a `track`,
`source` names where the bot reads SOUL's price, `marginPct` is how far
over that price a sell lists and how far under it a buy lists, in percent
(a number: 4 is 4%), and `limitPrice` is as in a `follow` ("Offers that
track SOUL's price", below).
An offer in `offers` may add `"mode": "instant"`: its buyer locks the USDC
first, then the bot locks its tokens. It needs `apiKeyFile` to name a key
the owner flagged for instant offers, and runs on devnet only in this
release (see "Instant offers" in `../README.md`). A bid cannot be instant,
and neither can an entry that tracks SOUL's price.

A recurring order (`take`):
`{"symbol": "TAZ", "minPrice": "1.05", "amount": "2", "everyS": 120}` sells
up to 2 TAZ into bids at 1.05 or more every 120 seconds (`sellDownTo`);
`maxPrice` instead of `minPrice` buys from asks at that price or less
(`buyUpTo`). `everyS` is at least 10; `maxLegs` (1 to 8) caps the trades
of one order.

## New prices while the bot runs

A running bot reads its config file again every few seconds, and takes up a
change of `offers`, `bids` or `take` at once, with no restart, for every
token. It says what it lists from then on, in a line that starts
"The config ... was changed: the bot now keeps listed". **There is no dry run
and no question in between, on mainnet too: what you save trades.** Change
everything that belongs together, then save the file once, and give your
prices a `priceRange` (below), which catches a wrong digit.

- **Another `price`** is set on the listed offer in place:
  `Offer #7 repriced from 1.05 to 1.08 USDC.` The offer keeps its number, its
  trades and what is left of it. With `sizeFromBalances` too: a new price alone
  lists nothing again and reads no balance, except that a bid which pays more
  now has its size looked at.
- **Other amounts, another token, another `mode` or other `follow` settings**
  make a new offer: the old one is cancelled, and the new one is listed. So
  does an entry that begins to follow the reference price, or stops.
- **An entry you take out** has its offer cancelled, and one you add is listed.
- **A recurring order** keeps its time when only its `minPrice` or `maxPrice`
  changed. With any other change it is a new order, due at once.

The bot first cancels what the config no longer lists, then sets the new
prices, then lists what is new. When both sides of a token move, the change
that is better for the bot goes first (a sell up, a bid down) and the other
one waits for it, so that its bid never meets its own sell.

The board sets a new price on an offer at most once every 10 seconds. When a
change comes too soon (`TOO_SOON`), or the board does not answer, the offer
stays listed and the bot tries again, after 10 seconds and then every minute:
a line that starts "Offer #7 could not be repriced yet" says so. Nothing is
cancelled or listed again for that, and the other offers get their new prices
meanwhile. Three new prices do take a new listing: one the board refuses for
good, one for an offer that has had 500 of them, and one of a SOUL entry with a
`price` beside another on the same side that tracks SOUL's price (the bot tells
their offers apart by the first never having had another price).

**Takes at the moment of a change.** A take made before the change is accepted
at the price its taker saw. One made after it at the old price is not, where
that price is worse for the bot than the new one, though the kit's own checks
allow every price the offer has had (checks 14 and 15):
`Take #12 on offer #7 waits: its price 1.05 USDC is one the offer had before, which the bot replaced at 2026-12-28T15:00:00.000Z.`
The board cancels such a take after 2 minutes, and that is not a no-show. A
change counts from the moment the bot has your new price, also while the board
still lists the old one. After several changes, what counts is when the bot
began to ask for more than the take's price (on a bid: to pay less). The board
dates the take and the bot dates the change, so up to 30 seconds between the
two clocks count as before; for a price that was new when the bot started, none
do. A take that waits on an offer the config no longer lists, as after new
amounts, is not accepted, and is cancelled with that offer. Trades already
accepted go on at their price.

**What needs a restart:** every other setting, and the first entry that tracks
SOUL's price. When the file also changes one of those, nothing of it is taken
up, and the bot names the setting. The same goes for a file that cannot be
read or does not pass the config's checks, and for one in which a bid stands
at or above the bot's own sell of that token (two prices swapped, say). The
bot goes on with the config it has, says why once, and takes the file up as
soon as it is put right.

**`priceRange`** guards a price against a typing error. It is for an entry with
a `price`:

```json
"offers": [
  { "symbol": "C", "total": "100", "min": "5", "max": "100",
    "price": "1.05", "priceRange": { "min": "1.00", "max": "1.20" } }
]
```

A `price` outside the range is refused, at a start and in the file of a running
bot. The range itself must hold only prices the kit would list the entry at. On
Cloudflare there is no file to edit: a call gives the running bot new prices,
and only inside these ranges (`../cloudflare/README.md`, "New prices by a
call").

An entry that tracks SOUL's price has no `price` to change. Another `source`,
`marginPct` or `limitPrice` is taken up the same way, and the bot's next look
at SOUL's price sets the offer's price ("Offers that track SOUL's price",
below).

A bot started with a changed config does all this with the offers it still has
listed. `--dry-run` says what a start would do:
`Would reprice offer #7 from 1.05 to 1.08 USDC.`

## Offers sized from the balances

Without this option an offer is listed at the `total` its entry gives,
whatever the bot holds. With `"sizeFromBalances": true` a sell offer lists
what the bot holds of its token, and a buy offer what the bot's USDC buys at
the offer's price (at its `limitPrice`, the most it pays, when it follows
the reference price or tracks SOUL's price), rounded down to hundredths of
a token. `total` is then the most the offer ever lists and `max` the most
one trade takes; `max` is lowered to the listed amount when that is
smaller, and under `min` nothing is listed. So a
`total` written for the balance of one day lets the offer shrink and never
grow: set `total` to the most you would ever want listed, and `max` to the
most one trade may take. One offer holds at most 100,000 C, 10,000 RA,
10,000,000 TAZ, 100,000,000 SOUL or 300,000,000 KCAL; one trade takes at
most 100,000 C, 5,000 RA, 100,000 TAZ, 1,000,000 SOUL or 30,000,000 KCAL,
and costs at most 100,000 USDC (for an offer that follows the reference
price or tracks SOUL's price: 1,000 USDC at its limit price on mainnet,
10,000 on devnet). To list more of a token than one offer holds, write a
second entry for it.
When an entry's own `total` is what keeps the bot from listing more, the
bot says so at each look, with what it could list more.

The board cannot change the amounts of an open offer, so another size is a
cancel and a new listing: the offer is listed again under a new number.
Every `sizeEveryS` seconds (an hour unless you set it) the bot reads its
balances and asks the board what is left of each offer. It lists an offer
again when the offer promises more than the bot could fill, when it has less
than its smallest trade left, or when it differs from what the bot could
list by one smallest trade or more. A sale lowers what is left of an offer
and the balance alike, so by itself it changes nothing, unless the bot holds
more than the entry's `total`: the next look then fills the offer up to its
`total` again, under a new number. Between two looks
the bot reads no balance for an offer that is listed; an offer that its own
trades have used up is looked at within a minute. Each look ends with one
sentence that starts "Sized the offers from the balances" and says when the
next one comes.

What the bot can fill is what an accept and a lock would let it: a token's
liquid balance, and the USDC on Base, each without what its own running
trades still need and without one order of each recurring order (`take`)
that spends the same balance. It lists no sell offer while it holds less
than 1.1 SOUL, or less KCAL than a lock's gas may take (3 KCAL), and no buy
offer while it holds less than 3 KCAL (a buyer claims its tokens with them)
or no ETH on Base. `holdBack` holds more back when an offer is sized: with
`{"USDC": "20"}` a buy offer is sized from the USDC without the last 20. It
is not a limit on trades: an offer that is listed can still spend them when
the USDC falls for another reason, until the next look. An entry that sells
KCAL or SOUL needs its `holdBack` (`"0"` for none): the bot pays the gas of
every Phantasma transaction in KCAL, and an offer sized from the balance
would sell it down to what one lock needs.

Sell offers of one token share that token's balance, and every buy offer
shares the USDC, in the config's order: the first lists what it asks for,
the next what is left. So after a sale from an earlier one, the next look
fills that one up again and lists the later ones again at what is left.
`rebuy` keeps a part of the USDC of the sales you name for the bids of the
tokens you name instead ("Keeping a sale's USDC for chosen bids", below).

- An offer a take is waiting on is not cancelled, since the cancel would
  cancel that take: the bot looks at it again a minute later, three times
  at most in one run (a host that runs the bot in sessions, as Cloudflare
  does, starts that count again with each session).
- An offer that follows the reference price with a `dailyMax` is sized when
  it is listed and never listed again by a look: a new listing would start
  its 24 hours again. It keeps its part of the balance ahead of the other
  offers. To list it again, stop the bot and start it, or change the
  entry's `min`, `limitPrice` or `offsetBps` (a higher `total`, `max` or
  `dailyMax` alone leaves the listing as it is).
- When the board, or the kit, refuses to list one entry for that offer's
  own sake, the others are listed and sized as usual. After a listing that
  failed because the board was away or limited the bot, or right after its
  own cancel, the bot cancels nothing more in that look.
- Each time an offer is listed again, the store keeps the record of the
  closed one.
- An entry that tracks SOUL's price is neither listed nor sized while it
  cannot be listed at its price now (it has no price, or the kit would
  refuse it at that price: check 7), and never holds the next look back:
  it is listed at the first sync once its price allows it. Its bid is
  sized at its `limitPrice`, the most it pays, so its size stays as SOUL's
  price moves ("Offers that track SOUL's price", below).
- Before you turn the option off, put each `total` back to an amount the
  bot holds: without the option every offer is listed at its `total` as
  written.

## Keeping a sale's USDC for chosen bids (rebuy)

With `sizeFromBalances` every bid shares the USDC in the config's order,
so the USDC a sale brings in goes to the first bid that can list more.
When a SOUL sale pays 30 USDC and the C bid comes first, the C bid lists
it. `rebuy` keeps a part of that USDC for the bids of the tokens you name
instead, by percent:

    "rebuy": {"SOUL": {"buy": {"SOUL": 100}, "since": "2026-12-07T00:00:00Z"}}

From `since` on, all the USDC each SOUL sale brings in, after Saturn's
fee, is kept to buy SOUL: the SOUL bid lists it, and no other bid is
sized from it. The key is the token sold; `buy` gives, by token bought,
the percent of each sale's USDC kept to buy it; and `since` is the time
its sales count from, with its zone. Other forms:

- `"SOUL": {"buy": {"RA": 50, "C": 50}, ...}`: half of the USDC of each
  SOUL sale is kept to buy RA, and half to buy C.
- `"C": {"buy": {"C": 25, "RA": 25, "SOUL": 25, "KCAL": 25}, ...}`: a
  quarter of the USDC of each C sale is kept to buy each of the four.
- `"TAZ": {"buy": {"TAZ": 60}, ...}`: 60% of the USDC of each TAZ sale is
  kept to buy TAZ, and the other 40% is shared by every bid.
- The USDC of a token with no entry is shared by every bid, as before.

A percent is a JSON number above 0 and at most 100, with at most two
decimals (`33.33`), and the percents of one entry add up to 100 at most.
Each token in `buy` needs a bid, or a recurring buy order (`take` with
`maxPrice`). `rebuy` needs `"sizeFromBalances": true`: without it the
config is refused.

What it counts:

- A sale counts from the moment its secret leaves the bot: the bot's own
  claim of the USDC, or the secret given to Saturn's keeper. It counts
  what the bot receives: what the buyer pays, less the fee the board
  showed. Each part is rounded down to a millionth of a USDC, and what
  the rounding leaves is shared. A sale whose tokens come back to the bot
  counts nothing.
- A buy of a token in `buy` (a take on the bot's bid, or one of its own
  takes) takes from what is kept for that token from the moment the take
  exists, and gives it back if the take ends, or the board says it is
  refunding, before the bot locks its USDC, or if its USDC is refunded. A
  lock that the bot sent but that never landed (Base refused it, or it
  reverted, as the trade's journal says) counts as no lock. A buy made
  before a sale takes nothing from that sale. A buy whose USDC was locked
  and whose trade ended while the board could not be read stays charged,
  even when Saturn's keeper refunded its USDC: the bot's record does not
  say so.
- What is kept is never below 0. It is counted from the trades, not read
  from the balance, so it can be more than the bot holds: when the USDC
  falls for another reason (you move some out, say), it stays kept. The
  bids still never draw on more than the bot holds. The USDC the bot
  holds covers what is kept first, in the order of `rebuy` and of each
  `buy`; the other bids list what is left, if anything, and each look's
  sentence says how much of what is kept the bot holds. USDC that comes
  in later covers what is kept first. `holdBack.USDC` comes off what is
  left once one order of each recurring buy order is held back (below):
  off the shared USDC first, then off what is kept, the last first.
- The bot works this out at each look from its own trade records. Nothing
  new is stored, so a restart, or a new session on Cloudflare, counts the
  same. Only the trades made with the bot's current keys count: after you
  change a key, the trades made with the old one count for nothing. A move
  to another host, or a new data folder, starts again from 0: the new
  store has none of the old trades. So before a move, read what each entry
  keeps in what the running bot says (each look's sentence says it:
  "Kept for rebuy: ..."; a dry run is for a stopped bot), let the bids
  spend it (or buy those tokens by hand), and after the move set each
  entry's `since` to the time of the move.

When it lists:

- A bid draws on the USDC kept for its token and on the shared USDC;
  every other bid draws on the shared USDC alone. All the bids together
  never list more than the bot could fill. One order of a recurring buy
  order is held back from what is kept for its token first, then from the
  shared USDC, and never from what is kept to buy other tokens, which the
  order cannot spend: that USDC stays with their bids.
- Once a sale's USDC has come in, the bids it is kept for are looked at
  within a minute, without waiting for the next look (in one run, a listed
  bid at most once every 5 minutes for this). The bot says so:
  "Trade #812 sold 10,050.251 SOUL for 30 USDC after the fee: rebuy keeps that USDC to buy SOUL (30 USDC kept from SOUL sales now)."
- While a sale's USDC is on its way (its secret has left, its trade has
  not ended), a bid without a listing is not listed, and a listed bid is
  not sized: it is looked at again a minute later, three times at most,
  as for a take that waits. This lasts 10 minutes at most from the first
  sale whose USDC is on its way: when another sale follows before the
  first one's trade has ended, the 10 minutes still count from the first.
  The bot finds that time in its trade records, so a restart, or a new
  session on Cloudflare, ends the wait at the same time. It says the wait
  once, even when the sales that make it change.
- A bid that stays listed holds what was kept for its token before it was
  listed, less what was bought with it since; listings of one token share
  that by when each was listed, the oldest first. A sale's USDC that comes
  in later reaches a bid when it is listed again. A bid listed again keeps
  what its old listing held, of what is kept and of the shared USDC: only
  what it lists more draws on what is kept for its token first. So does a
  bid listed within a minute after its listing was closed (by a look, the
  price step or the board, or because the config no longer lists it: after
  you edit the bid, say). Two bids of one token with the same smallest
  trade are not told apart when they have the same price, follow the
  reference price the same way, or one of them tracks SOUL's price: a
  listing of either draws as a new one.
- Each look's sentence says what is kept: "Kept for rebuy: 30 USDC from
  SOUL sales, to buy SOUL." (or "Kept for rebuy: nothing now."), with how
  much of it the bot holds when that is less. A take on the bot's bids
  that waits for its answer is charged at a look already, and the sentence
  says so: "Takes on this bot's bids that wait for its answer are charged
  30 USDC of what SOUL sales kept to buy SOUL; until they are accepted,
  other takes and the recurring buy orders count that USDC as kept." A dry
  run adds it to its line for that token.
- A recurring buy order of another token buys only with what is not kept:
  before it runs, the bot reads its USDC, and lowers the order's amount or
  skips it that time, and says why. An order for a token that `rebuy`
  keeps USDC for can spend that USDC. When the bot holds less than is
  kept, what is kept counts as far as its USDC covers it, in the order of
  `rebuy`, as at a look; a take on the bot's bids counts once it is
  accepted. It counts as soon as the bot has let it through, while the kit
  accepts it. When the bot's own buys use up its USDC (a USDC lock of its
  own that landed and whose report the board has not kept yet counts
  twice), the order takes nothing. Nor does an order lowered under one
  trade: the token's smallest trade, or what the board's smallest trade of
  1 USDC buys at the order's limit. The bot says so: "The order to buy 100
  C takes nothing now: rebuy keeps 30 USDC to buy SOUL, and the rest of
  this bot's USDC buys less than one trade of C at 0.98 USDC; looking
  again every 60 s." When a lowered order finds no ask that sells that
  little, the bot says that, not "No asks".
- A take on one of the bot's bids is held while it would spend USDC kept
  for other tokens. When something is kept for other tokens, the bot reads
  its USDC on Base (3 seconds at most), and holds the take when the take's
  USDC is more than that, less what its other buys still take and less
  what that USDC covers of what is kept for other tokens (in the order of
  `rebuy`, as at a look), or when the balance cannot be read: "Take #N on
  offer #M waits: rebuy keeps 30 USDC of this bot's USDC to buy SOUL."
  When the bot's own buys use up its USDC (a USDC lock of its own that
  landed and whose report the board has not kept yet counts twice),
  nothing is left for the take, and it waits. It holds the take without a
  read while a recurring buy order of the bot's is being placed, or while
  a take the bot sent has had no answer and may exist on the board: their
  buys are not all in its records yet. A take the bot sent of a buy offer
  does not hold it: that take sells, and spends no USDC. A take waits too
  when a buy order of the bot's starts while the bot reads its USDC for
  that take. So does a take the bot began to look at while a buy order of
  its own was being placed, even when the order is placed before the bot
  has decided. Another take on its bids counts once it is accepted: the
  bot decides on one take at a time, also when the kit asks about several
  at once, so of two that come in together and do not both fit, the first
  is accepted and the second waits. It counts as soon as the bot has let it
  through, while the kit accepts it. A held take is never declined: the
  kit asks about it again a few seconds later, the board cancels a take
  left unanswered for 2 minutes, and an unanswered take is not a no-show.
  A take held for what is kept has its bid looked at at the next sync (in
  one run, a bid at most once every 5 minutes for this), as the bid's
  listing holds more than the USDC that is not kept; while a take waits on
  it, the bid waits too, three minutes at most, as for any take. A take on a
  bid of a token that `rebuy` keeps USDC for may spend that USDC.
- A bid with an amount per day (`dailyMax`) is never listed again by a
  look, so what is kept for it waits until it is listed again. So does
  what is kept for a bid that tracks SOUL's price while it has no price.
- An entry for a token the config does not sell (no entry in `offers` and
  no sell order in `take`) is allowed: what it kept from earlier sales is
  still kept for its bids. A start, a dry run and `npm run check-config`
  on Cloudflare say so.

Set `since` to the time you turn the entry on. An older time counts older
sales, whose USDC may have bought other tokens already. A time still to
come counts no sale before it, and a start, a dry run and
`npm run check-config` on Cloudflare say so: "rebuy.SOUL: its since
(2026-12-08T00:00:00Z) is still to come: no SOUL sale counts before it."
To start an entry again from 0, move its `since` to now; to share its USDC
again, remove the entry. When you change its percents, move `since` too:
the bot counts every sale and buy since `since` again, with the new
percents. A dry run prints, for each token sold and each token it buys,
what is kept now and what it counted: "Rebuy: 30 USDC kept from SOUL sales
since 2026-12-07T00:00:00Z, to buy SOUL (1 sale counted, no buy charged)."

A buy is charged to the entries that buy its token in the order of
`rebuy`, the first entry first. So when two entries buy the same token,
moving the `since` of the first, or removing it, can change what the second
keeps, while moving the `since` of the second, or removing it, leaves what
the first keeps as it is. Changing their order can change what both keep.
To start them again from 0, move their `since` together, and compare a dry
run before and after. A dry run, and `npm run check-config` on Cloudflare,
say when two entries buy the same token.

## Offers that track SOUL's price

The board publishes no reference price for SOUL, so an offer that follows
the reference price (`follow`) cannot price SOUL. A SOUL entry of `offers`
or `bids` can track SOUL's price on sources outside the board instead: with
a `track` in place of its `price`, the bot reads SOUL's price from the
sources the entry names, lists a sell your margin over that price and a
bid your margin under it, and moves the offer's price as SOUL's price
moves, never past the entry's `limitPrice`.

```json
"offers": [
  { "symbol": "SOUL", "total": "200000", "min": "1000", "max": "50000",
    "track": { "source": "average", "marginPct": 4, "limitPrice": "0.0025" } }
],
"bids": [
  { "symbol": "SOUL", "total": "200000", "min": "1000", "max": "50000",
    "track": { "source": ["kucoin", "gate", "coingecko"], "marginPct": 3, "limitPrice": "0.0032" } }
]
```

This sells SOUL 4% over the average of all five sources, never under
0.0025 USDC per SOUL, and buys it 3% under the average of KuCoin, Gate and
CoinGecko, never over 0.0032 USDC. One side can track while the other keeps
fixed prices. The bid's 3% margin can, for a while, put it over KuCoin's
price ("One price from several sources", below).

- `source`: one source (`"kucoin"`), `"average"` for all five, or a list of
  two to five of them (`["kucoin", "gate", "coingecko"]`). Another spelling
  is refused with the name to write: `"cmc"` is written `"coinmarketcap"`.
- `marginPct`: a percent from 0 to 50, as a number with at most two
  decimals and no sign. A sell lists that much over SOUL's price and a buy
  that much under it: write `3`, not `-3`, for a bid 3% under the price.
  The price is rounded to USDC's 6 decimals on the bot's side: a sell up,
  a buy down.
- `limitPrice`: USDC per SOUL, as text: the lowest price a sell lists at,
  and the highest a buy lists at. A price past it is listed at the limit
  itself.

SOUL only, and standard offers only: an entry of another token, or one with
`"mode": "instant"`, is refused. When the bot reads its config it checks
the entry at its `limitPrice`, as it checks a following offer: check 7
(`../docs/CHECKS.md`), and its largest trade (`max`) at that price may cost
at most 1,000 USDC on mainnet (10,000 on devnet), the most one take of such
an offer may cost. A recurring order (`take`) keeps its own fixed price.

### Where the price comes from

| `source` | What the bot reads | Read every | A reading counts for |
|---|---|---|---|
| `coinpaprika` | CoinPaprika's USD price of `soul-phantasma`, at its own time | 5 minutes | 20 minutes |
| `coinmarketcap` | CoinMarketCap's USD price of id 2827, at its own time | 5 minutes | 10 minutes |
| `coingecko` | CoinGecko's USD price of `phantasma`, at its own time | 5 minutes | 10 minutes |
| `kucoin` | The middle of KuCoin's SOUL-USDT book (halfway between its best bid and its best ask), when the bot reads it | 1 minute | 2 minutes |
| `gate` | The middle of Gate's SOUL_USDT book, when the bot reads it | 1 minute | 2 minutes |

Each source is asked for Phantasma's SOUL by its own id, never by the
symbol SOUL, which other coins share. The first three are aggregators: they
publish a price of their own, with its time. KuCoin and Gate are exchanges:
a book with no bid or no ask, a crossed one, or one whose best bid and best
ask are more than 10% apart gives no price. A reading counts for the time
in the table: an aggregator's from its own time, an exchange's from when
the bot read it. An aggregator's time up to 5 minutes ahead of the bot's
clock, the most the kit lets that clock be off (check 25), counts as the
time the bot read it; one further ahead is an unreadable answer.

The bot reads only the sources its entries name, one after another, each
at the pace in the table, at most 8 seconds a read and 20 seconds a look.
After a failure a source waits longer: its pace doubled for each failure in
a row, up to an hour, and at least as long as a 429 answer's Retry-After
asks (up to an hour). A source that answers but gives no price now (a book
too thin to price, an aggregator's price too old) is read again at its
pace. A read made early for a take that waits (an exchange's, at most
every 10 seconds: "Takes on such an offer", below) never makes the wait
longer when it fails, unless it is answered 429 or refused, and then it
never makes it shorter. Every request is a GET that never follows a
redirect, and a key travels only in its header. On a machine the bot keeps
what it read in memory: each start reads every source afresh, and starts
its hour of prices (below) afresh.

The five are not independent. When this was written (December 2026),
KuCoin carried most of SOUL's trading, and the three aggregators' prices
followed KuCoin's, in US dollars. SOUL's market is thin: KuCoin's best bid
and best ask were about 4% apart, and a small trade can move every source
at once.

### One price from several sources

With one source, the entry's price is that source's fresh reading, and it
has no price while there is none. With several (a list, or `"average"`),
the readings that are not fresh are left out, and the rest give a price
only when:

- at least two of them are fresh, so a list of two needs both;
- at least one of them is an exchange's, when the entry's sources include
  KuCoin or Gate (an exchange moves first);
- the highest of them is at most 5% over the lowest. No reading is ever
  left out: while they are further apart the entry has no price
  (`its sources disagree: kucoin and coingecko are more than 5% apart`),
  so a majority that lags never outvotes an exchange that moves.

The price is then the mean of those readings: the average the entry asks
for. A list of two is not safer than one source: it has no price whenever
either one fails. Three or more ride out one source that fails, unless it
is their only exchange; `"average"`, with both KuCoin and Gate, rides out
any one.

Readings that agree can still leave the mean some way from the source
that moved first: while the others have not followed it, up to 2.5% with
two fresh readings, 3.3% with three, 3.75% with four and 4% with five.
Take the bid above, on KuCoin, Gate and CoinGecko at -3%: KuCoin falls to
0.00286 while Gate and CoinGecko still read 0.0030 (4.9% over it, so they
agree); their mean is 0.00295333, and the bid, 0.002864, is over KuCoin's
price. A sell sits under an exchange that rises the same way. So a margin
smaller than that gap puts the entry on the wrong side of the exchange
that moved, until the others follow. For a margin under about 2.5%, track
KuCoin alone (`"kucoin"`). A list of the two exchanges is still the mean
of two readings: it can sit up to 2.5% from KuCoin while Gate's book,
thinner than KuCoin's, lags it, and it has no price whenever either one
fails. On 5 December 2026 the middle of Gate's book sat 3.4% over
KuCoin's. With KuCoin at 0.00286 and Gate at 0.003 (4.9% apart, so they
agree), a 1% bid on `["kucoin", "gate"]` lists at 0.0029, over KuCoin's
price; on `"kucoin"` alone it lists at 0.002831.

The bot keeps the prices it works out for each set of sources over the last
hour. While the highest of them is more than 10% over the lowest, the entry
has no price, as the board pauses its own following offers: its offer is
cancelled, and listed again once the last hour's prices lie within 10% of
each other.

An entry on aggregators alone lists, and accepts takes, at a reading up to
10 minutes old by the source's own time (20 for CoinPaprika, whose free
data itself refreshes only every 5 to 10 minutes), and no read is made for
a take. SOUL has moved more than 10% within an hour: give such an entry a
margin wider than SOUL moves in 20 minutes, or add an exchange to its
sources. Its price then needs a fresh exchange reading, and a take waits
for one read after it came, though that price can still sit up to 4% from
the exchange's (above).

KuCoin and Gate price SOUL in USDT, the aggregators in US dollars, and the
board pays USDC: the bot treats the three as equal. Nothing checks that
they are. If USDT or USDC trades away from one US dollar, every price the
bot lists is off by as much, which can take up a margin of a few percent.

### What the bot does with it

When an entry tracks SOUL's price, the bot first cancels each open offer
that no entry of its config lists as it is listed now, as a sync would:
`Offer #5 cancelled: the config no longer lists it.`
An entry whose amounts you changed lists a new offer. An entry whose fixed
price you changed keeps its offer, at the new price ("New prices while the bot
runs", above); only an entry for the side of SOUL that another entry tracks
lists a new one for that too.
Then it starts `run()`, and lists right after, at its first price step.
Once a minute, right before the bot checks its offers against its config,
a price step reads the sources that are due, works out each entry's price
now, and looks at each entry's offer (a take that waits for a fresh price
brings one sooner, below):

- **No offer yet:** the entry is listed at its price now, and the bot's
  words for it end with that price (`Listed offer #8: sell 200000 SOUL (1000 to 50000 per trade) tracking the average of SOUL on coinpaprika, coinmarketcap, coingecko, kucoin and gate +4%, never below 0.0025 USDC, at 0.002985 USDC now.`).
  Without a price now, or while the kit would refuse it at that price
  (check 7, below), it is not listed, and a line that starts "Not listing"
  says why.
- **The price moved:** once the entry's price now is 0.5% or more from the
  price its offer is listed at, the bot reprices the offer in place, under
  the same number:
  `Offer #7 repriced from 0.0027 to 0.002783 USDC (SOUL at 0.00287 USD on kucoin, gate and coingecko, -3%).`
  Trades already made keep their price, and the board refuses a take that
  names the old price after the reprice. The bot compares with the price
  the board's list of SOUL offers shows for the offer; while that list
  does not show it, or cannot be read, with the price the bot last set for
  it. A reprice that failed in this run (on Cloudflare, in this session)
  is not taken as done: the next price step compares with the board's
  price again, or, while the board's list does not show the offer,
  reprices it to its price now:
  `Offer #7 repriced to 0.002783 USDC (its price on the board was not known; SOUL at 0.00287 USD on kucoin, gate and coingecko, -3%).`
- **No price now:** the offer is cancelled, and listed again once its entry
  has a price:
  `Offer #7 cancelled: fewer than two of its sources give a fresh SOUL price: kucoin (no answer), gate (rate limited); the bot lists it again once it has a price.`
  The bot also cancels an offer the board lists past its entry's
  `limitPrice` (after you changed it), and lists the entry again at its
  price now; and an offer the kit refuses at its new price (check 7: for a
  bid, its smallest trade under 1 USDC, and the bot names the `min` that
  would list it), which it lists again once the kit takes it at its price.
- **A long price history:** the kit accepts a take at any price in an
  offer's price history (checks 14 and 15), and each reprice adds one.
  Once that history holds 500 prices, the bot cancels the offer when no
  take waits on it, and lists the entry again at its price now, under a
  new number and with a new history.

An entry that tracks SOUL's price takes an offer of its terms (side,
token and amounts) at whatever price it is listed at, so two such entries
with the same terms (a ladder of margins, say) could each take the
other's offer. Each keeps the offer it had within a run. At a start (on
Cloudflare, at each session), those that can be listed at their price now
choose first, each the offer whose price is nearest its own price now
(with `sizeFromBalances`, the largest one first).

The bot never meets its own other side of SOUL. A tracked bid has no price
while its price now is at or over the price of one of the config's SOUL
sells (a fixed one at its price, a tracked one at its own price now), and
a tracked sell none while its price now is at or under the price of one of
its SOUL bids; when both sides track, both have none. Their offers are
cancelled, as for no price, and listed again once the prices are apart:
`Offer #7 cancelled: its price now would meet this bot's own SOUL sell; the bot lists it again once it has a price.`
That can come when the two sides track different sources, or a fixed price
near SOUL's. After a new fixed price, a tracked offer of the other side can
still be listed at or past it while its own price now is not: the bot reprices
it at once, however small the move. An entry that follows the reference price
is left out: the bot does not know its price.

When a cancel fails (the board does not answer, or limits the bot), the
offer stays listed: the bot holds every take on it, does not list its entry
a second time, and tries the cancel again at each price step. A line that
starts "Offer #7 could not be cancelled yet" says so, with the reason. Once
the cancel goes through, its line gives the reason it was asked for, and,
when the entry can be listed at its price now by then, that it is listed
again at that price:
`Offer #7 cancelled: its cancel was asked for when fewer than two of its sources give a fresh SOUL price: kucoin (no answer), gate (rate limited); the bot lists its entry again at its price now.`

A source that fails is named once when it starts to fail
(`No SOUL price from coinmarketcap now: it allows no more reads for now, and the bot waits as long as it asks (rate_limited).`),
again at most once an hour while it keeps failing (a line that starts
"Still no SOUL price from coinmarketcap"), and when it answers again
(`The SOUL price from coinmarketcap is read again.`). The word in
parentheses names the failure: `network` (no answer in time),
`rate_limited` (a 429 answer), `refused` (401 or 403: the key, or reads
from this address), `http` (another error answer), `unreadable` (an answer
the bot cannot read as its price), `not_listed` (the source does not list
SOUL), `thin_book` (an exchange's book that gives no price), `stale` (an
aggregator's newest price too old), or `no_fetch` (a bot of your own that
calls `runBot` without `priceFetch`: then nothing is read).

Changing an entry's `source`, `marginPct` or `limitPrice` keeps its offer,
which the next price step reprices as above (or cancels and lists again,
when the board lists it past the new `limitPrice`). Changing its amounts
lists it afresh, as for any entry. With `sizeFromBalances` a tracked bid
is sized at its `limitPrice`, and an entry that cannot be listed at its
price now is neither listed nor sized ("Offers sized from the balances",
above).

### Takes on such an offer

The kit accepts a take at any price the bot set for the offer, once its
checks pass. With an entry that tracks SOUL's price in its config, the bot
first finds which entry a take's offer is, by its terms (side, token,
amounts, and a fixed entry's price): the entry that has it (above), and,
when the board has closed that offer, fully taken, while the take waits,
the entry that listed it. The bot knows which entry listed an offer within
one run only (on Cloudflare, one session, about 6 minutes): after a restart
(on Cloudflare, at each session), a take on an offer that closed before is
judged by the entry with its terms whose price now is nearest the offer's
price, one that can be listed now first. In a ladder of entries with the
same terms, once SOUL has moved more than about half the gap between two
of their prices, a restart gives an offer, open (above) or closed, to the
neighbouring entry, not the one that listed it: a take that waited across
the restart is then accepted at most 0.5% worse than that entry's price
now, a price the config itself lists those terms at. An entry with a fixed
price on the side of SOUL that another entry tracks has only an offer that
never had another price: an offer the bot repriced is never taken for it,
even once its price is that entry's. A take on any other fixed entry's offer
is accepted at the offer's price, or at the one before when it was made
before the change ("New prices while the bot runs", above); a take on a
following entry's offer keeps the kit's rule. A take on an offer that no
entry lists is held, and the bot cancels that offer (before `run()` starts,
and at each sync while that cancel fails):
`Take #12 on offer #5 waits: no entry of the config lists this offer as it is listed now: the bot cancels it.`
On an offer of an entry that tracks SOUL's price the bot adds a rule of its
own: it accepts a take only when all of these hold, and otherwise holds it,
with a line that starts "Take #12 on offer #7 waits" and says why:

- the offer is not one whose cancel failed;
- its entry has a price now;
- when the entry's sources include an exchange, that price rests on an
  exchange reading made after the take came: the bot reads its exchanges
  for it at once (at most every 10 seconds), and a reading timed ahead of
  the machine's clock (a clock that stepped back since that read) never
  counts as one, not even once the clock has passed its time again;
- the take's price is within the entry's `limitPrice`;
- the take's price does not meet the bot's own other side of SOUL;
- the take's price is no worse for the bot than its price now by more than
  0.5%.

The kit asks about a held take again a few seconds later; the board cancels
a take left unanswered for 2 minutes, and an unanswered take is not a
no-show. A take that comes before the bot has a price for its entry (right
after a start, for one) waits for it. An entry on aggregators alone gets
no read made for a take: its takes are judged on readings that lag
(above).

### The limit, and a wrong price

`limitPrice` is the price the bot trades at when its sources are wrong:
when they read SOUL far too high, a bid is listed at its `limitPrice`;
when they read it far too low, a sell is; and takes at that price are
accepted. The 5% agreement stops an entry whose fresh sources are more
than 5% apart, so one source that is off by more than that among fresh
others gives no price rather than a wrong one; one that is off by less
still moves the price, by its share of the mean (above), and an entry on
one source has no such check at all. The hour's 10% stops a sudden jump. A
price that is wrong from the start, that drifts, or that every source
shows (the aggregators follow KuCoin, whose book is thin) is held back by
the limit alone. An exchange's reading is timed when the bot reads it, so
a book that stopped trading still reads as fresh while it shows a bid and
an ask. Nothing caps what such an entry trades in a day, as `dailyMax`
does for a following offer: an offer that fills is listed again within a
minute, while the bot holds what its smallest trade needs. Set
`limitPrice` where you would still be glad to trade, and `total` and `max`
to what you would trade there.

### Bids at low prices: pick `min`

Check 7 runs at the entry's `limitPrice` when the bot reads its config. For
a sell that is its lowest price, so its smallest trade is worth at least
1 USDC at every price it lists at. For a bid it is the highest: at a lower
price its smallest trade (`min`) can be worth less than 1 USDC, the least
one trade may be, and the kit then refuses to list it. The bot says so,
does not list the bid, and lists it again once its price allows; when it
cancels a listed bid for this, its line names the `min` that would list it.
The dry run gives the lowest price each bid still lists at. Pick a bid's
`min` against the lowest SOUL price at which it should stay listed: worth
at least 1 USDC there, and better 2. A `min` of 1000 SOUL keeps a bid
listed down to 0.001 USDC per SOUL.

### Keys

CoinMarketCap and CoinGecko take an optional key; the other three take
none. On a machine, name each key's file in `priceKeyFiles`:

```json
"priceKeyFiles": { "coinmarketcap": "./keys/coinmarketcap-key.txt", "coingecko": "./keys/coingecko-key.txt" }
```

Each file holds the key alone, mode 0600 (`chmod 600` it), and is read as
the bot's own key files are: a file others can read, or an empty one,
stops the start. A key travels only in its header (`X-CMC_PRO_API_KEY` for
CoinMarketCap, `x-cg-demo-api-key` for CoinGecko), never in a URL or in a
line the bot prints. With a key the bot asks CoinMarketCap's keyed API,
without one its keyless public API. A CoinGecko key is a free Demo key (a
Pro key does not work here). On Cloudflare the keys are the Worker's
secrets `COINMARKETCAP_KEY` and `COINGECKO_KEY` instead, one of each for
all its bots (`../cloudflare/README.md`).

### Quotas and terms

Each source sets its own limits and terms of use, and keeping to them is
yours to do, not the kit's. What they said in December 2026:

- **CoinPaprika:** no key; its free plan allows 20,000 reads a month and is
  for personal use (commercial use needs a paid plan).
- **CoinMarketCap:** without a key, a pool shared per network address
  (about one read a minute), which CoinMarketCap calls meant for trying it
  out, not for production; its free Basic key allows 15,000 credits a
  month, and one read of SOUL takes one.
- **CoinGecko:** without a key, about 5 reads a minute per network address,
  and CoinGecko says its keyless API is not for scheduled polling, which is
  what a bot does; its free Demo key allows 10,000 reads a month and asks
  for attribution to CoinGecko.
- **KuCoin and Gate:** public market data, with no key and no monthly
  quota, under their own terms.

The bot reads an aggregator at most every 5 minutes: about 8,900 reads in a
31-day month for one bot, within each free plan above. Failed reads count
too. On a machine each start and each dry run reads every source once
more, and each bot reads on its own, so two bots with one key use it twice
as fast; on Cloudflare one feed reads for all the Worker's bots
(`../cloudflare/README.md`). Keyless reads are counted per network address:
on an address that many share (a cloud's) they run out sooner.

### In a dry run

With an entry that tracks SOUL's price, `--dry-run` reads each of its
sources once (GETs to the sources themselves) and prints each source's
price, or why it has none and what to do about it; each such entry's price
now, with SOUL's price, the sources it comes from and how far apart they
are, how far its `limitPrice` is from SOUL's price, and for a bid the
lowest price it still lists at; then what a start would do: list the
entry, keep, reprice or cancel its offer, or not list it, and why. A
source that takes a key says whether a key is set now and whether the
read it shows sent one: `(with its key)`,
`(key set, not yet read with it)`, `(no key; its last read sent one)` or
`(no key)`. For the config above, with its bid already listed as offer #7
at 0.0027 USDC, and CoinMarketCap answering a keyless read with 429:

```
SOUL price from coinpaprika: 0.002869 USD as of 2026-12-05T13:57:05Z.
SOUL price from coinmarketcap (no key): none now, it allows no more reads for now, and the bot waits as long as it asks (rate_limited): set a key for it (keyless reads from an address that many share, such as a cloud's, run out soon), or leave coinmarketcap out of track.source.
SOUL price from coingecko (no key): 0.00287 USD as of 2026-12-05T13:59:30Z.
SOUL price from kucoin: 0.00286 USD as of 2026-12-05T14:00:00Z.
SOUL price from gate: 0.00288 USD as of 2026-12-05T14:00:00Z.
Tracked: sell 200000 SOUL (1000 to 50000 per trade) tracking the average of SOUL on coinpaprika, coinmarketcap, coingecko, kucoin and gate +4%, never below 0.0025 USDC: SOUL at 0.00286975 USD on coinpaprika, coingecko, kucoin and gate (0.7% apart), so 0.002985 USDC now; its limitPrice is 12.9% under SOUL's price.
Tracked: buy 200000 SOUL (1000 to 50000 per trade) tracking the average of SOUL on kucoin, gate and coingecko -3%, never above 0.0032 USDC: SOUL at 0.00287 USD on kucoin, gate and coingecko (0.7% apart), so 0.002783 USDC now; its limitPrice is 11.5% over SOUL's price; as a bid it lists down to 0.001 USDC, where its smallest trade is worth 1 USDC.
Would list: sell 200000 SOUL (1000 to 50000 per trade) tracking the average of SOUL on coinpaprika, coinmarketcap, coingecko, kucoin and gate +4%, never below 0.0025 USDC, at 0.002985 USDC.
Would reprice offer #7 from 0.0027 to 0.002783 USDC.
```

When no such entry could be priced, a closing line says so. A dry run
never reprices or cancels anything.

On Cloudflare one feed reads for every bot of the Worker, and a dry run
reads only the sources that are due: one read within its pace, or waiting
after failures, is shown as the feed keeps it, with its times. The same
config a minute after a session read every source, with the Worker's
CoinGecko key set:

```
SOUL price from coinpaprika: not read now (its next read is due at 2026-12-05T14:05:00Z); kept: 0.002869 USD as of 2026-12-05T13:57:05Z.
SOUL price from coinmarketcap (no key): not read now (its next read is due at 2026-12-05T14:10:00Z); kept: none since 2026-12-05T14:00:00Z, it allows no more reads for now, and the bot waits as long as it asks (rate_limited): set a key for it (keyless reads from an address that many share, such as a cloud's, run out soon), or leave coinmarketcap out of track.source.
SOUL price from coingecko (with its key): not read now (its next read is due at 2026-12-05T14:05:00Z); kept: 0.00287 USD as of 2026-12-05T13:59:30Z.
SOUL price from kucoin: 0.00286 USD as of 2026-12-05T14:01:00Z.
SOUL price from gate: 0.00288 USD as of 2026-12-05T14:01:00Z.
```

A source that was due, but that the look had no time left for (slow
sources before it, or other bots' looks holding the feed's turn), is
shown as kept too, with
`not read now (due, but this look had no time left for it)`. The feed
keeps whether each read sent a key. So a key set since the read shown
says `(key set, not yet read with it)`, and a 429 or a refusal of that
keyless read then says `its next read is made with its key` (a key the
bot cannot send, with a space in it, say, gives `check its key` instead);
a key taken away since says `(no key; its last read sent one)`, and a 429
or a refusal of that read says `its next read is made without a key`. The
labels cannot tell two keys apart: after a key is put in place of another,
`(with its key)` names the old key's read until the new key is first sent,
an hour at most after a 429.

## Prices and the devnet ratio

The example prices keep devnet's own ratio between the two tokens, within a
few percent:
**TAZ = RA / 1.8554**, the TAZ per RA of devnet's reference pool #223
(220.38 RA against 408.90 TAZ). With RA near 2.00, TAZ sits near 1.08:

| | TAZ | RA | TAZ times 1.8554 |
|---|---|---|---|
| Seller's ask | 1.08 | reference +2% (never below 1.90) | 2.004 |
| Buyer's bid | 1.06 | 1.89 | 1.967 |
| Seller sells into bids at | 1.05 or more | | 1.948 |
| Buyer buys from asks at | 1.10 or less | | 2.041 |

Each token's asks sit above its bids, so the two bots' offers never cross,
and each bot's recurring order reaches the other's TAZ offer. The seller's RA
offer follows the reference price, so its price moves; it never goes below
1.90, and the buyer's RA bid stays under that (1.89). That matters on devnet
today: with the reference price of RA far under 2.00 (see below), the
seller's RA offer rests at its 1.90 minimum.

What matters is the ratio. The reference price built from P2P trades
compares RA trades with TAZ trades converted through the pool (they may be at
most 15% apart) and leaves out trades priced far from the others, so keep
both tokens on one ratio. The level of 2.00 is the example's own choice: on
devnet the reference price is still "via SOUL" (RA was about $0.0136 on
2026-10-14), and a level that low would put a one-token trade under the 1 USDC
minimum per trade. Offers far from a via-SOUL reference price trade with each
other, but do not count as depth near it. A dry run prints the reference
price, the pool's TAZ per RA, where your prices sit in RA terms, and how far
apart the two tokens' prices are.

## Dry run

```sh
npm run seller -- --dry-run
```

The bot makes its full start (the key files, the RPC allowlist, the pinned
chain, the preflight), then reads the board (its open offers, the feed of done
trades, the reference price) and prints what it would list, reprice and take.
It sends nothing: its board calls can only be GETs, its chain transports
refuse every send, and its closing lines count the writes and sends it refused
(always 0) and name any check a real start would stop on. When a board read gets no
answer, it says what happened in one sentence and skips the board reads after
it. With `sizeFromBalances` it prints what a look at the balances would do
now; with `rebuy` also what is kept for each token, with what it counted, the
sale whose USDC a start made now would wait for (and until when), and how far
a recurring buy order would be lowered. When two entries of `rebuy` buy the
same token, it says so. While that sale's USDC is on its way, a start waits as
the dry run says, then sizes the bids on the figures of that moment, so what
it lists can differ from what the dry run prints. It knows what is left of an
offer from the board's public list alone (asking for one offer is a write), so
an offer the board no longer shows is printed as kept. With an entry that
tracks SOUL's price it also reads that entry's price sources once (a board
read that got no answer does not skip them: they are not the board), and
prints what they say and what a start would list, reprice or cancel ("Offers
that track SOUL's price", above).

## Stopping, restarting

- **Ctrl-C once** (or SIGTERM, which the bot handles the same way): the bot
  stops listing and taking, cancels its offers, lets takes still waiting for
  an answer time out, and finishes every running trade (locks, claims,
  refunds); then it exits. Finishing can take until a trade's time limit
  runs out: if the other side never locks, the bot's own lock comes back only
  by a refund at its time limit, about 41 minutes after the lock on devnet
  (12 hours on mainnet). While it waits, it names the running trades once a
  minute. If you need it to stop sooner (a service manager with a short stop
  timeout, for one), use the second Ctrl-C: its state is kept and the next
  start resumes the trades, so start it again soon (a lock it owes and does
  not send in time counts as its no-show).
- **Ctrl-C again**: it exits at once.
- Its state is in `dataDir` either way. Start it again and it resumes every
  trade where it was, from the board and the chains; it never sends anything
  blindly twice.
- New prices, offers and orders need no restart ("New prices while the bot
  runs", above).

## Upgrading the kit

Your keys (`keys/`) and each bot's state (its `dataDir`, `data/<bot>` in the
examples) are the only files that matter. `data/` holds the swap secrets and
control tokens of unfinished trades. Git never touches either folder.

1. Stop each bot with one Ctrl-C and wait until it exits, so it finishes its
   running trades.
2. Back up `keys/` and `data/` (`cp -a keys data ../bot-backup/`), with your
   own config files. Never delete them, not even when you remove an old kit
   folder: the keys may still hold funds.
3. In the kit's folder, run `git pull --ff-only`, then
   `npm ci --ignore-scripts`. Your `keys/`, `data/` and `market.mainnet.json`
   stay as they are. Keep your own config outside `examples/`, whose
   `*.example.json` files a new version may change: for example
   `cp examples/seller.devnet.example.json seller.json`, then
   `npm run seller -- --config seller.json`. For a kit from the repository's
   ZIP (its folder is `p2pbotkit-main`), `../README.md` ("Where things are")
   says what to move.
4. Run the bot once with `--dry-run`, then start it with the same config. It
   resumes from the same `dataDir` with the same keys.

**From the Saturn site's old file.** Its folder is `saturn-p2p-bot-kit/`, and
the site no longer publishes it. After steps 1 and 2, clone the repository
next to that folder and bring your keys and state across with their modes:

```sh
git clone https://github.com/Infinite-Star-Studios/p2pbotkit.git
cp -a saturn-p2p-bot-kit/keys saturn-p2p-bot-kit/data p2pbotkit/
cd p2pbotkit
npm ci --ignore-scripts
```

Copy your own config files too, and the `KIT_STORE_KEY_FILE` file if you keep
it there. When your config names key files and a `dataDir` outside the kit
folder (absolute paths, below), there is nothing to copy. Then go on with
step 4.

To keep keys and state outside the kit folder from the start, put absolute
paths for `keys` and `dataDir` in your own config, and make the keys there
with `npx tsx examples/new-keys.ts --dir <folder>`. An upgrade then never
moves them.

## The faucet

```sh
npm run faucet -- --pha <P2K address> --base <0x address>
npm run faucet -- --info
```

`--info` shows what one claim sends and how many claims are left today. The
faucet serves each address once every 24 hours, at most 3 claims a day per
connection, with hourly and daily limits for everyone. If a claim's answer
was lost and the faucet then says it already served the address, the first
claim went out: check the balances (the bot's preflight shows them). Devnet
only: mainnet has no faucet.

## Old secrets

The kit keeps every swap secret until you remove it. Stop the bot, then:

```sh
npx tsx examples/prune.ts --config examples/seller.devnet.example.json --dry-run
npx tsx examples/prune.ts --config examples/seller.devnet.example.json
```

It removes a secret only when its trade is finished for the kit, finished at
least 7 days ago (`--days` raises that, never lowers it), has no send whose
outcome is still open, and both locks under the secret's hash read final on
the chains now (claimed, refunded, or never made). Everything else is kept,
with the reason.

## A loop of your own

The example bots drive their trades with `kit.run()` only. A bot that drives
its trades with `kit.step()` instead calls `kit.resume()` before its first
step and about once a minute, as `run()` does, so a take whose answer was
lost or a send whose outcome is open is settled from the board and the
chains. Never call `step(id, policy)` while `run()` runs: `step` with a
policy replaces the one `run()` was given. Such a loop does not send
heartbeats, so it suits a bot that only takes; keep `run()` for offers.

```ts
const policy = { claimWatchS: 60 };
await kit.resume();
let resumedAt = Date.now();
while (!stop.signal.aborted) {
  if (Date.now() - resumedAt >= 60_000) {
    await kit.resume();
    resumedAt = Date.now();
  }
  for (const t of await kit.store.listTrades()) {
    if (!t.endedAt) await kit.step(t.id, policy);
  }
  await new Promise((r) => setTimeout(r, 5_000));
}
```

## Mainnet

This release pins mainnet's escrow and SaturnSwap. A bot runs on mainnet only
with `"network": "mainnet"` in its config, `--mainnet` on its command line and
`KIT_ALLOW_MAINNET=1` in its environment; without any one of them it refuses
to start. It trades only while the board runs P2P on mainnet. Use keys made
for it and small balances first.

The two example configs stay devnet's: their prices are devnet's own ratio
("Prices and the devnet ratio" above), and on mainnet a price is a real trade
at that price. On mainnet, run the market bot (`market-bot.ts`,
`npm run market`) with a config of your own. `sh start.sh mainnet` sets it
up:

- the market bot's own key pair in `keys/mainnet/`
  (`npx tsx examples/new-keys.ts --dir keys/mainnet --name market`);
- where its API key goes, `keys/mainnet/api-key`. You get the key from
  Saturn's key bot in Telegram, https://t.me/saturncross_bot
  (`../README.md`, "API keys and limits"), and
  without it the bot starts nothing new;
- its config, `market.mainnet.json` in the kit's folder, a copy of
  `market.mainnet.example.json`. It lists no offers, bids or orders, so the
  bot lists and takes nothing until you add yours, with the keys of "The
  config" above. One config may hold both `offers` and `bids`, which keeps
  both sides of a token listed;
- a dry run, then the bot starts once you type `yes`. A start typed at a
  terminal always asks, also when its output goes to a pipe or a file. Only
  a start with no terminal on its input (a service, cron, or `</dev/null`)
  starts it at once, and only with `KIT_ALLOW_MAINNET=1` already set.

By hand, in the kit's folder:
`KIT_ALLOW_MAINNET=1 npm run market -- --mainnet --dry-run`, then the same
without `--dry-run`; `--config <file>` names another config. The market
bot's lines say `[market]`, and it stops as the example bots do ("Stopping,
restarting" above).

## Behind a proxy

Node's built-in `fetch`, which the kit uses for the board and both chains
(and the runner for the price sources of an entry that tracks SOUL's
price), does not read `HTTPS_PROXY` by itself. On Node 22.21 or later, set
`NODE_USE_ENV_PROXY=1` as well when the machine reaches the internet only
through a proxy.

## Files

| File | What it is |
|---|---|
| `seller-bot.ts` | The seller bot, and the runner both bots use. |
| `live-prices.ts` | New prices for a running bot: its config file read again, the range a price stays in, and which takes at an earlier price still count. |
| `soul-price.ts` | SOUL's price from outside the board (CoinPaprika, CoinMarketCap, CoinGecko, KuCoin, Gate), for the entries that track it. |
| `buyer-bot.ts` | The buyer bot. |
| `seller.devnet.example.json`, `buyer.devnet.example.json` | Their configs. |
| `market-bot.ts` | The market bot: the same runner, with your own config (`market.mainnet.json` in the kit's folder unless `--config` names another). |
| `market.mainnet.example.json` | The template of the market bot's config: mainnet, with no offers, bids or orders until you add yours. |
| `new-keys.ts` | Makes key pairs (0600 files) and prints their addresses. |
| `faucet.ts` | Asks the devnet faucet for test tokens. |
| `prune.ts` | Removes old swap secrets. |
