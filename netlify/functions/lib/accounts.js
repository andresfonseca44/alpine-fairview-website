// CRM accounts the client portal searches. Each is a separate Digital Senior
// Benefits CRM login with its own API token (set in Netlify env vars).
// A client is shown the agent of the CRM account their policy lives in; their
// change requests are emailed (from the client's own email app) to that agent.
//
// To add another agent: add an entry here, set its token env var (and its
// inbound-lead API user/key env vars) in Netlify,
// and put their photo in public/agents/.

const ANDRES_EMAIL = 'andres@alpinefairview.com';

const ACCOUNTS = [
  {
    id: 'af',
    tokenEnv: 'DSB_MCP_TOKEN',
    // inbound-lead API login, used to add family member leads to this CRM
    leadUserEnv: 'DIGITALBGA_API_USER',
    leadKeyEnv: 'DIGITALBGA_API_KEY',
    agent: {
      name: 'Andres Fonseca',
      title: 'Broker Manager, Alpine Fairview',
      phone: '773-800-0116',
      email: ANDRES_EMAIL,
      photo: '/agents/andres-fonseca.jpg'
    }
  },
  {
    id: 'ty',
    tokenEnv: 'DSB_MCP_TOKEN_TY',
    leadUserEnv: 'TY_DBGA_API_USER',
    leadKeyEnv: 'TY_DBGA_API_KEY',
    agent: {
      name: 'Ty Odle',
      title: 'Licensed Agent, Alpine Fairview',
      phone: '(805) 340-6900',
      email: 'tysinsurance@gmail.com',
      photo: null   // add e.g. '/agents/ty-odle.jpg' once there's a photo
    }
  }
];

const token = (acct) => (process.env[acct.tokenEnv] || '').trim();

// Accounts that have a token configured.
const activeAccounts = () => ACCOUNTS.filter((a) => token(a));

const accountById = (id) => ACCOUNTS.find((a) => a.id === id) || null;

// Agent details safe to send to the browser (no nulls).
function publicAgent(acct) {
  const a = acct.agent;
  const out = { id: acct.id, name: a.name, title: a.title };
  if (a.phone) out.phone = a.phone;
  if (a.email) out.email = a.email;
  if (a.photo) out.photo = a.photo;
  return out;
}

module.exports = { ACCOUNTS, activeAccounts, accountById, token, publicAgent };
