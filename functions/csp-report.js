// Mobile Ustaad — CSP report collector (Cloudflare Pages Function).
// Route: POST /csp-report   (wired via report-uri + report-to in _headers)
//
// Accepts both reporting formats:
//   - report-uri:  Content-Type application/csp-report (or application/json)
//                  body {"csp-report": {document-uri, blocked-uri, ...}}
//   - Reporting API: Content-Type application/reports+json
//                  body [{"type":"csp-violation","body":{...}}, ...]
//
// Storage: D1 binding env.DB (same database as the contact form), table
// csp_reports (created lazily). Only sanitised fields are stored:
// document/blocked URIs are reduced to origin+path (query strings and
// fragments stripped — they can carry tokens/PII), no client IP is stored,
// free-text fields are length-capped. Abuse controls: POST only, content
// type allow-list, 32 KB body cap, per-IP in-memory rate limit
// (60 reports / 10 min / isolate), max 10 reports per request.
// Retrieval (owner): Cloudflare dashboard -> D1 -> mobileustaad-data ->
//   SELECT * FROM csp_reports ORDER BY id DESC LIMIT 100;
// or `wrangler d1 execute mobileustaad-data --command "SELECT ..."`.
// Responses: 204 stored (or recognised-but-empty), 4xx for abuse/invalid.

const hits = new Map();
function rateLimited(ip, limit, windowMs) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(function (t) { return now - t < windowMs; });
  arr.push(now);
  hits.set(ip, arr);
  return arr.length > limit;
}

const MAX_BODY = 32768;
const ALLOWED_TYPES = ['application/csp-report', 'application/reports+json', 'application/json'];

function cleanUrl(u) {
  // origin + path only; drop query/fragment (may contain tokens or PII)
  try {
    const url = new URL(String(u));
    return (url.origin + url.pathname).slice(0, 300);
  } catch (e) {
    return String(u == null ? '' : u).split(/[?#]/)[0].slice(0, 300);
  }
}
function cap(s, n) { return String(s == null ? '' : s).slice(0, n); }

function normalise(parsed) {
  const out = [];
  if (Array.isArray(parsed)) {
    // Reporting API format
    for (const item of parsed.slice(0, 10)) {
      if (!item || typeof item !== 'object') continue;
      const b = item.body || {};
      out.push({
        document_uri: cleanUrl(b.documentURL || b.documentUri || ''),
        blocked_uri: cleanUrl(b.blockedURL || b.blockedUri || ''),
        violated_directive: cap(b.violatedDirective || b.effectiveDirective || '', 120),
        original_policy: '',
        referrer: cleanUrl(b.referrer || ''),
        source_file: cleanUrl(b.sourceFile || ''),
        line_number: Number.isFinite(+b.lineNumber) ? +b.lineNumber : null,
        disposition: cap(item.type || '', 40)
      });
    }
  } else if (parsed && typeof parsed === 'object' && parsed['csp-report']) {
    const r = parsed['csp-report'];
    out.push({
      document_uri: cleanUrl(r['document-uri'] || ''),
      blocked_uri: cleanUrl(r['blocked-uri'] || ''),
      violated_directive: cap(r['violated-directive'] || r['effective-directive'] || '', 120),
      original_policy: '',
      referrer: cleanUrl(r['referrer'] || ''),
      source_file: cleanUrl(r['source-file'] || ''),
      line_number: Number.isFinite(+r['line-number']) ? +r['line-number'] : null,
      disposition: cap(r['disposition'] || '', 40)
    });
  }
  return out;
}

export async function onRequestPost(ctx) {
  const req = ctx.request;
  const ip = req.headers.get('CF-Connecting-IP') || 'anon';
  if (rateLimited(ip, 60, 10 * 60 * 1000)) return new Response(null, { status: 429 });
  const ct = (req.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!ALLOWED_TYPES.includes(ct)) return new Response(null, { status: 415 });
  const len = +(req.headers.get('content-length') || 0);
  if (len > MAX_BODY) return new Response(null, { status: 413 });
  let text;
  try {
    text = await req.text();
  } catch (e) { return new Response(null, { status: 400 }); }
  if (text.length > MAX_BODY) return new Response(null, { status: 413 });
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) { return new Response(null, { status: 400 }); }
  const reports = normalise(parsed);
  if (!reports.length) return new Response(null, { status: 204 }); // recognised envelope, nothing to store
  if (!ctx.env.DB) return new Response(null, { status: 503 });
  try {
    await ctx.env.DB.prepare(
      'CREATE TABLE IF NOT EXISTS csp_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, document_uri TEXT, blocked_uri TEXT, violated_directive TEXT, referrer TEXT, source_file TEXT, line_number INTEGER, disposition TEXT, created_at TEXT)'
    ).run();
    for (const r of reports) {
      await ctx.env.DB.prepare(
        "INSERT INTO csp_reports (document_uri, blocked_uri, violated_directive, referrer, source_file, line_number, disposition, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, datetime('now'))"
      ).bind(r.document_uri, r.blocked_uri, r.violated_directive, r.referrer, r.source_file, r.line_number, r.disposition).run();
    }
  } catch (e) {
    console.error(JSON.stringify({ event: 'csp_report_store_failed', error: String(e && e.message || e) }));
    return new Response(null, { status: 503 });
  }
  console.log(JSON.stringify({ event: 'csp_report_stored', count: reports.length, at: new Date().toISOString() }));
  return new Response(null, { status: 204 });
}

export async function onRequest(ctx) {
  if (ctx.request.method !== 'POST') return new Response(null, { status: 405 });
  return onRequestPost(ctx);
}
