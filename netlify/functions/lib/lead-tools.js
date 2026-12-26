// ==========================================================================
// SHARED LEAD HELPERS
// Used by digitalBGA-lead.js (home page quiz) and family-lead.js (My Policy
// family member requests): CRM state codes, posting to the Digital Senior
// Benefits inbound-lead API, and appending a row to the leads Google Sheet.
// ==========================================================================

const crypto = require('crypto');

const STATE_CODE_MAP = {
  "ALABAMA": 1, "AL": 1,
  "ALASKA": 2, "AK": 2,
  "ARIZONA": 3, "AZ": 3,
  "ARKANSAS": 4, "AR": 4,
  "CALIFORNIA": 5, "CA": 5,
  "COLORADO": 6, "CO": 6,
  "CONNECTICUT": 7, "CT": 7,
  "DELAWARE": 8, "DE": 8,
  "DISTRICT OF COLUMBIA": 9, "WASHINGTON DC": 9, "DC": 9,
  "FLORIDA": 10, "FL": 10,
  "GEORGIA": 11, "GA": 11,
  "HAWAII": 12, "HI": 12,
  "IDAHO": 13, "ID": 13,
  "ILLINOIS": 14, "IL": 14,
  "INDIANA": 15, "IN": 15,
  "IOWA": 16, "IA": 16,
  "KANSAS": 17, "KS": 17,
  "KENTUCKY": 18, "KY": 18,
  "LOUISIANA": 19, "LA": 19,
  "MAINE": 20, "ME": 20,
  "MARYLAND": 21, "MD": 21,
  "MASSACHUSETTS": 22, "MA": 22,
  "MICHIGAN": 23, "MI": 23,
  "MINNESOTA": 24, "MN": 24,
  "MISSISSIPPI": 26, "MS": 26,
  "MISSOURI": 25, "MO": 25, "MONTANA": 27, "MT": 27,
  "NEBRASKA": 28, "NE": 28,
  "NEVADA": 29, "NV": 29,
  "NEW HAMPSHIRE": 30, "NH": 30,
  "NEW JERSEY": 31, "NJ": 31,
  "NEW MEXICO": 32, "NM": 32,
  "NEW YORK": 33, "NY": 33,
  "NORTH CAROLINA": 34, "NC": 34,
  "NORTH DAKOTA": 35, "ND": 35,
  "OHIO": 36, "OH": 36,
  "OKLAHOMA": 37, "OK": 37,
  "OREGON": 38, "OR": 38,
  "PENNSYLVANIA": 39, "PA": 39,
  "RHODE ISLAND": 40, "RI": 40,
  "SOUTH CAROLINA": 41, "SC": 41,
  "SOUTH DAKOTA": 42, "SD": 42,
  "TENNESSEE": 43, "TN": 43,
  "TEXAS": 44, "TX": 44,
  "UTAH": 45, "UT": 45,
  "VERMONT": 46, "VT": 46,
  "VIRGINIA": 47, "VA": 47,
  "WASHINGTON": 48, "WA": 48,
  "WEST VIRGINIA": 49, "WV": 49,
  "WISCONSIN": 50, "WI": 50,
  "WYOMING": 51, "WY": 51,
  "PUERTO RICO": 52, "PR": 52
};

// Formats a Date as M/D/YY H:MM in Eastern time (e.g. "9/18/26 13:13") for the
// Google Sheet timestamp column — readable at a glance, consistent with the
// Eastern-day boundaries used everywhere else in the routing system.
function formatSheetTimestamp(date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    month: 'numeric', day: 'numeric', year: '2-digit',
    hour: 'numeric', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(date);
  const get = (type) => parts.find(p => p.type === type).value;
  return `${get('month')}/${get('day')}/${get('year')} ${get('hour')}:${get('minute')}`;
}

function getNumericStateCode(stateInput) {
  if (!stateInput) return null;
  if (typeof stateInput === 'number') return stateInput;
  
  const cleanInput = String(stateInput).trim().toUpperCase();
  if (/^\d+$/.test(cleanInput)) return parseInt(cleanInput, 10);
  
  return STATE_CODE_MAP[cleanInput] || null;
}

