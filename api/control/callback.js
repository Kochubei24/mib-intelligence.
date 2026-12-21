import { timingSafeEqual } from "node:crypto";
import {
  CONTROL_SESSION_COOKIE,
  CONTROL_SESSION_TTL_SECONDS,
  createControlSessionForUser,
} from "../../src/control-auth.js";
import { verifyTelegramLoginTransaction, verifyTelegramIdToken } from "../../src/control-oidc.js";
import { getDatabase } from "../../src/vercel-runtime.js";
import { saveControlSession } from "../../src/control-session-store.js";

const LOGIN_TRANSACTION_COOKIE = "mib_control_login";

function sendError(res, statusCode, title, message) {
  res.statusCode = statusCode;
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store, private");
  res.setHeader("Content-Security-Policy", "default-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.end("<!doctype html><html lang='ru'><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><title>" +
    title + "</title><body style='margin:0;background:#090e13;color:#edf4f8;font:16px system-ui;padding:12vh 8vw'><h1>" +
    title + "</h1><p>" + message + "</p><p><a href='/control' style='color:#70e2dc'>Вернуться в MIB Control Center</a></p></body></html>");
}

function getCookie(req, name) {
  const header = String(req.headers?.cookie || "");
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return "";
}

function clearLoginCookie() {
  return LOGIN_TRANSACTION_COOKIE + "=; Max-Age=0; Path=/api/control; HttpOnly; Secure; SameSite=Lax";
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ""));
  const b = Buffer.from(String(right || ""));
  return a.length === b.length && timingSafeEqual(a, b);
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
  res.setHeader("Content-Security-Policy", "default-src 'none'; base-uri 'none'; frame-ancestors 'none'");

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
  const transaction = verifyTelegramLoginTransaction(getCookie(req, LOGIN_TRANSACTION_COOKIE), clientSecret);
  const query = new URL(req.url || "/", "https://mib-control.invalid").searchParams;
  const code = query.get("code") || "";
  const state = query.get("state") || "";

  if (
    !transaction ||
    !safeEqual(transaction.state, state) ||
    !/^\d+$/.test(clientId) ||
    !clientSecret ||
    !/^\d+$/.test(creatorId) ||
    !botToken ||
    !redirectUri ||
    !code ||
    code.length > 4096
  ) {
    res.setHeader("Set-Cookie", clearLoginCookie());
    return sendError(res, 401, "Не удалось подтвердить вход", "Ссылка авторизации недействительна или устарела. Начни вход заново.");
  }

  try {
    const tokenResponse = await fetch("https://oauth.telegram.org/token", {
      method: "POST",
      headers: {
        Authorization: "Basic " + Buffer.from(clientId + ":" + clientSecret).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: transaction.codeVerifier,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!tokenResponse.ok) throw new Error("Telegram token exchange failed.");
    const tokenData = await tokenResponse.json();
    if (typeof tokenData?.id_token !== "string") throw new Error("Telegram ID token is missing.");

    const user = await verifyTelegramIdToken(tokenData.id_token, {
      clientId,
      creatorId,
      nonce: transaction.nonce,
    });
    if (!user) {
      res.setHeader("Set-Cookie", clearLoginCookie());
      return sendError(res, 403, "Доступ не разрешён", "Эта Telegram-учётная запись не имеет прав Творца.");
    }

    const session = createControlSessionForUser(user.userId, { botToken, creatorId });
    if (!session) throw new Error("Could not issue creator session.");
    const db = await getDatabase(process.env);
    await saveControlSession(db, session, user.userId, req.headers?.["user-agent"]);

    res.setHeader("Set-Cookie", [
      clearLoginCookie(),
      CONTROL_SESSION_COOKIE + "=" + session.token +
        "; Max-Age=" + CONTROL_SESSION_TTL_SECONDS +
        "; Path=/api/control; HttpOnly; Secure; SameSite=Strict",
    ]);
    res.statusCode = 302;
    res.setHeader("Location", "/control");
    res.end();
  } catch {
    res.setHeader("Set-Cookie", clearLoginCookie());
    return sendError(res, 502, "Telegram не завершил вход", "Не удалось проверить авторизацию. Попробуй начать вход заново.");
  }
}
