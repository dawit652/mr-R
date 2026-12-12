# Handover: all leagues, all upcoming matches, results

These notes were written on 2026-12-12, when the first Claude Code session ran out of usage. Delete this file in the last commit of the work.

Start from branch `migrate-to-meribets-01ovzn`. Its code is at commit df57867 and is pushed. No code for this task has been written yet.

## The request

The owner asked: "mr-r should read all leagues, all upcoming matches and results."

## What already works (keep it)

- **`GET /api/matches`** lists upcoming matches.
  - The site keeps football in `/pc/AD009/6046` and every other sport in `/pc/AD009/0`. In `matches.js`, `MATCH_LIST_PATHS` and `mergeLists()` merge the two lists the way the site does.
  - The default limit is 500 and the maximum is 5000. With `odds=1` the limit is 1-50, default 20.
- **`GET /api/odds` and `/api/odds/<id>`:** leave them alone.
- **`GET /api/results`** (`results.js`, `ResultsBook`) lists finished matches.
  - Results come from the site's socket (`ReceiveEventUpdates` with `AI` = 3).
  - Names come from any `/pc|lc/AD009` or `/pc/AD017` answer the session page sees. In `proxy.js`, `takeForResults()` listens on `page.on('response')`, so it also sees the proxy's own in-page fetches.
  - Results are kept for `RESULTS_KEEP_HOURS` (48 h) in `.proxy-state/results.json`.
- **Tests that pass at df57867:**
  - `npm run -s test:unit` (112 tests)
  - `node test.js --mock --only upcoming`
  - `node test.js --mock --only odds`
  - The full `node test.js --mock` run (164 checks) passed before df57867. It has not been run since.

## Site facts (decoded from the site's own scripts)

GET requests go through the session page with `cachedApi(resolveApiUrl(path), { deadline })`.

As far as the capture shows, answers use the usual `{ Status: 1, Data }` envelope, and the sizes below are of `Data`. Parse them defensively.

| Path | Data | Fields |
|---|---|---|
| `/pc/AD009/6046`, `/pc/AD009/0` | object keyed by event id | AA id, AB sport id, AC league id, AD country id, AE status, AF home team id, AG away team id, AH odd count, AI start ticks, AJ outright, AK upcoming, AL bet count, AM event time, AN period, AO score, AP set scores, AQ home name, AR away name, AS bet status, AT league name, AU live delay, AV MBC |
| `/lc/AD009` (POST `{}`, `postToSite(LIVE_LIST_PATH, {})`) | live list | same fields |
| `/pc/AD017/1` | `{id: name}` | sport names (already used: `SPORT_NAMES_PATH`) |
| `/pc/AD019/1` | `{id: name}`, about 594 | league display names, e.g. `"545": "La Liga"` |
| `/pc/AD020/1` | `{id: name}`, about 5704 (157 KB) | team display names |
| `/pc/AD018/1` | `{}` (empty today) | country display names |
| `/pc/AD023` | object, about 301 | AA id, AB country name, AC sequence, AD flag class, e.g. `"971": {"AA":971,"AB":"World","AC":1,"AD":"wd"}` |
| `/pc/AD024` | array, about 11364, with duplicates | AA league id, AB league name, AC sequence; no sport or country |

**How the site picks a name.** It calls `translate("L" + leagueId, { Default: event.AT })`.
- Leagues: the AD019 name wins, otherwise the event's own name.
- Teams: the same with AD020, otherwise AQ/AR.
- Countries: AD018, otherwise AD023's AB.
- The site reloads league names hourly and country names daily.

**Results history.** The site keeps no results history. A result exists only if the match ends while mr-r is running. Say so in the README and to the owner.

**Possible later idea (unverified).** `/lc/AD038/<id>` (score detail with penalties, extra time, corners and cards) could fill in more detail later.

## Plan

1. **`matches.js`**
   - `listEvent()`: add `homeId` (AF) and `awayId` (AG).
   - Add a generic `namesOf(body)` that turns `{id: name}` into a `Map`. Generalise `sportNamesOf` into it, and use it for AD017, AD018, AD019 and AD020.
   - Add `countriesOf(ad023, ad018)` and `leagueCatalogue(ad024)`. The catalogue must be deduplicated.
   - Add `leaguesOf(events, names, { all, sportId, countryId })`.
     - It returns `[{ id, name, sportId, sport, countryId, country, matches, nextKickoff }]`, sorted by sport, then country, then league name.
     - With `all`, it also lists every AD024 league that has no upcoming match, with sport and country set to null.
   - `upcomingMatches()`: add `country`, use display names for the league and teams, and return all matches by default.
   - Put the field table above into the header comment.
