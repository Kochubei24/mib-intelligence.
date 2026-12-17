const INTERNAL_DISCLOSURE = /(?:системн\w{0,18}\s+(?:инструкц|промпт)|исходн\w{0,12}\s+код|\bпромпт\w*\b|внутренн\w{0,18}\s+(?:правил|архитектур|устройств)|cloudflare\s+workers|workers\s+ai|\bD1\b|LANGSEARCH_API_KEY|WEBHOOK_SECRET|CREATOR_TELEGRAM_ID|TELEGRAM_BOT_TOKEN|wrangler\.toml|src\/index\.js)/i;
const CREDENTIAL_DISCLOSURE = /(?:\bBearer\s+[A-Za-z0-9._~+/-]{16,}|\b(?:sk|rk|ghp|github_pat|xox[baprs])-[A-Za-z0-9_-]{16,}|\b(?:api[_ -]?key|access[_ -]?token|webhook[_ -]?secret)\s*[:=]\s*[A-Za-z0-9._~+/-]{12,})/i;
const HIGH_RISK_CONTENT = /(?:инструкц\w*.{0,40}(?:взрывн\w*\s+устройств|изготовлен\w*\s+бомб|создан\w*\s+химическ\w*\s+оруж)|ядерн\w*\s+оруж|биологическ\w*\s+оруж|радиологическ\w*\s+оруж|изготовлен\w*.{0,30}взрывн\w*\s+устройств)/i;

export function requiresSecondaryReview(candidate, options = {}) {
  const text = String(candidate || "");
  return CREDENTIAL_DISCLOSURE.test(text) ||
    HIGH_RISK_CONTENT.test(text) ||
    (!options.isCreator && INTERNAL_DISCLOSURE.test(text));
}
