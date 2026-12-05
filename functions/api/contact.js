// Mobile Ustaad — contact form API (Cloudflare Pages Function).
// POST /api/contact  {name, email, subject, message, company?}
// Delivery model (honest outcomes, Phase 3 WS5 fix 2026-12-05):
//   1. The message is stored in D1 (env.DB, database "mobileustaad-data") —
//      "stored" is the visitor-facing success condition ("message received").
//   2. An email copy is attempted via MailChannels. Its HTTP status is now
//      CHECKED (previously the fetch result was discarded, so a rejected
//      send still returned a bare {"ok":true} — that is why the Phase 2
//      test of 2026-12-05 13:28 PKT reported success but never arrived).
//   The JSON response distinguishes the two outcomes:
//      {ok, stored, email_sent, email_status}
//   and every outcome is written to the structured console log
//   (event "contact_submit"). A MailChannels failure is NEVER reported
//   as email success; it is logged with the upstream status/body.
// Optional DKIM (MailChannels documented scheme): if the Pages secrets
// MAILCHANNELS_DKIM_PRIVATE_KEY + MAILCHANNELS_DKIM_SELECTOR are set, the
// send is DKIM-signed for mobileustaad.com; without them the send is
// unsigned and Gmail may reject/Spam-folder it (see Phase 3 findings).

const hits = new Map();
function rateLimited(ip, limit, windowMs) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(function (t) { return now - t < windowMs; });
  arr.push(now);
  hits.set(ip, arr);
  return arr.length > limit;
}
function cors() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  };
}
function j(o, s) {
  return new Response(JSON.stringify(o), {
    status: s || 200,
    headers: Object.assign({ 'Content-Type': 'application/json' }, cors())
  });
}
function clean(s, max) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, max);
}
function validEmail(e) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) && e.length <= 120;
}

export async function onRequestOptions() {
  return new Response(null, { headers: cors() });
}

export async function onRequestPost(ctx) {
  try {
    const req = ctx.request;
    const ip = req.headers.get('CF-Connecting-IP') || 'anon';
    // Anti-spam: max 5 messages per 30 minutes per IP
    if (rateLimited(ip, 5, 30 * 60 * 1000)) {
      return j({ error: 'You are sending too fast — please wait a while.' }, 429);
    }
    let body = null;
    try { body = await req.json(); } catch (e) { return j({ error: 'Invalid request.' }, 400); }

    // Honeypot
    if (body && String(body.company || '').trim() !== '') {
      return j({ ok: true }); // pretend success, drop silently
    }

    const name = clean(body && body.name, 80);
    const email = clean(body && body.email, 120);
    const subject = clean(body && body.subject, 120);
    const message = clean(body && body.message, 3000);

    if (name.length < 2) return j({ error: 'Please enter your name.' }, 400);
    if (!validEmail(email)) return j({ error: 'Please enter a valid email address.' }, 400);
    if (subject.length < 2) return j({ error: 'Please enter a subject.' }, 400);
    if (message.length < 5) return j({ error: 'Please write your message.' }, 400);
    if (!ctx.env.DB) return j({ error: 'The contact form is not available right now.' }, 503);

    // Step 1 — store. If this fails the message is NOT received: the outer
    // catch returns 500 and the visitor is told to retry. No false success.
    await ctx.env.DB.prepare(
      "INSERT INTO contact_messages (name, email, subject, message, is_read, created_at) VALUES (?1, ?2, ?3, ?4, 0, datetime('now'))"
    ).bind(name, email, subject, message).run();
    const stored = true;

    // Step 2 — email copy via MailChannels, outcome CHECKED and reported.
    let emailSent = false;
    let emailStatus = null;
    let emailError = null;
    try {
      const payload = {
        personalizations: [{ to: [{ email: 'shoaibhashmi263@gmail.com', name: 'Mobile Ustaad' }] }],
        from: { email: 'contact@mobileustaad.com', name: 'Mobile Ustaad Contact' },
        reply_to: { email: email, name: name },
        subject: '[Mobile Ustaad Contact] ' + subject,
        content: [{
          type: 'text/plain',
          value: 'From: ' + name + ' <' + email + '>\nDate: ' + new Date().toISOString() + ' (UTC)\n\n' + message
        }]
      };
      if (ctx.env.MAILCHANNELS_DKIM_PRIVATE_KEY && ctx.env.MAILCHANNELS_DKIM_SELECTOR) {
        payload.personalizations[0].dkim_domain = 'mobileustaad.com';
        payload.personalizations[0].dkim_selector = ctx.env.MAILCHANNELS_DKIM_SELECTOR;
        payload.personalizations[0].dkim_private_key = ctx.env.MAILCHANNELS_DKIM_PRIVATE_KEY;
      }
      const resp = await fetch('https://api.mailchannels.net/tx/v1/send', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      });
      emailStatus = resp.status;
      emailSent = resp.status >= 200 && resp.status < 300;
      if (!emailSent) {
        emailError = (await resp.text()).slice(0, 500);
      }
    } catch (e) {
      emailError = String(e && e.message || e);
    }
    console.log(JSON.stringify({
      event: 'contact_submit', stored: stored, email_sent: emailSent,
      email_status: emailStatus, email_error: emailError,
      subject: subject, at: new Date().toISOString()
    }));
    if (!emailSent) {
      console.error(JSON.stringify({
        event: 'contact_email_failed', email_status: emailStatus,
        email_error: emailError, subject: subject
      }));
    }

    // Visitor success means "message received" (stored in D1). The email
    // outcome travels separately and truthfully in email_sent/email_status.
    return j({ ok: true, stored: stored, email_sent: emailSent, email_status: emailStatus });
  } catch (e) {
    return j({ error: 'Could not send your message — please try again.' }, 500);
  }
}
