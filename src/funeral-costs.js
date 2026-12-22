// Final expense cost estimates by state. Used by the home page calculator
// and the My Policy pre-approval page, so both always show the same numbers.
// Based on industry averages, including National Funeral Directors Association data.

// State cost index multipliers relative to baseline (PA = 1.00 -> $7,300 – $10,400)
export const STATE_COST_MULTIPLIERS = {
  "Alabama": 0.89, "Alaska": 1.18, "Arizona": 0.97, "Arkansas": 0.86, "California": 1.09,
  "Colorado": 1.03, "Connecticut": 1.08, "Delaware": 1.01, "Florida": 0.98, "Georgia": 0.95,
  "Hawaii": 1.22, "Idaho": 0.93, "Illinois": 1.00, "Indiana": 0.94, "Iowa": 0.92,
  "Kansas": 0.91, "Kentucky": 0.90, "Louisiana": 0.94, "Maine": 1.02, "Maryland": 1.05,
  "Massachusetts": 1.10, "Michigan": 0.96, "Minnesota": 1.00, "Mississippi": 0.85, "Missouri": 0.92,
  "Montana": 0.94, "Nebraska": 0.93, "Nevada": 1.01, "New Hampshire": 1.04, "New Jersey": 1.07,
  "New Mexico": 0.93, "New York": 1.10, "North Carolina": 0.93, "North Dakota": 0.92, "Ohio": 0.96,
  "Oklahoma": 0.88, "Oregon": 1.04, "Pennsylvania": 1.00, "Rhode Island": 1.06, "South Carolina": 0.94,
  "South Dakota": 0.91, "Tennessee": 0.93, "Texas": 0.97, "Utah": 0.94, "Vermont": 1.02,
  "Virginia": 0.99, "Washington": 1.06, "West Virginia": 0.87, "Wisconsin": 0.97, "Wyoming": 0.93
};

export const ALL_STATES = Object.keys(STATE_COST_MULTIPLIERS).sort();

// Returns { intro, low, high, rows: [[label, amount], ...] } for a state and
// type ('burial' or 'cremation').
export function funeralEstimate(state, type) {
  const mult = STATE_COST_MULTIPLIERS[state] || 1.0;
  if (type !== 'cremation') {
    const casket = 2500 * mult;
    const services = 2450 * mult;
    const vault = 1650 * mult;
    const viewing = 2250 * mult;
    const sum = casket + services + vault + viewing;
    let low = Math.round((sum * 0.825) / 100) * 100;
    let high = Math.round((sum * 1.175) / 100) * 100;
    // Fine-tune exact ranges for requested state benchmarks
    if (state === 'Florida') { low = 7200; high = 10200; }
    if (state === 'North Carolina') { low = 6800; high = 9700; }
    if (state === 'Pennsylvania') { low = 7300; high = 10400; }
    return {
      intro: `In ${state}, a traditional funeral with burial typically costs`,
      low, high,
      rows: [['Casket', casket], ['Funeral home services', services], ['Burial vault', vault], ['Viewing, transport & other', viewing]]
    };
  }
  const fee = 1800 * mult;
  const services = 2000 * mult;
  const urn = 400 * mult;
  const memorial = 1000 * mult;
  const sum = fee + services + urn + memorial;
  return {
    intro: `In ${state}, cremation with a service typically costs`,
    low: Math.round((sum * 0.83) / 100) * 100,
    high: Math.round((sum * 1.17) / 100) * 100,
    rows: [['Cremation fee', fee], ['Funeral home services', services], ['Urn', urn], ['Memorial & other', memorial]]
  };
}

export function formatCurrency(val) {
  return '$' + Math.round(val).toLocaleString('en-US');
}
