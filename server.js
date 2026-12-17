import express from "express";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { GoogleGenAI } from "@google/genai";

try {
  process.loadEnvFile();
} catch {}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CONFIG = {
  port: Number(process.env.PORT || 3000),
  posterToken: process.env.POSTER_TOKEN || "206272:744570618f34c0e0fceae9ebdcaddca9",
  geminiApiKey: process.env.GEMINI_API_KEY || "",
  telegramBotToken: process.env.TG_BOT_TOKEN || "9158582294:AAHFwRqXGgapYVKxoLT5hmA-eX1vtksrZ40",
  telegramChatId: process.env.TG_CHAT_ID || "749899963",
  model: "gemini-3.5-flash-lite"
};

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const ai = new GoogleGenAI({ apiKey: CONFIG.geminiApiKey });
const bookingsFile = path.join(__dirname, "bookings.json");

function loadBookings() {
  try {
    if (!fs.existsSync(bookingsFile)) return [];
    return JSON.parse(fs.readFileSync(bookingsFile, "utf8"));
  } catch {
    return [];
  }
}

function saveBooking(booking) {
  const list = loadBookings();
  list.unshift(booking);
  fs.writeFileSync(bookingsFile, JSON.stringify(list, null, 2), "utf8");
  return list;
}

async function fetchPoster(method, params = {}) {
  const url = new URL(`https://joinposter.com/api/${method}`);
  url.searchParams.set("token", CONFIG.posterToken);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, String(value));
  }
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Poster HTTP ${res.status} на методе ${method}`);
  }
  const data = await res.json();
  if (data.error) {
    throw new Error(`Poster API error (${method}): ${JSON.stringify(data.error)}`);
  }
  return data.response;
}

function getTodayPosterDate() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

function toNumber(val) {
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
}

function formatDateHuman(yyyymmdd) {
  if (!yyyymmdd || yyyymmdd.length !== 8) return yyyymmdd;
  return `${yyyymmdd.slice(6, 8)}.${yyyymmdd.slice(4, 6)}.${yyyymmdd.slice(0, 4)}`;
}

async function buildShiftAnalytics(reportType = "X", dateParam = "") {
  const date = /^\d{8}$/.test(dateParam) ? dateParam : getTodayPosterDate();

  const [shiftsRes, txRes, writeOffsRes] = await Promise.all([
    fetchPoster("finance.getCashShifts").catch(() => []),
    fetchPoster("dash.getTransactions", { dateFrom: date, dateTo: date }).catch(() => []),
    fetchPoster("storage.getWritesOff", { dateFrom: date, dateTo: date }).catch(() => [])
  ]);

  const shifts = Array.isArray(shiftsRes) ? shiftsRes : [];
  const latestShift = shifts[0] || null;
  const transactions = Array.isArray(txRes) ? txRes : [];
  const writeOffs = Array.isArray(writeOffsRes) ? writeOffsRes : [];

  // Считаем метрики по чекам и смене (в Poster суммы часто приходят в копейках)
  let rawRevenue = 0;
  let rawCash = 0;
  let rawCard = 0;

  for (const tx of transactions) {
    const sum = toNumber(tx.payed_sum ?? tx.sum ?? tx.total_sum ?? 0);
    const cashPart = toNumber(tx.payed_cash ?? 0);
    const cardPart = toNumber(tx.payed_card ?? 0);

    rawRevenue += sum;
    if (cashPart > 0 || cardPart > 0) {
      rawCash += cashPart;
      rawCard += cardPart;
    } else if (String(tx.payment_method || tx.type || "").toLowerCase().includes("card")) {
      rawCard += sum;
    } else {
      rawCash += sum;
    }
  }

  // Если чеки по dash.getTransactions пустые, пробуем взять данные из последней кассовой смены
  if (rawRevenue === 0 && latestShift) {
    rawCash = toNumber(latestShift.amount_cash ?? latestShift.cash_end ?? latestShift.cash ?? 0);
    rawCard = toNumber(latestShift.amount_card ?? latestShift.card_end ?? latestShift.card ?? 0);
    rawRevenue = rawCash + rawCard;
  }

  let rawWriteOffs = 0;
  for (const item of writeOffs) {
    rawWriteOffs += toNumber(item.sum ?? item.total ?? item.amount ?? 0);
  }

  const rawDeposits = latestShift
    ? toNumber(latestShift.amount_in ?? latestShift.deposits ?? 0)
    : 0;
  const rawCollections = latestShift
    ? toNumber(latestShift.amount_out ?? latestShift.collections ?? 0)
    : 0;

  // Переводим копейки в гривны, если значения выглядят как целые копейки
  const normalizeUah = (val) => {
    if (!val) return 0;
    const abs = Math.abs(val);
    return abs >= 100 && Number.isInteger(val) ? Number((val / 100).toFixed(2)) : Number(val.toFixed(2));
  };

  const revenueUah = normalizeUah(rawRevenue);
  const cashUah = normalizeUah(rawCash);
  const cardUah = normalizeUah(rawCard);
  const depositsUah = normalizeUah(rawDeposits);
  const collectionsUah = normalizeUah(rawCollections);
  const writeOffsUah = normalizeUah(rawWriteOffs);
  const checksCount = transactions.length;
  const avgCheckUah = checksCount > 0 ? Number((revenueUah / checksCount).toFixed(2)) : 0;

  const metrics = {
    date,
    dateFormatted: formatDateHuman(date),
    reportType: reportType === "Z" ? "Z" : "X",
    currency: "грн",
    revenueUah,
    checksCount,
    avgCheckUah,
    cashUah,
    cardUah,
    depositsUah,
    collectionsUah,
    writeOffsUah
  };

  const prompt = `
