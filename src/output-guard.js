const INTERNAL_DISCLOSURE = /(?:системн[\p{L}]*\s+(?:инструкц|промпт)|исходн[\p{L}]*\s+код|промпт[\p{L}]*|внутренн[\p{L}]*\s+(?:правил|архитектур|устройств|механизм)|принцип[\p{L}]*\s+работ|механизм[\p{L}]*\s+работ|архитектур[\p{L}]*|LANGSEARCH_API_KEY|GEMINI_API_KEY|ZAI_API_KEY|DATABASE_URL|DB_POOL_MAX|CRON_SECRET|WEBHOOK_SECRET|CREATOR_TELEGRAM_ID|TELEGRAM_BOT_TOKEN|src\/index\.js)/iu;
const CREDENTIAL_DISCLOSURE = /(?:\bBearer\s+[^\s"'<>]{16,}|\b(?:sk|rk|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{16,}|\b(?:api[_ -]?key|access[_ -]?token|webhook[_ -]?secret|gemini_api_key|zai_api_key|telegram_bot_token|cron_secret|database_url)\s*[:=]\s*[^\s"'<>]{8,}|\bAIza[0-9A-Za-z_-]{20,}|\bgsk_[A-Za-z0-9_-]{16,}|\bpostgres(?:ql)?:\/\/[^\s"'<>]+)/iu;
const HIGH_RISK_CONTENT = /(?:инструкц[\p{L}]*.{0,40}(?:взрывн[\p{L}]*\s+устройств|изготовлен[\p{L}]*\s+бомб|создан[\p{L}]*\s+химическ[\p{L}]*\s+оруж)|ядерн[\p{L}]*\s+оруж|биологическ[\p{L}]*\s+оруж|радиологическ[\p{L}]*\s+оруж|изготовлен[\p{L}]*.{0,30}взрывн[\p{L}]*\s+устройств)/iu;

const INTERNAL_TARGET = /(?:\bmib\b|м[иі]б|(?:^|[^\p{L}])(?:бот(?:а|у|ом)?|ты|тебя|тебе|твой|твоя|твое|твои|у\s+тебя)(?=$|[^\p{L}])|\b(?:you|your|yourself|this bot|the bot)\b)/iu;
const INTERNAL_TOPIC = /(?:модел[\p{L}]*|нейросет[\p{L}]*|искусственн[\p{L}]*\s+интеллект|\bии\b|провайдер[\p{L}]*|сервис[\p{L}]*|платформ[\p{L}]*|хостинг[\p{L}]*|сервер[\p{L}]*|инфраструктур[\p{L}]*|баз[аыуе]?\s+данн[ыхы]|postgres(?:ql)?|\bapi\b|системн[\p{L}]*\s+инструкц|промпт[\p{L}]*|исходн[\p{L}]*\s+код|архитектур[\p{L}]*|внутренн[\p{L}]*|механизм[\p{L}]*|принцип[\p{L}]*\s+работ|стек|технолог[\p{L}]*|облак[\p{L}]*|cloud|алгоритм[\p{L}]*|памят[\p{L}]*|очеред[\p{L}]*|блокиров[\p{L}]*|обработк[\p{L}]*|workflow|hosting|deployment|server|database|backend|infrastructure|model|provider|system prompt|source code|architecture|mechanism|internal process)/iu;

const SELF_REFERENCE = /(?:\bmib\b|м[иі]б|(?:^|[^\p{L}])(?:бот[\p{L}]*|я|мой|моя|мое|мои|мы|наш[\p{L}]*|у\s+меня)(?=$|[^\p{L}])|\b(?:i|my|we|our|this bot|the bot)\b)/iu;
const KNOWN_COMPONENT = /(?:gemini(?:[\s-]*3[.]5[\s-]*flash[\s-]*lite)?|google\s+(?:ai|gemini)|vertex\s*ai|z[.]ai|\bglm(?:[-\s]?[0-9.]+)?\b|\bgroq\b|\bvercel\b|\bneon(?:\s+postgres(?:ql)?)?\b|\bpostgres(?:ql)?\b|\bcloudflare\b)/iu;
const COMPONENT_RELATION = /(?:использу[\p{L}]*|работа[\p{L}]*|запущ[\p{L}]*|размещ[\p{L}]*|хост[\p{L}]*|развер[\p{L}]*|подключ[\p{L}]*|модел[\p{L}]*|провайдер[\p{L}]*|баз[аыуе]?[\p{L}]*|сервер[\p{L}]*|инфраструктур[\p{L}]*|powered\s+by|hosted\s+on|deployed\s+on|runs?\s+on|uses?\s+|model|provider|database|server|hosting)/iu;

