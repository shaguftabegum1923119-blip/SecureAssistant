'use strict';
// Token and search prices come from config/ai_pricing.json (editable, no code change needed).
const cfg = require('./config/ai_pricing.json');

const round6 = n => Math.round(n * 1e6) / 1e6;

// USD cost of one AI call from the token counts the provider returned.
// searchCount = Google Search queries the call used. paidSearches = how many of them are beyond the free monthly
// amount (null = count them all as paid, the safe guess).
function estimateCostUsd(model, inputTokens, outputTokens, searchCount = 0, paidSearches = null) {
  const m = cfg.models[model];
  if (!m) return 0;
  const inTok = Math.max(0, Number(inputTokens) || 0), outTok = Math.max(0, Number(outputTokens) || 0);
  let inP = m.inputPerM, outP = m.outputPerM;
  if (m.longPromptTokens && inTok > m.longPromptTokens) { inP = m.longInputPerM; outP = m.longOutputPerM; }
  let usd = (inTok * inP + outTok * outP) / 1e6;
  const n = Math.max(0, Number(searchCount) || 0);
  if (n > 0 && model === 'gemini') {
    const paid = paidSearches == null ? n : Math.max(0, Math.min(Number(paidSearches) || 0, n));
    usd += paid * cfg.search.gemini.perThousandUsd / 1000;
  }
  return round6(usd);
}

module.exports = { cfg, estimateCostUsd };
