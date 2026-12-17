import { GoogleGenAI } from "@google/genai";

try {
  process.loadEnvFile();
} catch {}

const CONFIG = {
  posterToken: process.env.POSTER_TOKEN || "206272:744570618f34c0e0fceae9ebdcaddca9",
  geminiApiKey: process.env.GEMINI_API_KEY || "",
  telegramBotToken: process.env.TG_BOT_TOKEN || "9158582294:AAHFwRqXGgapYVKxoLT5hmA-eX1vtksrZ40",
  telegramChatId: process.env.TG_CHAT_ID || "749899963",
  model: "gemini-3.5-flash-lite"
};

const ai = new GoogleGenAI({ apiKey: CONFIG.geminiApiKey });

async function fetchPoster(method, params = {}) {
  const url = new URL(`https://joinposter.com/api/${method}`);
  url.searchParams.set("token", CONFIG.posterToken);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, String(value));
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Poster HTTP ${res.status} на методе ${method}`);
  const data = await res.json();
  if (data.error) throw new Error(`Poster API error (${method}): ${JSON.stringify(data.error)}`);
  return data.response;
}

function getTodayPosterDate() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

async function generateShiftSummary() {
  const today = getTodayPosterDate();
  console.log("1. Забираем данные из Poster API...");
  const [shifts, transactions, writeOffs] = await Promise.all([
    fetchPoster("finance.getCashShifts"),
    fetchPoster("dash.getTransactions", { dateFrom: today, dateTo: today }),
    fetchPoster("storage.getWritesOff", { dateFrom: today, dateTo: today }).catch(() => [])
  ]);

  const rawPayload = {
    date: today,
    currency: "UAH (грн)",
    latestCashShift: Array.isArray(shifts) ? shifts[0] || "Смен пока нет" : shifts,
    transactionsToday: Array.isArray(transactions)
      ? { count: transactions.length, sample: transactions.slice(0, 20) }
      : transactions,
    writeOffsToday: Array.isArray(writeOffs) ? writeOffs.slice(0, 15) : writeOffs
  };

  console.log("2. Отправляем данные в Gemini для аналитики...");
  const response = await ai.models.generateContent({
    model: CONFIG.model,
    contents: [
      {
        role: "user",
        parts: [
          {
            text: `Сформируй краткий X/Z-отчет для владельца заведения в Telegram на основе данных Poster POS (если суммы в копейках/центах — переведи в гривны, разделив на 100). Все суммы указывай исключительно в гривнах с обозначением "грн" (никогда не используй "₽" или "руб"). Выдели: 1) выручку и чеки, 2) нал/безнал, 3) внесения/инкассации/списания, 4) 1–2 коротких вывода.\n\nДанные Poster JSON:\n${JSON.stringify(rawPayload, null, 2)}`
          }
        ]
      }
    ],
    config: {
      systemInstruction: "Ты финансовый аналитик ресторанного бизнеса (HoReCa). Пиши лаконично, структурированно, с четкими цифрами и всегда используй валюту грн."
    }
  });

  const reportText = response.text?.trim() || "Не удалось сформировать текст отчета.";

  console.log("\n=== ГОТОВЫЙ ОТЧЕТ GEMINI ===\n");
  console.log(reportText);

  if (CONFIG.telegramBotToken && CONFIG.telegramChatId) {
    const tgRes = await fetch(`https://api.telegram.org/bot${CONFIG.telegramBotToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: CONFIG.telegramChatId, text: reportText })
    });
    const tgJson = await tgRes.json();
    if (!tgJson.ok) throw new Error(`Ошибка Telegram: ${tgJson.description}`);
    console.log("\nОтчет отправлен в Telegram!");
  } else {
    console.log("\nTelegram не настроен (укажите TG_BOT_TOKEN и TG_CHAT_ID для отправки в чат).");
  }
}

generateShiftSummary().catch((err) => console.error("Ошибка выполнения:", err.message));