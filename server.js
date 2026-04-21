import express from "express";
import cors from "cors";
import pg from "pg";
import path from "path";
import { fileURLToPath } from "url";
import { existsSync } from "fs";

const { Pool } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ─── Database ────────────────────────────────────────────────────────────────

let pool = null;

function getPool() {
  if (!pool) {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set. Add PostgreSQL service in Railway.");
    }
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
  }
  return pool;
}

async function initDb() {
  const db = getPool();
  await db.query(`
    CREATE TABLE IF NOT EXISTS purchases (
      id SERIAL PRIMARY KEY,
      telegram_user_id TEXT NOT NULL,
      pack_id TEXT NOT NULL,
      game_stars INTEGER NOT NULL,
      tg_stars INTEGER NOT NULL,
      telegram_payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      claimed INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS referrals (
      id SERIAL PRIMARY KEY,
      referrer_id TEXT NOT NULL,
      referred_id TEXT NOT NULL,
      total_bonus_earned INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);
  console.log("[DB] Tables ready");
}

// ─── Telegram helpers ─────────────────────────────────────────────────────────

async function tgPost(method, body) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return { ok: false, description: "No token" };
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

async function getBotUsername() {
  try {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    const res = await fetch(`https://api.telegram.org/bot${token}/getMe`);
    const r = await res.json();
    return r.result?.username ?? "StreamRushBot";
  } catch {
    return "StreamRushBot";
  }
}

// ─── Express app ──────────────────────────────────────────────────────────────

const app = express();
app.use(cors());
app.use(express.json());

// Health check
app.get("/api/healthz", (_req, res) => res.json({ status: "ok" }));

// ─── Payments ─────────────────────────────────────────────────────────────────

const STAR_PACKS = {
  pack_1:     { gameStars: 1,     tgStars: 1,     label: "1 Звезда" },
  pack_500:   { gameStars: 500,   tgStars: 500,   label: "500 Звёзд" },
  pack_1500:  { gameStars: 1500,  tgStars: 1500,  label: "1500 Звёзд" },
  pack_5000:  { gameStars: 5000,  tgStars: 5000,  label: "5000 Звёзд" },
  pack_15000: { gameStars: 15000, tgStars: 15000, label: "15000 Звёзд" },
};

app.post("/api/payments/invoice", async (req, res) => {
  try {
    const { packId, telegramUserId, customAmount } = req.body;
    if (!telegramUserId) { return res.status(400).json({ error: "Нет telegramUserId" }); }

    let pack, resolvedPackId = packId;
    if (packId === "custom") {
      const amount = Math.floor(Number(customAmount));
      if (!amount || amount < 1 || amount > 100000) return res.status(400).json({ error: "Сумма от 1 до 100 000" });
      pack = { gameStars: amount, tgStars: amount, label: `${amount} Звёзд` };
      resolvedPackId = `custom_${amount}`;
    } else {
      pack = STAR_PACKS[packId];
      if (!pack) return res.status(400).json({ error: "Неверный пак" });
    }

    const payload = `${telegramUserId}:${resolvedPackId}:${Date.now()}`;
    const result = await tgPost("createInvoiceLink", {
      title: pack.label,
      description: `Пополнение StreamRush на ${pack.gameStars} ⭐`,
      payload,
      currency: "XTR",
      prices: [{ label: pack.label, amount: pack.tgStars }],
    });

    if (!result.ok) return res.status(500).json({ error: result.description || "Ошибка Telegram API" });

    await getPool().query(
      `INSERT INTO purchases (telegram_user_id, pack_id, game_stars, tg_stars, telegram_payload, status, claimed)
       VALUES ($1, $2, $3, $4, $5, 'pending', 0)`,
      [String(telegramUserId), resolvedPackId, pack.gameStars, pack.tgStars, payload]
    );
    res.json({ invoiceUrl: result.result });
  } catch (e) {
    console.error("[invoice]", e.message);
    const msg = e.message?.includes("DATABASE_URL")
      ? "База данных не настроена — добавь сервис PostgreSQL в Railway"
      : (e.message || "Ошибка сервера");
    res.status(500).json({ error: msg });
  }
});

app.post("/api/payments/webhook", async (req, res) => {
  try {
    const update = req.body;

    if (update.pre_checkout_query) {
      await tgPost("answerPreCheckoutQuery", { pre_checkout_query_id: update.pre_checkout_query.id, ok: true });
      return res.json({ ok: true });
    }

    if (update.message?.successful_payment) {
      const payload = update.message.successful_payment.invoice_payload;
      const buyerId = String(update.message.from?.id ?? "");
      const db = getPool();

      const { rows: purchases } = await db.query(
        `SELECT * FROM purchases WHERE telegram_payload = $1 AND status = 'pending' LIMIT 1`, [payload]
      );
      await db.query(
        `UPDATE purchases SET status = 'completed' WHERE telegram_payload = $1 AND status = 'pending'`, [payload]
      );

      if (purchases.length > 0 && buyerId) {
        const bonusStars = Math.floor(purchases[0].game_stars * 0.05);
        if (bonusStars > 0) {
          const { rows: refs } = await db.query(
            `SELECT * FROM referrals WHERE referred_id = $1 LIMIT 1`, [buyerId]
          );
          if (refs.length > 0) {
            await db.query(
              `INSERT INTO purchases (telegram_user_id, pack_id, game_stars, tg_stars, telegram_payload, status, claimed)
               VALUES ($1, 'referral_bonus', $2, 0, $3, 'completed', 0)`,
              [refs[0].referrer_id, bonusStars, `referral:${refs[0].referrer_id}:from:${buyerId}:${Date.now()}`]
            );
            await db.query(
              `UPDATE referrals SET total_bonus_earned = total_bonus_earned + $1 WHERE id = $2`,
              [bonusStars, refs[0].id]
            );
          }
        }
      }
      return res.json({ ok: true });
    }

    const text = update.message?.text ?? "";
    const chatId = update.message?.chat?.id;
    if (chatId && (text === "/start" || text === "/play" || text.startsWith("/start ") || text.startsWith("/play "))) {
      const domain = process.env.APP_DOMAIN;
      const parts = text.trim().split(" ");
      const startParam = parts[1] ?? "";
      const refCode = startParam.startsWith("ref_") ? startParam.slice(4) : "";
      const appUrl = refCode ? `https://${domain}/?ref=${refCode}` : `https://${domain}/`;
      await tgPost("sendMessage", {
        chat_id: chatId,
        text: "🚀 *StreamRush* — стримерский краш\\-симулятор\\!\n\nВыходи в эфир, расти множитель и забирай деньги до краша\\.",
        parse_mode: "MarkdownV2",
        reply_markup: { inline_keyboard: [[{ text: "🚀 Запустить игру", web_app: { url: appUrl } }]] },
      });
    }
    res.json({ ok: true });
  } catch (e) {
    console.error("[webhook]", e.message);
    res.json({ ok: true });
  }
});

