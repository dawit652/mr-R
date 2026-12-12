import test from 'node:test';
import assert from 'node:assert/strict';
import {
    BATCH, decryptAnswer, eventMarkets, fillName, formEncode, marketNamesOf, oddsByEvent, parseKeys, requestBody,
} from '../odds.js';

// What meribets sent on 12 Dec 2026 (scripts/capture-odds.js): the SVG of /dc/font/circlesvg, request bodies its pages
// POSTed with the plain forms they encrypt, an answer it sent encrypted, and prices of /pc/AD028.
const SVG = `<svg xmlns='http://www.w3.org/2000/svg' width="500" height="300"><circle id="k" data-dx="SG9jbzE5ODAkRW5jKktleQ==" cx="100" cy="100" r="60" style="stroke:#000000;stroke-width:2"/><circle id="iv" data-dx="SG9jbzE5ODAkRW5jKipJVg==" cx="100" cy="100" r="60" style="stroke:#000000;stroke-width:2"/><circle id="epe" data-dx="1" cx="100" cy="100" r="60" style="stroke:#000000;stroke-width:2"/></svg>`;
const keys = parseKeys(SVG);

test('the key, IV and switch are read from the SVG, whatever the order of its attributes', () => {
    assert.equal(keys.key.toString(), 'Hoco1980$Enc*Key');
    assert.equal(keys.iv.toString(), 'Hoco1980$Enc**IV');
    assert.equal(keys.encrypt, true);
    const reordered = parseKeys(`<svg><circle data-dx='${keys.key.toString('base64')}' id='k'/><circle style="x" data-dx="${keys.iv.toString('base64')}" id="iv"/></svg>`);
    assert.deepEqual([reordered.key, reordered.iv, reordered.encrypt], [keys.key, keys.iv, false], 'no epe circle: encryption off');
    assert.equal(parseKeys(SVG.replace('id="epe" data-dx="1"', 'id="epe" data-dx="0"')).encrypt, false);
    for (const notOne of ['', '<html>blocked</html>', null, SVG.replace('id="iv"', 'id="other"'), SVG.replace('SG9jbzE5ODAkRW5jKktleQ==', 'c2hvcnQ=')]) {
        assert.throws(() => parseKeys(notOne), /held no AES key and IV/);
    }
});

test("forms are encoded as the site's own function does: arrays by index, objects by dots, null as empty", () => {
    assert.equal(formEncode([31719770, 31719763]), '0=31719770&1=31719763');
    assert.equal(formEncode({ eventIds: [1, 2], outcomeID: [9725498] }), 'eventIds%5B0%5D=1&eventIds%5B1%5D=2&outcomeID%5B0%5D=9725498');
    assert.equal(formEncode({ Language_ID: 1, Updated_Date: null, a: { b: 'x y', c: true } }), 'Language_ID=1&Updated_Date=&a.b=x%20y&a.c=true');
    assert.equal(formEncode({ eventIds: [], outcomeID: undefined }), '&outcomeID=', 'an empty list leaves an empty part, as on the site');
    assert.equal(formEncode({}), '');
});

test('request bodies come out as the site encrypted them', () => {
    assert.equal(requestBody({ Updated_Date: '' }, keys), '4N1M9ybXdh1Uh/P/6LyloQ==');
    assert.equal(requestBody({ Language_ID: 1, Updated_Date: null }, keys), 'WfDncwhx+6D2xgWe3yNXrJsFMRG80ZwBatZgmsFNytM=');
    assert.equal(requestBody({}, keys), '34r9uh4wNWM8ldfTmE7r4A==', 'the live list: an empty form');
    assert.equal(requestBody([31719770, 31719763, 31719975, 31719772, 31720024], keys),
        'EItrV4Itst2g9XNGX/8u6u6CECh/fWMvK5Zy/SeIm50D9b7bDKNi9rroWSlSKA/AgcX1Azisg6LPbs0rZu0csA==', 'prices of five matches');
    assert.equal(requestBody([1, 2], { ...keys, encrypt: false }), '[1,2]', 'encryption off: the JSON the site would send');
    assert.equal(BATCH, 10);
});