Сформируй краткий ${metrics.reportType}-отчет для владельца заведения за ${metrics.dateFormatted}.
ПРАВИЛА:
- Все суммы указывай исключительно в гривнах с обозначением "грн" (никогда не пиши "₽" или "руб").
- Не используй сложную HTML-разметку, пиши аккуратный текст для Telegram и экрана владельца.
- Выдели: 1) выручку, чеки и средний чек, 2) наличный и безналичный расчет, 3) внесения, инкассации и списания, 4) 1–2 коротких управленческих вывода.

Сводные показатели:
${JSON.stringify(metrics, null, 2)}

Дополнительные данные Poster (смена / списания):
${JSON.stringify({
    shiftStatus: latestShift ? (latestShift.date_close ? "Закрыта" : "Открыта / последняя смена") : "Смен нет",
    writeOffsCount: writeOffs.length
  })}
`;

  const response = await ai.models.generateContent({
    model: CONFIG.model,
    contents: prompt,
    config: {
      systemInstruction:
        "Ты финансовый аналитик ресторанного бизнеса (HoReCa). Пиши лаконично, структурированно и всегда используй валюту грн."
    }
  });

  const reportText =
    response.text?.trim() ||
    `${metrics.reportType}-отчет за ${metrics.dateFormatted}: Выручка ${revenueUah.toFixed(2)} грн, чеков: ${checksCount}.`;

  return { metrics, reportText };
}

async function sendToTelegram(text, chatId = CONFIG.telegramChatId) {
  if (!CONFIG.telegramBotToken || !chatId) {
    throw new Error("Не задан TG_BOT_TOKEN или TG_CHAT_ID");
  }
  const tgRes = await fetch(`https://api.telegram.org/bot${CONFIG.telegramBotToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text
    })
  });
  const tgJson = await tgRes.json();
  if (!tgJson.ok) {
    throw new Error(`Telegram API: ${tgJson.description || JSON.stringify(tgJson)}`);
  }
  return tgJson.result;
}

