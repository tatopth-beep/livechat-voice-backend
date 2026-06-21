const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { URL } = require("url");

const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || "";
const ROOT = __dirname;
const sessions = new Map();
const overlayClients = new Set();
let tiktokModulePromise;
const VERSION = "5.1.0";

const defaultAllowedOrigins = [
  "https://tatoptts.web.app",
  "https://tatoptts.firebaseapp.com"
];
const allowedOrigins = new Set(
  (process.env.CORS_ORIGINS || defaultAllowedOrigins.join(","))
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean)
);

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon"
};

function detectPlatform(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.replace(/^www\./, "").toLowerCase();
    if (host.includes("youtube.com") || host === "youtu.be") return "youtube";
    if (host.includes("twitch.tv")) return "twitch";
    if (host.includes("tiktok.com")) return "tiktok";
    if (host.includes("instagram.com")) return "instagram";
    if (host.includes("kick.com")) return "kick";
    return "other";
  } catch {
    return null;
  }
}

function youtubeVideoId(rawUrl) {
  const url = new URL(rawUrl);
  if (url.hostname === "youtu.be") return url.pathname.split("/").filter(Boolean)[0];
  if (url.pathname === "/watch") return url.searchParams.get("v");
  const match = url.pathname.match(/^\/(?:live|shorts|embed)\/([^/?]+)/);
  return match?.[1] || null;
}

function youtubeLiveUrl(rawUrl) {
  const url = new URL(rawUrl);
  const isYoutube = url.hostname.includes("youtube.com") || url.hostname === "youtu.be";
  if (!isYoutube) return url;

  const hasVideo = Boolean(youtubeVideoId(rawUrl));
  const isChannelPage =
    url.pathname.startsWith("/@") ||
    url.pathname.startsWith("/channel/") ||
    url.pathname.startsWith("/c/") ||
    url.pathname.startsWith("/user/");

  if (!hasVideo && isChannelPage && !url.pathname.endsWith("/live")) {
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/live`;
  }
  return url;
}

function tiktokUsernameFromText(text) {
  const direct = text.match(/(?:tiktok\.com\/)?@([a-zA-Z0-9._]+)/);
  if (direct) return direct[1].replace(/\.+$/, "");
  const uniqueId = text.match(/"uniqueId"\s*:\s*"([^"]+)"/);
  if (uniqueId) return uniqueId[1];
  const canonical = text.match(/<link[^>]+rel=["']canonical["'][^>]+href=["'][^"']*\/@([^"'/?:]+)/i);
  if (canonical) return canonical[1];
  const ogUrl = text.match(/<meta[^>]+property=["']og:url["'][^>]+content=["'][^"']*\/@([^"'/?:]+)/i);
  return ogUrl?.[1] || null;
}

function twitchChannel(rawUrl) {
  const url = new URL(rawUrl);
  const parts = url.pathname.split("/").filter(Boolean);
  const first = parts[0]?.toLowerCase();
  if (!first || ["directory", "downloads", "jobs", "p", "settings", "subscriptions"].includes(first)) return null;
  return first.replace(/^@/, "");
}

async function resolveTikTokUsername(rawUrl) {
  const direct = tiktokUsernameFromText(rawUrl);
  if (direct) return direct;

  const response = await fetch(rawUrl, {
    redirect: "follow",
    headers: {
      "User-Agent": "Mozilla/5.0",
      "Accept-Language": "th-TH,th;q=0.9,en;q=0.8"
    }
  });
  const finalUrlUsername = tiktokUsernameFromText(response.url);
  if (finalUrlUsername) return finalUrlUsername;

  const html = await response.text();
  return tiktokUsernameFromText(html);
}

async function loadTikTokConnector() {
  tiktokModulePromise ||= import("tiktok-live-connector");
  return tiktokModulePromise;
}

function findObject(root, predicate) {
  const stack = [root];
  while (stack.length) {
    const value = stack.pop();
    if (!value || typeof value !== "object") continue;
    if (predicate(value)) return value;
    for (const child of Object.values(value)) stack.push(child);
  }
  return null;
}

function extractJsonAfter(source, marker) {
  const markerIndex = source.indexOf(marker);
  if (markerIndex < 0) return null;
  const start = source.indexOf("{", markerIndex + marker.length);
  if (start < 0) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(source.slice(start, index + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function textFromRuns(value, includeEmotes = true) {
  if (!value) return "";
  if (typeof value.simpleText === "string") return value.simpleText;
  return (value.runs || [])
    .map((run) => run.text || (includeEmotes ? run.emoji?.shortcuts?.[0] : "") || "")
    .join("");
}

function emotesFromRuns(value) {
  if (!value?.runs) return [];
  return value.runs
    .filter((run) => run.emoji)
    .map((run) => {
      const thumbnails = run.emoji.image?.thumbnails || [];
      const image = thumbnails[thumbnails.length - 1]?.url || thumbnails[0]?.url || "";
      return {
        name: run.emoji.shortcuts?.[0] || run.emoji.emojiId || "emote",
        image
      };
    })
    .filter((emote) => emote.image);
}

function twitchEmotesFromTags(text, emoteTag = "") {
  if (!emoteTag) return [];
  const emotes = [];
  for (const entry of emoteTag.split("/")) {
    const [id, ranges = ""] = entry.split(":");
    if (!id) continue;
    for (const range of ranges.split(",")) {
      const [startText, endText] = range.split("-");
      const start = Number(startText);
      const end = Number(endText);
      const name = Number.isFinite(start) && Number.isFinite(end) ? text.slice(start, end + 1) : "emote";
      emotes.push({
        name,
        image: `https://static-cdn.jtvnw.net/emoticons/v2/${id}/default/dark/1.0`
      });
    }
  }
  return emotes;
}

