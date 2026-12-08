// =====================================================================
// Visitor / device details, shared by the public-site analytics
// (js/analytics.js) and the admin login log (js/admin.js).
//
//   deviceInfo()  → browser, OS, screen, language, time zone, … (sync)
//   deviceExtras()→ phone model / OS version where the browser offers it (async)
//   ipInfo()      → { ip, geo: { city, region, country, … } } or null (async)
//
// The IP address is looked up from the visitor's browser through ipapi.co
// (free, ~1000 lookups/day, includes approximate location and internet
// provider), falling back to api.ipify.org (IP only). Ad blockers sometimes
// block these, in which case nothing is recorded for that visit.
// =====================================================================

const clip = (s, n) => String(s ?? '').slice(0, n);

/** Short "Chrome on Android"-style summary of a user-agent string. */
export function uaSummary(ua = '') {
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\/|Opera/.test(ua) ? 'Opera' : /SamsungBrowser/.test(ua) ? 'Samsung'
    : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /FxiOS|Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Other';
  const os = /iPhone|iPad|iPod/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'Mac'
    : /Windows/.test(ua) ? 'Windows' : /CrOS/.test(ua) ? 'ChromeOS' : /Linux/.test(ua) ? 'Linux' : 'Other';
  return { browser, os };
}

export function deviceInfo() {
  const n = navigator, s = window.screen || {};
  const conn = n.connection || {};
  const d = {
    ua: clip(n.userAgent, 400),
    plat: clip(n.userAgentData?.platform || n.platform || '', 40),
    mobile: !!(n.userAgentData?.mobile ?? /Mobi|Android|iPhone/.test(n.userAgent)),
    lang: clip((n.languages && n.languages.length ? n.languages : [n.language]).filter(Boolean).slice(0, 4).join(', '), 60),
    tz: clip(Intl.DateTimeFormat().resolvedOptions().timeZone || '', 60),
    scr: s.width ? `${s.width}x${s.height}` : '',
    vw: `${window.innerWidth}x${window.innerHeight}`,
    dpr: Math.round((window.devicePixelRatio || 1) * 100) / 100,
    touch: n.maxTouchPoints || 0,
    cores: n.hardwareConcurrency || 0,
    mem: n.deviceMemory || 0,
    net: clip(conn.effectiveType || '', 10),
    dark: !!window.matchMedia?.('(prefers-color-scheme: dark)').matches,
  };
  // Drop empty values to keep documents small.
  Object.keys(d).forEach((k) => { if (d[k] === '' || d[k] === 0) delete d[k]; });
  return d;
}

/** Phone model and OS version (Chrome/Edge on Android & desktop only). */
export async function deviceExtras() {
  try {
    const h = await navigator.userAgentData?.getHighEntropyValues?.(['model', 'platformVersion']);
    const out = {};
    if (h?.model) out.model = clip(h.model, 60);
    if (h?.platformVersion) out.osv = clip(h.platformVersion, 30);
    return out;
  } catch (_) { return {}; }
}

async function getJSON(url, ms = 4000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal, cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}

let pending = null;
/** Resolves to { ip, geo } (geo may be empty), or null if both lookups fail. Cached per tab. */
export function ipInfo() {
  if (pending) return pending;
  pending = (async () => {
    try { const c = JSON.parse(sessionStorage.getItem('nsb-ip')); if (c?.ip) return c; } catch (_) {}
    let out = null;
    try {
      const j = await getJSON('https://ipapi.co/json/');
      if (j && j.ip && !j.error) {
        const geo = {
          city: clip(j.city, 80), region: clip(j.region, 80), country: clip(j.country_name, 80), cc: clip(j.country_code, 4),
          postal: clip(j.postal, 20), isp: clip(j.org, 120), asn: clip(j.asn, 20),
          ...(typeof j.latitude === 'number' ? { lat: j.latitude, lon: j.longitude } : {}),
        };
        Object.keys(geo).forEach((k) => { if (geo[k] === '' || geo[k] == null) delete geo[k]; });
        out = { ip: clip(j.ip, 64), geo };
      }
    } catch (_) {}
    if (!out) {
      try { const j = await getJSON('https://api.ipify.org?format=json'); if (j?.ip) out = { ip: clip(j.ip, 64), geo: {} }; } catch (_) {}
    }
    if (out) { try { sessionStorage.setItem('nsb-ip', JSON.stringify(out)); } catch (_) {} }
    else pending = null;                                   // allow a retry later
    return out;
  })();
  return pending;
}

/** "Austin, Texas, United States" */
export function placeOf(geo) {
  if (!geo) return '';
  return [geo.city, geo.region, geo.country].filter(Boolean).filter((x, i, a) => a.indexOf(x) === i).join(', ');
}
