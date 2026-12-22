// Gives the My Policy page (plain inline script) the same final expense cost
// data the home page uses.
import { ALL_STATES, funeralEstimate, formatCurrency } from './funeral-costs.js';

window.FuneralCosts = { ALL_STATES, funeralEstimate, formatCurrency };
document.dispatchEvent(new Event('funeral-costs-ready'));