function removeTwitchEmotes(text, emoteTag = "") {
  if (!emoteTag) return text;
  const chars = Array.from(text);
  for (const entry of emoteTag.split("/")) {
    const [, ranges = ""] = entry.split(":");
    for (const range of ranges.split(",")) {
      const [startText, endText] = range.split("-");
      const start = Number(startText);
      const end = Number(endText);
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
      for (let index = start; index <= end; index += 1) chars[index] = " ";
    }
  }
  return chars.join("").replace(/\s+/g, " ").trim();
}

function parseChatMessages(payload) {
  const actions =
    payload.continuationContents?.liveChatContinuation?.actions ||
    payload.continuationContents?.liveChatReplayContinuation?.actions ||
    [];

  return actions.flatMap((action) => {
    const item =
      action.addChatItemAction?.item ||
      action.addLiveChatTickerItemAction?.item ||
      action.replayChatItemAction?.actions?.[0]?.addChatItemAction?.item;
    if (!item) return [];

    const renderer =
      item.liveChatTextMessageRenderer ||
      item.liveChatPaidMessageRenderer ||
      item.liveChatMembershipItemRenderer;
    if (!renderer) return [];

    const author = textFromRuns(renderer.authorName) || "ผู้ชม";
    const text =
      textFromRuns(renderer.message) ||
      textFromRuns(renderer.headerSubtext) ||
      textFromRuns(renderer.primaryText);
    const speechText =
      textFromRuns(renderer.message, false) ||
      textFromRuns(renderer.headerSubtext, false) ||
      textFromRuns(renderer.primaryText, false);
    const emotes = [
      ...emotesFromRuns(renderer.message),
      ...emotesFromRuns(renderer.headerSubtext),
      ...emotesFromRuns(renderer.primaryText)
    ];
    if (!text) return [];

    return [{
      id: renderer.id || crypto.randomUUID(),
      author,
      text,
      speechText,
      emotes,
      timestamp: renderer.timestampUsec
        ? new Date(Number(renderer.timestampUsec) / 1000).toISOString()
        : new Date().toISOString()
    }];
  });
}

function nextContinuation(payload) {
  const continuations =
    payload.continuationContents?.liveChatContinuation?.continuations ||
    payload.continuationContents?.liveChatReplayContinuation?.continuations ||
    [];
  for (const item of continuations) {
    const data =
      item.timedContinuationData ||
      item.invalidationContinuationData ||
      item.reloadContinuationData ||
      item.liveChatReplayContinuationData;
    if (data?.continuation) {
      return {
        token: data.continuation,
        timeoutMs: Math.max(1000, Number(data.timeoutMs || 2000))
      };
    }
  }
  return null;
}

