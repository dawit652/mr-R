# Running mr-r on a server

`start.js` runs `proxy.js` and restarts it if it crashes or stops responding. The files here make
the operating system start `start.js` at boot and restart it if it ever stops, so the proxy comes
back by itself after a server restart.

Settings go in `proxy.env` in the project folder (copy `proxy.env.example`). Logs are written to
`logs/proxy-<port>.log`; saved cookies to `.proxy-state/cookies.json`. The port is 8080 unless `PORT`
says otherwise: give each mr-* proxy on the same server its own.

By default the proxy only listens on `127.0.0.1`, which is right when the programs using it run on
the same server. To reach it from other machines, set `HOST=0.0.0.0` **and** `PROXY_TOKEN` (the
proxy refuses to start exposed without a token), and limit the port with the server's firewall.

## Linux (systemd)

1. Install Node.js 20 or newer and Google Chrome (`google-chrome-stable`).
2. Copy the project to `/opt/mr-r` and install dependencies (the system Chrome is used, so
   Puppeteer's own download can be skipped):

   ```bash
   cd /opt/mr-r && PUPPETEER_SKIP_DOWNLOAD=1 npm install --omit=dev
   ```

3. Create the service user and give it the folder:

   ```bash
   sudo useradd --system --home-dir /opt/mr-r --shell /usr/sbin/nologin mrr
   sudo chown -R mrr: /opt/mr-r
   ```

4. Create `/opt/mr-r/proxy.env` containing at least `CHROME_PATH=/usr/bin/google-chrome-stable`.
5. Install and start the service:

   ```bash
   sudo cp deploy/mr-r.service /etc/systemd/system/
   sudo systemctl daemon-reload && sudo systemctl enable --now mr-r
   ```

6. Check it: `systemctl status mr-r`, `curl -s 127.0.0.1:8080/health`, `journalctl -u mr-r -f`.

Stop: `sudo systemctl stop mr-r`. Don't start at boot: `sudo systemctl disable mr-r`.

## Windows

1. Install Node.js 20 or newer and Google Chrome.
2. Copy the project to a folder such as `C:\mr-r` and run `npm install` in it.
3. Optional: create `proxy.env` (e.g. `CHROME_PATH=...` if Chrome is installed elsewhere).
4. In an elevated PowerShell in the project folder:

   ```powershell
   powershell -ExecutionPolicy Bypass -File deploy\install-windows-task.ps1
   ```

   This registers the scheduled task `mr-r`: it runs `node start.js` as SYSTEM at every boot,
   with no login needed, and retries every 5 minutes if it is ever not running.

5. Check it: `Invoke-RestMethod http://127.0.0.1:8080/health`, and `logs\proxy-8080.log`.

Pause: `Disable-ScheduledTask mr-r; Stop-ScheduledTask mr-r`.
Remove: `Unregister-ScheduledTask mr-r -Confirm:$false`.

## After a reboot

`GET /health` shows `"status": "ready"` once the session is warm (usually within a minute; faster
when `cookies.json` still holds a valid Cloudflare clearance). Until then requests wait for it or
get `503` with `Retry-After`. If the target site is unreachable at boot, the proxy keeps retrying on
its own with backoff.

## Changing target

Three settings in `proxy.env` say which site the proxy serves. Restart after changing them.

| Setting | Default | What it is |
|---|---|---|
| `TARGET_ORIGIN` | `https://www.meribets.com` | The site: scheme and host, no path. `/fetch?url=` only accepts URLs on it. |
| `TARGET_HOME_PATH` | `/sport/pregame?view=3` (meribets), else `/` | The page every session loads (warmup and refreshes): `TARGET_ORIGIN` + `TARGET_HOME_PATH`. |
| `TARGET_API_BASE` | `https://api.meribets.com` (meribets), else `TARGET_ORIGIN` | `/api/fetch?endpoint=/path` calls `TARGET_API_BASE` + `/path`. Set it when the API is on another host or under a fixed path (e.g. `https://api.example.com/v1`); endpoints can't leave it. |

The meribets defaults - these two, `TARGET_THEN_PATHS=/sport/live`, `RESULTS_ENABLED=on`,
`MATCHES_ENABLED=on` and `ODDS_ENABLED=on` - apply only while `TARGET_ORIGIN` is `https://www.meribets.com`;
another site starts from `/`, stays there, calls its own origin and serves no matches, odds or results
unless they are set.

When the target changes, comment out the previous site's `CACHE_SPORTS_PREFIX` in `proxy.env` until
step 3 below: a prefix that belonged to the old site could match an unrelated path on the new one.

`WARMUP_URL` and `API_ORIGIN` from earlier versions stop the proxy at startup with a message naming
their replacement - delete them from `proxy.env`. Saved cookies of the previous site are not put back
(the log says so); `cookies.json` holds the new site's after the first warmup.

**1. Find the endpoint.** One page load, like a session warmup, straight from this server (the proxy
can keep running):

```bash
node scripts/discover.js            # or: node test.js --discover
```

It lists every XHR/fetch answer of the home page that is JSON and larger than 20 KB - path, method,
size and top-level shape (array length or object keys) - largest first, and prints a ready-made
`curl` line for the first one. `--path /sports` loads another page of the site instead; `--min-kb 0`
lists every JSON answer, small ones included; `--wait-ms 20000` waits longer for data the page loads
late. When nothing JSON shows up, its notes say whether the page gets its data another way (React
Server Components data, or embedded in the HTML). Only GET endpoints under `TARGET_API_BASE` can be
served. It also lists the page's WebSockets - how many messages each received, their size, the shape
of the largest, and what the page sent on it (its requests): a site that pushes its data over a socket
shows up there, and `GET /api/ws/messages` serves it (below).

**2. Try it through the proxy** with that `curl` line, or with the end-to-end checks:

```bash
node test.js "/api/<path>?<query>"
```

The proxy passes the endpoint's JSON through as it is; parsing it is up to the caller.

**3. Give it a cache rule** in `proxy.env`, then restart:

```ini
CACHE_SPORTS_PREFIX=/api/<path>             # the start of the endpoint's path, without the ?query
CACHE_SPORTS_TTL_MS=10000                   # reuse a response this long
CACHE_SPORTS_STALE_MS=120000                # and serve it this much longer while upstream fails (X-Cache: STALE)
```

The prefix is compared with the `?endpoint=` path without its query string, so `?locale=` and
`?device=` variants all fall under the rule (each variant is still cached separately). `GET /health`
lists the active rules under `cache.rules`, and a repeated call answers `X-Cache: HIT`. Endpoints
without a rule are never cached; rules for more endpoints go in `CACHE_RULES` in `proxy.js`.

### www.meribets.com (current target)

Mapped 12 Dec 2026. meribets runs its own sportsbook (an Angular app, "Sport 1"; `/sport/digitain`
is a second, Digitain one): sessions load its pre-match page `/sport/pregame?view=3`, then move on to
`/sport/live` by the page's own link - loaded directly, that address shows no sportsbook. All its data
comes from `https://api.meribets.com` (the default `TARGET_API_BASE`):

- **GET, through `/api/fetch`:** the pre-match matches in two lists - `/pc/AD009/6046` football,
  `/pc/AD009/0` every other sport (the site's pages ask for both; mr-r asks for football's alone unless
  `SPORTS` says otherwise, below) - and the names: `/pc/AD017/1`
  sports, `/pc/AD018/1` countries (empty for now), `/pc/AD019/1` leagues, `/pc/AD020/1` teams,
  `/pc/AD021/1` markets, `/lc/AD022/1` outcomes (`1` is English); `/pc/AD023` the country list,
  `/pc/AD024` every league the site knows (without sport or country) and `/pc/AD016` the sports - the last
  three with the sequences the site's pages sort by.
- **POST - `/api/fetch` can't make them, `GET /api/odds` does (below):** `/lc/AD009` the live matches,
  `/pc/AD028` and `/lc/AD028` the main prices of the matches asked for, `/pc/AD029` all of an upcoming
  match's markets (a live one's: `GET /lc/AD029/<id>`); `/pc/AD032` the operator's popular leagues (none on
  12 Dec 2026), which `GET /api/top` asks for. Their bodies are form data encrypted with
  AES-128-CBC under the key and IV `/dc/font/circlesvg` hands out; their answers are JSON - or encrypted
  the same way when the header `X-Type: Encrypted` says so.
- **The socket** `wss://api.meribets.com/ws` (SignalR, after `POST /ws/negotiate`):
  `ReceiveEventUpdates` (score, clock and state of every live match), `ReceiveMainOdds` (live price
  changes of the markets the page subscribed to; base64 gzip text inside the JSON), and
  `ReceiveEventMarketCount`. `GET /api/ws/messages` serves its frames as `text`: JSON records, each
  ending in the character 0x1E.