// ==========================================================================
// GOOGLE SHEETS API V4 INTEGRATION (Zero-dependency Service Account JWT)
// ==========================================================================
async function getGoogleAccessToken(clientEmail, privateKey) {
  const header = { alg: 'RS256', typ: 'JWT' };
  const now = Math.floor(Date.now() / 1000);
  const claimSet = {
    iss: clientEmail,
    scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now
  };

  const base64UrlEncode = (str) =>
    Buffer.from(str)
      .toString('base64')
      .replace(/=/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');

  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedClaimSet = base64UrlEncode(JSON.stringify(claimSet));
  const signatureInput = `${encodedHeader}.${encodedClaimSet}`;

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signatureInput);

  const formattedPrivateKey = privateKey.replace(/\\n/g, '\n');
  const signature = signer.sign(formattedPrivateKey, 'base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

  const jwt = `${signatureInput}.${signature}`;

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt
    }).toString()
  });

  const tokenData = await tokenRes.json();
  if (!tokenRes.ok || !tokenData.access_token) {
    throw new Error(`Google OAuth Token Error [${tokenRes.status}]: ${JSON.stringify(tokenData)}`);
  }

  return tokenData.access_token;
}

async function appendLeadToGoogleSheet(leadData) {
  const spreadsheetId = process.env.GOOGLE_SHEET_ID || '1d3L_vrC8q47jVJnZZpkJ-XdYlMNBdVs4le8PV_DfKBE';
  const range = process.env.GOOGLE_SHEET_RANGE || 'A:J';

  let clientEmail = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  let privateKey = process.env.GOOGLE_PRIVATE_KEY;

  if (process.env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    try {
      const saJson = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
      clientEmail = saJson.client_email;
      privateKey = saJson.private_key;
    } catch (e) {
      console.warn('⚠️ Could not parse GOOGLE_SERVICE_ACCOUNT_JSON:', e.message);
    }
  }

  if (!clientEmail || !privateKey) {
    console.warn('⚠️ Google Sheets credentials missing (GOOGLE_SERVICE_ACCOUNT_JSON or GOOGLE_SERVICE_ACCOUNT_EMAIL / GOOGLE_PRIVATE_KEY). Skipping Sheet append.');
    return;
  }

  try {
    const accessToken = await getGoogleAccessToken(clientEmail, privateKey);

    // Columns:
    // 1. Timestamp (date and time the lead was generated)
    // 2. First Name
    // 3. Last Name
    // 4. Date of Birth
    // 5. Gender
    // 6. State
    // 7. Phone Number
    // 8. Email Address
    // 9. Sticky Note
    // 10. Routed To (which agent's DigitalBGA account this lead was sent to)
    const timestamp = formatSheetTimestamp(new Date());
    const rowValues = [
      timestamp,
      leadData.firstName || '',
      leadData.lastName || '',
      leadData.formattedDob || leadData.dob || '',
      leadData.gender || 'Male',
      leadData.rawState || '',
      leadData.cleanPhone || leadData.phone || '',
      leadData.email || '',
      leadData.stickyNote || '',
      leadData.routedTo || ''
    ];

    const appendUrl = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(range)}:append?valueInputOption=USER_ENTERED`;

    const sheetsRes = await fetch(appendUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        majorDimension: 'ROWS',
        values: [rowValues]
      })
    });

    const sheetsData = await sheetsRes.json();
    if (!sheetsRes.ok) {
      throw new Error(`Google Sheets API Error [${sheetsRes.status}]: ${JSON.stringify(sheetsData)}`);
    }

    console.log('📊 [GOOGLE SHEETS DISPATCH] Row successfully appended to Google Sheet:', sheetsData.updates || sheetsData);
  } catch (err) {
    // Non-blocking error handling: log error but DO NOT block or fail DigitalBGA submission
    console.error('❌ [GOOGLE SHEETS DISPATCH ERROR] Failed to append lead to Google Sheet:', err.message || err);
  }
}

// Posts a lead to the Digital Senior Benefits inbound-lead API (form encoded).
// Returns { ok, status, data }.
async function postInboundLead(payload) {
  const formBody = new URLSearchParams();
  Object.entries(payload).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') formBody.append(key, value);
  });
  const res = await fetch('https://api.crm.digitalseniorbenefits.com/inbound-lead/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: formBody.toString()
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch (e) { data = { message: text }; }
  return { ok: res.ok, status: res.status, data };
}

module.exports = { STATE_CODE_MAP, formatSheetTimestamp, getNumericStateCode, getGoogleAccessToken, appendLeadToGoogleSheet, postInboundLead };