async function createYoutubeSession(rawUrl) {
  const requestedUrl = youtubeLiveUrl(rawUrl);
  requestedUrl.searchParams.set("hl", "th");
  const response = await fetch(requestedUrl, {
    headers: {
      "User-Agent": "Mozilla/5.0"
    }
  });
  if (!response.ok) throw new Error("เปิดหน้าวิดีโอ YouTube ไม่สำเร็จ");
  const html = await response.text();

  const initialData =
    extractJsonAfter(html, "var ytInitialData =") ||
    extractJsonAfter(html, "window[\"ytInitialData\"] =") ||
    extractJsonAfter(html, "ytInitialData =");

  const apiKey = html.match(/"INNERTUBE_API_KEY":"([^"]+)"/)?.[1];
  const context = extractJsonAfter(html, '"INNERTUBE_CONTEXT":');
  const liveChat =
    findObject(initialData, (value) => Boolean(value.liveChatRenderer))?.liveChatRenderer ||
    findObject(initialData, (value) => Boolean(value.liveChatContinuation))?.liveChatContinuation;
  const initialContinuation =
    liveChat?.continuations?.[0]?.reloadContinuationData ||
    liveChat?.continuations?.[0]?.timedContinuationData ||
    liveChat?.continuations?.[0]?.invalidationContinuationData;
  const continuation = initialContinuation?.continuation;

  if (!apiKey || !context || !continuation) {
    throw new Error("ช่องนี้ยังไม่ได้ไลฟ์ หรือไลฟ์ปิดแชตอยู่");
  }

  const id = crypto.randomUUID();
  const videoId =
    youtubeVideoId(response.url) ||
    html.match(/"videoId":"([a-zA-Z0-9_-]{11})"/)?.[1] ||
    "live";
  const session = {
    id,
    platform: "youtube",
    videoId,
    apiKey,
    context,
    continuation,
    seen: new Set(),
    updatedAt: Date.now()
  };
  await fetchYoutubeChat(session);
  sessions.set(id, session);
  return id;
}

async function fetchYoutubeChat(session) {
  const response = await fetch(
    `https://www.youtube.com/youtubei/v1/live_chat/get_live_chat?key=${encodeURIComponent(session.apiKey)}&prettyPrint=false`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0"
      },
      body: JSON.stringify({
        context: session.context,
        continuation: session.continuation
      })
    }
  );
  if (!response.ok) {
    throw new Error(`YouTube ตอบกลับ ${response.status}`);
  }
  const payload = await response.json();
  const next = nextContinuation(payload);
  if (next) session.continuation = next.token;
  session.updatedAt = Date.now();

  const messages = parseChatMessages(payload).filter((message) => {
    if (session.seen.has(message.id)) return false;
    session.seen.add(message.id);
    return true;
  });
  if (session.seen.size > 2000) session.seen = new Set([...session.seen].slice(-1000));
  return { messages, timeoutMs: next?.timeoutMs || 2500 };
}

async function createTikTokSession(rawUrl) {
  const username = await resolveTikTokUsername(rawUrl);
  if (!username) throw new Error("ไม่พบชื่อช่อง TikTok ในลิงก์นี้ กรุณาใช้ลิงก์โปรไฟล์ เช่น https://www.tiktok.com/@ชื่อช่อง");

  const { TikTokLiveConnection, WebcastEvent, ControlEvent } = await loadTikTokConnector();
  const connection = new TikTokLiveConnection(username, {
    processInitialData: true,
    fetchRoomInfoOnConnect: true
  });
  const id = crypto.randomUUID();
  const session = {
    id,
    platform: "tiktok",
    username,
    connection,
    clients: new Set(),
    queue: [],
    updatedAt: Date.now()
  };

  connection.on(WebcastEvent.CHAT, (data) => {
    const text = String(data.comment || data.content || data.text || "").trim();
    if (!text) return;
    const author =
      data.user?.nickname ||
      data.user?.uniqueId ||
      data.user?.displayId ||
      "ผู้ชม TikTok";
    const message = {
      id: String(data.msgId || data.common?.msgId || crypto.randomUUID()),
      author,
      text,
      speechText: text,
      timestamp: new Date().toISOString()
    };
    session.updatedAt = Date.now();
    sendOverlayMessage(session, message);
    if (!session.clients.size) {
      session.queue.push(message);
      session.queue = session.queue.slice(-20);
    }
    for (const client of session.clients) {
      client.write(`data: ${JSON.stringify(message)}\n\n`);
    }
  });

  connection.on(ControlEvent.ERROR, (error) => {
    const message = error?.message || "การเชื่อมต่อ TikTok สะดุด";
    for (const client of session.clients) {
      client.write(`event: chat-error\ndata: ${JSON.stringify({ message })}\n\n`);
    }
  });

  connection.on(ControlEvent.DISCONNECTED, () => {
    for (const client of session.clients) {
      client.write(`event: chat-error\ndata: ${JSON.stringify({ message: "TikTok LIVE หยุดการเชื่อมต่อแล้ว" })}\n\n`);
    }
  });

  try {
    await connection.connect();
  } catch (error) {
    await connection.disconnect().catch(() => {});
    const message = String(error?.message || error);
    if (/offline|not live|room.*not/i.test(message)) {
      throw new Error("ช่อง TikTok นี้ยังไม่ได้ LIVE");
    }
    throw new Error(`เชื่อมต่อ TikTok ไม่สำเร็จ: ${message}. ถ้าเป็นลิงก์แชร์จากแอป ให้ลองคัดลอกลิงก์โปรไฟล์แบบ https://www.tiktok.com/@ชื่อช่อง`);
  }

  sessions.set(id, session);
  return id;
}