app.get("/api/payments/credits/:userId", async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query(
      `SELECT game_stars FROM purchases WHERE telegram_user_id = $1 AND status = 'completed' AND claimed = 0`,
      [req.params.userId]
    );
    const total = rows.reduce((sum, r) => sum + r.game_stars, 0);
    if (rows.length > 0) {
      await db.query(
        `UPDATE purchases SET claimed = 1 WHERE telegram_user_id = $1 AND status = 'completed' AND claimed = 0`,
        [req.params.userId]
      );
    }
    res.json({ credits: total, count: rows.length });
  } catch (e) {
    console.error("[credits]", e.message);
    res.status(500).json({ error: e.message?.includes('DATABASE_URL') ? 'База данных не настроена — добавь сервис PostgreSQL в Railway' : (e.message || 'Ошибка БД') });
  }
});

// ─── Referral ─────────────────────────────────────────────────────────────────

app.get("/api/referral/info/:userId", async (req, res) => {
  try {
    const { userId } = req.params;
    const botUsername = await getBotUsername();
    const { rows } = await getPool().query(
      `SELECT total_bonus_earned FROM referrals WHERE referrer_id = $1`, [userId]
    );
    res.json({
      referralCode: `ref_${userId}`,
      referralLink: `https://t.me/${botUsername}?start=ref_${userId}`,
      referredCount: rows.length,
      totalEarned: rows.reduce((s, r) => s + r.total_bonus_earned, 0),
    });
  } catch (e) {
    console.error("[referral/info]", e.message);
    res.status(500).json({ error: e.message?.includes('DATABASE_URL') ? 'База данных не настроена — добавь сервис PostgreSQL в Railway' : (e.message || 'Ошибка БД') });
  }
});

app.post("/api/referral/register", async (req, res) => {
  try {
    const { referrerId, newUserId } = req.body;
    if (!referrerId || !newUserId) return res.status(400).json({ error: "Не хватает параметров" });
    if (referrerId === newUserId) return res.status(400).json({ error: "Нельзя пригласить себя" });

    const db = getPool();
    const { rows } = await db.query(`SELECT id FROM referrals WHERE referred_id = $1 LIMIT 1`, [newUserId]);
    if (rows.length > 0) return res.json({ ok: true, alreadyRegistered: true });

    await db.query(
      `INSERT INTO referrals (referrer_id, referred_id, total_bonus_earned) VALUES ($1, $2, 0)`,
      [referrerId, newUserId]
    );
    res.json({ ok: true, alreadyRegistered: false });
  } catch (e) {
    console.error("[referral/register]", e.message);
    res.status(500).json({ error: e.message?.includes('DATABASE_URL') ? 'База данных не настроена — добавь сервис PostgreSQL в Railway' : (e.message || 'Ошибка БД') });
  }
});

// ─── Static frontend ──────────────────────────────────────────────────────────

const publicDir = path.resolve(__dirname, "public");
if (existsSync(publicDir)) {
  app.use(express.static(publicDir));
  app.get("*", (_req, res) => res.sendFile(path.join(publicDir, "index.html")));
}

// ─── Start ────────────────────────────────────────────────────────────────────

const port = Number(process.env.PORT ?? 8080);

app.listen(port, "0.0.0.0", () => {
  console.log(`[StreamRush] Server on port ${port}`);

  // Init DB (non-blocking)
  initDb().catch(e => console.error("[DB] Failed:", e.message));

  // Setup bot (non-blocking)
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const domain = process.env.APP_DOMAIN;
  if (token && domain) {
    const webhookUrl = `https://${domain}/api/payments/webhook`;
    const appUrl = `https://${domain}/`;
    tgPost("setWebhook", { url: webhookUrl }).then(r =>
      console.log(r.ok ? `[Bot] Webhook: ${webhookUrl}` : `[Bot] Webhook error: ${r.description}`)
    );
    tgPost("setChatMenuButton", {
      menu_button: { type: "web_app", text: "Играть 🚀", web_app: { url: appUrl } },
    });
    tgPost("setMyCommands", {
      commands: [
        { command: "start", description: "Открыть StreamRush 🚀" },
        { command: "play", description: "Запустить игру" },
      ],
    });
  } else {
    console.warn("[Bot] TELEGRAM_BOT_TOKEN or APP_DOMAIN not set");
  }
});
