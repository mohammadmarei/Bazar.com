// Draws the plots for docs/performance.md from docs/performance.csv (needs node 18 or newer)
//   node tests/testPerformance.js     (makes docs/performance.csv)
//   node tests/plotPerformance.js     (makes docs/performance-cache.svg and docs/performance-consistency.svg)

const fs = require('fs');
const path = require('path');
const DOCS = path.join(__dirname, '..', 'docs');

function read(file) {
    const [, ...lines] = fs.readFileSync(file, 'utf8').trim().split('\n');
    const rows = {};
    for (const l of lines) {
        const c = l.split(',');
        rows[c[0] + '|' + c[1]] = Number(c[3]);
    }
    return rows;
}
const rows = read(path.join(DOCS, 'performance.csv'));
const host = (key) => rows[key];
const inside = (key) => rows[key.replace('|', ' (inside docker)|')];

const C = { surface: '#ffffff', text: '#191919', text2: '#666666', grid: '#e6e6e6', axis: '#bdbdbd',
    off: '#257de0', on: '#f47230', single: '#6a4ce2' };
const FONT = 'font-family="-apple-system, Segoe UI, Helvetica, Arial, sans-serif"';

// a bar anchored at x0 with a 4px rounded data end
function bar(x0, y, w, h, fill) {
    const r = Math.min(4, w / 2, h / 2);
    return `<path d="M${x0},${y} H${x0 + w - r} Q${x0 + w},${y} ${x0 + w},${y + r} V${y + h - r} Q${x0 + w},${y + h} ${x0 + w - r},${y + h} H${x0} Z" fill="${fill}"/>`;
}
const txt = (x, y, s, o = {}) =>
    `<text x="${x}" y="${y}" ${FONT} font-size="${o.size || 12}" fill="${o.fill || C.text}"${o.anchor ? ` text-anchor="${o.anchor}"` : ''}${o.weight ? ` font-weight="${o.weight}"` : ''}>${s}</text>`;

// panels: [{title, groups:[{label, bars:[{value, color, name}]}]}]
function chart({ title, subtitle, legend, panels, max, step, width = 760 }) {
    // the axis ends at the first step after the biggest value
    const biggest = Math.max(...panels.flatMap(p => p.groups.flatMap(g => g.bars.map(b => b.value))));
    max = Math.max(max, Math.ceil(biggest / step) * step);
    const L = 230, R = 70, plotW = width - L - R;
    const barH = 14, barGap = 2, groupGap = 14, panelGap = 34;
    const sx = (v) => (v / max) * plotW;
    let y = 0, out = [];

    out.push(txt(16, 28, title, { size: 16, weight: 600 }));
    out.push(txt(16, 48, subtitle, { size: 12, fill: C.text2 }));
    y = 62;
    if (legend) {
        let lx = 16;
        for (const item of legend) {
            out.push(`<rect x="${lx}" y="${y + 1}" width="12" height="12" rx="3" fill="${item.color}"/>`);
            out.push(txt(lx + 18, y + 11, item.name));
            lx += 18 + item.name.length * 7 + 24;
        }
        y += 26;
    }

    for (const p of panels) {
        y += 18;
        out.push(txt(16, y, p.title, { size: 13, weight: 600 }));
        y += 12;
        const top = y;
        const h = p.groups.reduce((s, g) => s + g.bars.length * (barH + barGap) - barGap + groupGap, 0) - groupGap;
        // grid and ticks
        for (let v = 0; v <= max + 1e-9; v += step) {
            const x = L + sx(v);
            out.push(`<line x1="${x}" y1="${top - 4}" x2="${x}" y2="${top + h + 4}" stroke="${v == 0 ? C.axis : C.grid}" stroke-width="1"/>`);
            out.push(txt(x, top + h + 18, v + (v == max ? ' ms' : ''), { size: 11, fill: C.text2, anchor: 'middle' }));
        }
        for (const g of p.groups) {
            const gh = g.bars.length * (barH + barGap) - barGap;
            out.push(txt(L - 10, y + gh / 2 + 4, g.label, { anchor: 'end' }));
            for (const b of g.bars) {
                out.push(`<g><title>${g.label}${b.name ? ', ' + b.name : ''}: ${b.value.toFixed(2)} ms</title>` +
                    bar(L, y, Math.max(sx(b.value), 1), barH, b.color) + '</g>');
                out.push(txt(L + sx(b.value) + 6, y + barH - 3, b.value.toFixed(2), { size: 11 }));
                y += barH + barGap;
            }
            y += groupGap - barGap;
        }
        y += 22 - groupGap + panelGap - 20;
    }
    const H = y + 10;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${H}" viewBox="0 0 ${width} ${H}" role="img" aria-label="${title}">
<rect width="${width}" height="${H}" fill="${C.surface}"/>
${out.join('\n')}
</svg>
`;
}

// the two bars of one test: cache off and cache on
const pair = (get, test) => [
    { value: get(test + '|cache off'), color: C.off, name: 'cache off' },
    { value: get(test + '|cache on'), color: C.on, name: 'cache on' },
];

fs.writeFileSync(path.join(DOCS, 'performance-cache.svg'), chart({
    title: 'Average response time with and without the cache (200 requests each)',
    subtitle: 'The same requests measured twice: from Windows into Docker, and from inside the Docker network',
    legend: [{ name: 'cache off', color: C.off }, { name: 'cache on', color: C.on }],
    max: 12, step: 2,
    panels: [
        { title: 'From the host (Windows -> Docker)', groups: [
            { label: 'info', bars: pair(host, 'info') },
            { label: 'search', bars: pair(host, 'search') }] },
        { title: 'Inside the Docker network', groups: [
            { label: 'info', bars: pair(inside, 'info') },
            { label: 'search', bars: pair(inside, 'search') }] },
    ],
}));

const one = (label, value) => ({ label, bars: [{ value, color: C.single }] });
fs.writeFileSync(path.join(DOCS, 'performance-consistency.svg'), chart({
    title: 'Cost of keeping the cache consistent (cache on, 200 requests each)',
    subtitle: 'A read served from the cache, the invalidate request, and the first read after an invalidate',
    max: 30, step: 5,
    panels: [
        { title: 'From the host (Windows -> Docker)', groups: [
            one('info hit', host('info hit|cache on')),
            one('invalidate request', host('invalidate request|cache on')),
            one('info miss after invalidate', host('info miss after invalidate|cache on')),
            one('update (invalidate + write + sync)', host('update (with invalidate and sync)|cache on'))] },
        { title: 'Inside the Docker network', groups: [
            one('info hit', inside('info|cache on')),
            one('invalidate request', inside('invalidate request|cache on')),
            one('info miss after invalidate', inside('info miss after invalidate|cache on'))] },
    ],
}));
console.log('saved the plots to ' + DOCS);