async function createTwitchSession(rawUrl) {
  const channel = twitchChannel(rawUrl);
  if (!channel) throw new Error("ไม่พบชื่อช่อง Twitch ในลิงก์นี้");

  const WebSocket = require("ws");
  const socket = new WebSocket("wss://irc-ws.chat.twitch.tv:443");

  const id = crypto.randomUUID();
  const session = {
    id,
    platform: "twitch",
    channel,
    socket,
    clients: new Set(),
    queue: [],
    buffer: "",
    updatedAt: Date.now()
  };

  function send(line) {
    if (socket.readyState === WebSocket.OPEN) socket.send(`${line}\r\n`);
  }

  function push(message) {
    session.updatedAt = Date.now();
    sendOverlayMessage(session, message);
    if (!session.clients.size) {
      session.queue.push(message);
      session.queue = session.queue.slice(-20);
    }
    for (const client of session.clients) {
      client.write(`data: ${JSON.stringify(message)}\n\n`);
    }
  }

  function handleChunk(chunk) {
    session.buffer += String(chunk);
    const lines = session.buffer.split(/\r?\n/);
    session.buffer = lines.pop() || "";

    for (const line of lines) {
      if (!line) continue;
      if (line.startsWith("PING")) {
        send("PONG :tmi.twitch.tv");
        continue;
      }

      const privmsg = line.match(/^(@[^ ]+ )?:([^!]+)![^ ]+ PRIVMSG #([^ ]+) :(.+)$/);
      if (!privmsg) continue;

      const tagText = (privmsg[1] || "").trim().replace(/^@/, "");
      const tags = Object.fromEntries(
        tagText
          ? tagText.split(";").map((pair) => {
              const [key, value = ""] = pair.split("=");
              return [key, value.replace(/\\s/g, " ")];
            })
          : []
      );
      const author = tags["display-name"] || privmsg[2] || "ผู้ชม Twitch";
      const text = privmsg[4].trim();
      if (!text) continue;
      const emotes = twitchEmotesFromTags(text, tags.emotes);

      push({
        id: tags.id || crypto.randomUUID(),
        author,
        text,
        speechText: removeTwitchEmotes(text, tags.emotes),
        emotes,
        timestamp: new Date().toISOString()
      });
    }
  }

  socket.on("message", handleChunk);
  socket.on("error", (error) => {
    for (const client of session.clients) {
      client.write(`event: chat-error\ndata: ${JSON.stringify({ message: error.message || "Twitch เชื่อมต่อสะดุด" })}\n\n`);
    }
  });

  socket.on("close", () => {
    for (const client of session.clients) {
      client.write(`event: chat-error\ndata: ${JSON.stringify({ message: "Twitch Chat ปิดการเชื่อมต่อแล้ว" })}\n\n`);
    }
  });

  await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, new Error("เชื่อมต่อ Twitch ไม่สำเร็จ: รอการตอบกลับนานเกินไป")), 12000);
    socket.once("open", () => {
      send("CAP REQ :twitch.tv/tags twitch.tv/commands");
      send("PASS SCHMOOPIIE");
      send(`NICK justinfan${Math.floor(Math.random() * 90000 + 10000)}`);
      send(`JOIN #${channel}`);
      finish(resolve);
    });
    socket.once("error", (error) => finish(reject, new Error(`เชื่อมต่อ Twitch ไม่สำเร็จ: ${error.message || error.code || "WebSocket ถูกบล็อก"}`)));
  });

  sessions.set(id, session);
  return id;
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...corsHeaders(res.req)
  });
  res.end(JSON.stringify(payload));
}