- Field names are two-letter codes. Matches: `AA` id, `AB` sport, `AC` league, `AD` country, `AE` state
  (1 pre-match, 2 live, 3 finished), `AF`/`AG` home/away team ids, `AH` how many odds it offers, `AI` kickoff
  (ms), `AL` bets placed, `AQ`/`AR` home/away, `AT` league name - the full table is at the top of `matches.js`. Prices: `AA` match,
  `AQ` market, `AP` line, `AT` selection name with placeholders (`Over ({h})`, `{t1}`), `AE` line value,
  `AS` handicap, `AG` price, `AC`/`AD` market/selection open - the rest is in `odds.js`.
- **No results anywhere** - no page, no API call: `GET /api/results` (below) collects them.
- **Upcoming matches and leagues:** `GET /api/matches` and `GET /api/leagues` (below) serve the
  pre-match lists - football's, by default - with country, league and team names.
  **Odds:** `GET /api/odds` (below) makes the encrypted price calls as the site's pages make them.
  **The best leagues:** `GET /api/top` (below) serves the upcoming matches of the best leagues, up to 1600,
  with their main odds kept fresh in the background.

Once it runs, watch `GET /health` for a while: sessions rebuilt every few minutes with
`session.websocket.stale` mean the site's sockets stay quiet longer than `WS_STALE_SEC` (120) - raise
it, or set 0.

### Football only: SPORTS

mr-r reads football only, unless `SPORTS` says otherwise. It asks the site for football's pre-match
list (`/pc/AD009/6046`) and never for the other sports' list (`/pc/AD009/0`). The live list
(`/lc/AD009`) holds every sport in one answer, so mr-r keeps its football matches and drops the rest.
No answer has another sport:

- **`/api/matches`, `/api/leagues`, `/api/top`:** football matches and leagues only. A request for
  another sport (`sport=48242`) answers `400`. `/api/leagues?all=1` adds no catalogue leagues, because
  the catalogue doesn't say which sport a league is.
- **`/api/odds`:** odds of football matches only. An id that is no upcoming football match is
  `missing`, and the site isn't asked for it. `/api/odds/<id>` of a match no list shows as football
  answers `404`, even with `live=`.
- **`/api/results`:** football results only. A result whose match no list has shown yet is kept but
  not shown until a list shows it (`/health` counts these as `results.ofUnknownSport`). A result of
  another sport is dropped. Nor is there a result for what is no real match - the site's copies of leagues
  for corners or cards, simulated leagues, e-soccer ("Finished matches" below).
- **Passed on as the site sends them:** `/api/fetch` (any endpoint you ask for), `/api/ws/messages`
  (the session page's socket) and the session page itself, which loads what a visitor's page loads.

`SPORTS=6046,48242` reads football and basketball (`sportId` in `/api/matches` gives the ids): both
lists are asked for, and only those two sports are kept. `SPORTS=all` reads every sport, as mr-r did
before. `TOP_SPORTS` must be among `SPORTS`. `/health` shows the setting as `sports: { read, lists }`,
and the startup log has a line for it:

```
[sports] football only (SPORTS=6046): the site's list /pc/AD009/6046 - the other sports' list is never asked for; matches of other sports are dropped from the live list, and no answer has one
```

### Upcoming matches: GET /api/matches

Every football match meribets lists that has not started yet (`SPORTS`, above), from its own pre-match
lists - football's (`/pc/AD009/6046`), and with `SPORTS=all` every other sport's (`/pc/AD009/0`) too, merged
as the site's pages merge them - with
the names the site shows: sports (`/pc/AD017/1`), countries (`/pc/AD018/1`, else the country list
`/pc/AD023`), leagues (`/pc/AD019/1`, else the list's own league name) and teams (`/pc/AD020/1`, else
the list's own team names). However often it is read, the proxy asks the site for each list at most
once a minute and for the names once an hour (the site itself reloads them hourly and daily): the
lists are cached 60 s and served up to 10 minutes old while the site is unavailable, the names up to
24 hours (longer during a 403/429 pause, `PAUSE_STALE_MAX_MIN`). The filters pick from them. Should
the site answer football's list with no list (as it might while it offers no football), the other
sports still come when `SPORTS` reads them; should a name list fail, the matches come with the names the
lists themselves carry.

```bash
curl -s "127.0.0.1:8080/api/matches"                         # every upcoming match (of the sports read)
curl -s "127.0.0.1:8080/api/matches?sport=6046&limit=50"     # the next 50 football matches
curl -s "127.0.0.1:8080/api/matches?from=2026-12-13T00:00:00Z&to=2026-12-14T00:00:00Z"   # kicking off on 13 Dec (UTC)
```

```json
{ "updatedAt": "2026-12-12T18:30:08.000Z", "total": 1, "offset": 0, "more": false,
  "sports": [ { "id": 6046, "name": "Football", "matches": 1 } ],
  "matches": [ { "id": 31447631, "sportId": 6046, "sport": "Football", "leagueId": 564, "league": "EFL Cup",
                 "countryId": 97257, "country": "England", "homeId": 3101, "home": "Manchester City",
                 "awayId": 3102, "away": "Bradford City", "kickoff": "2026-12-12T19:00:00.000Z" } ] }
```

- By kickoff, then id. Every match comes unless `limit=` (1-10000) asks for fewer; `offset=` pages on
  while `more` is true. (Before, the default was 500 and the most 5000.) `sport=`, `league=`, `country=`
  take ids (football 6046): `sports` in the answer lists every sport in the time range with its id and
  number of matches, and `GET /api/leagues` (below) every league and country. `from=` / `to=` are
  kickoff times, ISO 8601 or epoch milliseconds.
- `updatedAt`: when the lists came from the site (the older one's time). `X-Cache` says whether this
  answer asked the site (`MISS`) or reused its answers (`HIT`; `STALE` with `X-Stale-Reason` while the
  site is unavailable); `&fresh=1` asks again. The lists as the site sent them:
  `/api/fetch?endpoint=/pc/AD009/6046` and `/api/fetch?endpoint=/pc/AD009/0` (same cache); the name
  lists likewise (`/pc/AD019/1`, ...).
- `country` is `null` where the site names no country for the id; `homeId`/`awayId` are the site's team
  ids. Outrights ("World Cup 2027") are left out, and so are matches the lists already show as started.
- `&odds=1` adds each match's main odds, as `GET /api/odds` gives them (below): `markets` on every
  match (`[]` when the site has no prices for it) and `oddsUpdatedAt`; `limit=` is then 1-50, default 20.
- `MATCHES_ENABLED=off` turns it off (`404`), and `/api/leagues` with it; on by default only for meribets.

### Leagues: GET /api/leagues

The leagues that have upcoming matches, from the same cached lists and names as `/api/matches`, by
sport, then country, then league name - each with how many matches it has and when the next kicks off.

```bash
curl -s "127.0.0.1:8080/api/leagues"                     # leagues with upcoming matches
curl -s "127.0.0.1:8080/api/leagues?sport=6046&country=97257"   # England's football leagues
curl -s "127.0.0.1:8080/api/leagues?all=1"               # and every other league the site knows
```

```json
{ "updatedAt": "2026-12-12T18:30:08.000Z", "total": 1,
  "leagues": [ { "id": 564, "name": "EFL Cup", "sportId": 6046, "sport": "Football", "countryId": 97257,
                 "country": "England", "matches": 4, "nextKickoff": "2026-12-12T19:00:00.000Z" } ] }
```

- `sport=` and `country=` take ids. `all=1` adds every league of the site's catalogue (`/pc/AD024`,
  each league once) that has no upcoming match, after the others, with `matches: 0` - the site does
  not say which sport or country those belong to (`null`), so with `sport=` or `country=` they are
  left out, and unless `SPORTS=all` (above) too.
- `updatedAt` and `X-Cache` as for `/api/matches`; `&fresh=1` asks for the match lists again.

### Odds: GET /api/odds

The prices meribets shows, asked for the way its own pages ask: by POST from the session page, with its
cookies, the form encrypted under the key the site hands out (`/dc/font/circlesvg`, read again every
hour and whenever it stops working). Worked out from a capture of the site's calls on 12 Dec 2026
(`node scripts/capture-odds.js`).

```bash
curl -s "127.0.0.1:8080/api/matches?sport=6046&odds=1"      # the next 20 football matches with their main odds
curl -s "127.0.0.1:8080/api/odds?ids=31719963,31719763"     # the main odds of these matches (at most 50)
curl -s "127.0.0.1:8080/api/odds/31719963"                  # every market of one match
```

`/api/odds?ids=` answers `{ updatedAt, matches, missing }`: each match as in `/api/matches` (`id`,
`sportId`, `leagueId`, `league`, `countryId`, `home`, `away`, `kickoff`) with its `markets`; `missing`
lists the ids the site has no prices for (not upcoming, or none yet) and those that are no upcoming match
of the sports read (`SPORTS`, above), which the site is not asked for. A market, with the prices the site
gave for a match on 12 Dec 2026:

```json
{ "id": 9715500, "name": "Total Goals",
  "lines": [ { "line": 2.5, "main": true, "selections": [
      { "id": "17611148820", "typeId": "9715448", "name": "Over (2.5)", "price": 1.8, "open": true },
      { "id": "17611148821", "typeId": "9715449", "name": "Under (2.5)", "price": 1.9, "open": true } ] } ] }
```

- **Markets:** the ones the site's match lists show - for football on 12 Dec 2026 ten of them: W1/Draw/W2,
  1X/12/X2, team 1/team 2, Yes/No and six over/under or handicap markets - by market `id`, with `name`
  from the site's market names (`/pc/AD021/1`; `null` for one it has no name for). A market of one set or
  quarter has `sequence`.
- **Lines:** by `line`; `main` marks the line the site shows (its two outside prices closest), and only
  that one is served unless `&lines=all`. A market without lines (match result) has one, `line: null`.
- **Selections:** in the site's order. `name` has the teams and the line filled in (`Over (2.5)`, or the
  home team's name and `(-0.75)`), `price` is decimal, `open: false` when the site suspended it. `id` is
  the site's id of the selection, `typeId` what kind it is (the same for every match's "W1"); both are
  strings.
- `/api/odds/<id>` answers `{ updatedAt, live, match, markets }` with every market and every line
  (`&lines=main` for the main ones). An upcoming match is asked for by `POST /pc/AD029`, a live one by
  `GET /lc/AD029/<id>`; which one it is comes from the site's lists (`&live=1` / `&live=0` says it
  instead). `404` when it lists the match as neither, or - reading only some sports - as neither of
  theirs, whatever `live=` says.
