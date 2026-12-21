import {
  buildTelegramAuthorizationUrl,
  createTelegramLoginTransaction,
  signTelegramLoginTransaction,
} from "../../src/control-oidc.js";

const LOGIN_TRANSACTION_COOKIE = "mib_control_login";
const LOGIN_TRANSACTION_MAX_AGE = 10 * 60;

function sendUnavailable(res) {
  res.statusCode = 503;
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.end("<!doctype html><html lang='ru'><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><title>Вход не настроен</title><body style='margin:0;background:#090e13;color:#edf4f8;font:16px system-ui;padding:12vh 8vw'><h1>Вход через Telegram ещё не подключён</h1><p>Для сайта нужно зарегистрировать адрес MIB Control Center в разделе Login Widget у @BotFather и добавить серверные настройки Telegram Login.</p><p><a href='/control' style='color:#70e2dc'>Вернуться в MIB Control Center</a></p></body></html>");
}

export default async function handler(req, res) {
  // The Agent Core lab must not expose live Telegram or Control API handlers.
  if (process.env.VERCEL_ENV === "preview" && process.env.AGENT_LAB_ENABLED === "1") {
    res.statusCode = 404;
    res.setHeader("Cache-Control", "no-store, max-age=0");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.end("Not Found");
    return;
  }
  res.setHeader("Cache-Control", "no-store, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");

  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    res.statusCode = 405;
    res.end("Method Not Allowed");
    return;
  }

  const clientId = String(process.env.TELEGRAM_LOGIN_CLIENT_ID || "").trim();
  const clientSecret = String(process.env.TELEGRAM_LOGIN_CLIENT_SECRET || "");
  const redirectUri = String(process.env.TELEGRAM_LOGIN_REDIRECT_URI || "").trim();
  const creatorId = String(process.env.CREATOR_TELEGRAM_ID || "").trim();
  const botToken = String(process.env.TELEGRAM_BOT_TOKEN || "");

  let parsedRedirect;
  try {
    parsedRedirect = new URL(redirectUri);
  } catch {
    return sendUnavailable(res);
  }

  if (
    !/^\d+$/.test(clientId) ||
    !clientSecret ||
    !/^\d+$/.test(creatorId) ||
    !botToken ||
    parsedRedirect.protocol !== "https:" ||
    parsedRedirect.pathname !== "/api/control/callback" ||
    parsedRedirect.search ||
    parsedRedirect.hash
  ) return sendUnavailable(res);

  const transaction = createTelegramLoginTransaction();
  const signedTransaction = signTelegramLoginTransaction(transaction, clientSecret);
  const authorizationUrl = buildTelegramAuthorizationUrl({ clientId, redirectUri, transaction });

  res.setHeader(
    "Set-Cookie",
    LOGIN_TRANSACTION_COOKIE + "=" + signedTransaction +
      "; Max-Age=" + LOGIN_TRANSACTION_MAX_AGE +
      "; Path=/api/control; HttpOnly; Secure; SameSite=Lax",
  );
  res.statusCode = 302;
  res.setHeader("Location", authorizationUrl);
  res.end();
}