test('an answer sent encrypted is decrypted; one that is not under this key is refused', () => {
    assert.equal(decryptAnswer('dNCs6F2dfcSGIimFg/oSBRhM8Q5kMrrcoeptXQoy098=', keys), '{"Status":1,"Data":null}');
    assert.equal(decryptAnswer(requestBody({ a: 'é' }, keys), keys), 'a=%C3%A9');
    assert.throws(() => decryptAnswer('dNCs6F2dfcSGIimFg/oSBRhM8Q5kMrrcoeptXQoy098=', { ...keys, key: Buffer.alloc(16) }));
    assert.throws(() => decryptAnswer('not base64 at all', keys));
});

test('market names are read from /pc/AD021/<language>; anything else gives none', () => {
    assert.deepEqual(marketNamesOf({ Status: 1, Data: { 9715498: 'Match Result', 971372: '{t1} Total Runs', x: 'no id', 5: '' } }),
        new Map([[9715498, 'Match Result'], [971372, '{t1} Total Runs']]));
    for (const notOne of [null, { Status: 0, Data: {} }, { Status: 1, Data: null }]) assert.equal(marketNamesOf(notOne).size, 0);
});

// Prices as the site sends them (Event_Odd): AQ market, AP line, AT name, AE line, AS handicap, AG price, AU order.
const price = (event, market, line, name, ae, as, ag, au, extra = {}) => ({
    AA: event, AB: `${market}${au}`, AC: true, AD: true, AE: ae, AG: ag, AM: '0', AN: '0', AO: `${line}${au}`, AP: String(line),
    AQ: market, AS: as, AT: name, AU: au, AW: true, ...extra,
});
const EVENT = 31719963;
const prices = [
    // Total goals, three lines - 2.5 has the closest prices: the main line
    price(EVENT, 9715500, 2594494218, 'Over ({h})', '3.5', '3.5', 3, 1), price(EVENT, 9715500, 2594494218, 'Under ({h})', '3.5', '3.5', 1.34, 2),
    price(EVENT, 9715500, 2594494223, 'Under ({h})', '2.5', '2.5', 1.9, 2), price(EVENT, 9715500, 2594494223, 'Over ({h})', '2.5', '2.5', 1.8, 1),
    price(EVENT, 9715500, 2594494227, 'Over ({h})', '1.5', '1.5', 1.26, 1), price(EVENT, 9715500, 2594494227, 'Under ({h})', '1.5', '1.5', 3.47, 2),
    // Match result
    price(EVENT, 9715498, 2594494162, 'W1', '', '0', 3.97, 1), price(EVENT, 9715498, 2594494162, 'Draw', '', '0', 3.6, 2),
    price(EVENT, 9715498, 2594494162, 'W2', '', '0', 1.75, 3, { AD: false }),
    // Asian handicap: each side's own line in AE, the line's handicap in AS
    price(EVENT, 97110046, 2594494176, '{t1} ({-h})', '0.75', '-0.75', 1.74, 1), price(EVENT, 97110046, 2594494176, '{t2} ({h})', '-0.75', '-0.75', 1.96, 2),
    price(EVENT, 97110046, 2607323228, '{t1} ({-h})', '-1.25', '1.25', 7.5, 1), price(EVENT, 97110046, 2607323228, '{t2} ({h})', '1.25', '1.25', 1.06, 2),
    // Second set winner - the same market id as the first set's, another sequence
    price(EVENT, 9712445, 1, '{t1}', '', '0', 1.5, 1, { AN: '2' }), price(EVENT, 9712445, 1, '{t2}', '', '0', 2.5, 2, { AN: '2' }),
    price(EVENT, 9712445, 2, '{t1}', '', '0', 1.4, 1, { AN: '1' }), price(EVENT, 9712445, 2, '{t2}', '', '0', 2.8, 2, { AN: '1' }),
    { AA: EVENT, AQ: 9715500, AT: 'no price' }, null,
];
const marketNames = new Map([[9715498, 'Match Result'], [9715500, 'Total Goals'], [9712445, '{sw} Set Winner']]);