- Prices are kept 30 s (a live match's 5 s): repeating a call within that answers `X-Cache: HIT` without
  asking the site; `&fresh=1` asks again. While the site is unavailable, prices up to 5 minutes old (a live
  match's 30 s) are served (`X-Cache: STALE` with `X-Stale-Reason`). `/api/matches?odds=1` says how its
  odds were had in `X-Odds-Cache`.
- What it costs the site: one POST per 10 matches - as many as its own pages put in one - plus the key and
  the market names once an hour, all paced like every other call (`REQUEST_MIN_INTERVAL_MS`). 50 matches
  asked for at once take about 10 s the first time.
- Live matches' main odds (`/lc/AD028`) are not served yet: the site asks for them one market at a time
  (`outcomeID`), so the proxy would first need each sport's live main markets (`/lc/AD003`). Every market
  of a live match is there meanwhile: `/api/odds/<id>`.
- `ODDS_ENABLED=off` turns it off (`404`, and `odds=1` on `/api/matches` too); on by default only for meribets.

### The best leagues: GET /api/top

The upcoming matches of the site's best leagues, up to `TOP_MATCHES` (1600), with their main odds kept fresh
in the background - of the sports mr-r reads, so football's by default (`SPORTS`, above). It is served from memory: however often it is read, and by however many readers, reading
makes no call to the site. Which leagues are best is read from the site itself. The proxy ranks them again
every `TOP_REFRESH_MINUTES` (2), from the same cached lists and names as `/api/matches`.

How many there are is the site's to say: its football list (`/pc/AD009/6046`, the only list of upcoming
matches its pages use) held about 560 matches within 14 days on 12 Dec 2026, and some more further out. The
feed takes every one of them that kicks off within `TOP_DAYS` (30) and is no simulated or special-markets
league (below); 1600 is room to spare, priced in time (see Odds). UEFA's club competitions are taken like
any league ("UEFA Champions League", league 566): the site listed the Champions League's round of 20 Jan
2027 on 12 Dec, 38 days ahead, so it comes into the feed 30 days before it is played.

```bash
curl -s --compressed "127.0.0.1:8080/api/top"                        # the whole feed, best league first, with main odds
curl -s --compressed "127.0.0.1:8080/api/top?since=1797112019273"    # only what changed since the answer whose "next" that was
curl -s "127.0.0.1:8080/api/top?sport=6046&order=kickoff&odds=0"     # its football matches by kickoff, without odds
curl -s "127.0.0.1:8080/api/top/leagues"                             # the leagues in it, with how each was ranked
```

```json
{ "updatedAt": "2026-12-12T18:30:08.000Z", "stale": false, "next": 1797112019273, "reset": false,
  "total": 1600, "offset": 0, "more": false, "removed": [],
  "matches": [ { "id": 31447631, "sportId": 6046, "sport": "Football", "leagueId": 564, "league": "EFL Cup",
                 "countryId": 97257, "country": "England", "homeId": 3101, "home": "Manchester City",
                 "awayId": 3102, "away": "Bradford City", "kickoff": "2026-12-12T19:00:00.000Z",
                 "oddsAt": "2026-12-12T18:28:41.000Z",
                 "markets": [ { "id": 9715500, "name": "Total Goals", "lines": [ { "line": 2.5, "main": true, "selections": [
                     { "id": "17611148820", "typeId": "9715448", "name": "Over (2.5)", "price": 1.8, "open": true },
                     { "id": "17611148821", "typeId": "9715449", "name": "Under (2.5)", "price": 1.9, "open": true } ] } ] } ] } ] }
```

**How the leagues are ranked** (`top.js`). The signals are the site's own, read from its answers and scripts
of 12 Dec 2026:

1. `TOP_LEAGUES` come first, in the order you list them, whatever their sport.
2. Next come the site's popular leagues (`POST /pc/AD032`), in its order. It listed none on 12 Dec 2026.
3. Then every other league, by a score of 0-100:
   - **45 × depth:** the median number of odds the site offers on the league's matches (the lists' `AH`), on a
     log scale; 400 or more counts in full. On 12 Dec 2026: UEFA Champions League 433 a match, Primera
     Nacional 335, Copa del Rey 98, Club Friendlies 12, Welsh Cup 2.
   - **20 × bets:** the bets placed on its matches (`AL`), on a log scale; 100 or more counts in full. Most
     matches had 0 that day; the Champions League had 4 a match.
   - **15 × sport, 10 × country, 10 × league:** the operator's own order, the sequences its pages sort by
     (`/pc/AD016`, `/pc/AD023`, `/pc/AD024`). Sequence 1 counts almost 1, 500 counts 0.5, and none (1000)
     counts 0.
   - **+ 2** for a league already in the feed, so that the leagues at its edge do not come and go with each
     refresh.