2. **`proxy.js`**
   - `CACHE_RULES`: add `/pc/AD018/`, `/pc/AD019/`, `/pc/AD020/`, `/pc/AD023` and `/pc/AD024`, fresh for 1 h and stale for 24 h, when the matches or results feature is on.
   - Add `siteNames(deadline)`. It loads those lists plus AD017 with `Promise.allSettled`. A list that fails becomes an empty map and is logged; it never causes an error.
   - Add `GET /api/leagues` with `?sport=`, `?country=` and `?all=1`.
     - Build it from `prematchLists()`, `mergeLists()` and `siteNames()`.
     - Reply with `{ updatedAt, total, leagues }`.
     - Set cache headers with `combined()` and `sendCacheHeaders()`, as `/api/matches` does.
     - Tie it to the matches feature flag in `config/env.js`.
   - `/api/matches`: no limit by default, maximum 10000. With `odds=1` the limit stays 1-50.
   - Add a results refresher that runs while `RESULTS_ENABLED`.
     - Every 5 minutes or so, it reads `prematchLists()` and the live list, so that the results book knows every match's names.
     - Jitter the interval, call `unref()`, never let runs overlap, and make the first run once a session page is up.
     - Check that `takeForResults()` can read the `/lc/AD009` answer. POST answers can be encrypted (`X-Type: Encrypted`). If it can't, pass the decoded list to `results.takeApi()` yourself.
     - Make the interval an environment setting (e.g. `RESULTS_REFRESH_MINUTES`) so that the mock test can shorten it.
3. **`results.js` and `/api/results`**
   - Add `country` and display names at read time from `siteNames()`: the league, and the teams via `homeId`/`awayId`.
   - Files `.proxy-state/results.json` written by older versions must still load.
4. **Tests**
   - Add unit tests for each new pure function, in `test/matches.test.js` and `test/results.test.js`.
   - Add these routes to the mock (`test/support/mock-upstream.js`), using the same envelope as its other answers:
     - `/pc/AD024`: an array with one duplicate and one league that has no match.
     - `/pc/AD019/1`: e.g. `{"564": "EFL Cup"}`.
     - `/pc/AD020/1`: two or three teams.
     - `/pc/AD023`: `97257` is England, `9722` is Austria.
     - `/pc/AD018/1`: `{}`.
   - The mock's existing events:
     - football: 31000000-31000019, leagues 564-566, country 97257;
     - volleyball: sport 154830, league 1421, country 9722.
   - Add `test.js` mock scenarios for:
     - `/api/leagues`: counts, order, filters and `all=1`;
     - `/api/matches`: all 30 matches, with countries;
     - the refresher.

     Scenarios use `ports.instances[N]`. Slots 0-8 are taken; check how many slots exist.
   - Run, in this order:
     1. `npm run -s test:unit`
     2. the new scenarios
     3. `node test.js --mock --only upcoming`
     4. `node test.js --mock --only odds`
     5. the full `node test.js --mock`
5. **`deploy/README.md`**
   - Update the endpoint table and add `/api/leagues`.
   - Describe the new `/api/matches` default.
   - Describe the countries, and drop "no country names (`countryId` only)".
   - Document the refresher setting and the results caveat.
6. **Commit and push.** Delete this file and push to `migrate-to-meribets-01ovzn`. Don't open a pull request unless the owner asks.

## Rules

- The repo is public, so files and commits must contain no personal data: no emails, IP addresses or server names.
- The site blocks some regions with a 302 redirect to `/blocked.html`, and Claude's cloud (US) is blocked.
  - Test with the mock only, and never try to get round the block.
  - The owner tests on their own server, which is not blocked.
- If the `odds-capture` branch still exists, it holds a capture that includes the site's scripts. Read them as data; never run them.

## For the owner once it's done (on the server, port 8080)

    curl -s 127.0.0.1:8080/api/leagues | head -c 800; echo
    curl -s '127.0.0.1:8080/api/leagues?all=1' | head -c 300; echo
    curl -s '127.0.0.1:8080/api/matches?sport=6046' | head -c 800; echo
    curl -s 127.0.0.1:8080/api/results | head -c 800; echo
