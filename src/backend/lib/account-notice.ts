import type { TcsContext } from "./http.ts";
import { jsonError } from "./http.ts";

const NOTICES = {
  unavailable: {
    status: 503,
    code: "unavailable",
    message: "the sign-in service does not answer",
    ja: [
      "ログインを確認できませんでした",
      "ログインのサービスから応答がありません。何も変更されていません。アプリの一覧は、このまま見られます。",
      "もう一度試す",
    ],
    en: [
      "Your sign-in could not be checked",
      "The sign-in service does not answer. Nothing was changed. You can still browse the apps.",
      "Try again",
    ],
  },
  incomplete: {
    status: 400,
    code: "invalid_argument",
    message: "",
    ja: [
      "ログインを完了できませんでした",
      "ブラウザーが Cookie を返さなかったか、時間がかかりすぎました。このサイトの Cookie を許可して、もう一度ログインしてください。",
      "ログイン",
    ],
    en: [
      "The sign-in was not completed",
      "Your browser did not return the cookies of this sign-in, or it took too long. Allow cookies for this site, then sign in again.",
      "Sign in",
    ],
  },
  refused: {
    status: 401,
    code: "unauthenticated",
    message: "login failed",
    ja: [
      "ログインできませんでした",
      "もう一度ログインするか、別のアカウントを使ってください。",
      "ログイン",
    ],
    en: [
      "You could not be signed in",
      "Sign in again, or use another account.",
      "Sign in",
    ],
  },
} as const;

const STYLE =
  ":root{color-scheme:light dark}" +
  "body{margin:0;padding:1rem;background:light-dark(#f7f7f8,#0a0a0a);font:1rem/1.6 system-ui,sans-serif}" +
  "main{max-width:28rem;margin:12vh auto 0;padding:1.5rem;border:1px solid light-dark(#e4e4e7,#262626);border-radius:16px;background:light-dark(#fff,#141414)}" +
  "h1{margin:0;font-size:1.3rem;line-height:1.35}" +
  "a{display:inline-block;margin-right:1rem;padding:.5rem 0;color:inherit}" +
  ".main{padding:.5rem 1.1rem;border-radius:10px;background:#d32f24;color:#fff;font-weight:700;text-decoration:none}";

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/gu, (char) => `&#${char.charCodeAt(0)};`);

/**
 * A sign-in that did not work. A program gets the error envelope. A person gets
 * a page that leads on: pages send them through the sign-in on their own.
 */
export function accountNotice(
  c: TcsContext,
  kind: keyof typeof NOTICES,
  returnTo: string,
  message?: string,
): Response {
  const notice = NOTICES[kind];
  const headers = {
    "cache-control": "no-store",
    ...(notice.status === 503 ? { "retry-after": "60" } : {}),
  };
  if (!c.req.header("accept")?.includes("text/html")) {
    const response = jsonError(
      c,
      notice.status,
      notice.code,
      message ?? notice.message,
    );
    for (const [name, value] of Object.entries(headers))
      response.headers.set(name, value);
    return response;
  }
  const lang = /^en(?:[-,;]|$)/iu.test(c.req.header("accept-language") ?? "")
    ? "en"
    : "ja";
  const [title, text, action] = notice[lang];
  const login = `/account/login?return=${encodeURIComponent(returnTo)}`;
  const browse = lang === "en" ? "Browse the apps" : "アプリの一覧へ";
  return new Response(
    `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>${STYLE}</style></head><body><main><h1>${title}</h1><p>${text}</p><p><a class="main" href="${escapeHtml(login)}">${action}</a><a href="/">${browse}</a></p></main></body></html>`,
    {
      status: notice.status,
      headers: { "content-type": "text/html; charset=utf-8", ...headers },
    },
  );
}
