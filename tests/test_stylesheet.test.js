// Every utility class the screens use must be defined by a stylesheet in the
// assets folder (mostly kambus.css or kambus-utilities.css). Before kambus-utilities.css existed, hundreds were
// silently missing (sizes, bold text, colours, pop-up stacking order). After
// changing classes in any .html/.js file, run `npm run build:css`.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ASSETS = path.join(__dirname, '..', 'app/src/main/assets');
const files = fs.readdirSync(ASSETS).filter(f => /\.(html|js)$/.test(f));
const read = f => fs.readFileSync(path.join(ASSETS, f), 'utf8');

// Class-like names that are not Tailwind utilities, or are built at run time.
const NOT_UTILITIES = new Set(['toast-', 'plan-gate-badge', 'pd-card-skeleton', 'divide-border', 'py-0.2']);

function definedClasses() {
    let css = fs.readdirSync(ASSETS).filter(f => f.endsWith('.css')).map(read).join('\n');
    for (const f of files.filter(f => f.endsWith('.html'))) {
        for (const m of read(f).matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)) css += m[1];
    }
    const out = new Set();
    for (const m of css.matchAll(/\.((?:\\.|[A-Za-z0-9_-])+)/g)) out.add(m[1].replace(/\\/g, ''));
    return out;
}

const UTILITY = /^-?(?:[a-z]+:)*(?:p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr|w|h|min-w|min-h|max-w|max-h|text|bg|border|rounded|gap|z|top|left|right|bottom|inset|flex|grid|font|leading|tracking|shadow|opacity|space|divide|ring|from|to|via|col|row|items|justify|self|overflow|translate|scale|rotate|duration|ease|transition|animate|backdrop|blur|order|cursor|select|whitespace|truncate|uppercase|lowercase|capitalize|italic|underline|sr|block|inline|hidden|absolute|relative|fixed|sticky|shrink|grow|basis|aspect|object|fill|stroke|outline|list|tabular|break|pointer|visible|invisible|container|table)(?:-|$)/;

test('every utility class used on a screen is defined', () => {
    const defined = definedClasses();
    const missing = {};
    for (const f of files) {
        for (const m of read(f).matchAll(/class(?:Name)?\s*=\s*["`]([^"`]*)["`]/g)) {
            for (let c of m[1].split(/\s+/)) {
                c = c.replace(/'+$/, '');            // class lists written inside JS strings
                if (!c || /[${}]/.test(c) || !UTILITY.test(c) || NOT_UTILITIES.has(c) || defined.has(c)) continue;
                (missing[c] ||= new Set()).add(f);
            }
        }
    }
    const report = Object.entries(missing).map(([c, fs]) => `${c} (${[...fs].join(', ')})`);
    assert.deepEqual(report, [], 'Undefined classes; run `npm run build:css`:\n' + report.join('\n'));
});

test('every page that loads kambus.css also loads kambus-utilities.css after it', () => {
    for (const f of files.filter(f => f.endsWith('.html'))) {
        const html = read(f);
        const base = html.indexOf('href="kambus.css"');
        if (base === -1) continue;
        const extra = html.indexOf('href="kambus-utilities.css"');
        assert.ok(extra > base, `${f} must link kambus-utilities.css after kambus.css`);
    }
});

test('checkboxes are not drawn as 44px boxes', () => {
    const css = read('kambus.css');
    assert.match(css, /input:where\(\[type="checkbox"\], \[type="radio"\]\)\s*\{[^}]*min-height:\s*0/);
});
