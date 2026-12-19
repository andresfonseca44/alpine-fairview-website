// Email notifications to the agent. Same providers, in the same order, as
// digitalBGA-lead.js: Resend, then SendGrid, then Web3Forms.

const AGENT_EMAIL = process.env.MY_POLICY_NOTIFY_EMAIL || 'andres@alpinefairview.com';

// `to` is an optional list of addresses; defaults to AGENT_EMAIL.
async function sendAgentEmail(subject, text, to) {
  to = (to && to.length ? to : AGENT_EMAIL.split(',')).map((s) => String(s).trim()).filter(Boolean);

  if (process.env.RESEND_API_KEY) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'Alpine Fairview Client Portal <leads@alpinefairview.com>', to, subject, text })
    }).catch((e) => ({ ok: false, statusText: e.message }));
    if (res.ok) return 'resend';
    console.warn('Resend failed:', res.status || res.statusText);
  }

  if (process.env.SENDGRID_API_KEY) {
    const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${process.env.SENDGRID_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        personalizations: [{ to: to.map((email) => ({ email })) }],
        from: { email: 'support@alpinefairview.com', name: 'Alpine Fairview Client Portal' },
        subject, content: [{ type: 'text/plain', value: text }]
      })
    }).catch((e) => ({ ok: false, statusText: e.message }));
    if (res.ok) return 'sendgrid';
    console.warn('SendGrid failed:', res.status || res.statusText);
  }

  const res = await fetch('https://api.web3forms.com/submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      access_key: process.env.WEB3FORMS_ACCESS_KEY || '52d586ef-a3d8-4fbb-9189-alpinefairview',
      email: to.join(','), subject, message: text, from_name: 'Alpine Fairview Client Portal'
    })
  }).catch((e) => ({ ok: false, statusText: e.message }));
  if (res.ok) return 'web3forms';
  throw new Error('All email providers failed');
}

module.exports = { sendAgentEmail, AGENT_EMAIL };
