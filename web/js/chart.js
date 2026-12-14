// Minimal SVG line chart for one sensor's history.
import { band } from './protocol.js';

const W = 640;
const H = 200;
const PAD = { l: 48, r: 12, t: 14, b: 30 };

function niceMax(v) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((x) => x >= v);
}

export function renderChart(el, rows, key, meta = {}) {
  const pts = rows.filter((r) => Number.isFinite(r.values[key])).map((r) => ({ t: r.t, v: r.values[key] }));
  if (!pts.length) {
    el.innerHTML = '<p class="muted">Readings you take appear here.</p>';
    return;
  }
  const t0 = pts[0].t;
  const t1 = pts.length > 1 ? pts[pts.length - 1].t : t0 + 1;
  const vmax = niceMax(Math.max(...pts.map((p) => p.v)) * 1.1);
  const vmin = Math.min(0, ...pts.map((p) => p.v));
  const x = (t) => PAD.l + ((t - t0) / (t1 - t0)) * (W - PAD.l - PAD.r);
  const y = (v) => H - PAD.b - ((v - vmin) / (vmax - vmin)) * (H - PAD.t - PAD.b);

  const ticks = [0, 0.5, 1].map((f) => vmin + f * (vmax - vmin));
  const grid = ticks.map((v) => `<line x1="${PAD.l}" x2="${W - PAD.r}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${PAD.l - 6}" y="${y(v) + 4}" text-anchor="end">${+v.toFixed(1)}</text>`).join('');
  const sameDay = new Date(t0).toDateString() === new Date(t1).toDateString();
  const lab = (t) => (sameDay ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short' }));
  const xl = `<text x="${PAD.l}" y="${H - 8}">${lab(t0)}</text><text x="${W - PAD.r}" y="${H - 8}" text-anchor="end">${lab(t1)}</text>`;
  const path = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join('');
  const dots = pts.length <= 60 ? pts.map((p) => `<circle cx="${x(p.t)}" cy="${y(p.v)}" r="3" class="dot" data-band="${band(key, p.v) ?? 'none'}"><title>${new Date(p.t).toLocaleString()}: ${p.v} ${meta.unit ?? ''}</title></circle>`).join('') : '';
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${meta.label ?? key} history">${grid}${xl}<path d="${path}" class="line"/>${dots}</svg>`;
}
