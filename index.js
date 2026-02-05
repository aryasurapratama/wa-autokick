const fs = require("fs");
const path = require("path");
const cron = require("node-cron");
const qrcode = require("qrcode-terminal");

const {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  jidNormalizedUser,
} = require("@whiskeysockets/baileys");

const DATA_DIR = path.join(__dirname, "data");
const AUTH_DIR = path.join(__dirname, "auth");
const DB_PATH = path.join(DATA_DIR, "activity.json");

const PASSIVE_DAYS_KICK = 30;
const PASSIVE_DAYS_WARN = 25;

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(AUTH_DIR)) fs.mkdirSync(AUTH_DIR, { recursive: true });

function loadDB() {
  if (!fs.existsSync(DB_PATH)) return { groups: {}, whitelist: {} };
  return JSON.parse(fs.readFileSync(DB_PATH, "utf-8"));
}
function saveDB(db) {
  fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2));
}

function nowMs() {
  return Date.now();
}
function daysToMs(d) {
  return d * 24 * 60 * 60 * 1000;
}
function isCommand(text = "") {
  return text.startsWith(".");
}
function pickText(msg) {
  return (
    msg?.conversation ||
    msg?.extendedTextMessage?.text ||
    msg?.imageMessage?.caption ||
    msg?.videoMessage?.caption ||
    ""
  );
}

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    generateHighQualityLinkPreview: false,
    markOnlineOnConnect: false,
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", (u) => {
    const { connection, lastDisconnect, qr } = u;
    if (qr) qrcode.generate(qr, { small: true });
    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = code !== DisconnectReason.loggedOut;
      console.log("connection closed", code, "reconnect?", shouldReconnect);
      if (shouldReconnect) start();
    } else if (connection === "open") {
      console.log("✅ Bot connected.");
    }
  });

  // === TRACK ACTIVITY ON EVERY MESSAGE (non-command too) ===
  sock.ev.on("messages.upsert", async ({ messages }) => {
    const m = messages?.[0];
    if (!m?.message) return;

    const from = m.key.remoteJid;
    const isGroup = from?.endsWith("@g.us");
    if (!isGroup) return;

    const sender = jidNormalizedUser(m.key.participant || m.key.remoteJid);
    const text = pickText(m.message);

    const db = loadDB();
    if (!db.groups[from]) db.groups[from] = { lastActive: {} };
    if (!db.whitelist[from]) db.whitelist[from] = []; // per-group whitelist

    // Update last active only if user sends a real message (including commands)
    db.groups[from].lastActive[sender] = nowMs();
    saveDB(db);

    // Commands (optional)
    if (!isCommand(text)) return;

    const args = text.trim().split(/\s+/);
    const cmd = args[0].toLowerCase();

    if (cmd === ".pasif") {
      // .pasif 30
      const days = Number(args[1] || PASSIVE_DAYS_KICK);
      const list = await getPassiveMembers(sock, from, days);
      const reply = list.length
        ? `Member pasif >${days} hari:\n` + list.map((x) => `- @${x.split("@")[0]}`).join("\n")
        : `Tidak ada member pasif >${days} hari.`;
      await sock.sendMessage(from, { text: reply, mentions: list });
    }

    if (cmd === ".whitelist") {
      // .whitelist add @tag
      const sub = (args[1] || "").toLowerCase();
      if (sub === "list") {
        const db2 = loadDB();
        const wl = db2.whitelist[from] || [];
        const msg = wl.length
          ? "Whitelist:\n" + wl.map((j) => `- @${j.split("@")[0]}`).join("\n")
          : "Whitelist masih kosong.";
        await sock.sendMessage(from, { text: msg, mentions: wl });
      } else if (sub === "add") {
        const mentioned = m.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
        const db2 = loadDB();
        db2.whitelist[from] = Array.from(new Set([...(db2.whitelist[from] || []), ...mentioned]));
        saveDB(db2);
        await sock.sendMessage(from, { text: "✅ Ditambahkan ke whitelist.", mentions: mentioned });
      } else if (sub === "del") {
        const mentioned = m.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
        const db2 = loadDB();
        db2.whitelist[from] = (db2.whitelist[from] || []).filter((j) => !mentioned.includes(j));
        saveDB(db2);
        await sock.sendMessage(from, { text: "✅ Dihapus dari whitelist.", mentions: mentioned });
      } else {
        await sock.sendMessage(from, { text: "Format:\n.whitelist add @user\n.whitelist del @user\n.whitelist list" });
      }
    }
  });

  // === DAILY CRON CHECK (02:00) ===
  cron.schedule("0 2 * * *", async () => {
    try {
      console.log("⏰ Daily check running...");
      const db = loadDB();
      const groupIds = Object.keys(db.groups || {});
      for (const gid of groupIds) {
        await processGroup(sock, gid);
      }
    } catch (e) {
      console.error("Cron error:", e);
    }
  });

  async function processGroup(sock, groupJid) {
    // Get group metadata & participants
    let meta;
    try {
      meta = await sock.groupMetadata(groupJid);
    } catch {
      return; // bot mungkin udah keluar dari grup
    }

    const participants = meta.participants || [];
    const botJid = jidNormalizedUser(sock.user.id);
    const botParticipant = participants.find((p) => jidNormalizedUser(p.id) === botJid);
    const botIsAdmin = botParticipant?.admin === "admin" || botParticipant?.admin === "superadmin";

    const db = loadDB();
    if (!db.groups[groupJid]) db.groups[groupJid] = { lastActive: {} };
    if (!db.whitelist[groupJid]) db.whitelist[groupJid] = [];

    const lastActive = db.groups[groupJid].lastActive || {};
    const wl = new Set(db.whitelist[groupJid] || []);

    const now = nowMs();
    const warnList = [];
    const kickList = [];

    for (const p of participants) {
      const jid = jidNormalizedUser(p.id);
      if (jid === botJid) continue;
      if (wl.has(jid)) continue;

      const last = lastActive[jid] || 0;
      const inactiveMs = now - last;

      if (last === 0) {
        // never recorded activity since bot installed -> treat as passive
        if (inactiveMs >= daysToMs(PASSIVE_DAYS_KICK)) kickList.push(jid);
        else if (inactiveMs >= daysToMs(PASSIVE_DAYS_WARN)) warnList.push(jid);
        continue;
      }

      if (inactiveMs >= daysToMs(PASSIVE_DAYS_KICK)) kickList.push(jid);
      else if (inactiveMs >= daysToMs(PASSIVE_DAYS_WARN)) warnList.push(jid);
    }

    // WARN
    if (warnList.length) {
      await sock.sendMessage(groupJid, {
        text:
          `⚠️ Warning pasif (${PASSIVE_DAYS_WARN}+ hari):\n` +
          warnList.map((j) => `- @${j.split("@")[0]}`).join("\n") +
          `\n\nSilakan chat biar tidak di-kick pada hari ke-${PASSIVE_DAYS_KICK}.`,
        mentions: warnList,
      });
    }

    // KICK
    if (kickList.length) {
      if (!botIsAdmin) {
        await sock.sendMessage(groupJid, {
          text:
            `❗ Ada member pasif ${PASSIVE_DAYS_KICK}+ hari tapi bot belum admin.\n` +
            kickList.map((j) => `- @${j.split("@")[0]}`).join("\n"),
          mentions: kickList,
        });
        return;
      }

      // Remove in batch (Baileys supports array)
      try {
        await sock.groupParticipantsUpdate(groupJid, kickList, "remove");
        await sock.sendMessage(groupJid, {
          text:
            `✅ Auto-kick pasif (${PASSIVE_DAYS_KICK}+ hari):\n` +
            kickList.map((j) => `- @${j.split("@")[0]}`).join("\n"),
          mentions: kickList,
        });
      } catch (e) {
        console.error("Kick error:", e);
        await sock.sendMessage(groupJid, { text: "❌ Gagal kick sebagian member (cek izin admin / limit WA)." });
      }
    }
  }

  async function getPassiveMembers(sock, groupJid, days) {
    let meta;
    try {
      meta = await sock.groupMetadata(groupJid);
    } catch {
      return [];
    }
    const db = loadDB();
    const lastActive = db.groups?.[groupJid]?.lastActive || {};
    const wl = new Set(db.whitelist?.[groupJid] || []);
    const now = nowMs();

    const list = [];
    for (const p of meta.participants || []) {
      const jid = jidNormalizedUser(p.id);
      if (wl.has(jid)) continue;
      if (jid === jidNormalizedUser(sock.user.id)) continue;

      const last = lastActive[jid] || 0;
      const inactiveMs = now - last;
      if (inactiveMs >= daysToMs(days)) list.push(jid);
    }
    return list;
  }
}

start();