test("prices are grouped into markets and lines; a market's main line is the one with the closest outside prices", () => {
    const markets = eventMarkets(prices, { marketNames, home: 'Arsenal', away: 'Chelsea' });
    assert.deepEqual(markets.map((m) => [m.id, m.sequence ?? 0, m.name]), [
        [9712445, 1, '1st Set Winner'], [9712445, 2, '2nd Set Winner'], [9715498, 0, 'Match Result'], [9715500, 0, 'Total Goals'], [97110046, 0, null],
    ]);
    const result = markets[2];
    assert.equal('sequence' in result, false, 'no sequence key for a market of the whole match');
    assert.deepEqual(result.lines, [{
        line: null,
        main: true,
        selections: [
            { id: '25944941621', typeId: '97154981', name: 'W1', price: 3.97, open: true },
            { id: '25944941622', typeId: '97154982', name: 'Draw', price: 3.6, open: true },
            { id: '25944941623', typeId: '97154983', name: 'W2', price: 1.75, open: false },
        ],
    }]);
    const totals = markets[3];
    assert.deepEqual(totals.lines.map((l) => [l.line, l.main, l.selections.map((s) => `${s.name} ${s.price}`)]), [
        [1.5, false, ['Over (1.5) 1.26', 'Under (1.5) 3.47']],
        [2.5, true, ['Over (2.5) 1.8', 'Under (2.5) 1.9']],
        [3.5, false, ['Over (3.5) 3', 'Under (3.5) 1.34']],
    ]);
    const handicap = markets[4];
    assert.deepEqual(handicap.lines.map((l) => [l.line, l.main, l.selections.map((s) => `${s.name} ${s.price}`)]), [
        [-1.25, false, ['Arsenal (-1.25) 7.5', 'Chelsea (1.25) 1.06']],
        [0.75, true, ['Arsenal (0.75) 1.74', 'Chelsea (-0.75) 1.96']],
    ]);
});

test("lines: 'main' keeps each market's main line; unknown teams read Team 1 / Team 2", () => {
    const markets = eventMarkets(prices, { lines: 'main' });
    assert.ok(markets.every((m) => m.lines.length === 1 && m.lines[0].main));
    assert.deepEqual(markets.find((m) => m.id === 97110046).lines[0].selections.map((s) => s.name), ['Team 1 (0.75)', 'Team 2 (-0.75)']);
    assert.equal(markets.find((m) => m.id === 9715498).name, null, 'no market names given');
    assert.deepEqual(eventMarkets(undefined), []);
    assert.deepEqual(eventMarkets([]), []);
});

test('placeholders are filled in; one without a value, or unknown, is left as sent', () => {
    assert.equal(fillName('{t1} and Under ({h})', { home: 'Arsenal', handicap: '3.50' }), 'Arsenal and Under (3.5)');
    assert.equal(fillName('{t2} ({-h})', { handicap: '-0' }), 'Team 2 (0)');
    assert.equal(fillName('{hv}-{av}', { homeValue: '2', awayValue: 0 }), '2-0');
    assert.equal(fillName('{sw}. Quarter Result (3Way)', { sequence: 3 }), '3. Quarter Result (3Way)');
    assert.equal(fillName('{sw} Set Winner', { sequence: 11 }), '11th Set Winner');
    assert.equal(fillName('{sw} Set Winner ({h}) {pn}', {}), '{sw} Set Winner ({h}) {pn}');
    assert.equal(fillName(null), null);
});

test('price answers are read by event in each of their forms; an answer that is not one is refused', () => {
    const prematch = { Status: 1, Data: { 31719963: { 9715498: [prices[6], prices[7]], 9715500: [prices[0]] }, 31719964: {} } };
    const byEvent = oddsByEvent(prematch);
    assert.deepEqual([...byEvent.keys()], [31719963, 31719964]);
    assert.equal(byEvent.get(31719963).length, 3);
    assert.deepEqual(byEvent.get(31719964), [], 'asked for, no prices');
    const live = oddsByEvent({ Status: 1, Data: { 31800652: [prices[6]], 31883320: [] } });
    assert.deepEqual([...live].map(([id, p]) => [id, p.length]), [[31800652, 1], [31883320, 0]]);
    const oneMatch = oddsByEvent({ Status: 1, Data: [prices[6], prices[7], { ...prices[7], AA: 'x' }] });
    assert.deepEqual([...oneMatch].map(([id, p]) => [id, p.length]), [[EVENT, 2]]);
    assert.equal(oddsByEvent({ Status: 1, Data: null }).size, 0);
    assert.equal(oddsByEvent({ Status: 1, Data: { abc: [prices[0]] } }).size, 0);
    for (const notOne of [null, {}, { Status: 0, Data: {} }, { Status: '1' }]) assert.throws(() => oddsByEvent(notOne), /answered no prices/);
});