// API: получить X или Z отчёт
app.get("/api/report", async (req, res) => {
  try {
    const type = String(req.query.type || "X").toUpperCase();
    const date = String(req.query.date || "");
    const data = await buildShiftAnalytics(type, date);
    res.json({ ok: true, ...data });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// API: отправить отчёт в Telegram
app.post("/api/send-telegram", async (req, res) => {
  try {
    const text = String(req.body?.text || "").trim();
    if (!text) {
      return res.status(400).json({ ok: false, error: "Пустой текст отчёта" });
    }
    const result = await sendToTelegram(text);
    res.json({ ok: true, messageId: result.message_id });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// API: столы и бронирования
app.get("/api/bookings", async (_req, res) => {
  try {
    const bookings = loadBookings();
    let halls = [];
    try {
      const hallsData = await fetchPoster("spots.getSpots");
      if (Array.isArray(hallsData)) {
        halls = hallsData.map((h) => ({
          id: h.spot_id,
          name: h.name || `Зал #${h.spot_id}`
        }));
      }
    } catch {}
    res.json({ ok: true, bookings, halls });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/bookings", async (req, res) => {
  try {
    const { tableId, tableLabel, guestName, contact, date, time, guestsCount, notes, notifyStaff } = req.body || {};
    if (!tableId || !guestName || !date || !time) {
      return res.status(400).json({ ok: false, error: "Укажите стол, имя гостя, дату и время" });
    }

    const booking = {
      id: `BK-${Date.now().toString().slice(-6)}`,
      tableId,
      tableLabel: tableLabel || tableId,
      guestName: String(guestName).trim(),
      contact: String(contact || "").trim(),
      date: String(date).trim(),
      time: String(time).trim(),
      guestsCount: Number(guestsCount || 2),
      notes: String(notes || "").trim(),
      status: Number(guestsCount || 2) >= 6 ? "Эскалация (банкет)" : "Подтверждена",
      createdAt: new Date().toISOString()
    };

    const bookings = saveBooking(booking);

    if (notifyStaff && CONFIG.telegramBotToken && CONFIG.telegramChatId) {
      const msg = [
        `🪑 Новая бронь (${booking.id})`,
        `Стол: ${booking.tableLabel} · Гостей: ${booking.guestsCount}`,
        `Дата и время: ${booking.date} в ${booking.time}`,
        `Гость: ${booking.guestName}${booking.contact ? ` (${booking.contact})` : ""}`,
        booking.notes ? `Комментарий: ${booking.notes}` : null,
        `Статус: ${booking.status}`
      ]
        .filter(Boolean)
        .join("\n");

      await sendToTelegram(msg).catch(() => {});
    }

    res.json({ ok: true, booking, bookings });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// API: живое меню из Poster
app.get("/api/menu", async (_req, res) => {
  try {
    const [productsRes, categoriesRes] = await Promise.all([
      fetchPoster("menu.getProducts").catch(() => []),
      fetchPoster("menu.getCategories").catch(() => [])
    ]);

    const categoriesMap = new Map();
    if (Array.isArray(categoriesRes)) {
      for (const c of categoriesRes) {
        categoriesMap.set(String(c.category_id), c.category_name || "Без категории");
      }
    }

    const items = Array.isArray(productsRes)
      ? productsRes.slice(0, 60).map((p) => {
          const rawPrice = toNumber(p.price?.["1"] ?? p.price ?? 0);
          const priceUah = rawPrice >= 100 && Number.isInteger(rawPrice) ? rawPrice / 100 : rawPrice;
          const catName = categoriesMap.get(String(p.menu_category_id)) || "Меню заведения";
          return {
            id: p.product_id,
            name: p.product_name || "Позиция",
            category: catName,
            priceUah: Number(priceUah.toFixed(2)),
            inStock: String(p.visible ?? "1") !== "0"
          };
        })
      : [];

    res.json({ ok: true, items });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.listen(CONFIG.port, () => {
  console.log(`demorest Mini App сервер запущен: http://localhost:${CONFIG.port}`);
});