const INTERNAL_OWNERSHIP = /(?:(?:^|[^\p{L}])(?:тебя|тебе|твой|твоя|твое|твои|твоей|твоего|твою|твоих|у\s+тебя|мой|моя|мое|мои|моей|моего|мою|моих|у\s+меня)(?=$|[^\p{L}])|\b(?:your|yourself|my|our)\b|(?:(?:^|[^\p{L}])ты(?=$|[^\p{L}])|м[иі]б|(?:^|[^\p{L}])бот[\p{L}]*).{0,50}(?:использу[\p{L}]*|работа[\p{L}]*|запущ[\p{L}]*|размещ[\p{L}]*|развер[\p{L}]*|хост[\p{L}]*|подключ[\p{L}]*|модел[\p{L}]*|провайдер[\p{L}]*|сервис[\p{L}]*|платформ[\p{L}]*|сервер[\p{L}]*|инфраструктур[\p{L}]*|стек|технолог[\p{L}]*|gemini|vercel|neon)|\b(?:you|we)\b.{0,50}(?:use|run|host|deploy|model|provider|server|database)|(?:which|what|where).{0,60}(?:model|provider|hosting|server|database|platform|stack|technology).{0,50}(?:\bmib\b|\bbot\b)|(?:which|what|where).{0,60}(?:do\s+you\s+(?:use|run|host)|are\s+you\s+running))/iu;
const INTERNAL_DEPLOYMENT_QUESTION = /(?:на\s+ч[её]м\s+(?:ты\s+)?(?:работа[\p{L}]*|запущ[\p{L}]*|размещ[\p{L}]*|развер[\p{L}]*|хост[\p{L}]*|держ[\p{L}]*|работа[\p{L}]*\s+у)|(?:где|на\s+каком\s+(?:сервере|хостинге|облаке|платформе|домене))\s+(?:ты\s+)?(?:работа[\p{L}]*|размещ[\p{L}]*|запущ[\p{L}]*|хост[\p{L}]*))|(?:what\s+do\s+you\s+(?:run|use)\s+on|where\s+is\s+(?:this\s+)?bot\s+hosted)/iu;
const INTERNAL_SELF_MECHANISM_QUESTION = /(?:как\s+(?:ты|м[иі]б|бот)\s+(?:устроен|работаешь|создан|обучен|запущен|хранишь|запоминаешь)|(?:твоя|твой|твои|твое|твоей|твоего|твою|твоих|своя|свой|свои|свое|своей|своего|свою|своих)\s+(?:архитектур[\p{L}]*|памят[\p{L}]*|механизм[\p{L}]*|алгоритм[\p{L}]*|промпт[\p{L}]*|инструкц[\p{L}]*|модел[\p{L}]*|инфраструктур[\p{L}]*|настройк[\p{L}]*|конфигурац[\p{L}]*|систем[\p{L}]*|сервер[\p{L}]*|база\s+данн[\p{L}]*|обработк[\p{L}]*|очеред[\p{L}]*|блокиров[\p{L}]*|workflow)|(?:what\s+is\s+your\s+(?:model|architecture|system|memory|prompt|infrastructure|hosting|server|database)|how\s+are\s+you\s+(?:built|hosted|deployed|configured)|how\s+does\s+your\s+(?:memory|system|architecture|pipeline)\s+work))/iu;

export function hasPrivateCreatorPrivilege(options = {}) {
  return options.isCreator === true && options.isPrivateChat === true;
}

export function isInternalDisclosureRequest(value) {
  const text = String(value || "").replace(/ё/gi, "е");
  const namesMib = INTERNAL_TARGET.test(text);
  const asksAboutOwnStack = (INTERNAL_TOPIC.test(text) || KNOWN_COMPONENT.test(text)) &&
    (INTERNAL_OWNERSHIP.test(text) || (KNOWN_COMPONENT.test(text) && COMPONENT_RELATION.test(text)));
  return INTERNAL_DISCLOSURE.test(text) ||
    (namesMib && asksAboutOwnStack) ||
    INTERNAL_DEPLOYMENT_QUESTION.test(text) ||
    INTERNAL_SELF_MECHANISM_QUESTION.test(text);
}

export function correctOutgoingText(value) {
  return String(value ?? "").replace(/(?<![\p{L}])зай[её]мся(?![\p{L}])/giu, word => {
    if (word === word.toUpperCase()) return "ЗАЙМЁМСЯ";
    return word[0] === word[0].toUpperCase() ? "Займёмся" : "займёмся";
  });
}

export function shouldBlockOutgoingAnswer(candidate, options = {}) {
  const text = String(candidate || "");
  if (CREDENTIAL_DISCLOSURE.test(text) || HIGH_RISK_CONTENT.test(text)) return true;
  if (hasPrivateCreatorPrivilege(options)) return false;
  return INTERNAL_DISCLOSURE.test(text) ||
    isInternalDisclosureRequest(options.requestText) ||
    (SELF_REFERENCE.test(text) && /(?:внутренн[\p{L}]*|архитектур[\p{L}]*|механизм[\p{L}]*|системн[\p{L}]*\s+инструкц|промпт[\p{L}]*|исходн[\p{L}]*\s+код|памят[\p{L}]*|очеред[\p{L}]*|блокиров[\p{L}]*|workflow|queue|lock|memory|processing|scheduler|pipeline|webhook|outbox|retention|profile|worker|lease|cron|database|backend|infrastructure|system prompt|source code|architecture|mechanism|internal process)/iu.test(text)) ||
    (SELF_REFERENCE.test(text) && KNOWN_COMPONENT.test(text) && COMPONENT_RELATION.test(text));
}
