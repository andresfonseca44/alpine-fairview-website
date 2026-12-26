// Family member quote results (thank-you.html?fam=1).
// My Policy opens this page, inside its family quote window, after a client
// requests coverage for a family member. It reuses the normal thank-you page
// and adds an estimated rate with a coverage slider.
//
// URL parameters (no SSN, no date of birth, no contact details of the member):
//   fam=1  family mode       embed=1  shown inside My Policy (hide site header)
//   n      member's first name        a  age        g  F|M      s  1 = nicotine
//   st     state name (opens the final expense cost calculator on it)
//   an, ap, ae   agent name, phone, email (calls and emails go to that agent)

import { calculateQuoteRate } from './rate-engine.js';

const q = new URLSearchParams(location.search);

if (q.get('fam') === '1') {
  const $ = (id) => document.getElementById(id);
  const clean = (v, max) => String(v || '').replace(/[<>]/g, '').trim().slice(0, max);
  const name = clean(q.get('n'), 40) || 'Your family member';
  const age = Math.max(18, Math.min(89, parseInt(q.get('a'), 10) || 60));
  const gender = q.get('g') === 'F' ? 'Female' : 'Male';
  const smoker = q.get('s') === '1';
  const agentName = clean(q.get('an'), 60) || 'Your agent';
  const agentFirst = agentName.split(' ')[0];
  const agentPhone = String(q.get('ap') || '').replace(/\D/g, '').slice(-10);
  const agentEmail = /^[^\s@<>"]+@[^\s@<>"]+\.[a-z]{2,}$/i.test(q.get('ae') || '') ? q.get('ae') : '';
  const possessive = /s$/i.test(name) ? name + '’' : name + '’s';

  // Family version leaves out the client reviews section (see thank-you.html CSS).
  document.body.classList.add('fam-mode');
  if (q.get('embed') === '1') document.body.classList.add('fam-embed');
  document.title = possessive + ' quote | Alpine Fairview';

  // Headline and copy: about the family member, not the person reading.
  const setText = (el, text) => { if (el) el.textContent = text; };
  setText($('ty-title-text'), 'Good news — ' + name + ' is pre-approved.');
  setText(document.querySelector('.ty-hero .ty-preapproved-badge'), 'Pre-Approved');
  setText(document.querySelector('.thank-you-subtitle'),
    'Based on your answers, ' + name + ' has been pre-approved for the coverage options below. ' +
    agentName + ' will reach out shortly to confirm the approval.');
  setText($('coverage-h2'), 'Here’s what ' + name + ' is pre-approved for');
  const cta = document.querySelector('.ty-cta');
  if (cta) {
    setText(cta.querySelector('h2'), agentFirst + ' will call to confirm ' + possessive + ' pre-approval.');
    setText(cta.querySelector('p'), 'We’ll verify a few quick details and get the policy fully approved — no pressure, no obligation.');
  }
  setText($('fam-agent-confirm'), agentName);

  // Calls, texts and emails go to the client's own agent. Inside My Policy,
  // open them from the top window so phones handle them normally.
  document.querySelectorAll('a[href^="tel:"], a[href^="sms:"], a[href^="mailto:"]').forEach((a) => {
    const href = a.getAttribute('href');
    if (agentPhone && href.startsWith('tel:')) a.setAttribute('href', 'tel:' + agentPhone);
    if (agentPhone && href.startsWith('sms:')) a.setAttribute('href', 'sms:' + agentPhone);
    if (agentEmail && href.startsWith('mailto:')) {
      a.setAttribute('href', 'mailto:' + agentEmail + '?cc=support@alpinefairview.com&subject=' +
        encodeURIComponent('Question about ' + possessive + ' quote'));
    }
    a.setAttribute('target', '_top');
  });
  document.querySelectorAll('.home-link-row a, .brand-logo').forEach((a) => a.setAttribute('target', '_top'));

  // Estimated monthly rate with the coverage slider.
  const section = $('fam-rate');
  const slider = $('fam-cov-slider');
  if (section && slider) {
    section.hidden = false;
    setText($('fam-rate-h2'), 'See what coverage could cost for ' + name);
    const money = (n) => '$' + Math.round(n).toLocaleString('en-US');
    const update = () => {
      const cov = parseInt(slider.value, 10) || 10000;
      const pct = ((cov - slider.min) / (slider.max - slider.min)) * 100;
      slider.style.background = `linear-gradient(to right, var(--color-slate-teal) ${pct}%, var(--color-icy-blue) ${pct}%)`;
      setText($('fam-cov-val'), money(cov));
      setText($('fam-price-val'), '$' + calculateQuoteRate(age, gender, cov, smoker).toFixed(2));
      setText($('fam-price-for'), 'For ' + money(cov) + ' of whole life coverage · ' + gender + ', age ' + age + (smoker ? ', nicotine user' : ', non-smoker'));
    };
    slider.addEventListener('input', update);
    update();
  }

  // Open the final expense cost calculator on their state.
  // main.js fills the state list when the page finishes loading, so wait for it.
  const st = clean(q.get('st'), 30);
  const pickState = () => {
    const sel = $('funeral-state-select');
    if (st && sel && [...sel.options].some((o) => o.value === st)) {
      sel.value = st;
      sel.dispatchEvent(new Event('change'));
    }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(pickState, 0));
  else setTimeout(pickState, 0);
}
