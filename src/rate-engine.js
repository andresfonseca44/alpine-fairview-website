// WHOLE LIFE RATE CALCULATION ENGINE (shared by the home page quiz and the
// family member quote in My Policy). Returns an ESTIMATED monthly premium.
// Internal Reference Benchmark Rates:
// Male Non-Smoker ($10k): 40yr: $20.78 | 50yr: $28.18 | 60yr: $41.26 | 70yr: $69.48 | 80yr: $137.23 | 85yr: $190.24
// 70yr Female Smoker: $10k -> $73.18/mo | $20k -> $141.72/mo
// 70yr Male Smoker:   $10k -> $98.31/mo | $20k -> $193.99/mo

export function calculateQuoteRate(age, gender, coverage, isSmoker) {
  const kUnits = (coverage || 10000) / 1000;

  // Anchor exact user reference benchmarks for Age 70 Smoker
  if (age === 70 && isSmoker) {
    if (gender === 'Female') {
      // $10k -> $73.18 | $20k -> $141.72 (Linear slope: $6.854/k + $4.64 policy fee)
      return Math.max(5.00, (kUnits * 6.854) + 4.64);
    } else {
      // $10k -> $98.31 | $20k -> $193.99 (Linear slope: $9.568/k + $2.63 policy fee)
      return Math.max(5.00, (kUnits * 9.568) + 2.63);
    }
  }

  // General rate calculation for non-smokers and all other ages
  let baseRateK = 2.328;
  if (age <= 40) {
    baseRateK = 2.328 * (1 - (40 - Math.max(18, age)) * 0.012);
  } else if (age <= 50) {
    const t = (age - 40) / 10;
    baseRateK = 2.328 + t * (3.068 - 2.328);
  } else if (age <= 60) {
    const t = (age - 50) / 10;
    baseRateK = 3.068 + t * (4.376 - 3.068);
  } else if (age <= 70) {
    const t = (age - 60) / 10;
    baseRateK = 4.376 + t * (7.198 - 4.376);
  } else if (age <= 75) {
    const t = (age - 70) / 5;
    baseRateK = 7.198 + t * (9.7424 - 7.198);
  } else if (age <= 80) {
    const t = (age - 75) / 5;
    baseRateK = 9.7424 + t * (13.973 - 9.7424);
  } else if (age <= 85) {
    const t = (age - 80) / 5;
    baseRateK = 13.973 + t * (19.274 - 13.973);
  } else {
    const extraYears = age - 85;
    baseRateK = 19.274 + extraYears * 1.45;
  }

  if (gender === 'Female') {
    baseRateK *= 0.84;
  }

  if (isSmoker) {
    // Smoker rate multiplier relative to age 70 benchmark
    const smokerFactor = gender === 'Female' ? 1.1336 : 1.3293;
    baseRateK *= smokerFactor;
    const policyFee = gender === 'Female' ? 4.64 : 2.63;
    return Math.max(5.00, (kUnits * baseRateK) + policyFee);
  } else {
    let total = (kUnits * baseRateK) - 2.50;
    return Math.max(5.00, total);
  }
}