4. Last come simulated leagues ("Cyber Tennis AO2 Matches - Clay", "Volta Bundesliga 2x3", "LaLiga SRL", the
   site's virtual sports) and the site's copies of real leagues for special markets ("Premier League - Cards
   and Corners") - when `TOP_EXCLUDE_LEAGUES` lets them in: by default it leaves them out (below).

What is never taken:

- **`TOP_EXCLUDE_LEAGUES`:** these leagues. By default it is `simulated,special`: the simulated leagues and the
  site's copies of real leagues for special markets (4. above) are no real matches - a copy has the same teams
  at the same time as the real match, and its score counts corners or cards. A reader that matches by team
  names and kickoff (Nahubet does) would take it for the real match: two copies of one match, or corner
  prices and a corner count for it. Add league ids after the words: `simulated,special,566`. A list without
  a word lets those leagues in (last, as in 4.), and `off` leaves no league out. What the words leave out
  gets no result at `/api/results` either ("Finished matches" below); league ids leave only prices out.
- **`TOP_EXCLUDE_SPORTS`:** these sports. By default it is `esports`: every e-sport the site lists,
  recognised by its name. On 12 Dec 2026 there were at least 30, among them CS:GO, Dota 2, League of Legends,
  Valorant, FIFA, E-Football and E-Basketball. It also covers e-sport leagues the site files under a real
  sport ("Esoccer Battle" under football) - all it leaves out while mr-r reads football only (`SPORTS`,
  above). Add sport ids after it, as `sportId` in `/api/top/leagues?all=1`
  gives them: `esports,11` leaves boxing out too. A list without `esports` lets e-sports in, and `off` leaves
  no sport out. While `esports` is in it, e-sports get no result at `/api/results` either.
- **`TOP_SPORTS`, when set:** every sport not in it. An e-sport listed there is taken all the same.

A league in `TOP_LEAGUES` is always taken, whatever these say. Leagues are taken whole, best first, while
their matches fit in `TOP_MATCHES`. The earliest matches of the first league that does not fit fill the rest
(`complete: false` in `/api/top/leagues`). Only matches kicking off within `TOP_DAYS` (30) count, and a match
leaves the feed when it kicks off.

**Odds:** each match's main markets, main line only (the ones `/api/odds` gives, above). The proxy asks for
them with the site's own price call (`POST /pc/AD028`, ten matches a call) and asks again as they age. Within
an hour of kickoff they are renewed every 2 minutes, within 6 hours every 5, within a day every 15, within
three days every 30, and after that hourly. `TOP_ODDS_AGE_SCALE` multiplies these times.

- The odds keeper makes at most `TOP_ODDS_CALLS_PER_MIN` (10) calls a minute, each for the ten matches most
  overdue: first those kicking off within the hour, then the ones never priced, then the rest. It makes none
  while no match is overdue.
- It gives way to the calls of the proxy's readers. It waits while the 403/429 gate is closed or the circuit
  is open, and after failed calls it waits longer (doubling, up to 10 minutes).
- With 1600 matches, the first round takes 160 calls: 16 minutes at 10 a minute. Until a match's turn comes,
  its `markets` is `null`. In a simulation with 1600 matches over 14 days (most in the first three), the
  keeper then used about 7 calls a minute, and about 25 of the 1600 were overdue at any moment.

**Reading it:**

- `/api/top` answers `{ updatedAt, stale, next, reset, total, offset, more, removed, matches }`.
  - Each match is as in `/api/matches`, plus `oddsAt` and `markets`. `oddsAt` is when the site last gave its
    prices, changed or not. `markets` is `null` until they are first asked for, and `[]` when the site has
    none. `odds=0` leaves both out.
  - Matches come in league rank order, each league's by kickoff; `order=kickoff` sorts them all by kickoff.
    `sport=`, `league=` and `country=` take ids. `limit=` (1-10000) and `offset=` page through them.
- **Only what changed:** pass the answer's `next` back as `since=`.
  - The answer then holds, in the order they changed, the matches that came in, changed (names, kickoff) or
    had their prices asked again, as they are now. `removed` lists the ids of the matches that left (kicked
    off, or not chosen any more). Apply `removed` first, then `matches`.
  - `next` is a change number, not a time: pass it back as it is. With `limit=`, `more: true` means there is
    more: carry on from that answer's `next`.
  - `reset: true` means start over: the answer then holds the whole feed. That happens after every restart
    of the proxy (each run numbers its changes anew), and to a reader more than 10000 removals behind.
- Answers come from memory, with an `ETag`: a repeated read with `If-None-Match` gets `304` while nothing
  changed. Readers that accept gzip get it (`Accept-Encoding: gzip`, `curl --compressed`). A full read of
  1600 matches with ten markets each is about 5 MB of JSON, a few hundred KB gzipped. Read it whole once,
  then with `since`.
- `updatedAt` is when the feed last changed. `stale: true` until the first ranking after a start, and when
  none has succeeded for 15 minutes (or 5 × `TOP_REFRESH_MINUTES`, if longer). In the second case `/health`
  says `degraded`.
- `/api/top/leagues` answers `{ updatedAt, listsAt, stale, maxMatches, matches, weights, total, leagues }`,
  the leagues in the feed, best first. Each league has these fields:

  | Field | Meaning |
  |---|---|
  | `rank`, `id`, `name`, `sport...`, `country...` | Its place and names |
  | `tier`, `reason` | `pinned`, `popular`, `ranked` or `demoted`, and why |
  | `score`, `parts`, `sequences` | The score, its 0-1 parts, and the site's sequences behind them |
  | `depth`, `bets` | The median odd count of its matches, and the bets placed on them |
  | `matches`, `selected`, `complete`, `nextKickoff` | Its upcoming matches, how many are in the feed, whether all are, the next kickoff |

  `all=1` adds the leagues that did not fit (`selected: 0`) and the ones the settings leave out
  (`rank: null`). `excludedBy` names the setting that left a league out; for an e-sport it is
  `TOP_EXCLUDE_SPORTS=esports`.
- The feed is saved to `TOP_FILE` (`.proxy-state/top.json`) every 5 minutes while it changes, and at a
  graceful stop. After a restart the proxy serves it at once, less the matches that kicked off meanwhile,
  with `stale: true` until its first ranking.
- `GET /health` shows it under `top`:
  - `matches`, `leagues`, and how fresh the prices are: `odds.priced`, `withMarkets`, `overdue`, `oldestSec`.
  - The file, and the settings.
  - `refresher`: its runs, its last error, and the upcoming matches and leagues it saw.
  - `oddsKeeper`: its calls and failures, and `waitingFor` (what it is waiting for now).
- **What it costs the site:** the lists and names it shares with `/api/matches` (at most a call per list a
  minute, the names hourly); `/pc/AD016` and `/pc/AD032` hourly; and the price calls, at most
  `TOP_ODDS_CALLS_PER_MIN` a minute. Price answers are not cached: the feed keeps what it needs of them.
- **Memory:** about 15 MB for 1600 matches with their odds.
- `TOP_ENABLED=off` turns it off (`404`); it is on by default only for meribets. With `ODDS_ENABLED=off` or
  `TOP_ODDS_CALLS_PER_MIN=0` it serves the matches without odds (`odds=1` answers `404`).

### Finished matches: GET /api/results

meribets publishes no results, but a match that ends comes over the session page's socket once or
twice with its final score (`ReceiveEventUpdates`, state 3, period `FT`) - then never again: 21 ended
in five minutes of `/sport/live` on 12 Dec 2026. The proxy keeps each one as it comes for
`RESULTS_KEEP_HOURS` (48, from kickoff) in `RESULTS_FILE` (`.proxy-state/results.json`), so a restart
loses none already seen.

**There is no history.** The site keeps no results to ask for later, and says a match ended once only. So a
match that ends while no session page is listening - a restart (every update of mr-r is one), a crash, a
rebuilt session, a 403/429 pause - would be missed for good. Two things keep that from happening:

- **The live list is tracked.** The proxy reads the site's live list (`/lc/AD009`, every live match) every
  `RESULTS_LIVE_SECONDS` (60, ±15%; one POST a minute, through the cache and the pacing) and remembers each
  live match with the score it showed last - saved with the results, so a restart does not forget them. A live
  match that has left the list in two reads at least 30 s apart, `RESULTS_INFER_MINUTES` (105 - two halves and the
  break, the least a match lasts) or more after its kickoff, may have ended: it becomes a result with that last
  score, marked **`inferred: true`** (`scoreSeenAt` says when the score was last seen, `messages: 0`). Right after
  a restart the proxy finds, the same way, the matches that ended while it was down.
- **But not while the socket can still tell.** Matches leave the live list before they end too: on 13 Dec 2026, 24
  of 26 guesses that the socket later answered had the wrong score - those matches played on. So a match the
  socket covers (it has sent a live update of it - the site sends them for every live match), gone from the list
  while the socket has listened without a gap since the match was last live, is **held**: its end is the socket's
  to announce, and nothing is guessed. What counts as a gap: no update at all for 3 minutes (with matches live the
  site sends them every few seconds), the socket that brings them closing, the network going, the session page
  breaking - and every restart. In a gap, a match that leaves the list waits up to 10 minutes (ten reads of the
  live list) for the socket to come back; once it is back, it has 2 minutes (two reads) to speak of the match - one
  that plays on is spoken of, and held. A match it says nothing of ended in the gap, unheard: that one is guessed.
  A held match the socket says nothing more of for 90 minutes is guessed after all, so none is lost.
- **The socket's own message replaces the guess,** if it comes: the result comes again (newer `seq`) with the
  site's final score and `inferred: false`. And a guess whose match turns out to be live - listed live again, or
  a live update from the socket - is **withdrawn**: it is no longer read, and the match is tracked again (a
  reader that took it gets the real result by the same `id` later). `/health` counts how it went
  (`results.live`: `inferred`; `confirmed`, and of those `wrong` - whose score had changed since it was last
  seen; `withdrawn`; `held`: matches held right now; `listening`: whether the socket is listening without a gap).

A guess can still be wrong: the score may have changed in the last minute before the match left the list, and a
match that is suspended or abandoned leaves the list too. Readers that want the sure results only ask for
`inferred=0`; readers that want every result, early, take both and replace an inferred one when it comes
again. `RESULTS_INFER_MINUTES=off` never infers (the live list is still tracked); `RESULTS_LIVE_SECONDS=0`
reads the live list only with the refresher below (every 5 minutes), which finds the same matches later.

Results are saved to `RESULTS_FILE` 2 s after one is made or changed (and every 30 s while anything else
changed, and at a graceful stop) - to a temporary file, flushed, and renamed over it, with the file before it
kept as `results.json.bak`. A file that cannot be read (a disk that filled up, a crash at the wrong moment) no
longer means starting from nothing: the proxy logs it and reads the copy before it.

Only the sports mr-r reads have results - football by default (`SPORTS`, above).

**No result for what is no real match.** The site lists copies of real leagues for special markets
("Premier League - Cards and Corners": the same teams at the same time as the real match), and its socket
ends them like real matches - with both halves and `FT` - but their score counts corners or cards (`2:2 (1H
0:1, 2H 2:1)` at 78', 12 Dec 2026). A reader that finds a match's result by its teams and kickoff would take
that count for the match's score. Nahubet does find results that way: it compares mr-r's and mr-p's scores
of the matches both list, and settles on one board's score alone when the other has none, so a corner count
could settle bets. So what the top feed leaves out as no real match gets no result either: by default the
copies for special markets and the simulated leagues (`TOP_EXCLUDE_LEAGUES=simulated,special`), and e-sports
(`TOP_EXCLUDE_SPORTS=esports`: e-soccer is filed under football). Their results are kept but never shown,
and none is guessed from the live list. `/health` counts them under `results.leftOut`, by kind.

Who played comes from the site's match lists. So that every match has its names when it ends, not
only those of the pages the session page shows, the proxy reads its pre-match lists
and the name lists every `RESULTS_REFRESH_MINUTES` (5, with ±20% jitter; never two reads at once; the
first once a session page is up), through the same cache as `/api/matches` - so it adds at most one
call per list and minute, and none while the 403/429 gate is closed (the live list is the poller's, above).
`RESULTS_REFRESH_MINUTES=0` turns it off: results then get the names of the lists the session pages,
`/api/matches` and the live poller load.

```bash
curl -s "127.0.0.1:8080/api/results"                     # every result kept, oldest first
curl -s "127.0.0.1:8080/api/results?since=57&sport=6046"  # football results that came or changed after #57
```

```json
{ "next": 61, "reset": false, "more": false, "lastUpdateAt": "2026-12-12T17:02:11.000Z",
  "results": [ { "id": 31878897, "sportId": 6046, "sport": "Football", "leagueId": 1913, "league": "Serie C",
                 "countryId": 97117, "country": "Italy", "homeId": 3875, "home": "Foggia", "awayId": 300773,
                 "away": "Team Altamura", "kickoff": "2026-12-12T16:00:00.000Z",
                 "score": "3:3", "detail": "3:3 (1H 2:2, 2H 1:1, PEN 0:0)", "periods": { "1H": "2:2", "2H": "1:1", "PEN": "0:0" },
                 "period": "FT", "finishedAt": "2026-12-12T17:55:40.000Z", "corrections": 0, "messages": 2,
                 "seq": 61, "updatedAt": "2026-12-12T17:55:40.000Z", "inferred": false, "scoreSeenAt": null } ] }
```

- Poll with the answer's `next` as `since=`. A result comes again (same `id`, newer `seq`) when it
  gets the names it was missing (`home: null` until the page loads a list with the match) and when the
  site sends another final score: `corrections` counts those. `reset: true`: the proxy's results file
  was lost, and all it keeps follow - start over from them.
- `score` and `detail` are the site's own words. Its period labels vary by sport (`1H`/`2H`, `1S`..`5S`,
  `1Q`..); in football `PEN` appeared as `PEN 0:0` on matches without a shootout and once as `PEN 2:0`
  where the halves add up to the score - whether `score` ever includes extra time or a shootout is not
  known yet: check a few against another source before settling on it alone.
- `country`, `league`, `home` and `away` are the names the site shows, as in `/api/matches`, from the
  name lists the refresher last read (the match lists' own names where those have none). Results saved
  by earlier versions load as they are, with `homeId`/`awayId` `null`.
- `sport=` filters by sport id (football 6046); `inferred=0` leaves out the results made from the live
  list; `limit=` 1-5000 (default 500). Reading makes no upstream call. `GET /health` shows the counts
  under `results` (`lastUpdateAt`: the last live update the socket brought - old means the page sees no
  matches; `knownEvents`: matches whose names are known; `live`: the matches tracked, the results made
  from the live list and how they went (above), and `unannounced`: score changes the live list showed since the
  socket last announced anything; `poller`: its runs, last success and last error - after a failure it waits longer, up to 2 minutes,
  and goes on by itself, at once when the site can be reached again after an outage; `refresher`: its runs, the
  lists it last read and its last error).
- **A socket that goes deaf is replaced.** The socket can stay open and keep receiving the site's pings while its
  subscription is gone (the site may drop it when the socket reconnects): nothing then looks wrong but no match
  is announced. The live list shows it - when it shows 3 score changes that the socket announced none of, with
  nothing from the socket for two of its reads, the proxy logs `[results] the live list showed ... score changes
  that the session page's socket did not announce` and rebuilds the session page, which subscribes again (at
  most every 15 minutes, and less often - up to hourly - while rebuilding does not help: a page that never gets
  live updates, such as one without `/sport/live` in `TARGET_THEN_PATHS`, is not reloaded over and over).

### Data over a WebSocket: GET /api/ws/messages

Some sites push their data over a WebSocket instead of answering API calls. The session page (the one
on `TARGET_ORIGIN` + `TARGET_HOME_PATH`) keeps its sockets open like any visitor's browser, and the
proxy records what they receive - through Chrome's DevTools, so nothing is injected into the page and
nothing is sent on the sockets. Messages come through as the site sent them: JSON as `data`, other text
as `text`, binary that isn't compressed text as `base64`; gzip/zlib payloads are decompressed first
(also after a short flag byte, as pissbett1 sends them).

```bash
curl -s "127.0.0.1:8080/api/ws/messages"                            # everything kept so far, oldest first
curl -s "127.0.0.1:8080/api/ws/messages?since=57&session=3"         # only what came after #57 of session 3
```

```json
{ "route": "direct", "sessionId": 3, "reset": false, "oldest": 1, "next": 61, "gap": false, "more": false,
  "messages": [ { "seq": 58, "at": "2026-12-10T18:02:11.000Z", "socket": "wss://sp.pissbett1.com/uws-player", "data": { ... } },
                { "seq": 59, "at": "...", "socket": "...", "event": "closed" } ] }
```

- Poll with the answer's `next` as `since=` and its `sessionId` as `session=`. The first messages after a
  socket's `opened` entry are usually the full data; later ones are changes to merge into it - merging
  is up to the caller, as with `/api/fetch`.
- `reset: true`: the session page was rebuilt (every `SESSION_MAX_AGE_MIN`, after a challenge or a
  crash, on `POST /session/refresh`), so its sockets started over: drop what you built and start again
  from these messages.
- `gap: true`: messages after your `since` were dropped to stay within `WS_BUFFER_MB` (20 MB per session
  page by default) - what you rebuild is incomplete until the next session. Raise `WS_BUFFER_MB` or poll
  more often.
- `more: true`: there is more right now (`limit=`, default 1000, at most 10000 entries or about 8 MB per
  answer); ask again with `next`.
- `socket=<part of the address>` keeps only one socket's entries. Socket addresses never include their
  query string, which may carry tokens.
- A `closed` entry followed by `opened` on the same session: the site's page reconnected its socket by
  itself and usually receives its full data again - treat what follows as fresh.
- When a socket closes and the page has none open `WS_REOPEN_SEC` (20 s; 0 turns this off) later - it did
  not reconnect, or gave up - the session page is rebuilt then (`[session] ... WebSocket closed, and it opened
  none in 20s - rebuilding it`), so messages the site sends meanwhile are missed for seconds rather than
  minutes. Pages that reconnect by themselves (SignalR's automatic reconnect tries at once and after 2, 10 and
  30 s) are left alone; a site whose page closes its sockets by design is rebuilt at most every 2 minutes this
  way. A closed socket may be the first sign of a network outage: that is checked at once, and nothing is
  rebuilt while the site cannot be reached (see "Network outages").
- If the sockets that brought data go quiet for `WS_STALE_SEC` (120 s; 0 turns this off) - dropped
  without reconnecting, or the page stuck - the watchdog rebuilds the session, so readers get
  `reset: true` and fresh data instead of old data forever. Until then `GET /health` answers
  `"status": "degraded"` with `session.websocket.stale: true`; `session.websocket.lastActivityAt` shows
  when the last message came.
- Besides the sports feed's own snapshots (below), only what the session page subscribes to is recorded:
  to capture another page's data, point `TARGET_HOME_PATH` at that page, or list it in `TARGET_THEN_PATHS`
  (comma-separated): after the home page the session moves on to each one inside the site, as a visitor
  does (the page's own link - waited for up to 30 s - else the app's router, with a warning in the log), waits
  `TARGET_THEN_WAIT_SEC` (8) on each and stays
  on the last; every page's subscription is recorded. Some pages subscribe only when reached this way
  (pissbett1's `/en/sport/pre-match/upcoming`, by its link on `/en/sport/pre-match`). pissbett1 (11 Dec
  2026): `PAGE_VIEWPORT=1366x768` (at Chrome's 800x600 the site's phone layout redirects these pages)
  and `TARGET_THEN_PATHS=/en/sport/pre-match/today/50,/en/sport/pre-match,/en/sport/pre-match/upcoming`
  recorded today's football (86 matches, 50 leagues) and the soonest 100 matches (57 leagues) besides
  the home page's top events (48 matches, 5 leagues) - the sports feed now brings all of them and the
  rest, so leave `TARGET_THEN_PATHS` out with it. Reading this endpoint makes no upstream call (except a
  session warmup when there is none), so pacing, backoff and the cache don't apply to it. `GET /health`
  shows the open sockets and message counts under `session.websocket`.

### Every match: the sports feed (FEED_*)

**pissbett1 only - off by default.** It asks the site's socket in pissbett1's protocol; with the
settings under "Previous target: pissbett1.com's endpoints" (below), `FEED_SPORTS=50` turns it on.

pissbett1's pages each ask its socket for one list - the home page its top events, the today page today's
matches, the upcoming page the soonest 100 - and a list's prices are a snapshot taken when it is asked for:
the site pushes no price changes afterwards. Recording the pages alone gives part of the site, renewed only
by loading a page again. The sports feed asks the same socket for everything, the way the site's own today
page asks for one day: `subscribeToSports` for football from now to 30 days ahead. Measured on 11 Dec 2026:
one answer with every football match the site lists - **1,136 matches in 188 leagues**, the site's own count -
4.2 MB (0.3 MB on the wire) in under a second, where the pages gave 155 matches in 60 leagues.

- Every `FEED_REFRESH_SEC` (120) the session page opens a socket of its own to the address its own socket
  uses - the page's origin, cookies and Chrome, as a second tab would - waits for the menu the site sends
  every new socket, sends the request, and closes the socket once the answer is in. A new socket each time:
  asked twice, a socket only sends what it has not sent yet (nothing), and the menu that comes with it keeps
  every league and country name next to each snapshot.
- Both are recorded like the page's own messages: `GET /api/ws/messages` serves the menu and the answer -
  `{ action: "subscribeToSports", requestId, events, teams, serverReceivedAt, serverSentAt }`, the shape of
  the today page's answer. A reader that keeps each list's latest snapshot (Nahubet's) gets every match with
  no change: each snapshot replaces the last, and its `serverSentAt` says when its prices held.
- A new session page takes its first snapshot before it goes live, so readers told `reset: true` find every
  match in the new session's first messages.
- The feed asks at the address of the page's socket that sent the site's menu (`{ menu, sports, countries,
  leagues }`). A page whose socket sends no menu - the site's protocol changed - gets `feed.lastError` saying
  so, and `degraded` once that lasts `FEED_STALE_MIN`, rather than a silently smaller board; discovery's
  socket list shows what pissbett1's pages send now, the place to start. For any other target leave the
  feed off (the default).
- Nothing is asked while the 403/429 gate is closed, and a socket the site refuses (HTTP 403/429 on its
  handshake) closes the gate like a refused API call.
- A refresh with no answer within `FEED_TIMEOUT_SEC` (30), or with no matches, is tried again after 15 s,
  doubling up to `FEED_REFRESH_SEC`. With no snapshot for `FEED_STALE_MIN` (10; at least two refresh
  periods), `GET /health` answers `degraded` with `feed.state: "stale"`; the pages' own lists keep coming.

| Setting | Default | What it is |
|---|---|---|
| `FEED_SPORTS` | `off` | Sport ids, comma-separated (the menu's `sports`: football is 50); `off` turns the feed off |
| `FEED_DAYS` | `30` | How far ahead, in days (1-90) |
| `FEED_REFRESH_SEC` | `120` | A new snapshot this often (5-3600) |
| `FEED_MARKETS` | `1x2,OU,BTS,AH,DC` | Market codes asked for: the site's own football list (other sports use other codes) |
| `FEED_TIMEOUT_SEC` | `30` | How long one answer may take |
| `FEED_STALE_MIN` | `10` | No snapshot for this long: `degraded` (0: never) |
| `FEED_SOCKET_URL` | | Ask on this `wss://` address instead of the one the session page's own socket uses |

`GET /health` shows it under `feed`: `state` (`ok`, `starting`, `retrying`, `stale`, `waiting` for the first
live session, `off`), `pageSpeaksIt` (the session page's socket sent the menu), `last` (`matches`, `leagues`,
`countries`, `teams`, `firstKickoff`, `lastKickoff`,
`serverSentAt`, `mb`, `ms`), `lastOkSecAgo`, `nextInSec`, `failuresInARow`, `lastError`, `snapshots` and
`failed`; `/metrics` too. The log has one line per snapshot, e.g.
`[feed] #1 refresh: 1149 matches in 189 leagues (3.99 MB) in 1327ms` (live, 11 Dec 2026). Nahubet's reader
(`adapters/pissbett.ts`, unchanged) folded that run's messages into 1,149 matches in 189 leagues, every one
named and priced.

What it costs the site: one page load per session (`SESSION_MAX_AGE_MIN`, 60) and one short socket every
two minutes, where fresh prices used to take a page load every 10 minutes (`SESSION_MAX_AGE_MIN=10`). With
the feed on, a server set up that way should drop `SESSION_MAX_AGE_MIN=10` and `TARGET_THEN_PATHS`
(`PAGE_VIEWPORT` can stay), then restart. `WS_BUFFER_MB` (20) holds about four snapshots: a reader more than
about eight minutes behind gets `gap: true` and catches up with the next whole snapshot.

### Previous target: pissbett1.com's endpoints

Kept for switching back. Checked on 2026-12-10 against the live site, through the proxy. The site is
a single-page app, not Next.js, and pissbett1.com itself has no `/api/` routes: its data comes from
subdomains - matches and odds from `sp.pissbett1.com` over a WebSocket, match results from
`api.pissbett1.com`. Its page never goes network-idle (it keeps connections open), so sessions wait
for the document and then at most 10 s.

Settings: `TARGET_ORIGIN=https://pissbett1.com`, `TARGET_HOME_PATH=/en/home`,
`TARGET_API_BASE=https://api.pissbett1.com`, `FEED_SPORTS=50` (the sports feed above) and
`CACHE_SPORTS_PREFIX=/api/sportsbook/finished-events` (below).

| Data | How to get it |
|---|---|
| Every upcoming football match with odds, every league | `GET /api/ws/messages` - the sports feed's `subscribeToSports` answer, renewed every 2 minutes ("Every match: the sports feed" above) |
| Upcoming matches with odds (the home page's top events) | `GET /api/ws/messages` - the home page's socket `wss://sp.pissbett1.com/uws-player` |
| Sports, countries and leagues (ids and names) | `GET /api/ws/messages` - the first message of every socket |
| Match results: finished matches with scores | `GET /api/fetch?endpoint=/api/sportsbook/finished-events?sportId=50&from=...&to=...&limit=50&offset=0` |

**Matches and odds** - the socket's messages, in order:

- `{ menu, sports, countries, leagues, wsUuid }`: the menu - `sports`, `countries` and `leagues`, each
  with `id` and `name` (29, 101 and 521 of them on 10 Dec).
- `{ action: "subscribeToTopEvents", events, teams, total, hasMore, ... }`: the home page's top events
  (48 of 77 football matches on 10 Dec). Each event has `id`, `startDate` (Unix seconds), `isLive`,
  `sport.id`, `country.id`, `league.id`, `team1.id`, `team2.id` and `markets`. Names are not in the
  event: look `team1.id` / `team2.id` up in `teams` of the same message, `league.id` / `country.id` in
  the menu message. In `markets`, the match result is `code: "1x2"` with
  `prices: [{ code: "1", rate: 7.36 }, { code: "2", rate: 1.47 }, { code: "X", rate: 4.84 }]`.
- `{ action: "update", ... }`: changes to merge (menu counts, teams, leagues, events), and
  `{ action: "ping" }` heartbeats every few seconds.

The home page itself subscribes to its top events only; the sports feed asks the socket for every match.
Its request and answer, and what the pages ask (checked 11 Dec 2026):

- the page asks with `{ action, payload, requestId }` and the answer echoes `requestId`: the home page
  `subscribeToTopEvents` (`payload.sports: [{ id: 50, codes, limit: 48 }]`; `sports: []` unsubscribes), the
  upcoming page `subscribeToUpcomingEvents` (`{ sportId: 50, limit: 100, codes }`: `total` 1,200, `hasMore`),
  the today page `subscribeToSports` (`{ sports: [{ id: 50, type: 1, codes }], from, to }`, Unix seconds) and
  `getPrematchMenuByDate` (`{ start, unix }`: counts per sport, country and league - the site's own count);
- `subscribeToSports` answers every match between `from` and `to`, without paging; the feed sends it with
  `from` now and `to` 30 days ahead, as `requestId` `filter-sports-[50]-<from>-<to>-undefined--<ms>` (the
  today page's form);
- a socket answers a list once: the same request again on it answers `events: []`.

`sp.pissbett1.com`'s own JSON endpoints (`/api/player/menu-structure`,
`/api/player/markets-template?sportId=`) are out of reach with this `TARGET_API_BASE` (`/api/fetch` serves one
API host); the socket brings the menu anyway.

**Match results** - `/api/sportsbook/finished-events` on `api.pissbett1.com`, what the site's
results page (`/en/sport/results?tab=finished`) loads:

- `sportId` (required): `50` is Football; other ids in the menu's `sports`.
- `from`, `to`: Unix seconds - the site's date picker sends day boundaries in local time. Without them
  it answers the whole archive, newest first.
- `countryId`, `leagueId`: optional filters.
- `limit` (the site uses 50) and `offset` page through `count`, the total in the answer.

The answer is `{ events: [...], count }`. Each event has `team1` / `team2` (`{ id, name }`), `league`,
`country` and `sport` (`{ id, name }`), `unix` (kickoff) and `data.score`: `FT` and `HT` as
`[home, away]`, `M1` / `M2` the minutes each team scored; `data.ongoing` and `data.finalize` say
whether it is over. Related: `/api/sportsbook/finished-events/countries?sportId=50` (countries with
results) and `/api/sportsbook/leagues?sportId=50&limit=100&offset=0`. Football results of 9 December
(Addis Ababa time, UTC+3) - URL-encode the whole `?endpoint=` value:

```bash
curl -s "127.0.0.1:8080/api/fetch?endpoint=%2Fapi%2Fsportsbook%2Ffinished-events%3FsportId%3D50%26from%3D1796763600%26to%3D1796849999%26limit%3D50%26offset%3D0"
```

A cache rule spares the site repeated calls - a finished match's result doesn't change, and today's
list only grows as matches end:

```ini
CACHE_SPORTS_PREFIX=/api/sportsbook/finished-events
CACHE_SPORTS_TTL_MS=60000
CACHE_SPORTS_STALE_MS=3600000
```

### Previous target: narobet.bet's endpoints

Kept for switching back (`TARGET_ORIGIN=https://narobet.bet`, `TARGET_HOME_PATH=/home`,
`CACHE_SPORTS_PREFIX=/api/sports/fixtures`, `FEED_SPORTS=off` - the sports feed speaks pissbett1's protocol). Found with discovery on 2026-12-10. Scheduled matches and match results come from the same endpoint,
picked by `status`; both answer `{ fixtures: [...], pagination: { page, limit, total, totalPages } }`,
and every fixture has `homeTeam`, `awayTeam`, `league`, `status`, `kickoffAt`, `homeScore`,
`awayScore`, `minute` and `odds` (scores are `null` until kickoff).

| Data | `?endpoint=` value |
|---|---|
| Scheduled matches | `/api/sports/fixtures?status=SCHEDULED&limit=500&date=2026-12-10&sportSlug=football` |
| Match results | `/api/sports/fixtures?status=FINISHED&limit=500&date=2026-12-09&sportSlug=football` |
| Matches in play | `/api/sports/live` (no cache rule: every call goes upstream) |

`CACHE_SPORTS_PREFIX=/api/sports/fixtures` covers both lists, every day and sport. `date` is a
calendar day in local time, not UTC: at 23:13 UTC on 9 December the site asked for 2026-12-10.
URL-encode the whole `?endpoint=` value (`encodeURIComponent`) - unencoded, everything after its first
`&` is read as a parameter of the proxy's own and never reaches narobet.bet:

```bash
curl -s "127.0.0.1:8080/api/fetch?endpoint=%2Fapi%2Fsports%2Ffixtures%3Fstatus%3DFINISHED%26limit%3D500%26date%3D2026-12-09%26sportSlug%3Dfootball"
```

---

# Operational playbook

The examples use `curl`. In Windows PowerShell type `curl.exe` (plain `curl` is a different command
there). If `PROXY_TOKEN` is set, add `-H "X-Proxy-Token: <token>"` to every call.

## Endpoints

| Endpoint | What it tells you / does |
|---|---|
| `GET /api/fetch?endpoint=/path` | The target's JSON API: `TARGET_API_BASE` + `/path` (cached by rule, `&fresh=1` skips the cache) |
| `GET /api/ws/messages?since=<next>&session=<sessionId>` | What the session page's WebSockets received ("Data over a WebSocket" above) |
| `GET /api/matches?sport=<id>&from=<time>&to=<time>&odds=1` | Every upcoming match by kickoff, with sport, country, league and team names, and with `odds=1` their main odds ("Upcoming matches" above) |
| `GET /api/leagues?sport=<id>&country=<id>&all=1` | The leagues with upcoming matches and their counts; `all=1` every league the site knows, with `SPORTS=all` ("Leagues" above) |
| `GET /api/odds?ids=<id>,<id>` / `GET /api/odds/<id>` | The main odds of up to 50 matches / every market of one ("Odds" above) |
| `GET /api/top?since=<next>&sport=<id>&odds=0` | The upcoming matches of the best leagues, up to `TOP_MATCHES` (1600), with their main odds, from memory; `since=` for only what changed ("The best leagues" above) |
| `GET /api/top/leagues?all=1` | How the top feed ranked the leagues: tier, score and its parts, matches in the feed |
| `GET /api/results?since=<next>&sport=<id>` | Finished matches with their final scores, as the session pages saw them end ("Finished matches" above) |
| `GET /api/observed` | The XHR/fetch calls the site made while loading, with the `?endpoint=` value of each |
| `GET /health` | Overall `status`: `ready`, `degraded` (lasting trouble only: the 10-minute pause after refusals in a row, the circuit opening a second time, proxies all benched, the WebSocket feed silent for `WS_STALE_SEC`, no sports-feed snapshot for `FEED_STALE_MIN` - see `feed` - no top-feed ranking for 15 minutes - see `top` - or the site out of reach - see `network` and "Network outages"), `warming`, `down`. A single 403/429 (gate closed 1-3 min, cached data served meanwhile) stays `ready` - see `upstream.backoff` |
| `GET /metrics` | Per-endpoint counters, upstream latency, 403/429 rate, pacing, backoff, circuit breaker |
| `GET /session/status` | Cloudflare clearance present / expiry, last verified, session age, backoff state |
| `GET /health/proxies` | Every proxy: status, failures, bench time left, its session |
| `POST /health/proxies/<host:port>/unbench` | Put a benched proxy back into rotation (`all` for every one) |
| `POST /health/proxies/reload` | Re-read `proxies.txt` without a restart |
| `POST /session/refresh` | Rebuild the session now (see below) |

`POST` endpoints change state, so they need the header `X-Proxy-Admin: 1`. Without it they answer
`403` - which also stops a web page open on the server from triggering them.

## Proxy modes

Set `PROXY_MODE` in `proxy.env` and restart:

- `direct` (default): calls leave from this server; `proxies.txt` is not read.
- `pool`: the first healthy proxy in `proxies.txt` carries everything; the next one takes over while it is benched.
- `round-robin`: healthy proxies take turns.
- `random`: a random healthy proxy for each call.

Each proxy gets its own browser session and cookies (a Cloudflare clearance only works from the IP
that earned it). A proxy is **benched** after `PROXY_FAIL_THRESHOLD` (3) failures in a row -
connection or proxy errors, timeouts - for `PROXY_BENCH_MINUTES` (10). After that it gets one more
call; success puts it back, failure benches it again. When every proxy is benched, calls go
**direct** from this server and responses carry `X-Proxy: fallback` (otherwise `X-Proxy` names the
proxy used). `/health` shows `degraded` while that lasts.

403 and 429 answers are **not** proxy failures and never switch proxy: they mean the site is
pushing back, and every route backs off together (below).

## How to add a proxy

1. Add a line to `proxies.txt` (format in `proxies.example.txt`):
   `http://user:password@host:port` - http or https only, special characters in the password URL-encoded.
2. First time: set `PROXY_MODE=pool` (or `round-robin` / `random`) in `proxy.env` and restart the service.
   Later additions don't need a restart:

   ```bash
   curl -s -X POST -H "X-Proxy-Admin: 1" 127.0.0.1:8080/health/proxies/reload
   ```

   The answer lists what was added, removed or changed, and any line it couldn't read.
3. Check `GET /health/proxies`: the new `host:port` should show `"status": "healthy"` and, after its
   first use, a warm `session`. A bad line or wrong password shows up as failures with `lastError`.

To remove a proxy, delete its line and reload. Its session closes; its saved cookies stay in `cookies.json`.

## How to unbench a proxy

When a proxy was benched for a reason you have fixed (provider outage, wrong password):

```bash
curl -s -X POST -H "X-Proxy-Admin: 1" 127.0.0.1:8080/health/proxies/203.0.113.10:8000/unbench
curl -s -X POST -H "X-Proxy-Admin: 1" 127.0.0.1:8080/health/proxies/all/unbench
```

Ids are `host:port`, exactly as `GET /health/proxies` lists them. If the proxy still fails, it is
benched again after `PROXY_FAIL_THRESHOLD` failures - unbenching never hides a real problem for long.

## How to force a session refresh

```bash
curl -s -X POST -H "X-Proxy-Admin: 1" 127.0.0.1:8080/session/refresh                       # the route in use
curl -s -X POST -H "X-Proxy-Admin: 1" "127.0.0.1:8080/session/refresh?route=all"           # every route with a session
curl -s -X POST -H "X-Proxy-Admin: 1" "127.0.0.1:8080/session/refresh?route=203.0.113.10:8000"
curl -s -X POST -H "X-Proxy-Admin: 1" "127.0.0.1:8080/session/refresh?resetBackoff=1"      # also lift a 403/429 pause
```

A refresh loads the target's home page (`TARGET_ORIGIN` + `TARGET_HOME_PATH`) in a new page (that
is traffic to the site) and swaps it in when it is ready; requests keep using the old page until
then. If the new page fails - the site refuses it (403/429), or Chrome had to be replaced - the old
page keeps serving (its WebSocket feed too) and the refresh is tried again later. Sessions also
refresh on their own: every `SESSION_MAX_AGE_MIN`, when the clearance cookie expires, when the
WebSocket feed goes silent, when the page's socket closed and none was open `WS_REOPEN_SEC` later,
when the socket announces none of the score changes the live list shows, when the network comes back
and the page's socket did not, and when the watchdog finds a page stuck - never while the 403/429 gate
is closed or the site cannot be reached. A page load that fails with the site's own error page (HTTP
5xx) or while the site cannot be reached is not held against Chrome: no new browser is launched over it.
Only use `resetBackoff=1` after changing something (e.g. a new proxy or a slower pace) - otherwise
the next calls are likely blocked again and the pause starts over.

## Network outages

Every `NETWORK_CHECK_SEC` (30; 0 turns it off) the proxy checks that the site's API host can be reached:
a TCP connection to it (`api.meribets.com:443`), its name lookup included, closed at once - no request, so
the site sees no call. A closed socket or a failed page load is checked at once as well. Two failed checks
in a row, once one has worked since the start, mean the site cannot be reached - this server's network is
down, or the site is:

- The log says `[network] the site cannot be reached: no connection to ... since ... (ENOTFOUND: its name
  does not resolve)` - or `ECONNREFUSED`, `ETIMEDOUT`, `ENETUNREACH`... - and again every 5 minutes while
  it lasts. `GET /health` answers `"status": "degraded"` with `network.state: "down"` and `downSince`.
- Meanwhile the session page is kept and nothing is rebuilt (a page load would only fail, and before this
  each failure counted towards launching a new Chrome); the live poller, the results refresher, the top
  feed and the odds keeper wait; answers come from the cache where it has them. The site is checked
  every 5 s - and once every 5 minutes a session rebuild tries the site itself, should the checks be wrong
  on this server.
- The moment a check works again: `[network] the site can be reached again after 2 min - catching up`. The
  circuit lets the next call through, waits after failures end, proxies benched during the outage are back,
  the background loops run at once (the live list first: matches that ended during the outage are found
  from it, as inferred results), and a session page whose socket did not come back with the network is
  rebuilt `WS_REOPEN_SEC` later.

A server that reaches the site only through its proxies (direct connections blocked) never has a check
that works, so it is never taken for down - `network.checksBelieved: false` in `/health`; likewise when a
session page loads while the checks fail, they are not believed until one works. `network` in `/health` also
shows the checks made, failed and the last outage (`lastOutage`: from, to, seconds).

## How to read /metrics

```bash
curl -s 127.0.0.1:8080/metrics
```

- `totals` and `endpoints["/api/..."]` - per endpoint (by upstream path, without the query string):
  - `requests`: calls to `/api/fetch` for that path.
  - `cacheHits` / `cacheMisses` / `coalesced` / `staleServed`: how they were answered. A high
    `staleServed` means clients are getting old data - see `backoff` and `circuitBreaker`.
  - `upstreamCalls`, `upstream200`, `upstream4xx` (by code, e.g. `{"403": 2, "404": 1}`),
    `upstream5xx`, `upstreamErrors` (network/proxy), `upstreamTimeouts`.
  - `latencyMs`: upstream call time, not counting pacing waits - `avg` over all calls, `p50`/`p95` over the most recent 500.
  - `breakerTrips`: how often failures on this path opened the circuit.
- `blockRate`: share of 403/429 among upstream answers over the last `BLOCK_WARN_WINDOW_MIN`
  minutes. Above `BLOCK_WARN_PCT` (with at least `BLOCK_WARN_MIN_SAMPLES` answers) the log gets
  `WARN [telemetry] upstream 403/429 rate is ...` - the first sign that access is degrading.
- `backoff`: `open`, `backoff` (waiting 1 min / 3 min after a refusal) or `paused` (10 minutes), with
  `consecutiveBlocks`, `retryInSec` and `lastBlock.detail` - what the refusal said (endpoint, content
  type, Retry-After, page title or message).
- `circuitBreaker`: `closed` is normal; `open` means repeated network errors, timeouts or 5xx.
- `pacing`: `minIntervalMs`, `jitterMs`, how many calls are `waiting`, and the most recent ones.
- `proxies`: mode, available/benched, and whether calls are falling back to direct.

What to do about common patterns:

| You see | Likely cause | Do |
|---|---|---|
| `WARN [telemetry] ... 403/429 rate` | The site is limiting you | Raise `REQUEST_MIN_INTERVAL_MS`, lengthen cache times, check if one proxy's IP is burned (`/health/proxies`) |
| `CRITICAL [backoff] ... pausing ALL upstream calls` | 3 refusals in a row | Wait out the pause; the `upstream answered 403 (...)` lines say what refused you; investigate before `resetBackoff=1` |
| `upstream4xx` has `404` | An endpoint moved | Compare with `GET /api/observed`, or run `node scripts/discover.js` |
| `upstreamErrors` / `upstreamTimeouts` rising | Network or proxy trouble | `GET /health/proxies` - look for `failing` / `benched` |
| `pacing.waiting` stays high | More uncached calls than the pace allows | Longer cache times, fewer distinct endpoints, or a smaller `REQUEST_MIN_INTERVAL_MS` if the site tolerates it |
| `latencyMs.p95` climbing | The site or a proxy is slow | Compare endpoints and proxies |

## How 403 / 429 are handled

Every upstream 403 or 429 closes the gate for **all** upstream calls: 1 minute after the first,
3 minutes after the second in a row, then a 10-minute pause with a `CRITICAL` log from the third on
(`BLOCK_BACKOFF_STEPS_MS`, `BLOCK_PAUSE_MS`). A `Retry-After` in the answer makes a wait longer when
it asks for more (up to 30 min; from another origin only if its CORS exposes the header). A refusal
of a call that was already on its way when the gate closed is the same refusal and never raises the
count. A home page answering 403/429 during a session refresh counts as a refusal too, and the
current session keeps serving.

Calls arriving while the gate is closed wait if that fits in their budget (`TIMEOUT_MS`); otherwise
they get a cached copy (`X-Cache: STALE`, `Age` header, up to `PAUSE_STALE_MAX_MIN` old) or `503`
with `Retry-After` when nothing is cached. `&fresh=1` never gets stale data. Five upstream 200s in a
row reset the count. While the gate is closed nothing else goes to the site either - no session
refreshes, no browser replacement - unless you force one. Each refusal is logged with what the site
answered (`WARN [backoff] upstream answered 403 (/api/...: text/html, "<page title>")`).

Why these steps: mr-z1 (the same software for narobet.bet) was refused in spells of a few minutes
on 10-11 Dec 2026. With the earlier 5 s and 15 s steps, the calls right after a refusal were refused
too and ran the count up to the 10-minute pause, so a spell of minutes became a 10-15 minute outage
for Nahubet; `/health` also said `degraded` during every short backoff, which Nahubet reported as
down. pissbett1 had refused nothing by then; these defaults keep a spell from turning into an outage.

## Testing

```bash
npm run test:unit       # the modules on their own (node --test), a few seconds
node test.js --mock     # everything against a fake meribets.com on 127.0.0.1:9911, no live network calls
                        # (~4 min; also ports 18300-18332 - MOCK_SITE_PORT / MOCK_PORT_BASE move them)
node test.js --mock --only topfeed   # only the mock scenarios whose name contains "topfeed" (or feed, websocket, upcoming, leagues, odds, backoff...)
node test.js --discover # scripts/discover.js against the live target: the candidate endpoints, never fails
node test.js            # against the running proxy and the live site (about 30 extra upstream calls)
node test.js --quick    # live, without the pacing checks
```

Without endpoints on the command line, the live run checks the JSON calls under `TARGET_API_BASE`
that the site made during warmup (`GET /api/observed`), and its cache check needs a cache rule
(`CACHE_SPORTS_PREFIX`) that covers one of them.