function isAllowedOrigin(origin) {
  if (!origin) return true;
  if (allowedOrigins.has(origin)) return true;
  return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

function corsHeaders(req) {
  const origin = req?.headers?.origin;
  if (!isAllowedOrigin(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin || "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,Authorization",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function writeHead(req, res, status, headers = {}) {
  res.req = req;
  res.writeHead(status, { ...headers, ...corsHeaders(req) });
}

function platformName(platform) {
  if (platform === "tiktok") return "TikTok";
  if (platform === "twitch") return "Twitch";
  if (platform === "youtube") return "YouTube";
  return "เว็บไซต์อื่น";
}

function messageForClient(session, message) {
  return {
    ...message,
    sourceId: session.id,
    sourcePlatform: session.platform,
    sourceName: platformName(session.platform)
  };
}

function sendOverlayMessage(session, message) {
  const payload = messageForClient(session, message);
  const line = `data: ${JSON.stringify(payload)}\n\n`;
  for (const client of overlayClients) {
    client.write(line);
  }
}

function serveStatic(res, pathname) {
  const requested = pathname === "/" ? "/index.html" : pathname;
  const filePath = path.normalize(path.join(ROOT, requested));
  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }
  fs.readFile(filePath, (error, data) => {
    if (error) {
      res.writeHead(404);
      return res.end("Not found");
    }
    res.writeHead(200, {
      "Content-Type": mimeTypes[path.extname(filePath)] || "application/octet-stream",
      "Cache-Control": "no-store"
    });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  res.req = req;
  const requestUrl = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === "OPTIONS") {
    writeHead(req, res, 204);
    return res.end();
  }

  if (requestUrl.pathname === "/api/health" && req.method === "GET") {
    return sendJson(res, 200, {
      ok: true,
      version: VERSION,
      mode: "render-backend"
    });
  }

  if (requestUrl.pathname === "/api/connect" && req.method === "POST") {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 100_000) req.destroy();
    });
    req.on("end", async () => {
      try {
        const { url } = JSON.parse(body);
        const platform = detectPlatform(url);
        if (!platform) return sendJson(res, 400, { error: "ลิงก์ไม่ถูกต้อง" });
        if (!["youtube", "tiktok", "twitch"].includes(platform)) {
          return sendJson(res, 400, {
            error: "v5.1 รองรับ YouTube, TikTok และ Twitch"
          });
        }
        const session =
          platform === "youtube"
            ? await createYoutubeSession(url)
            : platform === "tiktok"
              ? await createTikTokSession(url)
              : await createTwitchSession(url);
        return sendJson(res, 200, {
          platform,
          session,
          mode: "live",
          message: "เชื่อมต่อแชตจริงแล้ว"
        });
      } catch (error) {
        return sendJson(res, 400, { error: error.message || "เชื่อมต่อไม่สำเร็จ" });
      }
    });
    return;
  }

  if (requestUrl.pathname === "/api/chat" && req.method === "GET") {
    const session = sessions.get(requestUrl.searchParams.get("session"));
    if (!session) return sendJson(res, 404, { error: "ไม่พบการเชื่อมต่อ" });

    writeHead(req, res, 200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive"
    });
    const platformName =
      session.platform === "tiktok" ? "TikTok" :
      session.platform === "twitch" ? "Twitch" :
      "YouTube";
    res.write(`event: status\ndata: ${JSON.stringify({ message: `กำลังรอแชตใหม่จาก ${platformName}…` })}\n\n`);

    if (session.platform === "tiktok" || session.platform === "twitch") {
      session.clients.add(res);
      for (const message of session.queue.splice(0)) {
        res.write(`data: ${JSON.stringify(message)}\n\n`);
      }
      req.on("close", () => session.clients.delete(res));
      return;
    }

    let closed = false;
    let timer;
    req.on("close", () => {
      closed = true;
      clearTimeout(timer);
    });

    const poll = async () => {
      if (closed) return;
      try {
        const { messages, timeoutMs } = await fetchYoutubeChat(session);
        for (const message of messages) {
          sendOverlayMessage(session, message);
          res.write(`data: ${JSON.stringify(message)}\n\n`);
        }
        timer = setTimeout(poll, timeoutMs);
      } catch (error) {
        res.write(`event: chat-error\ndata: ${JSON.stringify({ message: error.message })}\n\n`);
        timer = setTimeout(poll, 5000);
      }
    };
    poll();
    return;
  }

  if (requestUrl.pathname === "/api/overlay" && req.method === "GET") {
    writeHead(req, res, 200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive"
    });
    res.write(`event: status\ndata: ${JSON.stringify({ message: "Overlay พร้อมรับแชตแล้ว" })}\n\n`);
    overlayClients.add(res);
    req.on("close", () => overlayClients.delete(res));
    return;
  }

  serveStatic(res, requestUrl.pathname);
});

setInterval(() => {
  const stale = Date.now() - 6 * 60 * 60 * 1000;
  for (const [id, session] of sessions) {
    if (session.updatedAt < stale) {
      if (session.platform === "tiktok") session.connection.disconnect().catch(() => {});
      if (session.platform === "twitch") session.socket.close();
      sessions.delete(id);
    }
  }
}, 60 * 60 * 1000).unref();

server.listen(PORT, HOST || undefined, () => {
  const host = HOST || "0.0.0.0";
  console.log(`LiveChat Voice v5.1 is running at http://${host}:${PORT}`);
});
