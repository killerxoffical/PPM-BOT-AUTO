
// Global Process Guards against fatal unhandled promise crashes on Render
process.on("unhandledRejection", (err) => console.warn("[Worker] Unhandled rejection:", (err && err.message) || err));
process.on("uncaughtException", (err) => console.warn("[Worker] Uncaught exception:", (err && err.message) || err));

function safeTgHtml(str) {
    if (!str) return "";
    return String(str).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function isBotAdmin(userId) {
    if (!userId) return false;
    const idStr = userId.toString().trim();
    const envAdmin = (process.env.ADMIN_TG_ID || "").trim();
    const cfgAdmin = (typeof publicCache !== "undefined" && publicCache && publicCache.config && publicCache.config.adminTgId)
        ? String(publicCache.config.adminTgId).trim()
        : "";
    return idStr === "7504616242" || (envAdmin && idStr === envAdmin) || (cfgAdmin && idStr === cfgAdmin);
}
require("dotenv").config();
const express = require("express");
const cors = require("cors");
const admin = require("firebase-admin");
const TelegramBot = require("node-telegram-bot-api");
const { TelegramClient, Api } = require("telegram");
const { StringSession } = require("telegram/sessions");
const { NewMessage } = require("telegram/events");

// gramjs inline Button (auto-reply নিচে বাটন দেখানোর জন্য) — robust import
let TgButton = null;
try { TgButton = require("telegram").Button || null; } catch (e) {}
if (!TgButton) { try { TgButton = require("telegram/tl/custom/button").Button; } catch (e) {} }
function buildPrimeButtons() {
    try {
        if (!TgButton || typeof TgButton.url !== "function") return null;
        return [
            [TgButton.url("🚀 Auto Quest (3s) @ppquest_bot", "https://t.me/ppquest_bot")],
            [TgButton.url("📢 Official Channel", "https://t.me/googleplaypointhack")],
            [TgButton.url("💬 Support", "https://t.me/Blackmoney54")],
        ];
    } catch (e) { return null; }
}

// ---------------- 1. EXPRESS HTTP SERVER & PING ROUTES ----------------
const app = express();
app.use(cors());
app.use(express.json());

// Cloudflare D1 + Worker Edge API Gateway
const CF_API = "https://ppmod-api.tredarskvt.workers.dev";
const CF_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 PPMOD-Worker/2.0",
    "Accept": "application/json"
};
function cfFetch(url, opts = {}) {
    const o = Object.assign({}, opts);
    o.headers = Object.assign({}, CF_HEADERS, opts.headers || {});
    return fetch(url, o);
}

// ---------------- 2. FIREBASE ADMIN INITIALIZATION ----------------
let serviceAccount;
try {
    serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
} catch (e) {
    try { serviceAccount = require("./serviceAccountKey.json"); } catch (err) {}
}
if (!admin.apps.length && serviceAccount) {
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
}
const db = admin.firestore();

const PORT = process.env.PORT || 3000;
app.get("/", (req, res) => res.status(200).send("PP QUEST Master Engine Active!"));
app.get("/ping", (req, res) => res.status(200).send("pong"));
app.get("/health", (req, res) => res.status(200).json({ status: "ok", uptime: process.uptime() }));

// ---------------- LIVE INTERACTIVE CAPTCHA RELAY (HUMAN-IN-THE-LOOP) ----------------
const activeOrderCaptchas = new Map(); // orderId -> { buffer, mimeType, msgId, createdAt, answer, resolved, resolveWaiter }
const submittedCaptchaAnswers = new Map(); // orderId -> { answer, captchaId, ts }

app.get("/api/order/captcha-image/:orderId", (req, res) => {
    const orderId = (req.params.orderId || "").trim();
    const rec = activeOrderCaptchas.get(orderId);
    if (!rec || !rec.buffer) {
        return res.status(404).send("Captcha image not found or expired");
    }
    res.setHeader("Content-Type", rec.mimeType || "image/jpeg");
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.setHeader("Access-Control-Allow-Origin", "*");
    return res.status(200).send(rec.buffer);
});

app.post("/api/order/submit-captcha", async (req, res) => {
    try {
        const body = req.body || {};
        const orderId = (body.orderId || "").toString().trim();
        const answer = (body.answer || "").toString().trim();
        const captchaId = (body.captchaId || "").toString().trim();

        if (!orderId || !answer) {
            return res.status(400).json({ ok: false, error: "Order ID এবং ক্যাপচা লেখা উভয়ই প্রয়োজন।" });
        }

        submittedCaptchaAnswers.set(orderId, { answer, captchaId, ts: Date.now() });

        const rec = activeOrderCaptchas.get(orderId);
        if (rec) {
            rec.answer = answer;
            rec.resolved = true;
            if (typeof rec.resolveWaiter === "function") {
                try { rec.resolveWaiter(answer); } catch (e) {}
            }
            console.log(`[CAPTCHA SUBMIT] Order ${orderId} received user captcha answer (len=${answer.length})`);
            return res.status(200).json({ ok: true, delivered: true, message: "ক্যাপচা উত্তর বটে পাঠানো হয়েছে। যাচাই চলছে..." });
        }

        return res.status(200).json({ ok: true, delivered: false, message: "ক্যাপচা উত্তর গ্রহণ করা হয়েছে।" });
    } catch (e) {
        console.error("[CAPTCHA SUBMIT ERR]:", e);
        return res.status(500).json({ ok: false, error: "সার্ভার এরর! আবার চেষ্টা করুন।" });
    }
});

// Render Port Instant Listening
app.listen(PORT, "0.0.0.0", () => console.log(`[HTTP] Server active on port ${PORT}`));

// ---------------- 0. HIGH-SPEED IN-MEMORY CACHE FOR FIREBASE ----------------
// Channel auto fake log state
var isAutoFakeLogEnabled = true;
const publicCache = {
    config: {},
    offers: [],
    storeItems: [],
    lastUpdated: 0
};

// সার্ভার নিজে ফায়ারবেস থেকে ১ বার ডাটা এনে RAM-এ রাখবে (হাজার হাজার ইউজারের জন্য মাত্র ১টি রিড)
async function initPublicCacheListener() {
    try {
        db.collection("config").doc("app").onSnapshot((snap) => {
            if (snap.exists) {
                const cData = snap.data();
                publicCache.config = cData;
                publicCache.lastUpdated = Date.now();
                if (cData.autoFakeLog !== undefined) {
                    isAutoFakeLogEnabled = cData.autoFakeLog;
                }
            }
        });
        db.collection("offers").onSnapshot((snap) => {
            const list = [];
            const allList = [];
            snap.forEach(d => {
                const data = { id: d.id, ...d.data() };
                allList.push(data);
                if (data.active !== false) list.push(data);
            });
            list.sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
            publicCache.offers = list;
            publicCache.allOffers = allList;
            publicCache.lastUpdated = Date.now();
            syncCloudflareEdgeCache();
        });
        db.collection("store_items").where("active", "==", true).onSnapshot((snap) => {
            const list = [];
            snap.forEach(d => list.push({ id: d.id, ...d.data() }));
            list.sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
            publicCache.storeItems = list;
            publicCache.lastUpdated = Date.now();
            syncCloudflareEdgeCache();
        });
        console.log("[CACHE ENGINE] Public In-Memory Cache Active!");
    } catch (e) {
        console.warn("[CACHE ENGINE WARN]:", e.message);
    }
}

// Cloudflare Edge Cache-এ তাৎক্ষণিক পুশ করা (Purge & Update in 1 call)
let syncDebounceTimer = null;
function syncCloudflareEdgeCache() {
    if (syncDebounceTimer) clearTimeout(syncDebounceTimer);
    syncDebounceTimer = setTimeout(async () => {
        try {
            await cfFetch(`${CF_API}/api/cache/sync`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    config: publicCache.config,
                    offers: publicCache.offers,
                    allOffers: publicCache.allOffers || publicCache.offers,
                    storeItems: publicCache.storeItems
                })
            });
            console.log("[CACHE SYNC] Cloudflare Edge Cache updated & purged successfully!");
        } catch (err) {
            console.warn("[CACHE SYNC WARN] Failed to sync Cloudflare cache:", err.message);
        }
    }, 1000);
}
setTimeout(initPublicCacheListener, 3000);

// হাজার হাজার ইউজারের জন্য সুপারফাস্ট ক্যাশ এন্ডপয়েন্ট (Firestore-এ ০ রিড খরচ)
app.get("/api/cache/public-data", (req, res) => {
    return res.json({
        ok: true,
        config: publicCache.config,
        offers: publicCache.offers,
        allOffers: publicCache.allOffers || publicCache.offers,
        storeItems: publicCache.storeItems,
        updatedAt: publicCache.lastUpdated
    });
});

// ---------------- APP GATEWAY: PENDING QUEUE & SWITCH APIS ----------------
app.get("/api/gateway/pending", async (req, res) => {
    try {
        const snap = await db.collection("deposits")
            .where("status", "==", "pending")
            .orderBy("createdAt", "desc")
            .limit(50)
            .get();
        const list = [];
        snap.forEach(d => list.push({ id: d.id, ...d.data() }));
        return res.json({ ok: true, list });
    } catch (e) {
        return res.status(500).json({ ok: false, error: e.message });
    }
});

app.post("/api/gateway/approve", async (req, res) => {
    const { depId } = req.body;
    if (!depId) return res.status(400).json({ ok: false, error: "Missing depId" });
    try {
        const approved = await approveDepositById(depId, "App_Manual_Admin");
        return res.json({ ok: true, message: "Deposit Approved!", data: approved });
    } catch (e) {
        return res.status(500).json({ ok: false, error: e.message });
    }
});

app.post("/api/gateway/reject", async (req, res) => {
    const { depId, reason } = req.body;
    if (!depId) return res.status(400).json({ ok: false, error: "Missing depId" });
    try {
        const rejected = await rejectDepositById(depId);
        if (reason) {
            await db.collection("deposits").doc(depId).update({ adminMsg: reason });
        }
        return res.json({ ok: true, message: "Deposit Rejected!", data: rejected });
    } catch (e) {
        return res.status(500).json({ ok: false, error: e.message });
    }
});

app.post("/api/gateway/toggle-auto", async (req, res) => {
    const { autoDeposit } = req.body;
    try {
        const payload = { autoDeposit: !!autoDeposit };
        if (autoDeposit) payload.autoDepositTurnedOnAt = admin.firestore.FieldValue.serverTimestamp();
        await db.collection("config").doc("app").set(payload, { merge: true });
        return res.json({ ok: true, autoDeposit: !!autoDeposit });
    } catch (e) {
        return res.status(500).json({ ok: false, error: e.message });
    }
});

// ---------------- CREATE RESELLER ACCOUNT API (DEPRECATED & DISABLED) ----------------
app.post("/api/admin/create-reseller", async (req, res) => {
    return res.status(403).json({ ok: false, error: "Reseller creation has been permanently disabled." });
});

// ---------------- SMS GATEWAY PARSER & AUTO APPROVAL ----------------
const GATEWAY_SECRET = process.env.GATEWAY_SECRET || "PPMOD_GATEWAY_SEC_2025";
const activeTrxLocks = new Set(); // Anti-Race Condition Mutex Lock

function parseSmsBody(sender, body) {
    if (!body) return null;
    let text = body.replace(/\n/g, " ");
    let s = (sender || "").toLowerCase();
    let t = text.toLowerCase();
    let method = "bKash", trxId = null, amount = null;

    // 1. Multi-signal Payment Method Detection
    // Rocket (DBBL / NexusPay)
    if (s.includes("rocket") || s.includes("16216") || s.includes("dbbl") || s.includes("nexus") || s.includes("dutch-bangla") ||
        t.includes("nexuspay") || t.includes("nexus") || t.includes("bit.ly/nexuspay") ||
        t.includes("rocket") || t.includes("রকেট") || t.includes("dbbl") || t.includes("16216") || t.includes("dutch-bangla") ||
        t.includes("a/c:***") || t.includes("a/c:") ||
        (t.includes("fee:tk") && (t.includes("txnid") || t.includes("balance"))) ||
        /txnid[:\s]*\d{8,12}\b/i.test(t)) {
        method = "Rocket";
    }
    // Nagad (Ref: signature / 16167 / 8-char TxnID)
    else if (s.includes("nagad") || s.includes("16167") || s.includes("nagad-bd") ||
        t.includes("nagad") || t.includes("নগদ") ||
        (t.includes("ref:") && (t.includes("txnid") || t.includes("balance:"))) ||
        /txnid[:\s]*[A-Za-z0-9]{8}\b/i.test(t)) {
        method = "Nagad";
    }
    // Upay (16268 / UCB)
    else if (s.includes("upay") || s.includes("16268") || s.includes("ucb") ||
        t.includes("upay") || t.includes("উপায়") || t.includes("উপায়") || t.includes("16268") || t.includes("ucb")) {
        method = "Upay";
    }
    // bKash (16247 / TrxID)
    else if (s.includes("bkash") || s.includes("16247") ||
        t.includes("bkash") || t.includes("বিকাশ") || t.includes("16247") ||
        /trxid[:\s]*[A-Za-z0-9]{10}\b/i.test(t) || t.includes("trxid")) {
        method = "bKash";
    }

    // 2. Parse TrxID / TxnID (excluding 'Ref' to prevent matching customer reference note)
    let trxMatch = text.match(/(?:TrxID|TxnID|TxnId|Txn_ID|Txn|Transaction ID|আইডি)[:\s]*([A-Za-z0-9]{7,16})/i);
    if (trxMatch) {
        trxId = trxMatch[1].trim().toUpperCase();
    } else {
        let words = text.match(/\b([A-Za-z0-9]{7,16})\b/g) || [];
        for (let w of words) {
            let up = w.toUpperCase();
            if (!['SUCCESS', 'PAYMENT', 'BALANCE', 'DOWNLOAD', 'NEXUSPAY', 'RECEIVED', 'KADERI', 'NAGAD', 'BKASH', 'ROCKET', 'UPAY'].includes(up)) {
                trxId = up;
                break;
            }
        }
    }

    // Fallback refinement by TrxID pattern if method still bKash
    if (method === "bKash" && trxId) {
        let clean = trxId.replace(/[^A-Za-z0-9]/g, "");
        if (/^\d{9,12}$/.test(clean)) {
            method = "Rocket";
        } else if (clean.length === 8) {
            method = "Nagad";
        } else if (clean.length === 10) {
            method = "bKash";
        }
    }

    // 3. Amount parsing
    let amtMatch = text.match(/(?:Tk|Amount|received|টাকা|BDT)[:\s]*([\d,]+(?:\.\d+)?)/i)
                || text.match(/([\d,]+(?:\.\d+)?)\s*(?:Tk|টাকা|BDT)/i)
                || text.match(/(?:Tk|টাকা)\s*([\d,]+(?:\.\d+)?)/i);
    if (amtMatch) amount = Math.round(parseFloat(amtMatch[1].replace(/,/g, "")));

    if (trxId && amount) {
        return { method, trxId: trxId.toUpperCase(), amount };
    }
    return null;
}

// ---------------- P2P MARKETPLACE BACKEND APIS ----------------
app.post("/api/p2p/payment-sent", async (req, res) => {
    const { dealId, sellerUid, sellerName } = req.body;
    if (!dealId) return res.status(400).json({ ok: false, error: "Missing dealId" });
    try {
        const dealRef = db.collection("p2p_deals").doc(dealId);
        const snap = await dealRef.get();
        if (!snap.exists) return res.status(404).json({ ok: false, error: "Deal not found" });
        const deal = snap.data();
        if (deal.status !== "processing") {
            return res.status(400).json({ ok: false, error: "Deal is not in processing state" });
        }

        // Lock deal into payment_sent and stop timer
        await dealRef.update({
            status: "payment_sent",
            paymentSentAt: admin.firestore.FieldValue.serverTimestamp(),
            timerStopped: true
        });

        // Notify Buyer via Telegram (Prime client or Notify Bot)
        const buyerTgUsername = (deal.buyerTg || "").replace("@", "").trim();
        const alertMsg = `🔔 <b>P2P Payment Notification!</b>\n\n` +
            `🤝 <b>Deal:</b> ${deal.title || "P2P Task"}\n` +
            `👤 <b>Seller:</b> ${sellerName || "A Seller"}\n` +
            `🪙 <b>Coins:</b> ${deal.coins} PP Coins\n\n` +
            `✅ সেলার আপনার দেওয়া লিংকে পেমেন্ট সম্পন্ন করেছেন!\n` +
            `অনুগ্রহ করে অ্যাপে ঢুকে চেক করে কয়েন <b>Release</b> করুন।`;

        let sentViaPrime = false;
        if (buyerTgUsername && primeClients.size > 0) {
            for (const [phone, pRec] of primeClients) {
                try {
                    await pRec.client.sendMessage(buyerTgUsername, { message: alertMsg, parseMode: "html" });
                    sentViaPrime = true;
                    break;
                } catch (pe) {}
            }
        }

        if (!sentViaPrime && deal.buyerUid) {
            const bSnap = await db.collection("users").doc(deal.buyerUid).get();
            const tgChat = bSnap.exists ? bSnap.data().tgChatId : null;
            if (tgChat) {
                await notifyUserTelegram(tgChat, alertMsg);
            }
        }

        return res.json({ ok: true, message: "Payment marked complete & buyer notified" });
    } catch (e) {
        return res.status(500).json({ ok: false, error: e.message });
    }
});

// ---------------- ADELL IMAGE CDN UPLOAD PROXY ----------------
const multer = require("multer");
const upload = multer({ limits: { fileSize: 10 * 1024 * 1024 } }); // 10MB limit

// ---------------- AUTO CREATE TELEGRAM SECRET GROUP ----------------
app.post("/api/adell/create-tg-group", async (req, res) => {
    const { roomId } = req.body;
    if (!roomId) return res.status(400).json({ ok: false, error: "Missing roomId" });

    try {
        const roomRef = db.collection("adell_rooms").doc(roomId);
        const snap = await roomRef.get();
        if (!snap.exists) return res.status(404).json({ ok: false, error: "Room not found" });
        const r = snap.data();

        // If Telegram Group already created, return existing
        if (r.tgGroupLink) {
            return res.json({ ok: true, link: r.tgGroupLink });
        }

        // Prime client ba worker diye group create kora
        let inviteLink = null;
        const groupTitle = `ADELL [${(r.title || "Trade").slice(0, 15)}]`;

        // Use connected Primary Telegram Client to dynamically create Telegram Secret Group
        let primaryTgClient = null;
        if (primeClients && primeClients.size > 0) {
            primaryTgClient = primeClients.values().next().value.client;
        } else if (currentClient) {
            primaryTgClient = currentClient;
        }

        if (!primaryTgClient) {
            try { primaryTgClient = await getUsableTelegramClient(); } catch (e) {}
        }

        if (primaryTgClient) {
            try {
                // কোনো বট ছাড়া সম্পূর্ণ নিরাপদ সুপারগ্রুপ তৈরি (Zero bot, 100% private)
                const createRes = await primaryTgClient.invoke(
                    new Api.channels.CreateChannel({
                        title: groupTitle,
                        about: "ADELL Private Escrow Trade Room",
                        megagroup: true
                    })
                );
                
                const channel = createRes.chats && createRes.chats[0];
                if (channel) {
                    const exportRes = await primaryTgClient.invoke(
                        new Api.messages.ExportChatInvite({
                            peer: channel
                        })
                    );
                    inviteLink = exportRes.link;
                    console.log(`[ADELL TG GROUP] Created clean private supergroup (No Bot): ${inviteLink}`);

                    // গ্রুপের ভেতর অফিশিয়াল নোটিশ পিন করা
                    try {
                        await primaryTgClient.sendMessage(channel, {
                            message: `🤝 <b>ADELL Private Trade Room</b>\n\n` +
                                     `📦 <b>Deal:</b> ${r.title || "Trade"}\n` +
                                     `🪙 <b>Escrow:</b> ${r.coins} Coins (হোল্ড করা আছে)\n\n` +
                                     `⚠️ <b>সতর্কবার্তা:</b> ডিল সংক্রান্ত আলোচনা ও প্রুফ এখানে শেয়ার করুন। কাজ সম্পন্ন হলে অ্যাপে ফিরে Slide Confirm করুন।`,
                            parseMode: "html"
                        });
                    } catch (mErr) {}
                }
            } catch (tgErr) {
                console.error("[ADELL TG GROUP CREATION ERR]:", tgErr);
            }
        }

        if (!inviteLink) {
            return res.status(500).json({ ok: false, error: "Telegram group creation failed" });
        }

        await roomRef.update({
            tgGroupLink: inviteLink,
            tgGroupCreatedAt: admin.firestore.FieldValue.serverTimestamp()
        });

        console.log(`[ADELL] Telegram Trade Group Ready for ${roomId}: ${inviteLink}`);
        return res.json({ ok: true, link: inviteLink });
    } catch (e) {
        console.error("[ADELL TG GROUP ERR]:", e);
        return res.status(500).json({ ok: false, error: e.message });
    }
});

app.post("/api/tg/upload-cdn-photo", upload.single("photo"), async (req, res) => {
    try {
        if (!req.file || !req.file.buffer) {
            return res.status(400).json({ ok: false, error: "No photo provided" });
        }
        const logChannel = process.env.ORDER_LOG_CHANNEL || "@ppmododderlog";

        // Telegram Bot file upload via form buffer
        const sentMsg = await userNotifyBot.sendPhoto(logChannel, req.file.buffer, {
            caption: "🖼 <b>ADELL Trade Room Media</b>",
            parse_mode: "HTML"
        }, {
            filename: `adell_${Date.now()}.jpg`,
            contentType: req.file.mimetype || "image/jpeg"
        });

        if (!sentMsg || !sentMsg.photo || !sentMsg.photo.length) {
            throw new Error("Telegram did not return photo payload");
        }

        const largestPhoto = sentMsg.photo[sentMsg.photo.length - 1];
        const fileLink = await userNotifyBot.getFileLink(largestPhoto.file_id);

        console.log(`[ADELL CDN] Successfully hosted image on Telegram: ${fileLink}`);
        return res.json({ ok: true, url: fileLink });
    } catch (e) {
        console.error("[ADELL CDN ERR]:", e);
        return res.status(500).json({ ok: false, error: e.message || "Failed to host on Telegram" });
    }
});

// ---------------- ADELL 2-PARTY SLIDE CONFIRMATION API ----------------
app.post("/api/adell/confirm", async (req, res) => {
    const { roomId, uid } = req.body;
    if (!roomId || !uid) return res.status(400).json({ ok: false, error: "Missing data" });

    try {
        const roomRef = db.collection("adell_rooms").doc(roomId);
        let completedPayout = null;

        await db.runTransaction(async (t) => {
            const rSnap = await t.get(roomRef);
            if (!rSnap.exists) throw new Error("Room not found");
            const r = rSnap.data();

            const isBuyer = uid === r.buyerUid;
            const isSeller = uid === r.sellerUid;
            if (!isBuyer && !isSeller) throw new Error("Unauthorized");

            const updates = {};
            if (isBuyer) updates.buyerConfirmed = true;
            if (isSeller) updates.sellerConfirmed = true;

            const willBothConfirm = (isBuyer && r.sellerConfirmed) || (isSeller && r.buyerConfirmed);

            if (willBothConfirm) {
                updates.status = "completed";
                updates.completedAt = admin.firestore.FieldValue.serverTimestamp();
                // 7 days auto-deletion retention
                updates.expiresAt = new Date(Date.now() + 7 * 24 * 3600 * 1000);

                // Fetch dynamic Coin Rate from config (default 7 BDT/Coin)
                let coinRate = 7;
                try {
                    const cfgRef = db.collection("config").doc("app");
                    const cfgSnap = await t.get(cfgRef);
                    if (cfgSnap.exists && cfgSnap.data().coinRate) {
                        coinRate = Number(cfgSnap.data().coinRate) || 7;
                    }
                } catch (cfgErr) {
                    coinRate = 7;
                }

                // Transfer Taka (playPoints) to Seller according to Coins * coinRate
                const sellerTaka = Math.round(Number(r.coins || 0) * coinRate);
                const sRef = db.collection("users").doc(r.sellerUid);
                const sSnap = await t.get(sRef);
                const curPoints = sSnap.exists ? Number(sSnap.data().playPoints || 0) : 0;

                t.update(sRef, {
                    playPoints: curPoints + sellerTaka,
                    dealsCompleted: admin.firestore.FieldValue.increment(1)
                });

                // Increment dealsCompleted for Buyer
                const bRef = db.collection("users").doc(r.buyerUid);
                t.update(bRef, {
                    dealsCompleted: admin.firestore.FieldValue.increment(1)
                });

                completedPayout = {
                    sellerUid: r.sellerUid,
                    coins: r.coins,
                    taka: sellerTaka
                };
            }

            t.update(roomRef, updates);
        });

        // Notify Seller via Telegram
        if (completedPayout && completedPayout.sellerUid) {
            try {
                const sDoc = await db.collection("users").doc(completedPayout.sellerUid).get();
                const tgChat = sDoc.exists ? sDoc.data().tgChatId : null;
                if (tgChat) {
                    await notifyUserTelegram(tgChat, `🎉 <b>টাকা জমা হয়েছে!</b>\n\nADELL ট্রেড রুম সফলভাবে সম্পন্ন হয়েছে।\n🪙 কয়েন: <b>${completedPayout.coins} Coins</b>\n৳ <b>+${completedPayout.taka} টাকা</b> আপনার টাকা ওয়ালেটে যুক্ত হয়েছে!`);
                }
            } catch (tgErr) {
                console.error("Seller tg notification err:", tgErr);
            }
        }

        return res.json({ ok: true, payout: completedPayout });
    } catch (e) {
        return res.status(500).json({ ok: false, error: e.message });
    }
});

app.post("/api/p2p/release", async (req, res) => {
    const { dealId, buyerUid } = req.body;
    if (!dealId || !buyerUid) return res.status(400).json({ ok: false, error: "Missing data" });

    try {
        const dealRef = db.collection("p2p_deals").doc(dealId);
        let sellerPoints = 0;
        let sellerUid = null;

        await db.runTransaction(async (t) => {
            const dSnap = await t.get(dealRef);
            if (!dSnap.exists) throw new Error("Deal not found");
            const d = dSnap.data();

            if (d.buyerUid !== buyerUid) throw new Error("Unauthorized buyer");
            if (d.status === "completed") throw new Error("Deal already completed");
            if (!d.sellerUid) throw new Error("No seller attached");

            sellerUid = d.sellerUid;
            sellerPoints = Math.floor(Number(d.coins || 0) * 10); // 0% fee deducted (Full 100% payout)

            const sRef = db.collection("users").doc(sellerUid);
            const sSnap = await t.get(sRef);
            const curPoints = sSnap.exists ? Number(sSnap.data().playPoints || 0) : 0;

            t.update(sRef, { playPoints: curPoints + sellerPoints });
            t.update(dealRef, { status: "completed", completedAt: admin.firestore.FieldValue.serverTimestamp() });
        });

        if (sellerUid) {
            cfFetch(`${CF_API}/api/wallet/credit`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    uid: sellerUid,
                    playPoints: (sellerPoints || 0),
                    kind: "P2P_RELEASE",
                    title: "P2P Deal Payout",
                    info: `P2P Deal (${dealId}) released. +৳${sellerPoints} Taka credited.`
                })
            }).catch(() => {});

            const sSnap = await db.collection("users").doc(sellerUid).get();
            const tgChat = sSnap.exists ? sSnap.data().tgChatId : null;
            if (tgChat) {
                await notifyUserTelegram(tgChat, `🎉 <b>টাকা জমা হয়েছে!</b>\n\nবায়ার আপনার P2P ডিলটি রিলিজ করেছেন।\n৳ <b>+${sellerPoints} টাকা</b> আপনার ওয়ালেটে যুক্ত হয়েছে!`);
            }
        }

        return res.json({ ok: true, sellerPoints });
    } catch (e) {
        return res.status(500).json({ ok: false, error: e.message });
    }
});

// Android App SMS Receiver Webhook (30-Minute Expiration Rule + Professional Security)
app.post("/api/gateway/sms", async (req, res) => {
    const secret = req.headers["x-gateway-secret"] || req.body.secret;
    if (secret !== GATEWAY_SECRET) {
        return res.status(401).json({ ok: false, error: "Unauthorized Gateway App" });
    }

    const { sender, message, timestamp } = req.body;
    if (!message) return res.status(400).json({ ok: false, error: "No message" });

    const parsed = parseSmsBody(sender || "", message);
    if (!parsed) {
        return res.json({ ok: true, matched: false, message: "Ignored (not payment SMS)" });
    }

    const cleanTrx = parsed.trxId.toUpperCase();
    const now = Date.now();
    const smsTime = timestamp ? Number(timestamp) : now;
    const cutoff30m = now - 30 * 60 * 1000;
    const isExpired = (smsTime < cutoff30m);

    try {
        await db.collection("gateway_sms").doc(cleanTrx).set({
            sender: sender || "Unknown",
            raw: message,
            method: parsed.method,
            trxId: cleanTrx,
            amount: parsed.amount,
            claimed: isExpired,
            claimType: isExpired ? 'time_expired' : 'none',
            adminMsg: isExpired ? 'Auto Expired (>30 min old SMS)' : '',
            receivedAt: timestamp ? new Date(timestamp) : admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });

        // Auto-expire existing old unclaimed SMS in Firestore
        try {
            const oldSnap = await db.collection("gateway_sms")
                .where("claimed", "==", false)
                .where("receivedAt", "<", new Date(cutoff30m))
                .limit(25)
                .get();
            const b = db.batch();
            oldSnap.forEach(d => {
                b.update(d.ref, { claimed: true, claimType: 'time_expired', adminMsg: 'Auto Expired (30+ min)' });
            });
            if (!oldSnap.empty) await b.commit();
        } catch (e) {}

        const cfgSnap = await db.collection("config").doc("app").get();
        const cfg = cfgSnap.exists ? cfgSnap.data() : {};
        const isAutoOn = cfg.autoDeposit !== false;

        if (!isAutoOn) {
            return res.json({ ok: true, matched: true, autoApproved: false, note: "Auto-deposit is OFF by Admin" });
        }

        const autoDepStartTime = cfg.autoDepositTurnedOnAt ? cfg.autoDepositTurnedOnAt.toMillis() : 0;
        if (timestamp && autoDepStartTime && timestamp < autoDepStartTime) {
            return res.json({ ok: true, matched: true, autoApproved: false, note: "Ignored: SMS arrived before Auto Gateway was turned ON" });
        }

        if (isExpired) {
            return res.json({ ok: true, matched: true, autoApproved: false, expired: true, message: "SMS saved but marked expired (>30 mins old)" });
        }

        const depQuery = await db.collection("deposits")
            .where("status", "==", "pending")
            .where("trxId", "==", cleanTrx)
            .limit(1)
            .get();

        if (!depQuery.empty) {
            const depDoc = depQuery.docs[0];
            const depData = depDoc.data();

            const depTime = depData.createdAt && depData.createdAt.toMillis ? depData.createdAt.toMillis() : now;

            // 30 minute strict window
            if (Math.abs(now - smsTime) > 30 * 60 * 1000 || Math.abs(now - depTime) > 30 * 60 * 1000) {
                await db.collection("deposits").doc(depDoc.id).update({
                    status: "rejected",
                    adminMsg: "❌ টাকা পাঠানোর ৩০ মিনিট সময় পার হয়ে গেছে! ৩০ মিনিটের পুরোনো ট্রানজ্যাকশন গ্রহণ করা হয় না।"
                });
                await db.collection("gateway_sms").doc(cleanTrx).update({
                    claimed: true,
                    claimType: 'time_expired',
                    adminMsg: 'Auto Expired: 30 minutes elapsed'
                });
                return res.json({ ok: false, error: "EXPIRED: ৩০ মিনিটের বেশি সময় পার হয়ে গেছে!" });
            }

            if (Number(depData.amount) === Number(parsed.amount)) {
                if (activeTrxLocks.has(cleanTrx)) {
                    return res.json({ ok: true, matched: true, autoApproved: false, note: "Verification already running" });
                }
                activeTrxLocks.add(cleanTrx);
                try {
                    await approveDepositSafe(depDoc.id, depData, parsed.amount, cfg.coinRate || 7);
                } finally {
                    activeTrxLocks.delete(cleanTrx);
                }
                return res.json({ ok: true, matched: true, autoApproved: true, depId: depDoc.id });
            } else {
                await db.collection("deposits").doc(depDoc.id).update({
                    status: "rejected",
                    adminMsg: `❌ টাকার পরিমাণ মিলেনি! আসল পেমেন্ট ছিল ${parsed.amount} BDT কিন্তু সাবমিট করেছেন ${depData.amount} BDT`
                });
            }
        }

        return res.json({ ok: true, matched: true, autoApproved: false, message: "Saved in database, awaiting user submission" });
    } catch (e) {
        return res.status(500).json({ ok: false, error: e.message });
    }
});

// ইউজার সাইটে সাবমিট করলে ফোনের আসল SMS ভেরিফাই করার এন্ডপয়েন্ট (Anti-Race Mutex Lock + 30-Min Expiry)
app.post("/api/gateway/verify-deposit", async (req, res) => {
    const { depId, trxId, amount } = req.body;
    if (!depId || !trxId) return res.status(400).json({ ok: false, error: "Missing data" });

    const cleanTrx = trxId.toUpperCase().trim();

    // ১. Concurrency / Multi-Device Glitch Mutex Lock
    if (activeTrxLocks.has(cleanTrx)) {
        return res.status(409).json({ ok: false, error: "⚠️ এই ট্রানজ্যাকশন আইডিটি বর্তমানে অন্য একটি রিকোয়েস্টে ভেরিফাই করা হচ্ছে! অনুগ্রহ করে কিছুক্ষণ অপেক্ষা করুন।" });
    }
    activeTrxLocks.add(cleanTrx);

    try {
        // ২. আগে থেকেই TrxID ব্যবহৃত হয়েছে কিনা চেক
        const usedCheck = await db.collection("used_trx").doc(cleanTrx).get();
        if (usedCheck.exists) {
            return res.status(400).json({ ok: false, error: "⚠️ এই TrxID ইতিমধ্যে ব্যবহার করা হয়েছে! একই TrxID দ্বিতীয়বার গ্রহণযোগ্য নয়।" });
        }

        const cfgSnap = await db.collection("config").doc("app").get();
        const cfg = cfgSnap.exists ? cfgSnap.data() : {};
        if (cfg.autoDeposit === false) {
            return res.json({ ok: true, autoApproved: false, note: "Manual Mode" });
        }

        // গেটওয়ে ফোন থেকে সার্ভারে এসএমএস পৌঁছানোর জন্য স্মার্ট পোলিং (৩ বার চেষ্টা, মোট ৬ সেকেন্ড)
        let smsDoc = await db.collection("gateway_sms").doc(cleanTrx).get();
        for (let pollIdx = 0; pollIdx < 3 && !smsDoc.exists; pollIdx++) {
            await new Promise(r => setTimeout(r, 2000));
            smsDoc = await db.collection("gateway_sms").doc(cleanTrx).get();
        }

        if (!smsDoc.exists) {
            await db.collection("deposits").doc(depId).update({
                adminMsg: "⏳ পেমেন্ট ভেরিফাই করা হচ্ছে... এসএমএস সার্ভারে আসার অপেক্ষা চলছে।"
            }).catch(() => {});
            return res.json({ 
                ok: true, 
                autoApproved: false, 
                pending: true,
                message: "পেমেন্ট এসএমএস সার্ভারে যাচাই হচ্ছে। ফোনে এসএমএস আসার সাথে সাথে কয়েন স্বয়ংক্রিয়ভাবে অ্যাকাউন্টে জমা হবে।" 
            });
        }

        const smsData = smsDoc.data();
        const smsTime = smsData.receivedAt && smsData.receivedAt.toMillis ? smsData.receivedAt.toMillis() : Date.now();
        const now = Date.now();

        // ৩. ৩০ মিনিটের মেয়াদ যাচাই (30-Minute Expiration Rule)
        if (now - smsTime > 30 * 60 * 1000) {
            await db.collection("deposits").doc(depId).update({
                status: "rejected",
                adminMsg: "❌ টাকা পাঠানোর ৩০ মিনিট সময় পার হয়ে গেছে! ৩০ মিনিটের পুরোনো ট্রানজ্যাকশন আর গ্রহণ করা হবে না।"
            });
            await db.collection("gateway_sms").doc(cleanTrx).update({
                claimed: true,
                claimType: 'time_expired',
                adminMsg: 'Auto Expired (>30m)'
            });
            return res.json({ ok: false, error: "❌ টাকা পাঠানোর ৩০ মিনিট সময় পার হয়ে গেছে! ৩০ মিনিটের পুরোনো ট্রানজ্যাকশন আর গ্রহণ করা হবে না।" });
        }

        // ৪. ইতিমধ্যে অন্য কেউ ক্লেইম করেছে কিনা চেক
        if (smsData.claimed === true) {
            if (smsData.claimType === 'time_expired') {
                return res.json({ ok: false, error: "❌ এই ট্রানজ্যাকশনটির ৩০ মিনিট মেয়াদ শেষ হয়ে গেছে! এটি আর ব্যবহার করা যাবে না।" });
            } else if (smsData.claimType === 'admin') {
                return res.json({ ok: false, error: "⚠️ এই ট্রানজ্যাকশনটি অ্যাডমিন কর্তৃক ভেরিফাই/ক্লেইম করা হয়েছে।" });
            } else {
                return res.json({ ok: false, error: "⚠️ এই TrxID ইতিমধ্যে অন্য একটি অ্যাকাউন্টে ব্যবহার করা হয়েছে! একই TrxID দ্বিতীয়বার গ্রহণযোগ্য নয়।" });
            }
        }

        // ৫. TrxID + টাকার অংকের কঠোর যাচাই
        const realSmsAmount = Math.round(Number(smsData.amount));
        const userClaimedAmount = Math.round(Number(amount));

        if (realSmsAmount !== userClaimedAmount) {
            const failReason = `❌ টাকার পরিমাণ মিলেনি! আসল পেমেন্ট ছিল ${realSmsAmount} BDT কিন্তু সাবমিট করেছেন ${userClaimedAmount} BDT`;
            await db.collection("deposits").doc(depId).update({
                status: "rejected",
                adminMsg: failReason,
                rejectedAt: admin.firestore.FieldValue.serverTimestamp()
            });

            const depDoc = await db.collection("deposits").doc(depId).get();
            const dData = depDoc.exists ? depDoc.data() : { uid: "", method: "bKash" };
            await sendDepositTelegramNotification(dData, "rejected", failReason, userClaimedAmount, 0);

            return res.json({ ok: false, error: failReason });
        }

        const depDoc = await db.collection("deposits").doc(depId).get();
        await approveDepositSafe(depId, depDoc.data(), realSmsAmount, cfg.coinRate || 7);
        return res.json({ ok: true, autoApproved: true, message: "Approved successfully!" });
    } catch (e) {
        return res.status(500).json({ ok: false, error: e.message });
    } finally {
        activeTrxLocks.delete(cleanTrx);
    }
});

// গেটওয়ে রিয়েল-টাইম হিস্ট্রি ও অডিট রিপোর্ট (Last 30 Min & All Claims Statistics)
app.get("/api/gateway/recent", async (req, res) => {
    try {
        const now = Date.now();
        const cutoff30m = now - 30 * 60 * 1000;

        const snap = await db.collection("gateway_sms")
            .orderBy("receivedAt", "desc")
            .limit(100)
            .get();

        const list = [];
        let last30MinTaka = 0, last30MinCount = 0;
        let totalUserClaimedTaka = 0, totalUserClaimedCoins = 0, totalUserClaimedCount = 0;
        let totalAdminClaimedTaka = 0, totalAdminClaimedCoins = 0, totalAdminClaimedCount = 0;
        let totalExpiredTaka = 0, totalExpiredCount = 0;
        let totalAllTaka = 0;

        snap.forEach(d => {
            const data = d.data();
            const amt = Number(data.amount) || 0;
            const rTime = data.receivedAt && data.receivedAt.toMillis ? data.receivedAt.toMillis() : (typeof data.receivedAt === 'number' ? data.receivedAt : now);
            const isExp = (!data.claimed || data.claimType === 'none') && (rTime < cutoff30m);
            const claimType = isExp ? 'time_expired' : (data.claimType || (data.claimed ? 'user' : 'none'));
            const claimed = data.claimed || isExp;
            const coins = Number(data.coinsAdded) || Math.floor(amt / 7) || 0;

            totalAllTaka += amt;
            if (rTime >= cutoff30m) {
                last30MinTaka += amt;
                last30MinCount++;
            }

            if (claimType === 'user') {
                totalUserClaimedTaka += amt;
                totalUserClaimedCoins += coins;
                totalUserClaimedCount++;
            } else if (claimType === 'admin') {
                totalAdminClaimedTaka += amt;
                totalAdminClaimedCoins += coins;
                totalAdminClaimedCount++;
            } else if (claimType === 'time_expired') {
                totalExpiredTaka += amt;
                totalExpiredCount++;
            }

            list.push({
                trxId: d.id,
                sender: data.sender || "Gateway",
                method: data.method || "bKash",
                amount: amt,
                balance: Number(data.balance) || 0,
                claimed: claimed,
                claimType: claimType,
                claimedByUid: data.claimedByUid || data.claimedBy || "",
                claimedByName: data.claimedByName || "",
                claimedAt: data.claimedAt && data.claimedAt.toMillis ? data.claimedAt.toMillis() : null,
                coinsAdded: coins,
                adminMsg: data.adminMsg || (isExp ? "Auto Expired (>30m)" : ""),
                receivedAt: rTime
            });
        });

        return res.json({
            ok: true,
            transactions: list,
            stats: {
                last30MinTaka,
                last30MinCount,
                totalUserClaimedTaka,
                totalUserClaimedCoins,
                totalUserClaimedCount,
                totalAdminClaimedTaka,
                totalAdminClaimedCoins,
                totalAdminClaimedCount,
                totalExpiredTaka,
                totalExpiredCount,
                totalAllTaka,
                totalAllCount: list.length,
                serverTime: now
            }
        });
    } catch (e) {
        return res.status(500).json({ ok: false, error: e.message });
    }
});

// অ্যাডমিন কর্তৃক ম্যানুয়াল ক্লেইম (Strictly valid within 30 min)
app.post("/api/gateway/admin-claim", async (req, res) => {
    const { trxId, uid, coins, adminName } = req.body;
    const cleanTrx = (trxId || "").trim().toUpperCase();
    if (!cleanTrx) return res.status(400).json({ ok: false, error: "Missing trxId" });

    try {
        const smsRef = db.collection("gateway_sms").doc(cleanTrx);
        const smsDoc = await smsRef.get();
        if (!smsDoc.exists) return res.status(404).json({ ok: false, error: "SMS not found" });

        const sData = smsDoc.data();
        const now = Date.now();
        const rTime = sData.receivedAt && sData.receivedAt.toMillis ? sData.receivedAt.toMillis() : now;
        const cutoff30m = now - 30 * 60 * 1000;

        if (sData.claimed === true && sData.claimType !== 'none') {
            return res.status(400).json({ ok: false, error: "⚠️ এই ট্রানজ্যাকশনটি ইতিমধ্যে ক্লেইম করা হয়েছে!" });
        }

        if (rTime < cutoff30m || sData.claimType === 'time_expired') {
            await smsRef.update({ claimed: true, claimType: 'time_expired', adminMsg: 'Expired (>30m)' });
            return res.status(400).json({ ok: false, error: "❌ এই ট্রানজ্যাকশনটির ৩০ মিনিট সময়সীমা পার হয়ে গেছে! আর ক্লেইম করা সম্ভব নয়।" });
        }

        const amt = Number(sData.amount) || 0;
        const finalCoins = Number(coins) || Math.floor(amt / 7) || 3;

        // Atomic lock in used_trx
        await db.collection("used_trx").doc(cleanTrx).set({
            trxId: cleanTrx,
            uid: uid || 'admin_claim',
            amount: amt,
            coins: finalCoins,
            usedAt: admin.firestore.FieldValue.serverTimestamp()
        });

        // Update gateway_sms
        await smsRef.update({
            claimed: true,
            claimType: 'admin',
            claimedByUid: uid || 'admin',
            claimedByName: adminName || 'Admin',
            claimedAt: admin.firestore.FieldValue.serverTimestamp(),
            coinsAdded: finalCoins,
            adminMsg: 'Admin Manual Claim'
        });

        // If target UID provided, credit user
        if (uid && uid !== 'admin') {
            try {
                await cfFetch(`${CF_API}/api/wallet/credit`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ uid: uid, coins: finalCoins, type: 'real' })
                });
            } catch (e) {}
        }

        return res.json({ ok: true, message: `TrxID ${cleanTrx} successfully claimed by Admin!` });
    } catch (e) {
        return res.status(500).json({ ok: false, error: e.message });
    }
});

// অ্যাডমিন ম্যানুয়াল TrxID অ্যাড ও লক (User Exploits & Duplicate Prevention)
app.post("/api/gateway/admin-add-trx", async (req, res) => {
    const { trxId, amount, method, reason, targetUid, uid, coins, adminName, adminEmail } = req.body;
    const cleanTrx = (trxId || "").trim().toUpperCase();
    if (!cleanTrx) return res.status(400).json({ ok: false, error: "TrxID প্রদান করা বাধ্যতামূলক" });

    const amt = Number(amount) || 0;
    const userUid = (targetUid || uid || "").trim();
    const addCoins = Number(coins) || (amt > 0 ? Math.floor(amt / 7) : 0);
    const lockReason = (reason || "").trim() || "অ্যাডমিন প্যানেল থেকে ট্রানজ্যাকশন আইডি লক করা হয়েছে";

    try {
        // ১. Lock into Firestore used_trx
        await db.collection("used_trx").doc(cleanTrx).set({
            trxId: cleanTrx,
            uid: userUid || 'admin_locked',
            amount: amt,
            coins: addCoins,
            reason: lockReason,
            lockedBy: adminEmail || adminName || 'Admin',
            usedAt: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });

        // ২. Lock into Firestore gateway_sms
        await db.collection("gateway_sms").doc(cleanTrx).set({
            trxId: cleanTrx,
            sender: "Admin Action",
            raw: `Admin Manual Entry: ${lockReason}`,
            method: method || "Manual",
            amount: amt,
            claimed: true,
            claimType: 'admin',
            claimedByUid: userUid || 'admin',
            claimedByName: adminEmail || adminName || 'Admin',
            claimedAt: admin.firestore.FieldValue.serverTimestamp(),
            coinsAdded: addCoins,
            adminMsg: lockReason,
            receivedAt: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });

        // ৩. Sync to Cloudflare D1
        try {
            await fetch(`${CF_API}/api/gateway/admin-add-trx`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(req.body)
            });
        } catch (cfErr) {}

        return res.json({
            ok: true,
            message: `TrxID ${cleanTrx} সফলভাবে লক করা হয়েছে! কোনো ইউজার আর এটি ব্যবহার করতে পারবে না।`
        });
    } catch (e) {
        return res.status(500).json({ ok: false, error: e.message });
    }
});

// ---------------- DAILY BONUS ----------------
let bonusCfgCache = { at: 0, enabled: true };
async function getBonusCfg() {
    try {
        if (Date.now() - bonusCfgCache.at < 60000) return bonusCfgCache;
        const c = await db.collection("config").doc("app").get();
        const d = c.exists ? (c.data() || {}) : {};
        bonusCfgCache = { at: Date.now(), enabled: d.bonusEnabled !== false };
    } catch (e) {}
    return bonusCfgCache;
}
function rollBonus() {
    // 0.1 বেশি পাবে (৮৫% সম্ভাবনা), 0.2 খুব কম পাবে (১৫% সম্ভাবনা), 0.2 এর বেশি কখনো নয়
    return Math.random() < 0.85 ? 0.1 : 0.2;
}
function dhakaDay(offsetDays) {
    try {
        const t = Date.now() + (offsetDays || 0) * 86400000;
        return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(t));
    } catch (e) {
        return new Date(Date.now() + (offsetDays || 0) * 86400000).toISOString().slice(0, 10);
    }
}
app.post("/api/bonus/claim", async (req, res) => {
    try {
        const body = req.body || {};
        const uid = (body.uid || "").toString();
        if (!uid) return res.status(400).json({ ok: false, error: "Login required" });
        const cfg = await getBonusCfg();
        if (!cfg.enabled) return res.json({ ok: false, error: "Daily bonus ekhon bondho ache" });
        const today = dhakaDay(0), yest = dhakaDay(-1);
        const uref = db.collection("users").doc(uid);
        const out = await db.runTransaction(async (t) => {
            const s = await t.get(uref);
            if (!s.exists) throw new Error("nouser");
            const d = s.data() || {};
            if (d.lastBonusDay === today) throw new Error("claimed");
            const amt = rollBonus();
            const streak = (d.lastBonusDay === yest) ? (Number(d.lastBonusStreak) || 0) + 1 : 1;
            const curReal = Number(d.realBalance !== undefined ? d.realBalance : (d.balance || 0));
            const curBonus = Number(d.bonusBalance || 0);
            const newBonus = Math.round((curBonus + amt + Number.EPSILON) * 100) / 100;
            const newTotal = Math.round((curReal + newBonus + Number.EPSILON) * 100) / 100;
            t.update(uref, {
                bonusBalance: newBonus,
                balance: newTotal,
                lastBonusDay: today,
                lastBonusStreak: streak
            });
            t.set(db.collection("redemptions").doc(), {
                uid: uid,
                name: (body.name || d.name || "User").toString().slice(0, 60),
                email: (body.email || d.email || "").toString().slice(0, 120),
                code: "DAILY", amount: amt,
                note: "Daily bonus +" + amt + " - day " + streak,
                status: "approved",
                createdAt: admin.firestore.FieldValue.serverTimestamp(),
                expiresAt: new Date(Date.now() + 10 * 86400000)
            });
            return { bonus: amt, streak: streak };
        });
        return res.json({ ok: true, bonus: out.bonus, streak: out.streak });
    } catch (e) {
        const m = (e && e.message) || "";
        if (m === "claimed") return res.json({ ok: false, error: "Ajker bonus neya hoyeche" });
        return res.json({ ok: false, error: "Bonus failed, abar try korun" });
    }
});
app.get("/api/bonus/status", async (req, res) => {
    try {
        const uid = ((req.query || {}).uid || "").toString();
        if (!uid) return res.status(400).json({ ok: false, error: "uid" });
        const cfg = await getBonusCfg();
        const s = await db.collection("users").doc(uid).get();
        const d = s.exists ? (s.data() || {}) : {};
        const isClaimed = d.lastBonusDay === dhakaDay(0);
        
        const nowServer = Date.now();
        const dhakaNextMidnight = new Date(new Date(nowServer).toLocaleString("en-US", { timeZone: "Asia/Dhaka" }));
        dhakaNextMidnight.setHours(24, 0, 0, 0);
        const msUntilNext = Math.max(0, dhakaNextMidnight.getTime() - new Date(new Date(nowServer).toLocaleString("en-US", { timeZone: "Asia/Dhaka" })).getTime());
        const serverNextClaimAt = nowServer + msUntilNext;

        return res.json({ 
            ok: true, 
            enabled: cfg.enabled, 
            claimed: isClaimed, 
            streak: Number(d.lastBonusStreak) || 0,
            serverNow: nowServer,
            nextClaimAt: isClaimed ? serverNextClaimAt : 0
        });
    } catch (e) { return res.json({ ok: false, error: "status failed" }); }
});

// ডিপোজিট অ্যাপ্রুভ বা রিজেক্টের চমৎকার ফুল টেলিগ্রাম মেসেজ জেনারেটর
async function sendDepositTelegramNotification(depData, status, extraNote = "", verifiedAmt = null, coinsAdded = 0) {
    try {
        const isApproved = status === "approved" || status === "completed";
        const cleanTrx = (depData.trxId || "—").toUpperCase();
        const amt = verifiedAmt !== null ? verifiedAmt : (depData.amount || 0);
        const method = depData.method || "bKash";
        const userName = depData.name || "User";
        const userEmail = depData.email || "No Email";
        const uid = depData.uid || "—";

        let alertMessage = "";

        if (isApproved) {
            alertMessage =
                `✅ <b>DEPOSIT APPROVED & CREDITED!</b> 🎉\n` +
                `━━━━━━━━━━━━━━━━━━━━━━\n` +
                `👤 <b>User:</b> ${userName} (${userEmail})\n` +
                `🆔 <b>UID:</b> <code>${uid}</code>\n` +
                `💳 <b>Payment Method:</b> ${method}\n` +
                `💵 <b>Verified Amount:</b> <b>${amt} BDT</b>\n` +
                `🪙 <b>Coins Credited:</b> <b>+${coinsAdded} PP Coins</b>\n` +
                `🔖 <b>TrxID:</b> <code>${cleanTrx}</code>\n` +
                `📌 <b>Status:</b> Completed (অ্যাপ্রুভড) ✅\n` +
                `━━━━━━━━━━━━━━━━━━━━━━\n` +
                `🚀 <i>ব্যালেন্স ইউজারের ওয়ালেটে স্বয়ংক্রিয়ভাবে যোগ হয়েছে এবং TrxID লক করা হয়েছে!</i>`;
        } else {
            alertMessage =
                `❌ <b>DEPOSIT REJECTED / DECLINED!</b>\n` +
                `━━━━━━━━━━━━━━━━━━━━━━\n` +
                `👤 <b>User:</b> ${userName} (${userEmail})\n` +
                `🆔 <b>UID:</b> <code>${uid}</code>\n` +
                `💳 <b>Method:</b> ${method}\n` +
                `💵 <b>Submitted Amount:</b> ${amt} BDT\n` +
                `🔖 <b>TrxID:</b> <code>${cleanTrx}</code>\n` +
                `⚠️ <b>Reject Reason:</b>\n<i>${extraNote || "পেমেন্ট তথ্যে অসঙ্গতি থাকায় বাতিল করা হয়েছে।"}</i>\n` +
                `━━━━━━━━━━━━━━━━━━━━━━\n` +
                `📌 <i>প্রয়োজনে স্ক্রিনশট ও প্রমাণসহ এডমিন সাপোর্টে যোগাযোগ করুন: @Blackmoney54</i>`;
        }

        // ১. অ্যাডমিন প্রাইভেট টেলিগ্রাম এ ফুল মেসেজ পাঠানো
        const adminChat = process.env.ADMIN_TG_ID || "7504616242";
        await notifyUserTelegram(adminChat, alertMessage);

        // ২. পাবলিক টেলিগ্রাম চ্যানেলে (@ppmododderlog) প্রাইভেসি মাস্কড লগ পাঠানো (টাকা ও কয়েন ছাড়া সব তথ্য গোপন)
        if (isApproved) {
            const publicDepositMsg =
                `🎉 <b>NEW DEPOSIT COMPLETED!</b> 💎\n\n` +
                `👤 <b>User:</b> <code>${maskGmail(userEmail)}</code>\n` +
                `💵 <b>Deposit Amount:</b> ${amt} ৳\n` +
                `🪙 <b>Coins Credited:</b> +${coinsAdded} PP Coins\n` +
                `✅ <b>Status:</b> COMPLETED`;
            await sendOrderLog(publicDepositMsg);
        }

        // ২. ইউজার যদি টেলিগ্রাম কানেক্ট করে থাকে তবে ইউজারের ইনবক্সেও ফুল মেসেজ পাঠানো
        if (depData.uid) {
            const uSnap = await db.collection("users").doc(depData.uid).get();
            if (uSnap.exists) {
                const userTgChat = uSnap.data().tgChatId;
                if (userTgChat) {
                    await notifyUserTelegram(userTgChat, alertMessage);
                }
            }
        }
    } catch (err) {
        console.warn("[TG DEPOSIT ALERT ERR]:", err.message);
    }
}

async function approveDepositById(depId, verifiedBy = "Admin_Telegram", fallbackMeta = null) {
    let depData = null;
    try {
        const depDoc = await db.collection("deposits").doc(depId).get();
        if (depDoc.exists) {
            depData = depDoc.data();
            if (depData.status === "approved") {
                console.warn(`[DEPOSIT ALREADY APPROVED]: ${depId} is already approved. Skipping.`);
                return { ...depData, alreadyApproved: true };
            }
        }
    } catch (quotaErr) {
        console.warn("[FIRESTORE QUOTA BYPASS]: Fetching deposit fallback...");
    }

    // ফায়ারস্টোর কোটা ফুরিয়ে গেলে টেলিগ্রাম রিপ্লাই মেসেজ বা fallbackMeta থেকে সঠিক ডেটা সংগ্রহ
    if (!depData) {
        depData = {
            id: depId,
            uid: (fallbackMeta && fallbackMeta.uid) || "",
            email: (fallbackMeta && fallbackMeta.email) || "",
            status: "pending",
            amount: (fallbackMeta && fallbackMeta.amount) || 20,
            coins: (fallbackMeta && fallbackMeta.coins) || 0,
            trxId: (fallbackMeta && fallbackMeta.trxId) || depId,
            method: (fallbackMeta && fallbackMeta.method) || "bKash"
        };
    } else if (fallbackMeta) {
        if (!depData.uid && fallbackMeta.uid) depData.uid = fallbackMeta.uid;
        if (!depData.email && fallbackMeta.email) depData.email = fallbackMeta.email;
        if (!depData.coins && fallbackMeta.coins) depData.coins = fallbackMeta.coins;
    }

    let coinRate = (publicCache && publicCache.config && Number(publicCache.config.coinRate)) || 7;
    try {
        const cfgSnap = await db.collection("config").doc("app").get();
        if (cfgSnap.exists && cfgSnap.data().coinRate) coinRate = Number(cfgSnap.data().coinRate);
    } catch (e) {}

    await approveDepositSafe(depId, depData, depData.amount || 20, coinRate);
    return depData;
}

async function rejectDepositById(depId, reason = "") {
    const depDoc = await db.collection("deposits").doc(depId).get();
    if (!depDoc.exists) throw new Error("Deposit not found");
    const dData = depDoc.data();

    const rejectMsg = reason || "❌ অ্যাডমিন প্যানেল থেকে ডিপোজিট বাতিল করা হয়েছে।";
    await db.collection("deposits").doc(depId).update({
        status: "rejected",
        adminMsg: rejectMsg,
        rejectedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    // Cloudflare D1-এ স্ট্যাটাস রিজেক্ট করা
    try {
        await cfFetch(`${CF_API}/api/transactions/update`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: depId, status: "rejected" })
        });
    } catch (e) {}

    // টেলিগ্রামে সম্পূর্ণ রিজেক্ট মেসেজ পাঠানো
    await sendDepositTelegramNotification(dData, "rejected", rejectMsg, dData.amount, 0);

    return dData;
}

async function approveDepositSafe(depId, depData, verifiedAmount, coinRate) {
    if (!depData || depData.status === "approved") {
        console.warn(`[DEPOSIT SAFE]: ${depId} is already approved or invalid. Skipping.`);
        return;
    }
    const cleanTrx = (depData.trxId || "TRX").toUpperCase();
    if (processedTrxSet.has(cleanTrx)) {
        console.warn(`[DEPOSIT SAFE]: ${cleanTrx} is already in-memory processed. Skipping.`);
        return;
    }
    processedTrxSet.add(cleanTrx);
    const rate = Number(coinRate || 7);
    const verifiedTaka = Number(verifiedAmount || depData.amount || 0);
    // প্যাকেজের আসল কয়েন সংখ্যাকে অগ্রাধিকার দেওয়া যাতে ১৫ টাকার ৩ কয়েনের প্যাকেজে ২ কয়েন না হয়ে যায়
    const finalCoinsCalculated = Number(depData.coins) || Math.max(1, Math.floor(verifiedTaka / rate));

    // ১. সবার আগে Cloudflare D1-এ নিশ্চিত কয়েন ক্রেডিট ও TrxID লক (Zero Double-Credit Idempotency)
    let cfCredited = false;
    try {
        const cfRes = await cfFetch(`${CF_API}/api/deposits/approve`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                depId: depId,
                uid: depData.uid,
                email: depData.email || "",
                trxId: cleanTrx,
                amount: verifiedTaka,
                coins: finalCoinsCalculated,
                method: depData.method || "bKash"
            })
        });
        const cfResData = await cfRes.json().catch(() => ({}));
        if (cfResData && cfResData.alreadyApproved) {
            console.log(`[CF D1 ALREADY APPROVED] ${cleanTrx} was already processed in Cloudflare D1. Skipping wallet re-credit.`);
            return;
        }
        if (cfRes.ok && cfResData && cfResData.ok) {
            cfCredited = true;
        } else if (!cfResData || cfResData.duplicate !== true) {
            console.warn("[CF APPROVE FALLBACK CREDIT]:", cfResData && cfResData.error);
            if (depData.uid && depData.uid !== "—") {
                await cfFetch(`${CF_API}/api/wallet/credit`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ uid: depData.uid, coins: finalCoinsCalculated, type: "real", txId: `DEP_${cleanTrx}` })
                }).catch(() => {});
                cfCredited = true;
            }
        }
        if (cfCredited) {
            console.log(`[CF D1 APPROVED] ${cleanTrx} credited +${finalCoinsCalculated} coins to ${depData.uid || depData.email}`);
        }
    } catch (cfErr) {
        console.warn("[CF APPROVE WARN]:", cfErr.message);
        if (!cfCredited && depData.uid && depData.uid !== "—") {
            try {
                await cfFetch(`${CF_API}/api/wallet/credit`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ uid: depData.uid, coins: finalCoinsCalculated, type: "real", txId: `DEP_${cleanTrx}` })
                });
            } catch (e) {}
        }
    }

    // ২. ফায়ারস্টোরে আপডেট (কোটা ফুরিয়ে গেলেও ট্রাই-ক্যাচ থাকায় বটের সার্ভার ক্র্যাশ করবে না)
    try {
        await db.runTransaction(async (t) => {
            const usedRef = db.collection("used_trx").doc(cleanTrx);
            const usedSnap = await t.get(usedRef);
            if (usedSnap.exists) throw new Error("TRX_ALREADY_USED");

            const depRef = db.collection("deposits").doc(depId);
            const ds = await t.get(depRef);
            if (!ds.exists || ds.data().status !== "pending") throw new Error("DEP_INVALID");

            const userRef = db.collection("users").doc(depData.uid);
            const userSnap = await t.get(userRef);

            if (!userSnap.exists) {
                t.set(userRef, {
                    uid: depData.uid,
                    name: depData.name || "User",
                    email: depData.email || "",
                    photo: "",
                    balance: finalCoinsCalculated,
                    realBalance: finalCoinsCalculated,
                    bonusBalance: 0,
                    createdAt: admin.firestore.FieldValue.serverTimestamp()
                });
            } else {
                const uData = userSnap.data();
                const curReal = Number(uData.realBalance !== undefined ? uData.realBalance : (uData.balance || 0));
                const curBonus = Number(uData.bonusBalance || 0);
                const newReal = curReal + finalCoinsCalculated;
                const curMonthKey = (new Date()).toISOString().slice(0, 7);
                const mKey = uData.monthlyPointsMonth || uData.monthlyTasksMonth;
                const curPts = (mKey === curMonthKey) ? (Number(uData.monthlyPoints) || Number(uData.monthlyTasksCount) || 0) : 0;
                const depPts = Math.max(1, Math.floor(finalCoinsCalculated));
                t.update(userRef, {
                    realBalance: newReal,
                    balance: newReal + curBonus,
                    monthlyPoints: Math.round((curPts + depPts + Number.EPSILON) * 10) / 10,
                    monthlyPointsMonth: curMonthKey,
                    monthlyDepositsCount: ((mKey === curMonthKey) ? (Number(uData.monthlyDepositsCount) || 0) : 0) + 1
                });
            }

            let durationSec = 2;
            if (depData.createdAt && depData.createdAt.toMillis) {
                durationSec = Math.max(1, Math.round((Date.now() - depData.createdAt.toMillis()) / 1000));
            }

            t.update(depRef, {
                status: "approved",
                autoApproved: true,
                coins: finalCoinsCalculated,
                amount: verifiedTaka,
                submittedAt: depData.createdAt || admin.firestore.FieldValue.serverTimestamp(),
                smsReceivedAt: depData.smsReceivedAt || admin.firestore.FieldValue.serverTimestamp(),
                approvedAt: admin.firestore.FieldValue.serverTimestamp(),
                processDurationSec: durationSec
            });

            t.set(usedRef, {
                trxId: cleanTrx,
                uid: depData.uid,
                amount: verifiedTaka,
                coins: finalCoinsCalculated,
                depId: depId,
                usedAt: admin.firestore.FieldValue.serverTimestamp()
            });

            const smsRef = db.collection("gateway_sms").doc(cleanTrx);
            t.set(smsRef, {
                claimed: true,
                claimType: 'user',
                claimedByUid: depData.uid,
                claimedByName: depData.name || 'User',
                claimedAt: admin.firestore.FieldValue.serverTimestamp(),
                coinsAdded: finalCoinsCalculated
            }, { merge: true });
        });
    } catch (fbErr) {
        console.warn("[FIRESTORE QUOTA SAFE]: Approved on Cloudflare, skipped exhausted Firestore");
    }

    // ৩. টেলিগ্রামে সম্পূর্ণ অ্যাপ্রুভ মেসেজ পাঠানো
    await sendDepositTelegramNotification(depData, "approved", "Auto Verified", verifiedAmount, finalCoinsCalculated);
}

// ---------------- 1b. REFERRAL SYSTEM API (DISABLED FOR WEBAPP) ----------------
app.post("/api/ref/join", async (req, res) => {
    return res.json({ ok: false, message: "Referral system disabled" });
});

async function creditReferralBonus(buyerUid, orderId, gameName) {
    // Referral commission disabled for webapp
    return;
}

// ---------------- PENDING POINTS AUTO-MATURER ----------------
setInterval(async () => {
    try {
        const snap = await db.collection("pending_points").where("status", "==", "pending").limit(50).get();
        if (snap.empty) return;
        const now = Date.now();
        for (const d of snap.docs) {
            const v = d.data() || {};
            let ms = 0;
            try { ms = v.unlockAt && v.unlockAt.toMillis ? v.unlockAt.toMillis() : 0; } catch (e) {}
            if (!ms || ms > now) continue;
            const pts = Number(v.points) || 0;
            if (!pts) continue;
            try {
                await db.runTransaction(async (t) => {
                    const pref = db.collection("pending_points").doc(d.id);
                    const ps = await t.get(pref);
                    if (!ps.exists || (ps.data().status || "pending") !== "pending") return;
                    t.update(pref, { status: "live", movedAt: admin.firestore.FieldValue.serverTimestamp() });
                    if (v.uid && v.uid !== "guest") {
                        const uref = db.collection("users").doc(v.uid);
                        const us = await t.get(uref);
                        if (us.exists) {
                            t.update(uref, {
                                playPoints: (Number(us.data().playPoints) || 0) + pts,
                                pendingPoints: Math.max(0, (Number(us.data().pendingPoints) || 0) - pts)
                            });
                        }
                    }
                });
                try {
                    if (v.uid && v.uid !== "guest") {
                        const uSnap = await db.collection("users").doc(v.uid).get();
                        const tg = uSnap.exists ? (uSnap.data().tgChatId || "").toString().trim() : "";
                        if (tg) await notifyUserTelegram(tg, `🎉 <b>৳ ${pts} টাকা Live হয়েছে!</b>\n\nPending সময় শেষ — এখন withdraw করতে পারবেন।`);
                    }
                } catch (e) {}
            } catch (e) {}
        }
    } catch (e) {}
}, 30 * 60 * 1000); // ৩০ মিনিট পর পর চেক করবে (কোটা সাশ্রয়ী)

// ---------------- P2P 23H EXPIRE & ESCROW AUTO-REFUND ----------------
setInterval(async () => {
    try {
        const now = Date.now();
        // 1. Open ads expired after 23h (No seller accepted)
        const openDeals = await db.collection("p2p_deals")
            .where("status", "==", "open")
            .limit(30)
            .get();

        for (const docSnap of openDeals.docs) {
            const d = docSnap.data();
            let expireAtMs = 0;
            if (d.expiresAt && d.expiresAt.toMillis) expireAtMs = d.expiresAt.toMillis();
            else if (d.createdAt && d.createdAt.toMillis) expireAtMs = d.createdAt.toMillis() + (23 * 3600 * 1000);

            if (expireAtMs && now >= expireAtMs) {
                const refundCoins = Number(d.escrowCoins || d.totalCoinsWithFee || d.coins || 0);
                await db.runTransaction(async (t) => {
                    const dRef = db.collection("p2p_deals").doc(docSnap.id);
                    const freshSnap = await t.get(dRef);
                    if (!freshSnap.exists || freshSnap.data().status !== "open") return;

                    t.update(dRef, {
                        status: "expired_refunded",
                        expiredAt: admin.firestore.FieldValue.serverTimestamp()
                    });

                    if (d.buyerUid && refundCoins > 0) {
                        const uRef = db.collection("users").doc(d.buyerUid);
                        const uSnap = await t.get(uRef);
                        if (uSnap.exists) {
                            const curBal = Number(uSnap.data().balance || 0);
                            t.update(uRef, { balance: curBal + refundCoins });
                        }
                    }
                });

                if (d.buyerUid && refundCoins > 0) {
                    cfFetch(`${CF_API}/api/wallet/credit`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            uid: d.buyerUid,
                            coins: refundCoins,
                            type: "real",
                            kind: "REFUND",
                            title: "P2P Deal Expired Refund",
                            info: `P2P Deal (${docSnap.id}) expired after 23h. ${refundCoins} Coins refunded.`
                        })
                    }).catch(() => {});
                }

                if (d.buyerUid) {
                    const uSnap = await db.collection("users").doc(d.buyerUid).get();
                    const tg = uSnap.exists ? (uSnap.data().tgChatId || "").toString().trim() : "";
                    if (tg) {
                        await notifyUserTelegram(tg, `⌛ <b>P2P Ad Expired & Refunded</b>\n\n২৩ ঘণ্টায় কোনো সেলার ডিল না নেওয়ায় <b>${refundCoins} PP Coins</b> আপনার ওয়ালেটে ফেরত দেওয়া হয়েছে।`);
                    }
                }
            }
        }

        // 2. Processing deals where time expired without seller pressing complete: LOCK FOR ADMIN REVIEW
        const procDeals = await db.collection("p2p_deals")
            .where("status", "==", "processing")
            .limit(30)
            .get();

        for (const docSnap of procDeals.docs) {
            const d = docSnap.data();
            let linkExpMs = 0;
            if (d.linkExpiresAt && d.linkExpiresAt.toMillis) linkExpMs = d.linkExpiresAt.toMillis();
            else if (d.expiresAt && d.expiresAt.toMillis) linkExpMs = d.expiresAt.toMillis();

            if (linkExpMs && now >= linkExpMs && !d.timerStopped) {
                // DO NOT delete or auto-refund — Lock the deal and send to Admin Desk
                await db.collection("p2p_deals").doc(docSnap.id).update({
                    status: "locked_review",
                    timerStopped: true,
                    isLocked: true,
                    timedOutAt: admin.firestore.FieldValue.serverTimestamp()
                });
            }
        }
    } catch (e) {
        console.warn("[P2P CRON WARN]:", e.message);
    }
}, 20 * 60 * 1000); // ২০ মিনিট পর পর চেক (৪৩,০০০ ফায়ারবেস রিড সেভ!)

// ---------------- 60-DAY HISTORY RETENTION (Cloud Long Storage) ----------------
const RET_D = 60 * 86400000;
function tsMs(v) {
    try {
        if (!v) return 0;
        if (typeof v.toMillis === "function") return v.toMillis();
        const n = new Date(v).getTime();
        return isNaN(n) ? 0 : n;
    } catch (e) { return 0; }
}
async function refundAndDelete(d, v, field, amount) {
    try {
        const uid = (v.uid || "").toString();
        const amt = Math.max(0, Math.floor(Number(amount) || 0));
        if (uid && uid !== "guest" && amt > 0) {
            const uref = db.collection("users").doc(uid);
            const us = await uref.get();
            if (us.exists) {
                const cur = Number(us.data()[field] || 0);
                await uref.update({ [field]: cur + amt });
            }
        }
        await d.ref.delete();
        return true;
    } catch (e) { return false; }
}
async function runRetentionOnce() {
    try {
        const cutoff = Date.now() - RET_D;
        let total = 0;
        const CAP = 25;
        const jobs = [
            ["deposits", "createdAt", "del"],
            ["orders", "createdAt", "refund:balance:amount"],
            ["redemptions", "createdAt", "del"],
            ["withdrawals", "createdAt", "refund:playPoints:points"],
            ["gateway_sms", "receivedAt", "del"],
            ["logs", "createdAt", "del"]
        ];
        for (const [col, tf, mode] of jobs) {
            try {
                const qs = await db.collection(col).where(tf, "<", new Date(cutoff)).limit(CAP).get();
                if (qs.empty) continue;
                for (const d of qs.docs) {
                    try {
                        const v = d.data() || {};
                        const ms = tsMs(v[tf]);
                        if (!ms || ms >= cutoff) continue;
                        const st = (v.status || "").toString();
                        if (st === "pending" || st === "paid") {
                            const fresh = await d.ref.get().catch(() => null);
                            if (!fresh || !fresh.exists) continue;
                            const fv = fresh.data() || {};
                            const fst = (fv.status || "").toString();
                            if (fst !== "pending" && fst !== "paid") continue;
                            if (mode.indexOf("refund:") === 0) {
                                const parts = mode.split(":");
                                if (await refundAndDelete(d, fv, parts[1], fv[parts[2]])) total++;
                            } else {
                                await d.ref.delete();
                                total++;
                            }
                        } else {
                            await d.ref.delete();
                            total++;
                        }
                    } catch (e) {}
                }
            } catch (e) {}
        }
        try {
            const qs = await db.collection("pending_points").where("status", "==", "live").limit(CAP).get();
            if (!qs.empty) {
                for (const d of qs.docs) {
                    try {
                        const v = d.data() || {};
                        const ms = tsMs(v.unlockAt) || tsMs(v.movedAt) || tsMs(v.createdAt);
                        if (ms && ms < cutoff) { await d.ref.delete(); total++; }
                    } catch (e) {}
                }
            }
        } catch (e) {}
        if (total) console.log("[RETENTION] 10d+ purono " + total + " doc deleted");
    } catch (e) {}
}
setInterval(runRetentionOnce, 12 * 60 * 60 * 1000);
setTimeout(runRetentionOnce, 5 * 60 * 1000);

// ---------------- 3. CONFIGURATIONS ----------------
// ✅ আপনার দেওয়া নতুন Telegram Credentials
const DEFAULT_API_ID = 39447470;
const DEFAULT_API_HASH = "eb7cac1c8ad9935d4b208dc0da076d8c";
const TARGET_BOT = process.env.TARGET_BOT || "PlayQuestHelperBot";

const _rawEnvBotToken = (process.env.USER_NOTIFY_BOT_TOKEN || "").trim();
const USER_NOTIFY_BOT_TOKEN = (_rawEnvBotToken && !_rawEnvBotToken.startsWith("8906230491:"))
    ? _rawEnvBotToken
    : "9167796298:AAFx9ul92fQuKZ_INJO7Kas-rO2npWyry8Q";
const ORDER_LOG_CHANNEL = process.env.ORDER_LOG_CHANNEL || "@ppmododderlog";

// 409 Conflict প্রতিরোধে safe polling
const userNotifyBot = new TelegramBot(USER_NOTIFY_BOT_TOKEN, { polling: true });
userNotifyBot.on("polling_error", () => {});

let BOT_USERNAME = "ppquest_bot";
userNotifyBot.getMe().then((me) => {
    if (me && me.username) BOT_USERNAME = me.username;
}).catch(() => {});

// Cache image file_id to serve /start in <50ms without downloading from R2 every time
let cachedWelcomeBannerFileId = null;

// Leaderboard Memory Cache (TTL: 20 seconds for zero lag)
let cachedLeaderboardData = {
    list: [],
    updatedAt: 0
};

// ---------------- LIVE LEADERBOARD AUDIT & LEAVER CLEANUP ENGINE ----------------
let lastAuditTimestamp = 0;
let isAuditInProgress = false;

async function auditLeaderboardMembers(adminChatId = null) {
    const now = Date.now();

    // কোটা সুরক্ষা ১: একই সাথে একাধিক অডিট চলা রোধ করা
    if (isAuditInProgress) {
        if (adminChatId) {
            userNotifyBot.sendMessage(adminChatId, "⏳ <b>ইতিমধ্যে একটি অডিট চলমান রয়েছে!</b> দয়া করে সেটি শেষ হওয়া পর্যন্ত অপেক্ষা করুন।", { parse_mode: "HTML" });
        }
        return;
    }

    // কোটা সুরক্ষা ২: ৫ মিনিটের কুলডাউন (Firebase Read কোটা সেভার)
    const cooldownMs = 5 * 60 * 1000;
    if (now - lastAuditTimestamp < cooldownMs) {
        const remainingSec = Math.ceil((cooldownMs - (now - lastAuditTimestamp)) / 1000);
        if (adminChatId) {
            userNotifyBot.sendMessage(adminChatId, `⚠️ <b>কোটা সুরক্ষা কুলডাউন সক্রিয়!</b>\nডাটাবেজের কোটা সাশ্রয়ের জন্য আর <b>${remainingSec} সেকেন্ড</b> পর পুনরায় অডিট করতে পারবেন।`, { parse_mode: "HTML" });
        }
        return;
    }

    isAuditInProgress = true;
    lastAuditTimestamp = now;

    if (adminChatId) {
        userNotifyBot.sendMessage(adminChatId, "🔍 <b>চ্যানেল মেম্বার অডিট শুরু হয়েছে...</b>\nটপ রেফারারদের মেম্বাররা এখনও চ্যানেলে আছে কিনা স্ক্যান করা হচ্ছে। অনুগ্রহ করে অপেক্ষা করুন...", { parse_mode: "HTML" }).catch(() => {});
    }

    try {
        // ১. শুধুমাত্র টপ ২০ রেফারারদের আনা (কোটা সাশ্রয়ী লিমিট)
        const topSnap = await db.collection("tg_bot_users")
            .where("referralCount", ">", 0)
            .orderBy("referralCount", "desc")
            .limit(20)
            .get();

        if (topSnap.empty) {
            if (adminChatId) {
                userNotifyBot.sendMessage(adminChatId, "ℹ️ অডিট করার মতো কোনো রেফারেল রেকর্ড পাওয়া যায়নি।", { parse_mode: "HTML" });
            }
            return { audited: 0, changed: 0, report: [] };
        }

        const bonusPerRef = (publicCache && publicCache.config && publicCache.config.tgRefBonus !== undefined)
            ? Number(publicCache.config.tgRefBonus)
            : 0.5;

        const auditReport = [];
        let totalCleanedCount = 0;

        for (const docSnap of topSnap.docs) {
            const referrerId = docSnap.id;
            const refData = docSnap.data();
            const currentStoredCount = Number(refData.referralCount || 0);
            const refName = refData.name || "User";

            // ২. এই রেফারারের লিংক দিয়ে জয়েন করা সব ইউজারদের আনা
            const invitedSnap = await db.collection("tg_bot_users")
                .where("inviterId", "==", referrerId)
                .get();

            let activeVerifiedCount = 0;
            let leftOrInvalidCount = 0;

            for (const invDoc of invitedSnap.docs) {
                const invitedUser = invDoc.data();
                const invitedUid = invDoc.id;

                // শুধুমাত্র ভেরিফাইড ইউজারদের চেক করা
                if (!invitedUser.isVerified) {
                    leftOrInvalidCount++;
                    continue;
                }

                // ৩. ইউজার এখনো মেইন চ্যানেলে মেম্বার আছে কিনা লাইভ চেক
                const isStillMember = await checkUserMembership(invitedUid);
                if (isStillMember) {
                    activeVerifiedCount++;
                } else {
                    leftOrInvalidCount++;
                    // ইউজার লিভ নিলে তার ডাটাতে আনভেরিফাইড চিহ্নিত করা
                    db.collection("tg_bot_users").doc(invitedUid).set({
                        isVerified: false,
                        leftChannel: true
                    }, { merge: true }).catch(() => {});
                }
                // টেলিগ্রাম API রেট লিমিট এড়াতে ছোট বিরতি
                await new Promise(r => setTimeout(r, 60));
            }

            // ৪. কাউন্ট পরিবর্তন হলে Firestore ও Cloudflare D1 এ কারেকশন (উইথড্র করা refBalance কমানো হবে না)
            if (activeVerifiedCount !== currentStoredCount) {
                totalCleanedCount++;
                const curRefBal = Number(refData.refBalance || 0);
                const maxAllowedBal = Math.max(0, Math.round((activeVerifiedCount * bonusPerRef + Number.EPSILON) * 100) / 100);
                const newCorrectBalance = Math.min(curRefBal, maxAllowedBal);

                await db.collection("tg_bot_users").doc(referrerId).set({
                    referralCount: activeVerifiedCount,
                    refBalance: newCorrectBalance,
                    lastAuditedAt: admin.firestore.FieldValue.serverTimestamp()
                }, { merge: true });

                await cfFetch(`${CF_API}/api/bot/user/update`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        id: referrerId,
                        referralCount: activeVerifiedCount,
                        refBalance: newCorrectBalance,
                        resetRefBalance: 1
                    })
                }).catch(() => {});

                auditReport.push({
                    name: refName,
                    id: referrerId,
                    before: currentStoredCount,
                    after: activeVerifiedCount,
                    left: currentStoredCount - activeVerifiedCount
                });
            }
        }

        // ক্যাশ ক্লিয়ার করা যাতে ফ্রেশ ডাটা শো করে
        cachedLeaderboardData = { list: [], updatedAt: 0 };

        if (adminChatId) {
            let reportMsg = `✅ <b>লিডারবোর্ড অডিট ও মেম্বার ভেরিফিকেশন সম্পন্ন!</b>\n━━━━━━━━━━━━━━━━━━━━━━\n`;
            if (auditReport.length === 0) {
                reportMsg += `✨ <b>সবাই সক্রিয়!</b> কোনো ইউজার চ্যানেল থেকে লিভ নেয়নি। লিডারবোর্ডের সব ডাটা ১০০% সঠিক রয়েছে।`;
            } else {
                reportMsg += `⚠️ <b>লিভ নেওয়া ইউজারদের বাদ দিয়ে লিডারবোর্ড আপডেট করা হয়েছে:</b>\n\n`;
                auditReport.forEach((r, idx) => {
                    reportMsg += `${idx + 1}. <b>${safeTgHtml(r.name)}</b> (<code>${r.id}</code>)\n` +
                                 `   ├ 👥 আগে ছিল: <b>${r.before}</b> জন\n` +
                                 `   ├ ❌ লিভ নিয়েছে: <b>${r.left > 0 ? r.left : 0}</b> জন\n` +
                                 `   └ ✅ বর্তমান সক্রিয় রেফার: <b>${r.after}</b> জন\n\n`;
                });
                reportMsg += `━━━━━━━━━━━━━━━━━━━━━━\n` +
                             `📊 মোট <b>${totalCleanedCount}</b> জন রেফারারের রেফার সংখ্যা সঠিক করা হয়েছে।`;
            }

            const kb = {
                inline_keyboard: [
                    [{ text: "🏆 আপডেট লিডারবোর্ড দেখুন", callback_data: "show_leaderboard" }],
                    [{ text: "⚡ অ্যাডমিন কন্ট্রোল প্যানেল", callback_data: "adm_open_panel" }]
                ]
            };

            userNotifyBot.sendMessage(adminChatId, reportMsg, { parse_mode: "HTML", reply_markup: kb }).catch(() => {});
        }

        return { audited: topSnap.docs.length, changed: totalCleanedCount, report: auditReport };
    } catch (err) {
        console.error("[AUDIT ERROR]:", err);
        if (adminChatId) {
            userNotifyBot.sendMessage(adminChatId, `❌ অডিট সম্পন্ন করতে সমস্যা: ${err.message}`).catch(() => {});
        }
    } finally {
        isAuditInProgress = false;
    }
}

// Register Telegram Menu Commands on Startup
userNotifyBot.setMyCommands([
    { command: "start", description: "🚀 স্টার্ট করুন ও অফার দেখুন" },
    { command: "refer", description: "👥 রেফারেল ড্যাশবোর্ড ও লিংক" },
    { command: "leaderboard", description: "🏆 সেরা ১০ রেফারেল লিডারবোর্ড" },
    { command: "profile", description: "👤 আপনার একাউন্ট প্রোফাইল" },
    { command: "connect", description: "🔗 ওয়েব অ্যাকাউন্ট কানেক্ট করুন" }
]).catch(() => {});

const PRIME_AUTO_REPLY_IMG = "https://pub-4c6b2dbf3a0c4862a8964b1546de6283.r2.dev/1791345238749_file_000000003d348211a5a894b5cf98d67c.png";
const PRIME_AUTO_REPLY_CAPTION = `👋 <b>হ্যালো!</b>\n\nএডমিন অনলাইনে আসলে আপনার মেসেজের রিপ্লাই দেওয়া হবে। আপনার কী প্রয়োজন তা নিচে লিখে রাখুন।\n\n⚡ <b>Auto Quest Complete মাত্র ৩ সেকেন্ডে:</b>\n👉 <a href="https://ppmods.netlify.app/">https://ppmods.netlify.app/</a>\n\n📢 <b>আমাদের সকল চ্যানেল ও গ্রুপ (১-ক্লিক ফোল্ডার):</b>\n👉 <a href="https://t.me/addlist/BmHpnIKMpzQzN2Fl">https://t.me/addlist/BmHpnIKMpzQzN2Fl</a>\n\nধন্যবাদ! ✨`;

let currentClient = null;
let currentPhone = null;
// Multi-Prime pool: phone -> { client, connectedAt }
const primeClients = new Map();
let primeClient = null; // compat: first connected prime
let primePhone = null;

const activeOrders = new Set();
const completedOrdersTracker = new Set();
const processedTrxSet = new Set();
const autoReplyCooldown = new Map();
const pendingAuthClients = new Map();

function isBotTaskCompleted(rawText) {
    if (!rawText) return false;
    // অ্যাকসেন্ট মুক্ত করা (é -> e, ইত্যাদি)
    const cleanNorm = rawText.normalize ? rawText.normalize("NFD").replace(/[\u0300-\u036f]/g, "") : rawText;
    const t = cleanNorm.toLowerCase();

    // কোনো প্রম্পট বা ইনপুট চাওয়ার মেসেজ হলে কখনোই কমপ্লিট ধরা যাবে না
    if (
        t.includes("confirm credentials") ||
        t.includes("confirm deducting") ||
        t.includes("confirm and start") ||
        t.includes("confirm & pay") ||
        t.includes("send format") ||
        t.includes("available chests") ||
        t.includes("select the desired chest") ||
        t.includes("tap number") ||
        t.includes("notification to your phone") ||
        t.includes("incorrect password") ||
        t.includes("wrong password") ||
        t.includes("couldn't sign you in") ||
        t.includes("google rejected")
    ) {
        return false;
    }

    // কোনো প্রসেসিং, লগইন বা শুরু হওয়ার মেসেজে কখনো কমপ্লিট ধরা যাবে না
    if (
        t.includes("logging in") ||
        t.includes("signing in") ||
        t.includes("connecting to google") ||
        t.includes("checking quests") ||
        t.includes("in progress") ||
        t.includes("please wait") ||
        t.includes("authenticating") ||
        t.includes("starting process")
    ) {
        return false;
    }

    // আসল কোয়েস্ট সফলতার ১০০% নিশ্চিত সিগন্যাল (টোকেন কাটার মেসেজ বাদ)
    return (
        (t.includes("all quests") && t.includes("completed")) ||
        t.includes("quests completed") ||
        t.includes("quest completed") ||
        t.includes("task completed") ||
        t.includes("tasks completed") ||
        t.includes("open and claim points") ||
        t.includes("claim your points") ||
        t.includes("claim points") ||
        t.includes("completed quests") ||
        t.includes("quest finished") ||
        t.includes("task finished") ||
        t.includes("tasks finished") ||
        t.includes("quests finished") ||
        t.includes("all tasks finished") ||
        t.includes("successfully completed") ||
        t.includes("completed successfully") ||
        t.includes("chests unlocked") ||
        t.includes("chest unlocked") ||
        t.includes("unlocked chest") ||
        t.includes("points added") ||
        (t.includes("points") && (t.includes("successfully added") || t.includes("added to your") || t.includes("credited"))) ||
        (t.includes("points") && t.includes("play store"))
    );
}

// --- SMART WORKER LOAD BALANCER & QUEUE ENGINE ---
const busyWorkers = new Set(); // কোন কোন টেলিগ্রাম অ্যাকাউন্ট এখন কাজে ব্যস্ত
let isQueueProcessing = false;

// সঠিক BD Phone Formatter
function formatBdPhone(raw) {
    let num = (raw || "").toString().replace(/[^0-9]/g, "");
    if (num.startsWith("880")) return "+" + num;
    if (num.startsWith("0")) return "+880" + num.substring(1);
    if (num.startsWith("1") && num.length === 10) return "+880" + num;
    return "+" + num;
}

// ---------------- 3b. USER BOT REFERRAL SYSTEM ----------------
const FOLDER_INVITE_LINK = "https://t.me/addlist/BmHpnIKMpzQzN2Fl";
const WELCOME_BANNER_IMG = "https://pub-4c6b2dbf3a0c4862a8964b1546de6283.r2.dev/1793161477971_file_000000003be882468416131a626117c0.png";

const REQUIRED_CHANNELS = [
    { name: "📢 Main Channel", url: "https://t.me/googleplaypointhack", username: "@googleplaypointhack" },
    { name: "📋 All Order Log", url: "https://t.me/ppmododderlog", username: "@ppmododderlog" },
    { name: "💬 Community Group", url: "https://t.me/GPPHMCOMMUNITY", username: "@GPPHMCOMMUNITY" },
    { name: "🎥 PP Tube Official", url: "https://t.me/pptubeofc", username: "@pptubeofc" },
    { name: "🌟 User Feedback", url: "https://t.me/ppmodfeedback", username: "@ppmodfeedback" }
];

function generateReferralCode() {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let randomPart = "";
    for (let i = 0; i < 6; i++) {
        randomPart += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return `PPQ-REF-${randomPart}`;
}

// টেলিগ্রাম আইডি অথবা @username দিয়ে ইউজার খোঁজার স্মার্ট ফাংশন
async function findBotUserByIdOrUsername(queryStr) {
    if (!queryStr) return null;
    const clean = queryStr.trim();
    const cleanUser = clean.replace(/^@/, "").toLowerCase();

    // ১. সরাসরি টেলিগ্রাম আইডি দিয়ে খোঁজা
    try {
        const docById = await db.collection("tg_bot_users").doc(clean).get();
        if (docById.exists) return { id: docById.id, ...docById.data() };
    } catch (e) {}

    // ২. @username দিয়ে ফায়ারস্টোরে খোঁজা
    try {
        const snap = await db.collection("tg_bot_users")
            .where("username", "in", [`@${cleanUser}`, cleanUser, clean])
            .limit(1)
            .get();
        if (!snap.empty) return { id: snap.docs[0].id, ...snap.docs[0].data() };
    } catch (e) {}

    // ৩. রিয়েলটাইম স্ক্যান ফলব্যাক
    try {
        const allSnap = await db.collection("tg_bot_users").limit(350).get();
        const found = allSnap.docs.find(d => {
            const un = (d.data().username || "").replace(/^@/, "").toLowerCase();
            return un === cleanUser || d.id === clean;
        });
        if (found) return { id: found.id, ...found.data() };
    } catch (e) {}

    return null;
}

// ---------------- ANTI-FAKE REFERRAL COUNTRY FILTER & WHITELIST ----------------
const adminWhitelistedPhones = new Set();

async function checkAllowedCountry(rawPhone) {
    if (!rawPhone) return { allowed: false, phone: "" };
    const clean = rawPhone.toString().replace(/[^0-9]/g, "");

    // ১. শুধুমাত্র বাংলাদেশ (+880) স্বয়ংক্রিয়ভাবে অনুমোদিত
    if (clean.startsWith("880")) {
        return { allowed: true, country: "বাংলাদেশ (+880)", phone: clean, isProbashi: false };
    }

    // ২. অ্যাডমিন অনুমোদিত প্রবাসী নম্বর চেক (Memory & Firestore)
    if (adminWhitelistedPhones.has(clean)) {
        return { allowed: true, country: "অনুমোদিত প্রবাসী (Whitelisted)", phone: clean, isProbashi: true };
    }

    try {
        const snap = await db.collection("allowed_phones").doc(clean).get();
        if (snap.exists) {
            adminWhitelistedPhones.add(clean);
            return { allowed: true, country: "অনুমোদিত প্রবাসী (Whitelisted)", phone: clean, isProbashi: true };
        }
    } catch (e) {}

    return { allowed: false, phone: clean, isProbashi: false };
}

// ---------------- 5 REAL IMAGES WITH 30s TIMER & 2 CHANCES ----------------
const pendingCaptchas = new Map(); // userId -> { code, expires, attempts, messageId, timer, chatId }

const IMAGE_CAPTCHA_POOL = [
    { code: "3H7ZK", url: "https://pub-4c6b2dbf3a0c4862a8964b1546de6283.r2.dev/webp/3H7ZK.png" },
    { code: "4J8K7", url: "https://pub-4c6b2dbf3a0c4862a8964b1546de6283.r2.dev/webp/4J8K7.png" },
    { code: "6P9T3", url: "https://pub-4c6b2dbf3a0c4862a8964b1546de6283.r2.dev/webp/6P9T3.png" },
    { code: "7KQ9F", url: "https://pub-4c6b2dbf3a0c4862a8964b1546de6283.r2.dev/webp/7KQ9F.png" },
    { code: "8K4Q7", url: "https://pub-4c6b2dbf3a0c4862a8964b1546de6283.r2.dev/webp/8K4Q7.png" },
    { code: "9F2M6", url: "https://pub-4c6b2dbf3a0c4862a8964b1546de6283.r2.dev/webp/9F2M6.png" }
];

async function sendRandomCaptcha(chatId, userId, rawAttempt = 1) {
    // নিশ্চিত ১ অথবা ২ নির্ধারণ (মেসেজ আইডি পাস হওয়ার বাগ প্রতিরোধ)
    const attemptNum = (rawAttempt === 2) ? 2 : 1;

    // পূর্বের কোনো রানিং টাইমার থাকলে বন্ধ করা
    if (pendingCaptchas.has(userId)) {
        const prev = pendingCaptchas.get(userId);
        if (prev.timer) clearTimeout(prev.timer);
    }

    const item = IMAGE_CAPTCHA_POOL[Math.floor(Math.random() * IMAGE_CAPTCHA_POOL.length)];
    const code = item.code.toUpperCase();
    const expiresAt = Date.now() + 30000; // প্রতিটি ট্রাই এর জন্য পৃথক পূর্ণ ৩০ সেকেন্ড

    const caption = 
        `🖼️ <b>ছবি দেখে ক্যাপচা পূরণ করুন (৩০ সেকেন্ড সময়)</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
        `রোবট ও স্ক্রিপ্ট প্রতিরোধে <b>উপরের ছবিতে থাকা ৫ অক্ষরের কোডটি</b> দেখে দ্রুত লিখে পাঠান:\n\n` +
        `⏱️ <b>সময়সীমা:</b> ৩০ সেকেন্ড (সুযোগ: <b>${attemptNum}/২</b>)\n` +
        `👉 ছবিতে থাকা ইংরেজি বড় হাতের অক্ষর ও সংখ্যা দেখে লিখে সেন্ড করুন।\n\n` +
        `⚠️ <b>সতর্কতা:</b> পরপর ২ বার ভুল বা সময় পার হলে অ্যাকাউন্ট <b>১২ ঘণ্টার জন্য লক</b> হয়ে যাবে!`;

    const kb = {
        inline_keyboard: [[{ text: "🔄 নতুন ছবি দিন (Change Image)", callback_data: `new_cpt_img:${attemptNum}` }]]
    };

    let sentMsg = null;
    try {
        sentMsg = await userNotifyBot.sendPhoto(chatId, item.url, {
            caption: caption,
            parse_mode: "HTML",
            reply_markup: kb
        });
    } catch (e) {
        sentMsg = await userNotifyBot.sendMessage(chatId, caption, {
            parse_mode: "HTML",
            reply_markup: kb
        });
    }

    const msgId = sentMsg ? sentMsg.message_id : null;

    // ৩০ সেকেন্ড পর স্বয়ংক্রিয় মেসেজ ডিলিট ও ব্যর্থতা নোটিফিকেশন টাইমার
    const timer = setTimeout(async () => {
        const curr = pendingCaptchas.get(userId);
        if (!curr || curr.code !== code) return;
        pendingCaptchas.delete(userId);

        if (msgId) {
            userNotifyBot.deleteMessage(chatId, msgId).catch(() => {});
        }

        if (attemptNum === 1) {
            // ১ম সুযোগে ৩০ সেকেন্ড শেষ -> ২য় সুযোগের সুযোগ থাকবে
            return userNotifyBot.sendMessage(chatId,
                `⏱️ <b>সময় শেষ! (৩০ সেকেন্ড পার হয়ে গেছে)</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                `❌ আপনি ৩০ সেকেন্ডের মধ্যে ক্যাপচা কোডটি পাঠাননি।\n` +
                `⚠️ আপনার এখনও <b>১টি সুযোগ বাকি আছে (সুযোগ: ২/২)</b>।\n\n` +
                `👉 নতুন ক্যাপচা পেতে নিচের বাটনে চাপ দিন:`,
                {
                    parse_mode: "HTML",
                    reply_markup: {
                        inline_keyboard: [
                            [{ text: "🧩 নতুন ক্যাপচা দিন (সুযোগ ২/২)", callback_data: "cpt_second_chance" }]
                        ]
                    }
                }
            ).catch(() => {});
        } else {
            // ২য় সুযোগেও ৩০ সেকেন্ড পার -> ১২ ঘণ্টা লক
            const lockDuration = 12 * 60 * 60 * 1000;
            const lockedUntil = Date.now() + lockDuration;
            const failReason = "ক্যাপচার নির্ধারিত ৩০ সেকেন্ড সময় অতিক্রম করায় সময় শেষ হয়েছে।";

            await db.collection("tg_bot_users").doc(userId).set({
                captchaLockedUntil: lockedUntil,
                captchaLockReason: failReason,
                isVerified: false
            }, { merge: true }).catch(() => {});

            return userNotifyBot.sendMessage(chatId,
                `🚫 <b>অ্যাকাউন্ট ১২ ঘণ্টার জন্য লক!</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                `⚠️ <b>লক হওয়ার কারণ:</b>\n<i>${failReason} (সুযোগ ২/২ শেষ)</i>\n\n` +
                `⏳ রোবট ও ফেক ভেরিফিকেশন রোধে অ্যাকাউন্টটি সাময়িক লক করা হয়েছে। ১২ ঘণ্টা পর পুনরায় ভেরিফাই করতে পারবেন।\n` +
                `💬 প্রয়োজনে এডমিনের সাথে যোগাযোগ করুন: @Blackmoney54`,
                { parse_mode: "HTML" }
            ).catch(() => {});
        }
    }, 30000);

    pendingCaptchas.set(userId, {
        code: code,
        expires: expiresAt,
        attempts: attemptNum,
        messageId: msgId,
        timer: timer,
        chatId: chatId
    });

    return sentMsg;
}

async function checkUserMembership(userId) {
    try {
        const uid = parseInt(userId, 10);
        if (!uid || isNaN(uid)) return false;

        // সব REQUIRED_CHANNELS চেক করা: কোনো একটিতে সরাসরি left/kicked হলে false
        for (const ch of REQUIRED_CHANNELS) {
            const target = ch && ch.username ? ch.username.trim() : "";
            if (!target) continue;
            try {
                const member = await userNotifyBot.getChatMember(target, uid);
                if (member && ["left", "kicked"].includes(member.status)) {
                    return false;
                }
            } catch (e) {
                const errStr = (e && e.message) || "";
                // বট চ্যানেল/গ্রুপের Admin না হলে বা টেলিগ্রাম chat not found দিলে কেবল সেটিকে স্কিপ করে বাকিগুলো যাচাই করবে
                if (
                    errStr.includes("CHAT_ADMIN_REQUIRED") ||
                    errStr.includes("member list is inaccessible") ||
                    errStr.includes("chat not found") ||
                    errStr.includes("administrator rights")
                ) {
                    continue;
                }
                return false;
            }
        }
        return true;
    } catch (e) {
        return false;
    }
}

async function enforceChannelMembership(chatId, userId) {
    const isMember = await checkUserMembership(userId);
    if (!isMember) {
        // ইউজার চ্যানেল বা গ্রুপ থেকে বের হয়ে গেলে ভেরিফিকেশন বাতিল করা
        try {
            const userRef = db.collection("tg_bot_users").doc(userId);
            const userSnap = await userRef.get();
            if (userSnap.exists && userSnap.data().isVerified) {
                await userRef.set({ isVerified: false, verificationStage: "awaiting_captcha" }, { merge: true });
                cfFetch(`${CF_API}/api/bot/user/update`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ id: userId, isVerified: 0 })
                }).catch(() => {});
            }
        } catch (e) {}

        await userNotifyBot.sendMessage(chatId,
            `⚠️ <b>আপনি চ্যানেল বা গ্রুপ থেকে লিভ নিয়েছেন!</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
            `গ্রুপ বা চ্যানেল থেকে বের হয়ে যাওয়ায় আপনার ভেরিফিকেশন বাতিল হয়েছে। পুনরায় বট ও রেফারেল সুবিধা পেতে নিচের ৫টি চ্যানেল ও গ্রুপেই জয়েন করে ক্যাপচা পূরণ করুন:\n\n` +
            `├ 📢 <a href="https://t.me/googleplaypointhack">Main Channel</a>\n` +
            `├ 📋 <a href="https://t.me/ppmododderlog">All Order Log</a>\n` +
            `├ 💬 <a href="https://t.me/GPPHMCOMMUNITY">Community Group</a>\n` +
            `├ 🎥 <a href="https://t.me/pptubeofc">PP Tube Official</a>\n` +
            `└ 🌟 <a href="https://t.me/ppmodfeedback">User Feedback</a>\n\n` +
            `👉 ১-ক্লিকে সব জয়েন করতে নিচের বাটনে চাপ দিন:`,
            {
                parse_mode: "HTML",
                disable_web_page_preview: true,
                reply_markup: {
                    inline_keyboard: [
                        [{ text: "🚀 Join All Channels (1-Click Folder)", url: FOLDER_INVITE_LINK }],
                        [{ text: "🔄 জয়েন করেছি, ক্যাপচা ভেরিফাই করুন", callback_data: "recheck_channels" }]
                    ]
                }
            }
        ).catch(() => {});
        return false;
    }
    return true;
}

function getMainMenuReplyKeyboard(isVerified = false, isAdminUser = false) {
    const row3 = isAdminUser
        ? [{ text: isVerified ? "🔗 Connect Web" : "🔐 Verify Account" }, { text: "⚡ Admin Controls" }]
        : [{ text: isVerified ? "🔗 Connect Web" : "🔐 Verify Account" }, { text: "💬 Support" }];

    return {
        keyboard: [
            [{ text: "🚀 Auto Quest (3s)" }, { text: "👤 Profile" }],
            [{ text: "👥 Referral" }, { text: "🏆 Leaderboard" }],
            row3
        ],
        resize_keyboard: true,
        is_persistent: true
    };
}

function buildAdminControlDashboard() {
    const text = 
        `⚡ <b>PP QUEST EXECUTIVE ADMIN CONTROLS</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `👑 <b>ম্যানেজমেন্ট প্যানেল:</b>\n` +
        `নিচের বাটনগুলো দিয়ে যেকোনো ইউজারের রেফারেল অডিট, রিসেট এবং চ্যানেল লিভ নেওয়া ইউজারদের বাদ দিন:\n\n` +
        `├ 🔍 <b>Audit Leaderboard:</b> চ্যানেল থেকে লিভ নেওয়া ইউজারদের শনাক্ত ও বাদ দেওয়া\n` +
        `├ 🔒 <b>Locked Users:</b> ১২ ঘণ্টার লক হওয়া অ্যাকাউন্ট তালিকা ও আনলক\n` +
        `├ 🔄 <b>Reset All:</b> সবার ফেক রেফার সম্পূর্ণ মুছে ০ করা\n` +
        `├ 👤 <b>Reset User:</b> নির্দিষ্ট আইডি বা @username রিসেট করা\n` +
        `├ 💰 <b>Reset Balance:</b> নির্দিষ্ট ইউজারের রেফার আয় ০ করা\n` +
        `├ 📢 <b>Broadcast:</b> সকল ভেরিফাইড ইউজারকে মেসেজ পাঠানো\n` +
        `└ 📱 <b>Allow Phone:</b> প্রবাসী বাংলাদেশিদের নম্বর চালু করা\n` +
        `━━━━━━━━━━━━━━━━━━━━━━`;

    const keyboard = {
        inline_keyboard: [
            [
                { text: "🔍 Audit & Verify Leaderboard", callback_data: "adm_audit_leaderboard" },
                { text: "🔒 Locked Accounts (12h)", callback_data: "adm_view_locked" }
            ],
            [
                { text: "🔓 Unlock User", callback_data: "adm_ask_unlock_user" },
                { text: "👤 Reset User (ID/@User)", callback_data: "adm_ask_reset_user" }
            ],
            [
                { text: "🔄 Reset All Referrals", callback_data: "adm_ask_reset_all" },
                { text: "💰 Reset User Ref Balance", callback_data: "adm_ask_reset_bal" }
            ],
            [
                { text: "📱 Allow Probashi Number", callback_data: "adm_ask_allow_phone" },
                { text: "🏆 Admin Leaderboard", callback_data: "show_leaderboard" }
            ],
            [
                { text: "📊 Server Live Stats", callback_data: "panel_view_stats" },
                { text: "⚙️ System Config", callback_data: "panel_refresh" }
            ]
        ]
    };
    return { text, reply_markup: keyboard };
}

function getJoinKeyboard(userId, refId = null, isVerified = false) {
    const verifyData = refId ? `verify_ref:${refId}` : "verify_ref:none";
    if (isVerified) {
        return {
            inline_keyboard: [
                [{ text: "🚀 Auto Quest (Website)", url: "https://ppmods.netlify.app/" }],
                [{ text: "🔗 Connect Web Account", callback_data: "ask_connect_web" }],
                [{ text: "👥 Referral Dashboard", callback_data: "my_ref_info" }, { text: "🏆 Leaderboard", callback_data: "show_leaderboard" }],
                [{ text: "📢 Main Community", url: "https://t.me/googleplaypointhack" }]
            ]
        };
    }
    return {
        inline_keyboard: [
            [{ text: "🚀 Join All Channels (1-Click Folder)", url: FOLDER_INVITE_LINK }],
            [{ text: "🔐 Verify Account / একাউন্ট ভেরিফাই", callback_data: verifyData }],
            [
                { text: "🏆 Top 10 Leaderboard", callback_data: "show_leaderboard" },
                { text: "👥 Referral Stats", callback_data: "my_ref_info" }
            ]
        ]
    };
}

// ---------------- ADMIN SWIPE-TO-REPLY & COMMAND HANDLERS ----------------
// Helper: User Dashboard Card Formatter
function buildUserAdminCard(uid, uData, phoneNo = "") {
    const cleanBal = Math.round(((Number(uData.balance) || 0) + Number.EPSILON) * 100) / 100;
    const cleanPoints = Number(uData.playPoints) || 0;
    const isBanned = (uData.banned === true || uData.banned === 1 || uData.banned === "1");
    const joinDate = uData.createdAt && uData.createdAt.toDate ? uData.createdAt.toDate().toLocaleString("en-GB", { timeZone: "Asia/Dhaka" }) : "—";

    const curStars = Number(uData.loyaltyStars || 0);
    const realBal = Number(uData.realBalance !== undefined ? uData.realBalance : (uData.balance || 0));
    const bonusBal = Number(uData.bonusBalance || 0);
    const cleanName = (uData.name || "User").replace(/[<>&]/g, "").trim().slice(0, 30);
    const cleanEmail = (uData.email || "No Email").replace(/[<>&]/g, "").trim();
    const cleanPhone = phoneNo || uData.phone || "Not Shared";

    const text = 
        `👤 <b>USER PROFILE MANAGEMENT</b>\n\n` +
        `📛 <b>Name:</b> ${cleanName}\n` +
        `📧 <b>Email:</b> <code>${cleanEmail}</code>\n` +
        `🆔 <b>UID:</b> <code>${uid}</code>\n` +
        `📱 <b>Phone:</b> <code>${cleanPhone.startsWith("+") ? cleanPhone : (cleanPhone !== "Not Shared" ? "+" + cleanPhone : cleanPhone)}</code>\n\n` +
        `💰 <b>Real (Deposit):</b> <code>${realBal} Coins</code>\n` +
        `🎁 <b>Bonus (Other):</b> <code>${bonusBal} Coins</code>\n` +
        `🪙 <b>Total Coins:</b> <b>${cleanBal} Coins</b>\n\n` +
        `🎖️ <b>Loyalty Stars:</b> <b>${curStars} / 10 Stars</b> <i>(Real-এ বাড়ে)</i>\n` +
        `✈️ <b>Telegram:</b> ${uData.tgChatId || "Not Connected"}\n` +
        `📅 <b>Joined:</b> ${joinDate}\n` +
        `📌 <b>Status:</b> ${isBanned ? "🚫 <b>BANNED</b>" : "✅ <b>ACTIVE</b>"}`;

    const keyboard = {
        inline_keyboard: [
            [
                { text: isBanned ? "✅ Unban User" : "🚫 Ban User", callback_data: `u_toggle_ban:${uid}` },
                { text: "🔄 Refresh", callback_data: `u_refresh:${uid}` }
            ],
            [
                { text: "➕ Add Real", callback_data: `u_ask_add_real:${uid}` },
                { text: "➖ Deduct Real", callback_data: `u_ask_sub_real:${uid}` }
            ],
            [
                { text: "➕ Add Bonus", callback_data: `u_ask_add_bonus:${uid}` },
                { text: "➖ Deduct Bonus", callback_data: `u_ask_sub_bonus:${uid}` }
            ],
            [
                { text: "⭐ +1 Star", callback_data: `u_mod_star:${uid}:1` },
                { text: "⭐ -1 Star", callback_data: `u_mod_star:${uid}:-1` }
            ]
        ]
    };

    return { text, reply_markup: keyboard };
}

// Web Connect Pending Prompts (userId -> timestamp)
const pendingWebConnect = new Map();

async function linkTelegramToWebAccount(chatId, tgUserId, queryInput, msgFrom = null) {
    const q = String(queryInput || "").trim();
    if (!q || q.length < 3) {
        return userNotifyBot.sendMessage(chatId,
            `💡 <b>সঠিক নিয়ম:</b>\nআপনার ওয়েবসাইটের <b>Email</b> অথবা <b>UID</b> দিয়ে লিখুন:\n👉 <code>/connect your@gmail.com</code>\n👉 <code>/connect YourWebUID</code>`,
            { parse_mode: "HTML" }
        );
    }

    let webUser = null;
    try {
        const cfRes = await cfFetch(`${CF_API}/api/user/find?q=${encodeURIComponent(q)}`);
        const cfData = await cfRes.json().catch(() => null);
        if (cfData && cfData.ok && cfData.user) {
            webUser = cfData.user;
        }
    } catch (e) {}

    if (!webUser) {
        try {
            const byUid = await db.collection("users").doc(q).get().catch(() => null);
            if (byUid && byUid.exists) {
                webUser = { uid: byUid.id, ...byUid.data() };
            } else {
                const byEmail = await db.collection("users").where("email", "==", q.toLowerCase()).limit(1).get().catch(() => null);
                if (byEmail && !byEmail.empty) {
                    webUser = { uid: byEmail.docs[0].id, ...byEmail.docs[0].data() };
                }
            }
        } catch (e) {}
    }

    if (!webUser || !webUser.uid) {
        return userNotifyBot.sendMessage(chatId,
            `❌ <b>অ্যাকাউন্ট পাওয়া যায়নি!</b>\n<code>${safeTgHtml(q)}</code> দিয়ে কোনো PP QUEST ওয়েব অ্যাকাউন্ট খুঁজে পাওয়া যায়নি।\n\n💡 ওয়েবসাইটে লগইন করা <b>ইমেইল</b> বা <b>Profile > UID</b> সঠিকভাবে দিয়ে আবার চেষ্টা করুন।`,
            { parse_mode: "HTML" }
        );
    }

    const webUid = String(webUser.uid).trim();
    const webName = safeTgHtml((webUser.name && webUser.name !== "User" ? webUser.name : "") || webUser.email || "PP QUEST User");
    const webEmail = safeTgHtml(webUser.email || "—");

    await Promise.all([
        cfFetch(`${CF_API}/api/user/link-tg`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ uid: webUid, tgChatId: String(tgUserId) })
        }).catch(() => {}),
        cfFetch(`${CF_API}/api/bot/user/update`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                id: String(tgUserId),
                name: (msgFrom && msgFrom.first_name) || "User",
                username: (msgFrom && msgFrom.username) ? `@${msgFrom.username}` : "",
                websiteUid: webUid
            })
        }).catch(() => {}),
        db.collection("tg_bot_users").doc(String(tgUserId)).set({
            id: String(tgUserId),
            websiteUid: webUid,
            websiteName: webUser.name || "",
            websiteEmail: webUser.email || "",
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true }).catch(() => {}),
        db.collection("users").doc(webUid).set({
            tgChatId: String(tgUserId),
            tgLinkedAt: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true }).catch(() => {})
    ]);

    return userNotifyBot.sendMessage(chatId,
        `✅ <b>ওয়েব অ্যাকাউন্ট সফলভাবে কানেক্ট হয়েছে!</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
        `📛 <b>অ্যাকাউন্ট নাম (Web Name):</b> <b>${webName}</b>\n` +
        `📧 <b>ইমেইল:</b> <code>${webEmail}</code>\n` +
        `🆔 <b>Web UID:</b> <code>${safeTgHtml(webUid)}</code>\n` +
        `🪙 <b>কয়েন ব্যালেন্স:</b> <b>${Math.round(((Number(webUser.balance) || 0) + Number.EPSILON) * 10) / 10} PP Coins</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `এখন থেকে সব অর্ডার ও ডিপোজিট আপডেট সরাসরি আপনার টেলিগ্রামে পৌঁছে যাবে! 🚀`,
        {
            parse_mode: "HTML",
            reply_markup: {
                inline_keyboard: [
                    [{ text: "👤 প্রোফাইল দেখুন", callback_data: "refresh_profile_view" }],
                    [{ text: "🌐 Open PP QUEST Web", url: "https://ppmods.netlify.app/" }]
                ]
            }
        }
    );
}

userNotifyBot.onText(/^\/connect(?:@\w+)?(?:\s+(.+))?$/i, async (msg, match) => {
    const chatId = msg.chat.id;
    const fromId = msg.from.id.toString();
    const arg = (match && match[1]) ? match[1].trim() : "";
    if (!arg) {
        pendingWebConnect.set(fromId, Date.now());
        return userNotifyBot.sendMessage(chatId,
            `🔗 <b>ওয়েব অ্যাকাউন্ট কানেক্ট করুন</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
            `আপনার <b>PP QUEST</b> ওয়েবসাইটের <b>Gmail</b> অথবা <b>Profile > UID</b> লিখে পাঠান:\n\n` +
            `<i>উদাহরণ: <code>example@gmail.com</code> অথবা আপনার UID</i>`,
            { parse_mode: "HTML" }
        );
    }
    pendingWebConnect.delete(fromId);
    return linkTelegramToWebAccount(chatId, fromId, arg, msg.from);
});

userNotifyBot.on("message", async (msg) => {
    try {
        const text = (msg.text || "").trim();
        const chatId = msg.chat.id;
        const fromId = msg.from ? msg.from.id.toString() : chatId.toString();

        // অ্যাডমিন স্ট্যাটাস সবার উপরে নিশ্চিতভাবে চেক করা
        const isFromAdmin = isBotAdmin(chatId) || (msg.from && isBotAdmin(msg.from.id));

        // Web Connect Interactive Flow (UID/Email text reply)
        if (pendingWebConnect.has(fromId) && !text.startsWith("/") && !msg.contact) {
            const askedAt = pendingWebConnect.get(fromId);
            if (Date.now() - askedAt < 5 * 60 * 1000 && text && !["🚀 Auto Quest (3s)", "🔗 Connect Web", "🌐 Visit Website", "👤 Profile", "👥 Referral", "🏆 Leaderboard", "⚡ Admin Controls", "🔐 Verify Account", "💬 Support"].includes(text)) {
                pendingWebConnect.delete(fromId);
                return linkTelegramToWebAccount(chatId, fromId, text, msg.from);
            }
            pendingWebConnect.delete(fromId);
        }

        // স্থায়ী মেনু বাটন হ্যান্ডলার
        if (text === "🚀 Auto Quest (3s)" || text === "🌐 Visit Website") {
            return userNotifyBot.sendMessage(chatId,
                `⚡ <b>PP QUEST AUTO QUEST ENGINE</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                `মাত্র ৩ সেকেন্ডে গুগল প্লে পয়েন্ট কোয়েস্ট টাস্ক সম্পন্ন করতে নিচের লিংকে যান:\n\n` +
                `👉 <a href="https://ppmods.netlify.app/">https://ppmods.netlify.app/</a>\n\n` +
                `📢 <b>অফিশিয়াল চ্যানেল:</b> @googleplaypointhack`,
                { parse_mode: "HTML", disable_web_page_preview: false }
            );
        }
        if (text === "🔗 Connect Web") {
            pendingWebConnect.set(fromId, Date.now());
            return userNotifyBot.sendMessage(chatId,
                `🔗 <b>ওয়েব অ্যাকাউন্ট কানেক্ট করুন</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                `আপনার <b>PP QUEST</b> ওয়েবসাইটের <b>Gmail</b> অথবা <b>Profile > UID</b> লিখে পাঠান (অথবা <code>/connect your@gmail.com</code> লিখুন):`,
                { parse_mode: "HTML" }
            );
        }
        if (text === "👤 Profile") {
            return sendFullUserProfile(chatId, fromId, msg.from);
        }
        if (text === "👥 Referral") {
            const isJoined = await enforceChannelMembership(chatId, fromId);
            if (!isJoined) return;
            const userName = `${msg.from.first_name || ""} ${msg.from.last_name || ""}`.trim();
            const userUsername = msg.from.username ? `@${msg.from.username}` : "";
            return sendReferralDashboard(chatId, fromId, userName, userUsername, null);
        }
        if (text === "🏆 Leaderboard") {
            const isJoined = await enforceChannelMembership(chatId, fromId);
            if (!isJoined) return;
            return sendLeaderboard(chatId, fromId, null);
        }
        if (text === "⚡ Admin Controls" && isFromAdmin) {
            const panel = buildAdminControlDashboard();
            return userNotifyBot.sendMessage(chatId, panel.text, {
                parse_mode: "HTML",
                reply_markup: panel.reply_markup
            });
        }
        if (text === "🔐 Verify Account") {
            const isJoined = await checkUserMembership(fromId);
            if (!isJoined) {
                return enforceChannelMembership(chatId, fromId);
            }
            const userRef = db.collection("tg_bot_users").doc(fromId);
            const userSnap = await userRef.get().catch(() => null);
            const userData = (userSnap && userSnap.exists) ? userSnap.data() : {};
            if (userData.isVerified) {
                return userNotifyBot.sendMessage(chatId, "✅ <b>আপনার অ্যাকাউন্ট ইতিমধ্যে সম্পূর্ণ ভেরিফাইড!</b>", {
                    parse_mode: "HTML",
                    reply_markup: getMainMenuReplyKeyboard(true, isFromAdmin)
                });
            }
            if (userData.captchaLockedUntil) {
                const lockMs = Number(userData.captchaLockedUntil) - Date.now();
                if (lockMs > 0) {
                    const hoursLeft = Math.floor(lockMs / (1000 * 60 * 60));
                    const minsLeft = Math.ceil((lockMs % (1000 * 60 * 60)) / (1000 * 60));
                    return userNotifyBot.sendMessage(chatId,
                        `🚫 <b>আপনার ভেরিফিকেশন ১২ ঘণ্টার জন্য লক!</b>\n⏳ আর <b>${hoursLeft} ঘণ্টা ${minsLeft} মিনিট</b> পর চেষ্টা করুন অথবা এডমিনের সাথে যোগাযোগ করুন: @Blackmoney54`,
                        { parse_mode: "HTML" }
                    );
                }
            }
            if (userData.phone) {
                return sendRandomCaptcha(chatId, fromId, 1);
            }
            return userNotifyBot.sendMessage(chatId,
                `🛡️ <b>অ্যাকাউন্ট ভেরিফিকেশন (ধাপ ১ / ২)</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                `নিচের <b>"📱 Share Contact / ফোন নম্বর ভেরিফাই"</b> বাটনে চাপ দিন:\n\n` +
                `✅ <b>অনুমোদিত দেশ:</b> বাংলাদেশ (+880)। প্রবাসী বাংলাদেশিরা নম্বর অ্যালাউ করতে এডমিনের সাথে যোগাযোগ করুন।`,
                {
                    parse_mode: "HTML",
                    reply_markup: {
                        keyboard: [[{ text: "📱 Share Contact / ফোন নম্বর ভেরিফাই", request_contact: true }]],
                        resize_keyboard: true,
                        one_time_keyboard: true
                    }
                }
            );
        }
        if (text === "💬 Support") {
            return userNotifyBot.sendMessage(chatId,
                `💬 <b>PP QUEST এডমিন সাপোর্ট</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                `যেকোনো সমস্যা, ডিপোজিট বা ভেরিফিকেশনে সরাসরি যোগাযোগ করুন:\n` +
                `👉 <a href="https://t.me/Blackmoney54">@Blackmoney54</a>`,
                { parse_mode: "HTML" }
            );
        }

        // Skip only commands with separate dedicated onText handlers
        if (/^\/(?:start|profile|leaderboard|top|lb|referr|refer|referral|ref|panel544|connect)(?:@\w+)?/i.test(text)) return;
        const replyTo = msg.reply_to_message;

        // ---------------- 1. PHONE CONTACT VERIFICATION (STEP 1) ----------------
        if (msg.contact) {
            const contact = msg.contact;
            const fromId = msg.from ? msg.from.id.toString() : "";
            const contactUserId = contact.user_id ? contact.user_id.toString() : "";

            // Anti-Spoofing: Reject missing user_id or another user's contact card
            if (!contactUserId || contactUserId !== fromId) {
                return userNotifyBot.sendMessage(chatId,
                    `❌ <b>ভেরিফিকেশন ব্যর্থ!</b>\n\nঅন্য কারো বা ফরোয়ার্ড করা কন্টাক্ট গ্রহণযোগ্য নয়। নিচে দেওয়া বাটনে চাপ দিয়ে আপনার নিজস্ব টেলিগ্রাম অ্যাকাউন্টের ফোন নম্বর শেয়ার করুন।`,
                    {
                        parse_mode: "HTML",
                        reply_markup: {
                            keyboard: [[{ text: "📱 Share Contact / ফোন নম্বর ভেরিফাই", request_contact: true }]],
                            resize_keyboard: true,
                            one_time_keyboard: true
                        }
                    }
                );
            }

            // Channel Membership Check
            const isJoined = await checkUserMembership(fromId);
            if (!isJoined) {
                return enforceChannelMembership(chatId, fromId);
            }

            // Country Whitelist Check: Only Bangladesh (+880) or Admin Whitelisted Probashi
            const countryCheck = await checkAllowedCountry(contact.phone_number);
            if (!countryCheck.allowed) {
                return userNotifyBot.sendMessage(chatId,
                    `❌ <b>অননুমোদিত দেশ / Unsupported Country!</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                    `🇧🇩 <b>বাংলা:</b>\n` +
                    `আপনার ফোন নম্বরটি (<code>+${countryCheck.phone}</code>) অনুমোদিত দেশের তালিকায় নেই।\n` +
                    `শুধুমাত্র <b>বাংলাদেশি নম্বর (+880)</b> সরাসরি অনুমোদিত। আপনি যদি <b>প্রবাসী বাংলাদেশি</b> হয়ে থাকেন, তবে আপনার নম্বরটি অনুমোদন করতে সরাসরি অ্যাডমিনের সাথে যোগাযোগ করুন।\n\n` +
                    `🇬🇧 <b>English:</b>\n` +
                    `Your phone number (<code>+${countryCheck.phone}</code>) is from an unsupported country.\n` +
                    `Only Bangladeshi numbers (+880) are automated. If you are an expatriate Bangladeshi, please contact Admin to whitelist your number.\n━━━━━━━━━━━━━━━━━━━━━━`,
                    {
                        parse_mode: "HTML",
                        reply_markup: {
                            inline_keyboard: [
                                [{ text: "💬 Contact Admin / এডমিন সাপোর্ট", url: "https://t.me/Blackmoney54" }]
                            ]
                        }
                    }
                );
            }

            // Duplicate phone check: 1 phone = 1 Telegram account
            const cleanPhone = countryCheck.phone;
            try {
                const phoneSnap = await db.collection("tg_bot_users").where("phone", "==", cleanPhone).get();
                if (!phoneSnap.empty) {
                    const existing = phoneSnap.docs.find(d => d.id !== fromId);
                    if (existing) {
                        return userNotifyBot.sendMessage(chatId,
                            `❌ <b>এই নম্বরটি ইতিমধ্যে ব্যবহৃত!</b>\n\n` +
                            `ফোন নম্বর <code>+${cleanPhone}</code> দিয়ে ইতিমধ্যে অন্য একটি টেলিগ্রাম অ্যাকাউন্ট ভেরিফাই করা হয়েছে।\n` +
                            `১টি ফোন নম্বর দিয়ে কেবল ১টি টেলিগ্রাম অ্যাকাউন্টই ভেরিফাই করা সম্ভব।`,
                            { parse_mode: "HTML", reply_markup: { remove_keyboard: true } }
                        );
                    }
                }
            } catch (e) {}

            // Save phone and advance stage to awaiting_captcha
            await db.collection("tg_bot_users").doc(fromId).set({
                id: fromId,
                phone: cleanPhone,
                phoneCountry: countryCheck.country,
                verificationStage: "awaiting_captcha",
                updatedAt: admin.firestore.FieldValue.serverTimestamp()
            }, { merge: true });

            return userNotifyBot.sendMessage(chatId,
                `✅ <b>ধাপ ১ সম্পন্ন! ফোন নম্বর যাচাইকৃত (${countryCheck.country})</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                `🧩 <b>ধাপ ২: রোবট/ক্যাপচা যাচাই (Verify Step 2):</b>\n\n` +
                `আপনি কোনো অটোমেটেড বট বা স্ক্রিপ্ট নন তা নিশ্চিত করতে নিচের <b>"Verify Step 2 (ক্যাপচা)"</b> বাটনে চাপ দিন।\n\n` +
                `⚠️ <b>সতর্কতা:</b> ক্যাপচায় ভুল উত্তর দিলে আপনার ভেরিফিকেশন <b>১২ ঘণ্টার জন্য লক</b> হয়ে যাবে!`,
                {
                    parse_mode: "HTML",
                    reply_markup: {
                        inline_keyboard: [
                            [{ text: "🧩 Verify Step 2 (ক্যাপচা শুরু করুন)", callback_data: "start_captcha" }]
                        ]
                    }
                }
            );
        }

        // ---------------- 2. USER TEXT CAPTCHA (30s & 2 ATTEMPTS) ----------------
        if (pendingCaptchas.has(fromId) && !text.startsWith("/")) {
            if (!text) {
                return userNotifyBot.sendMessage(chatId, "⚠️ <b>দয়া করে উপরের ছবিতে থাকা ৫ অক্ষরের কোডটি ইংরেজিতে লিখে পাঠান!</b>", { parse_mode: "HTML" });
            }
            const pending = pendingCaptchas.get(fromId);
            const userRef = db.collection("tg_bot_users").doc(fromId);
            const userSnap = await userRef.get().catch(() => null);
            const userData = (userSnap && userSnap.exists) ? userSnap.data() : {};

            // টাইমার ক্লিয়ার করা
            if (pending.timer) clearTimeout(pending.timer);

            // ১২ ঘণ্টার লকআউট চেক
            if (userData.captchaLockedUntil) {
                const lockMs = Number(userData.captchaLockedUntil) - Date.now();
                if (lockMs > 0) {
                    pendingCaptchas.delete(fromId);
                    const hoursLeft = Math.floor(lockMs / (1000 * 60 * 60));
                    const minsLeft = Math.ceil((lockMs % (1000 * 60 * 60)) / (1000 * 60));
                    const rReason = userData.captchaLockReason ? `\n⚠️ <b>কারণ:</b> <i>${userData.captchaLockReason}</i>` : "";
                    return userNotifyBot.sendMessage(chatId, `🚫 <b>আপনার অ্যাকাউন্ট ১২ ঘণ্টার জন্য লক!</b>${rReason}\n⏳ আর ${hoursLeft} ঘণ্টা ${minsLeft} মিনিট পর চেষ্টা করুন।`, { parse_mode: "HTML" });
                }
            }

            const isExpired = Date.now() > pending.expires;
            const cleanInput = text.toUpperCase().replace(/[^A-Z0-9]/g, "").trim();
            const correctCode = (pending.code || "").toUpperCase().trim();
            const isCorrect = !isExpired && (cleanInput === correctCode);

            // ক্যাপচা ছবি মেসেজটি ডিলিট করা
            if (pending.messageId) {
                userNotifyBot.deleteMessage(chatId, pending.messageId).catch(() => {});
            }

            if (isCorrect) {
                // ✅ ক্যাপচা সফল!
                pendingCaptchas.delete(fromId);

                await userRef.set({
                    id: fromId,
                    isVerified: true,
                    verificationStage: "completed",
                    captchaLockedUntil: null,
                    referralRewarded: true,
                    verifiedAt: admin.firestore.FieldValue.serverTimestamp()
                }, { merge: true });

                const uName = `${msg.from.first_name || ""} ${msg.from.last_name || ""}`.trim() || "User";
                const uUsername = msg.from.username ? `@${msg.from.username}` : "";

                cfFetch(`${CF_API}/api/bot/user/update`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        id: fromId,
                        name: uName,
                        username: uUsername,
                        phone: userData.phone || "",
                        isVerified: 1
                    })
                }).catch(() => {});

                // ভেরিফাইড ইউজার মেনু কীবোর্ড রিস্টোর করা
                userNotifyBot.sendMessage(chatId, "✅ <b>ভেরিফিকেশন সম্পন্ন! আপনার মেনু আনলক হয়েছে:</b>", {
                    parse_mode: "HTML",
                    reply_markup: getMainMenuReplyKeyboard(true, isFromAdmin)
                }).catch(() => {});

                // রেফারারকে বোনাস প্রদান (জীবনে একবারই: !userData.referralRewarded)
                const targetInviterId = userData.inviterId;
                if (targetInviterId && targetInviterId !== fromId && !userData.referralRewarded) {
                    const bonusToAdd = (publicCache && publicCache.config && publicCache.config.tgRefBonus !== undefined)
                        ? Number(publicCache.config.tgRefBonus)
                        : 0.5;

                    cfFetch(`${CF_API}/api/bot/user/update`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            id: targetInviterId,
                            addRefCount: 1,
                            addRefBalance: bonusToAdd
                        })
                    }).catch(() => {});

                    db.collection("tg_bot_users").doc(targetInviterId).set({
                        id: targetInviterId,
                        referralCount: admin.firestore.FieldValue.increment(1),
                        refBalance: admin.firestore.FieldValue.increment(bonusToAdd)
                    }, { merge: true }).catch(() => {});

                    userNotifyBot.sendMessage(targetInviterId,
                        `🎉 <b>নতুন সম্পূর্ণ ভেরিফাইড রেফার!</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                        `👤 ইউজার: <b>${safeTgHtml(uName)}</b>\n` +
                        `🪙 <b>+${bonusToAdd} PP Coins</b> রেফার ব্যালেন্সে যুক্ত হয়েছে!`,
                        { parse_mode: "HTML" }
                    ).catch(() => {});
                }

                userNotifyBot.sendMessage(chatId, "✅ <b>আপনার অ্যাকাউন্ট সফলভাবে সম্পূর্ণ ভেরিফাইড হয়েছে!</b>", {
                    parse_mode: "HTML",
                    reply_markup: getMainMenuReplyKeyboard(true, isFromAdmin)
                }).catch(() => {});

                return userNotifyBot.sendMessage(chatId,
                    `🎉 <b>অভিনন্দন! ক্যাপচা সফল হয়েছে!</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                    `📱 ফোন নম্বর: <b>+${userData.phone || "Verified"}</b>\n` +
                    `🧩 ক্যাপচা: <b>সফলভাবে যাচাইকৃত</b>\n━━━━━━━━━━━━━━━━━━━━━━\n\n` +
                    `এখন থেকে আপনি সম্পূর্ণ নিরাপদভাবে বন্ধুদের রেফার করে কয়েন ইনকাম করতে পারবেন।`,
                    {
                        parse_mode: "HTML",
                        reply_markup: {
                            inline_keyboard: [
                                [{ text: "👥 আমার রেফারেল ড্যাশবোর্ড", callback_data: "my_ref_info" }],
                                [{ text: "🏆 লিডারবোর্ড দেখুন", callback_data: "show_leaderboard" }]
                            ]
                        }
                    }
                );
            } else {
                // ❌ ব্যর্থ (৩০ সেকেন্ড শেষ অথবা ভুল কোড)
                const currentAttempts = (pending.attempts === 2) ? 2 : 1;
                pendingCaptchas.delete(fromId);

                let failSpecificReason = "";
                if (isExpired) {
                    failSpecificReason = "৩০ সেকেন্ড সময় পার হয়ে গেছে";
                } else {
                    failSpecificReason = `ভুল কোড লিখেছেন (আপনি দিয়েছেন: "${cleanInput}")`;
                }

                if (currentAttempts === 1) {
                    // ১ম সুযোগ ব্যর্থ -> ২য় সুযোগ দেওয়া হবে (পূর্ণ ৩০ সেকেন্ডের নতুন ক্যাপচা)
                    await userNotifyBot.sendMessage(chatId,
                        `❌ <b>${failSpecificReason}!</b>\n` +
                        `⚠️ আপনার <b>১টি শেষ সুযোগ বাকি আছে (সুযোগ: ২/২)</b>।\n` +
                        `নিচের ছবিতে থাকা নতুন ৫ অক্ষরের কোডটি ৩০ সেকেন্ডের মধ্যে লিখে পাঠান:`,
                        { parse_mode: "HTML" }
                    );
                    return sendRandomCaptcha(chatId, fromId, 2);
                } else {
                    // ২য় সুযোগও ব্যর্থ -> সুনির্দিষ্ট কারণসহ ১২ ঘণ্টার লকআউট
                    const lockDuration = 12 * 60 * 60 * 1000;
                    const lockedUntil = Date.now() + lockDuration;
                    const finalReason = `পরপর ২ বার ক্যাপচা ব্যর্থ (${failSpecificReason})`;

                    await userRef.set({
                        captchaLockedUntil: lockedUntil,
                        captchaLockReason: finalReason,
                        isVerified: false
                    }, { merge: true }).catch(() => {});

                    return userNotifyBot.sendMessage(chatId,
                        `🚫 <b>অ্যাকাউন্ট ১২ ঘণ্টার জন্য লক!</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                        `⚠️ <b>লক হওয়ার নির্দিষ্ট কারণ:</b>\n<i>${finalReason}</i>\n\n` +
                        `রোবট ও ফেক ভেরিফিকেশন প্রতিরোধে সিস্টেম স্বয়ংক্রিয়ভাবে ১২ ঘণ্টার জন্য লক করেছে।\n` +
                        `⏳ ১২ ঘণ্টা পর আবার চেষ্টা করতে পারবেন অথবা এডমিনের সাথে যোগাযোগ করুন: @Blackmoney54`,
                        { parse_mode: "HTML" }
                    );
                }
            }
        }

        // ---------------- 2b. ADMIN DIRECT COMMAND: /unlock <ID or @username> & /lockedusers ----------------
        if (text.startsWith("/unlock ") && isFromAdmin) {
            const queryTarget = text.replace("/unlock ", "").trim();
            const targetUser = await findBotUserByIdOrUsername(queryTarget);
            if (!targetUser) {
                return userNotifyBot.sendMessage(chatId, `❌ <code>${safeTgHtml(queryTarget)}</code> আইডি বা ইউজারনেম দিয়ে কোনো ইউজার পাওয়া যায়নি!`, { parse_mode: "HTML" });
            }
            const tid = targetUser.id;
            await db.collection("tg_bot_users").doc(tid).set({
                captchaLockedUntil: null,
                captchaLockReason: null
            }, { merge: true });

            userNotifyBot.sendMessage(tid,
                `🔓 <b>আপনার অ্যাকাউন্ট এডমিন কর্তৃক আনলক করা হয়েছে!</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                `এডমিন আপনার ১২ ঘণ্টার ক্যাপচা লক তুলে দিয়েছেন। এখন আপনি পুনরায় <b>/start</b> দিয়ে ভেরিফিকেশন সম্পন্ন করতে পারবেন।`,
                { parse_mode: "HTML" }
            ).catch(() => {});

            return userNotifyBot.sendMessage(chatId,
                `✅ <b>ইউজার আনলক সফল!</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                `👤 <b>Name:</b> ${safeTgHtml(targetUser.name || 'User')}\n` +
                `🆔 <b>ID:</b> <code>${tid}</code>\n` +
                `✈️ <b>Username:</b> ${targetUser.username ? '@' + targetUser.username.replace(/^@/, '') : 'None'}\n` +
                `🔓 ক্যাপচা লক সফলভাবে রিমুভ করা হয়েছে।`,
                { parse_mode: "HTML" }
            );
        }

        // ---------------- ADMIN AUDIT LEADERBOARD COMMAND ----------------
        if ((text === "/auditref" || text === "/auditleaderboard" || text === "/checkref") && isFromAdmin) {
            return auditLeaderboardMembers(chatId);
        }

        if (text === "/lockedusers" && isFromAdmin) {
            const nowTime = Date.now();
            const snap = await db.collection("tg_bot_users")
                .where("captchaLockedUntil", ">", nowTime)
                .limit(25)
                .get();

            if (snap.empty) {
                return userNotifyBot.sendMessage(chatId, "✅ <b>বর্তমানে কোনো ১২ ঘণ্টার লক হওয়া অ্যাকাউন্ট নেই!</b>", { parse_mode: "HTML" });
            }

            let msgOut = `🔒 <b>১২ ঘণ্টার লক হওয়া অ্যাকাউন্ট তালিকা (${snap.docs.length} জন):</b>\n━━━━━━━━━━━━━━━━━━━━━━\n\n`;
            const buttons = [];

            snap.docs.forEach((docSnap, i) => {
                const u = docSnap.data();
                const remMs = Number(u.captchaLockedUntil) - nowTime;
                const hoursLeft = Math.floor(remMs / (1000 * 60 * 60));
                const minsLeft = Math.ceil((remMs % (1000 * 60 * 60)) / (1000 * 60));
                const uName = safeTgHtml(u.name || "User");
                const uUser = u.username ? '@' + u.username.replace(/^@/, '') : 'None';
                const reason = u.captchaLockReason || "ক্যাপচা ব্যর্থতা";

                msgOut += `${i + 1}. <b>${uName}</b> (${uUser})\n` +
                          `   ├ 🆔 <code>${docSnap.id}</code>\n` +
                          `   ├ ⏳ বাকি সময়: <b>${hoursLeft}h ${minsLeft}m</b>\n` +
                          `   └ ⚠️ কারণ: <i>${reason}</i>\n\n`;

                buttons.push([{ text: `🔓 Unlock ${uName.slice(0, 15)} (${docSnap.id})`, callback_data: `adm_unlock:${docSnap.id}` }]);
            });

            return userNotifyBot.sendMessage(chatId, msgOut, {
                parse_mode: "HTML",
                reply_markup: { inline_keyboard: buttons }
            });
        }

        // ---------------- 3. ADMIN WHITELIST PROBASHI PHONES ----------------
        if (text.startsWith("/allowphone ") && isFromAdmin) {
            const raw = text.replace("/allowphone ", "").trim();
            const clean = raw.replace(/[^0-9]/g, "");
            if (!clean || clean.length < 7) {
                return userNotifyBot.sendMessage(chatId, "💡 ব্যবহার: <code>/allowphone 966501234567</code> (দেশীয় কোডসহ নম্বর)", { parse_mode: "HTML" });
            }
            adminWhitelistedPhones.add(clean);
            await db.collection("allowed_phones").doc(clean).set({
                phone: clean,
                addedBy: fromId,
                addedAt: admin.firestore.FieldValue.serverTimestamp()
            }, { merge: true });
            return userNotifyBot.sendMessage(chatId, `✅ <b>প্রবাসী নম্বর অনুমোদন সফল!</b>\n📱 <code>+${clean}</code> নম্বরটি সফলভাবে অ্যালাউ করা হয়েছে। এখন এই নম্বর দিয়ে ভেরিফাই করা যাবে।`, { parse_mode: "HTML" });
        }

        if (text.startsWith("/delphone ") && isFromAdmin) {
            const raw = text.replace("/delphone ", "").trim();
            const clean = raw.replace(/[^0-9]/g, "");
            adminWhitelistedPhones.delete(clean);
            await db.collection("allowed_phones").doc(clean).delete().catch(() => {});
            return userNotifyBot.sendMessage(chatId, `🗑️ <code>+${clean}</code> নম্বরটি অনুমোদন তালিকা থেকে মুছে দেওয়া হয়েছে।`, { parse_mode: "HTML" });
        }

        // ---------------- 4. ADMIN SINGLE USER REFERRAL RESET & SET ----------------
        if (text.startsWith("/resetref ") && isFromAdmin) {
            const targetId = text.replace("/resetref ", "").trim();
            if (!targetId) return userNotifyBot.sendMessage(chatId, "💡 ব্যবহার: <code>/resetref Telegram_User_ID</code>", { parse_mode: "HTML" });

            await cfFetch(`${CF_API}/api/bot/user/update`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ id: targetId, resetRefBalance: 1 })
            }).catch(() => {});

            await db.collection("tg_bot_users").doc(targetId).set({
                referralCount: 0,
                refBalance: 0
            }, { merge: true }).catch(() => {});

            cachedLeaderboardData = { list: [], updatedAt: 0 };
            return userNotifyBot.sendMessage(chatId, `✅ <b>ইউজার [<code>${targetId}</code>] এর রেফারেল রিসেট সম্পন্ন!</b>\nরেফার: <b>০ জন</b> | ব্যালেন্স: <b>০ Coins</b>`, { parse_mode: "HTML" });
        }

        if (text.startsWith("/setref ") && isFromAdmin) {
            const parts = text.split(/\s+/).filter(Boolean);
            const targetId = parts[1];
            const newCount = parseInt(parts[2], 10);
            const newBal = parseFloat(parts[3]);
            if (!targetId || isNaN(newCount) || isNaN(newBal)) {
                return userNotifyBot.sendMessage(chatId, "💡 ব্যবহার: <code>/setref User_ID 5 2.5</code> (ID, Count, Balance)", { parse_mode: "HTML" });
            }

            await cfFetch(`${CF_API}/api/bot/user/update`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ id: targetId, referralCount: newCount, refBalance: newBal, resetRefBalance: 1 })
            }).catch(() => {});

            await db.collection("tg_bot_users").doc(targetId).set({
                referralCount: newCount,
                refBalance: newBal
            }, { merge: true }).catch(() => {});

            cachedLeaderboardData = { list: [], updatedAt: 0 };
            return userNotifyBot.sendMessage(chatId, `✅ <b>ইউজার [<code>${targetId}</code>] এর রেফার আপডেট সম্পন্ন!</b>\nরেফার: <b>${newCount} জন</b> | ব্যালেন্স: <b>${newBal} Coins</b>`, { parse_mode: "HTML" });
        }

        // ---------------- 5. RESET ALL REFERRALS (CHUNKED SAFE BATCHES) ----------------
        if (text === "/resetallref" && isFromAdmin) {
            await userNotifyBot.sendMessage(chatId, "⏳ <b>সকল রেফারেল রিসেট করা হচ্ছে (D1 + Firestore)...</b>", { parse_mode: "HTML" });

            try {
                await cfFetch(`${CF_API}/api/bot/reset-all-referrals`, { method: "POST" });
            } catch (e) {
                console.warn("CF reset err:", e);
            }

            let count = 0;
            try {
                const snap = await db.collection("tg_bot_users").get();
                const docs = snap.docs;
                const CHUNK_SIZE = 400;

                for (let i = 0; i < docs.length; i += CHUNK_SIZE) {
                    const chunk = docs.slice(i, i + CHUNK_SIZE);
                    const batch = db.batch();
                    chunk.forEach(docSnap => {
                        count++;
                        batch.update(docSnap.ref, {
                            referralCount: 0,
                            refBalance: 0,
                            isVerified: false,
                            verificationStage: "not_verified",
                            captchaLockedUntil: null
                        });
                    });
                    await batch.commit();
                }
            } catch (e) {
                console.warn("Firestore chunked reset err:", e);
            }

            cachedLeaderboardData = { list: [], updatedAt: 0 };

            return userNotifyBot.sendMessage(chatId,
                `✅ <b>সফলভাবে সকল রেফারেল শূন্য (০) করা হয়েছে!</b>\n\n` +
                `📊 মোট রিসেট: <b>${count}</b> জন\n` +
                `🪙 সবার রেফার ব্যালেন্স: <b>০ Coins</b>\n` +
                `👥 সবার রেফার কাউন্ট: <b>০</b>\n\n` +
                `পূর্বের ফেক রেফার মুছে দেওয়া হয়েছে। এখন থেকে নতুন ও আসল রেফারেল গণনা হবে।`,
                { parse_mode: "HTML" }
            );
        }

        // অ্যাডমিন প্যানেল রিপ্লাই হ্যান্ডলার (আইডি বা ইউজারনেম দিয়ে সাথে সাথে রিসেট / প্রবাসী নম্বর অনুমোদন)
        if (replyTo && replyTo.text && isFromAdmin) {
            const repText = replyTo.text;

            // ১. নির্দিষ্ট ইউজারের রেফারেল সম্পূর্ণ মুছে ০ করা (ID বা @Username)
            if (repText.includes("রেফারেল মুছে ০ করতে চান") || repText.includes("Reset User Referrals")) {
                const targetUser = await findBotUserByIdOrUsername(text);
                if (!targetUser) {
                    return userNotifyBot.sendMessage(chatId, `❌ <code>${safeTgHtml(text)}</code> আইডি বা ইউজারনেম দিয়ে কোনো ইউজার পাওয়া যায়নি!`, { parse_mode: "HTML" });
                }
                const tid = targetUser.id;
                await cfFetch(`${CF_API}/api/bot/user/update`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ id: tid, referralCount: 0, refBalance: 0, resetRefBalance: 1 })
                }).catch(() => {});
                await db.collection("tg_bot_users").doc(tid).set({ referralCount: 0, refBalance: 0 }, { merge: true }).catch(() => {});
                cachedLeaderboardData = { list: [], updatedAt: 0 };
                return userNotifyBot.sendMessage(chatId,
                    `✅ <b>ইউজার রেফারেল সফলভাবে মুছে ০ করা হয়েছে!</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                    `👤 <b>User:</b> ${safeTgHtml(targetUser.name || 'User')}\n` +
                    `🆔 <b>ID:</b> <code>${tid}</code>\n` +
                    `✈️ <b>Username:</b> ${targetUser.username ? '@' + targetUser.username.replace(/^@/, '') : 'None'}\n` +
                    `👥 <b>রেফারেল:</b> <b>০ জন</b>\n` +
                    `🪙 <b>রেফার ব্যালেন্স:</b> <b>০ Coins</b>\n━━━━━━━━━━━━━━━━━━━━━━`,
                    { parse_mode: "HTML" }
                );
            }

            // ২. ইউজারের রেফার ব্যালেন্স ০ করা
            if (repText.includes("শুধু রেফার ব্যালেন্স ০ করতে চান") || repText.includes("Reset User Ref Balance")) {
                const targetUser = await findBotUserByIdOrUsername(text);
                if (!targetUser) {
                    return userNotifyBot.sendMessage(chatId, `❌ <code>${safeTgHtml(text)}</code> আইডি বা ইউজারনেম পাওয়া যায়নি!`, { parse_mode: "HTML" });
                }
                const tid = targetUser.id;
                await cfFetch(`${CF_API}/api/bot/user/update`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ id: tid, refBalance: 0, resetRefBalance: 1 })
                }).catch(() => {});
                await db.collection("tg_bot_users").doc(tid).set({ refBalance: 0 }, { merge: true }).catch(() => {});
                return userNotifyBot.sendMessage(chatId,
                    `✅ <b>রেফার ব্যালেন্স ০ করা হয়েছে!</b>\n🆔 <b>ID:</b> <code>${tid}</code> | 🪙 <b>ব্যালেন্স:</b> <b>০ Coins</b>`,
                    { parse_mode: "HTML" }
                );
            }

            // ৩. প্রবাসী নম্বর অনুমোদন করা
            if (repText.includes("প্রবাসী বাংলাদেশির নম্বর অনুমোদন করতে চান") || repText.includes("Allow Probashi Phone")) {
                const cleanPhone = text.replace(/[^0-9]/g, "").trim();
                if (!cleanPhone || cleanPhone.length < 7) {
                    return userNotifyBot.sendMessage(chatId, "❌ সঠিক আন্তর্জাতিক ফোন নম্বর দিন (যেমন: 966501234567)", { parse_mode: "HTML" });
                }
                adminWhitelistedPhones.add(cleanPhone);
                await db.collection("allowed_phones").doc(cleanPhone).set({
                    phone: cleanPhone,
                    addedBy: fromId,
                    addedAt: admin.firestore.FieldValue.serverTimestamp()
                }, { merge: true });
                return userNotifyBot.sendMessage(chatId,
                    `✅ <b>প্রবাসী নম্বর সফলভাবে অনুমোদন করা হয়েছে!</b>\n📱 <b>নম্বর:</b> <code>+${cleanPhone}</code>\nএখন এই নম্বর দিয়ে সরাসরি ভেরিফিকেশন করা যাবে।`,
                    { parse_mode: "HTML" }
                );
            }

            // ৪. নির্দিষ্ট লক হওয়া অ্যাকাউন্ট আনলক করা (ID বা @Username দিয়ে রিপ্লাই)
            if (repText.includes("১২ ঘণ্টার লক তুলে দিতে চান") || repText.includes("Unlock User Account")) {
                const targetUser = await findBotUserByIdOrUsername(text);
                if (!targetUser) {
                    return userNotifyBot.sendMessage(chatId, `❌ <code>${safeTgHtml(text)}</code> আইডি বা ইউজারনেম দিয়ে কোনো ইউজার পাওয়া যায়নি!`, { parse_mode: "HTML" });
                }
                const tid = targetUser.id;
                await db.collection("tg_bot_users").doc(tid).set({
                    captchaLockedUntil: null,
                    captchaLockReason: null
                }, { merge: true });

                userNotifyBot.sendMessage(tid,
                    `🔓 <b>আপনার অ্যাকাউন্ট এডমিন কর্তৃক আনলক করা হয়েছে!</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                    `এডমিন আপনার ১২ ঘণ্টার ক্যাপচা লক তুলে দিয়েছেন। এখন আপনি পুনরায় <b>/start</b> দিয়ে ভেরিফিকেশন সম্পন্ন করতে পারবেন।`,
                    { parse_mode: "HTML" }
                ).catch(() => {});

                return userNotifyBot.sendMessage(chatId,
                    `✅ <b>ইউজার আনলক সফল!</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                    `👤 <b>Name:</b> ${safeTgHtml(targetUser.name || 'User')}\n` +
                    `🆔 <b>ID:</b> <code>${tid}</code>\n` +
                    `✈️ <b>Username:</b> ${targetUser.username ? '@' + targetUser.username.replace(/^@/, '') : 'None'}\n` +
                    `🔓 ক্যাপচা লক সফলভাবে তুলে দেওয়া হয়েছে।`,
                    { parse_mode: "HTML" }
                );
            }

            const uidMatch = repText.match(/UID:\s*([A-Za-z0-9_-]+)/i);

            if (uidMatch) {
                const targetUid = uidMatch[1].trim();
                const rawVal = parseFloat(text);

                if (!isNaN(rawVal) && rawVal !== 0) {
                    const isAdd = repText.includes("যোগ করতে চান") || repText.includes("Add") || repText.includes("➕");
                    const isSub = repText.includes("কাটতে চান") || repText.includes("Deduct") || repText.includes("➖") || rawVal < 0;

                    if (isAdd || isSub) {
                        const absVal = Math.abs(rawVal);
                        const changeAmt = isSub ? -absVal : absVal;
                        const isTargetReal = repText.includes("[REAL]") || repText.includes("REAL") || repText.includes("রিয়েল");
                        const coinType = isTargetReal ? "real" : "bonus";

                        // ১. ফায়ারস্টোর থেকে বর্তমান ইউজার ব্যালেন্স আনা
                        let curReal = 0, curBonus = 0, newTotal = 0;
                        try {
                            const uDoc = await db.collection("users").doc(targetUid).get();
                            const uData = (uDoc.exists ? uDoc.data() : {}) || {};
                            curReal = Number(uData.realBalance !== undefined ? uData.realBalance : (uData.balance || 0));
                            curBonus = Number(uData.bonusBalance || 0);

                            if (coinType === "real") {
                                curReal = Math.max(0, Math.round((curReal + changeAmt + Number.EPSILON) * 100) / 100);
                            } else {
                                curBonus = Math.max(0, Math.round((curBonus + changeAmt + Number.EPSILON) * 100) / 100);
                            }
                            newTotal = Math.round((curReal + curBonus + Number.EPSILON) * 100) / 100;

                            await db.collection("users").doc(targetUid).set({
                                realBalance: curReal,
                                bonusBalance: curBonus,
                                balance: newTotal,
                                uid: targetUid
                            }, { merge: true });
                        } catch (fsErr) {
                            console.warn("Firestore update warn:", fsErr);
                        }

                        // ২. Cloudflare D1-এ ব্যালেন্স আপডেট ও সিঙ্ক (মাইনাস ব্যালেন্স কাটার জন্য set-balance নিশ্চিত করা)
                        try {
                            if (changeAmt < 0) {
                                const cfRes = await cfFetch(`${CF_API}/api/wallet/set-balance`, {
                                    method: "POST",
                                    headers: { "Content-Type": "application/json" },
                                    body: JSON.stringify({ uid: targetUid, balance: newTotal, realBalance: curReal, bonusBalance: curBonus })
                                });
                                const cfData = await cfRes.json();
                                if (cfData && cfData.ok) {
                                    newTotal = cfData.balance;
                                    curReal = cfData.realBalance;
                                    curBonus = cfData.bonusBalance;
                                }
                            } else {
                                const cfRes = await cfFetch(`${CF_API}/api/wallet/credit`, {
                                    method: "POST",
                                    headers: { "Content-Type": "application/json" },
                                    body: JSON.stringify({ uid: targetUid, coins: changeAmt, type: coinType })
                                });
                                const cfData = await cfRes.json();
                                if (cfData && cfData.ok) {
                                    newTotal = cfData.balance;
                                    curReal = cfData.realBalance;
                                    curBonus = cfData.bonusBalance;
                                }
                            }
                        } catch (e) {}

                        // ৩. সাথে সাথে ফ্রেশ ইউজার কার্ড তৈরি করে পাঠানো
                        const userFreshRes = await cfFetch(`${CF_API}/api/user/find?q=${encodeURIComponent(targetUid)}`);
                        const userFreshData = await userFreshRes.json().catch(() => null);
                        const uObj = (userFreshData && userFreshData.user) ? userFreshData.user : { uid: targetUid, balance: newTotal, realBalance: curReal, bonusBalance: curBonus };
                        const card = buildUserAdminCard(targetUid, uObj);

                        await userNotifyBot.sendMessage(chatId,
                            `✅ <b>ব্যালেন্স আপডেট সফল!</b> [${isTargetReal ? 'REAL' : 'BONUS'}] ব্যালেন্সে <b>${isSub ? '-' : '+'}${absVal} Coins</b> হয়েছে।\n💰 Real: <b>${curReal}</b> | 🎁 Bonus: <b>${curBonus}</b>\n🪙 বর্তমান মোট: <b>${newTotal} Coins</b>`,
                            { parse_mode: "HTML", reply_to_message_id: msg.message_id }
                        );

                        return userNotifyBot.sendMessage(chatId, card.text, {
                            parse_mode: "HTML",
                            reply_markup: card.reply_markup
                        });
                    }
                }
            }

            // অ্যাডমিন কোনো অর্ডারের মেসেজে রিপ্লাই দিয়ে কাস্টম মেসেজ পাঠালে তা হ্যান্ডেল করা
            const ordMatch = repText.match(/Order ID:\s*([A-Za-z0-9_-]+)/i);
            if (ordMatch && (repText.includes("ইউজারকে মেসেজ পাঠান") || repText.includes("Send Message") || repText.includes("মেসেজ লিখুন"))) {
                const targetOrderId = ordMatch[1].trim();
                const customMsg = text;

                await db.collection("orders").doc(targetOrderId).update({
                    adminMsg: customMsg
                }).catch(() => {});

                await cfFetch(`${CF_API}/api/orders/update`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        orderId: targetOrderId,
                        adminMsg: customMsg
                    })
                }).catch(() => {});

                // ইউজারকে টেলিগ্রামেও বার্তা পাঠানো
                try {
                    const ordDoc = await db.collection("orders").doc(targetOrderId).get();
                    if (ordDoc.exists) {
                        const od = ordDoc.data();
                        if (od.userTgId || od.uid) {
                            const notifyId = await getUserTgId(od.uid, od.userTgId);
                            await notifyUserTelegram(notifyId, `💬 <b>এডমিন বার্তা:</b>\n\n${customMsg}`).catch(() => {});
                        }
                    }
                } catch (e) {}

                return userNotifyBot.sendMessage(chatId,
                    `✅ <b>মেসেজ পাঠানো হয়েছে!</b>\n🔖 <b>Order ID:</b> <code>${targetOrderId}</code>\n💬 <b>মেসেজ:</b> <i>"${customMsg}"</i>`,
                    { parse_mode: "HTML", reply_to_message_id: msg.message_id }
                );
            }
        }

        // অ্যাডমিন কমান্ড: /complete <orderId> বা /refund <orderId> (Strictly Admin Only)
        if (isFromAdmin && (text.startsWith("/complete ") || text.startsWith("/refund ") || text.startsWith("/order "))) {
            const parts = text.split(/\s+/).filter(Boolean);
            const cmd = parts[0].toLowerCase();
            const orderId = parts[1] ? parts[1].trim() : "";

            if (!orderId) {
                return userNotifyBot.sendMessage(chatId, `💡 <b>সঠিক নিয়ম:</b>\n👉 <code>/complete ORD-1234</code>\n👉 <code>/refund ORD-1234</code>`, { parse_mode: "HTML" });
            }

            if (cmd === "/complete") {
                let ordData = null;
                const ordDoc = await db.collection("orders").doc(orderId).get();
                if (ordDoc.exists) ordData = ordDoc.data();
                if (!ordData) {
                    const cfRes = await cfFetch(`${CF_API}/api/orders/status?id=${orderId}`);
                    const cfJson = await cfRes.json();
                    if (cfJson && cfJson.ok && cfJson.order) ordData = cfJson.order;
                }
                if (!ordData) return userNotifyBot.sendMessage(chatId, `❌ <code>${orderId}</code> অর্ডারটি পাওয়া যায়নি!`, { parse_mode: "HTML" });

                await db.collection("orders").doc(orderId).update({
                    status: "completed",
                    adminMsg: "অভিনন্দন! আপনার কাজটি সফলভাবে সম্পন্ন হয়েছে। 🎉",
                    completedAt: admin.firestore.FieldValue.serverTimestamp(),
                    botProcessing: false,
                    inQueue: false
                }).catch(() => {});

                await cfFetch(`${CF_API}/api/orders/update`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        orderId,
                        status: "completed",
                        adminMsg: "অভিনন্দন! আপনার কাজটি সফলভাবে সম্পন্ন হয়েছে। 🎉",
                        inQueue: false
                    })
                }).catch(() => {});

                if (ordData.uid && ordData.uid !== "guest") {
                    await cfFetch(`${CF_API}/api/wallet/credit`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ uid: ordData.uid, loyaltyStarsInc: 1 })
                    }).catch(() => {});
                    db.collection("users").doc(ordData.uid).update({
                        loyaltyStars: admin.firestore.FieldValue.increment(1)
                    }).catch(() => {});
                }

                if (ordData.userTgId || ordData.uid) {
                    const notifyId = await getUserTgId(ordData.uid, ordData.userTgId);
                    await notifyUserTelegram(notifyId,
                        `🎉 <b>টাস্ক সম্পন্ন হয়েছে! (Task Completed)</b>\n\n` +
                        `🎮 <b>গেম:</b> ${ordData.game || "Task"}\n` +
                        `🪙 <b>ফি:</b> ${ordData.amount || 3} PP Coins\n\n` +
                        `🎁 এখনই আপনার Google Play Store > Play Points অপশনে গিয়ে পয়েন্ট ক্লেইম করুন! 🚀`
                    ).catch(() => {});
                }

                return userNotifyBot.sendMessage(chatId, `✅ <b>অর্ডার সম্পন্ন করা হয়েছে!</b>\n🔖 <b>Order ID:</b> <code>${orderId}</code>`, { parse_mode: "HTML" });
            }

            if (cmd === "/refund") {
                let ordData = null;
                const ordDoc = await db.collection("orders").doc(orderId).get();
                if (ordDoc.exists) ordData = ordDoc.data();
                if (!ordData) {
                    const cfRes = await cfFetch(`${CF_API}/api/orders/status?id=${orderId}`);
                    const cfJson = await cfRes.json();
                    if (cfJson && cfJson.ok && cfJson.order) ordData = cfJson.order;
                }
                if (!ordData) return userNotifyBot.sendMessage(chatId, `❌ <code>${orderId}</code> অর্ডারটি পাওয়া যায়নি!`, { parse_mode: "HTML" });

                await refundOrder(orderId, ordData.uid, "❌ এডমিন দ্বারা টাস্কটি বাতিল ও কয়েন রিফান্ড করা হয়েছে।", ordData.userTgId);
                return userNotifyBot.sendMessage(chatId, `❌ <b>অর্ডার রিফান্ড ও বাতিল করা হয়েছে!</b>\n🔖 <b>Order ID:</b> <code>${orderId}</code>`, { parse_mode: "HTML" });
            }
        }

        // অ্যাডমিন টেলিগ্রাম বট থেকে সরাসরি প্রোমো কোড তৈরি (/create বা /code)
        if (isFromAdmin && (text.startsWith("/create") || text.startsWith("/code"))) {
            const parts = text.split(/\s+/).filter(Boolean);
            let codeName = "";
            let amount = 0;
            let maxUses = 1;

            if (parts.length === 2) {
                // e.g. /create 50
                amount = parseFloat(parts[1]);
                codeName = "PPQ-" + Math.random().toString(36).substring(2, 7).toUpperCase();
            } else if (parts.length >= 3) {
                // e.g. /create GIFT100 100 [maxUses]
                codeName = parts[1].toUpperCase().replace(/[^A-Z0-9-]/g, "");
                amount = parseFloat(parts[2]);
                if (parts.length >= 4) {
                    const parsedMax = parseInt(parts[3], 10);
                    if (!isNaN(parsedMax) && parsedMax > 0) maxUses = parsedMax;
                }
            }

            if (!codeName || !amount || isNaN(amount) || amount <= 0) {
                return userNotifyBot.sendMessage(chatId,
                    `💡 <b>রিডিম কোড তৈরির নিয়ম:</b>\n\n` +
                    `👉 <code>/create 50</code> (অটোমেটিক কোড তৈরি, ১ জন ইউজার)\n` +
                    `👉 <code>/create PROMO50 50</code> (কাস্টম কোড তৈরি, ১ জন ইউজার)\n` +
                    `👉 <code>/create PROMO50 50 10</code> (কাস্টম কোড, ১০ জন ইউজার)`,
                    { parse_mode: "HTML" }
                );
            }

            await db.collection("codes").doc(codeName).set({
                amount: amount,
                maxUses: maxUses,
                used: 0,
                active: true,
                note: "Generated via Admin Telegram",
                createdAt: admin.firestore.FieldValue.serverTimestamp()
            }, { merge: true });

            return userNotifyBot.sendMessage(chatId,
                `🎉 <b>REWARD CODE CREATED!</b>\n\n` +
                `🔖 <b>Code:</b> <code>${codeName}</code>\n` +
                `🪙 <b>Amount:</b> <b>${amount} PP Coins</b>\n` +
                `👥 <b>Max Uses:</b> ${maxUses} User${maxUses > 1 ? "s" : ""}\n\n` +
                `<i>ইউজার এই কোডটি PP QUEST অ্যাপের Rewards বক্সে দিলে সাথে সাথে ${amount} Coins পাবে!</i>`,
                { parse_mode: "HTML" }
            );
        }

        // /logon এবং /logoff কমান্ড (Strictly Admin Only)
        if (isFromAdmin && text === "/logoff") {
            isAutoFakeLogEnabled = false;
            await db.collection("config").doc("app").set({ autoFakeLog: false }, { merge: true });
            return userNotifyBot.sendMessage(msg.chat.id, "🛑 <b>চ্যানেলে অটো অর্ডার লগ পাঠানো বন্ধ (OFF) করা হয়েছে!</b>", { parse_mode: "HTML" });
        }
        if (isFromAdmin && text === "/logon") {
            isAutoFakeLogEnabled = true;
            await db.collection("config").doc("app").set({ autoFakeLog: true }, { merge: true });
            return userNotifyBot.sendMessage(msg.chat.id, "✅ <b>চ্যানেলে অটো অর্ডার লগ পাঠানো চালু (ON) করা হয়েছে!</b>", { parse_mode: "HTML" });
        }

        // অ্যাডমিন ডাইরেক্ট ব্রডকাস্ট কমান্ড: /broadcast <message>
        if (isFromAdmin && (text === "/broadcast" || text.startsWith("/broadcast "))) {
            const bMsg = text.replace(/^\/broadcast\s*/i, "").trim();
            if (!bMsg) {
                return userNotifyBot.sendMessage(chatId, "💡 <b>ব্যবহার:</b>\n<code>/broadcast আপনার মেসেজ এখানে লিখুন</code>", { parse_mode: "HTML" });
            }
            await userNotifyBot.sendMessage(chatId, "📢 <b>ব্রডকাস্ট শুরু হচ্ছে...</b>", { parse_mode: "HTML" });
            try {
                const snap = await db.collection("tg_bot_users").get();
                let sent = 0, fail = 0;
                for (const d of snap.docs) {
                    const tid = d.id;
                    if (!tid) continue;
                    try {
                        await userNotifyBot.sendMessage(tid, `📢 <b>PP QUEST OFFICIAL NOTICE</b>\n━━━━━━━━━━━━━━━━━━━━━━\n${bMsg}`, { parse_mode: "HTML" });
                        sent++;
                    } catch (e) { fail++; }
                    await new Promise(r => setTimeout(r, 45));
                }
                return userNotifyBot.sendMessage(chatId, `✅ <b>ব্রডকাস্ট সম্পন্ন!</b>\n📩 পাঠানো হয়েছে: <b>${sent}</b> জন | ব্যর্থ: <b>${fail}</b> জন`, { parse_mode: "HTML" });
            } catch (e) {
                return userNotifyBot.sendMessage(chatId, `❌ ব্রডকাস্ট সমস্যা: ${e.message}`);
            }
        }

        // অ্যাডমিন সরাসরি স্ল্যাশ কমান্ড দিয়ে কয়েন যোগ-কাটা ও ব্যান-আনব্যান
        if (isFromAdmin && (text.startsWith("/add ") || text.startsWith("/cut ") || text.startsWith("/sub ") || text.startsWith("/deduct ") || text.startsWith("/addbonus ") || text.startsWith("/cutbonus ") || text.startsWith("/ban ") || text.startsWith("/unban "))) {
            const parts = text.split(/\s+/).filter(Boolean);
            const cmd = parts[0].toLowerCase();
            const targetUid = parts[1] ? parts[1].trim() : "";
            const amtVal = parseFloat(parts[2]);

            if (cmd === "/ban") {
                const reason = parts.slice(2).join(" ").trim() || "নিয়ম ভঙ্গের কারণে আপনার অ্যাকাউন্ট সাময়িকভাবে স্থগিত করা হয়েছে।";
                if (!targetUid) return userNotifyBot.sendMessage(chatId, "💡 ব্যবহার: <code>/ban UID কারণ/নোটিশ</code>", { parse_mode: "HTML" });
                await cfFetch(`${CF_API}/api/user/ban`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ uid: targetUid, banned: true, banReason: reason }) }).catch(() => {});
                await db.collection("users").doc(targetUid).set({ banned: true, banReason: reason, bannedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true }).catch(() => {});
                return userNotifyBot.sendMessage(chatId, `🚫 <b>ইউজার ব্যান করা হয়েছে!</b>\n🆔 <b>UID:</b> <code>${targetUid}</code>\n📝 <b>নোটিশ:</b> <i>${safeTgHtml(reason)}</i>`, { parse_mode: "HTML" });
            }

            if (cmd === "/unban") {
                if (!targetUid) return userNotifyBot.sendMessage(chatId, "💡 ব্যবহার: <code>/unban UID</code>", { parse_mode: "HTML" });
                await cfFetch(`${CF_API}/api/user/ban`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ uid: targetUid, banned: false, banReason: "" }) }).catch(() => {});
                await db.collection("users").doc(targetUid).set({ banned: false, banReason: "" }, { merge: true }).catch(() => {});
                return userNotifyBot.sendMessage(chatId, `✅ <b>ইউজার আনব্যান করা হয়েছে!</b>\n🆔 <b>UID:</b> <code>${targetUid}</code>`, { parse_mode: "HTML" });
            }

            if (!targetUid || isNaN(amtVal)) {
                return userNotifyBot.sendMessage(chatId, "💡 <b>সঠিক নিয়ম:</b>\n👉 <code>/add UID 10</code> (Real Coin যোগ)\n👉 <code>/cut UID 5</code> (Real Coin কাটা)\n👉 <code>/addbonus UID 10</code> (Bonus Coin যোগ)\n👉 <code>/cutbonus UID 5</code> (Bonus Coin কাটা)\n👉 <code>/ban UID নোটিশ</code> (ব্যান ও নোটিশ)\n👉 <code>/unban UID</code> (আনব্যান)", { parse_mode: "HTML" });
            }

            const absAmt = Math.abs(amtVal);

            // Coin Add/Cut
            const isBonus = (cmd === "/addbonus" || cmd === "/cutbonus");
            const isSub = (cmd === "/cut" || cmd === "/sub" || cmd === "/deduct" || cmd === "/cutbonus");
            const change = isSub ? -absAmt : absAmt;
            const coinType = isBonus ? "bonus" : "real";

            let curReal = 0, curBonus = 0, newTotal = 0;
            try {
                const uDoc = await db.collection("users").doc(targetUid).get();
                const ud = (uDoc.exists ? uDoc.data() : {}) || {};
                curReal = Number(ud.realBalance !== undefined ? ud.realBalance : (ud.balance || 0));
                curBonus = Number(ud.bonusBalance || 0);

                if (coinType === "real") {
                    curReal = Math.max(0, Math.round((curReal + change + Number.EPSILON) * 100) / 100);
                } else {
                    curBonus = Math.max(0, Math.round((curBonus + change + Number.EPSILON) * 100) / 100);
                }
                newTotal = Math.round((curReal + curBonus + Number.EPSILON) * 100) / 100;

                await db.collection("users").doc(targetUid).set({
                    realBalance: curReal,
                    bonusBalance: curBonus,
                    balance: newTotal,
                    uid: targetUid
                }, { merge: true });

                if (change < 0) {
                    await cfFetch(`${CF_API}/api/wallet/set-balance`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ uid: targetUid, balance: newTotal, realBalance: curReal, bonusBalance: curBonus })
                    }).catch(() => {});
                } else {
                    await cfFetch(`${CF_API}/api/wallet/credit`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ uid: targetUid, coins: change, type: coinType })
                    }).catch(() => {});
                }

                return userNotifyBot.sendMessage(chatId,
                    `✅ <b>কয়েন আপডেট সফল!</b> [${coinType.toUpperCase()}]\n🆔 <b>UID:</b> <code>${targetUid}</code>\n🪙 <b>পরিবর্তন:</b> ${isSub ? '-' : '+'}${absAmt} Coins\n💰 <b>Real:</b> ${curReal} | 🎁 <b>Bonus:</b> ${curBonus}\n🪙 <b>মোট ব্যালেন্স:</b> ${newTotal} Coins`,
                    { parse_mode: "HTML" }
                );
            } catch(e) {
                return userNotifyBot.sendMessage(chatId, `❌ কয়েন আপডেট ব্যর্থ: ${e.message}`);
            }
        }

        let searchUid = null;
        if (isFromAdmin) {
            const rawCmd = (text || "").trim();
            if (rawCmd === "/find" || rawCmd === "/user" || rawCmd === "/search") {
                return await userNotifyBot.sendMessage(msg.chat.id,
                    `🔍 <b>ইউজার সার্চ গাইড:</b>\n\nইউজারের <b>UID</b>, <b>ইমেইল</b>, বা <b>ফোন নম্বর</b> লিখে সার্চ করুন।\n\n💡 <i>কমান্ড ফরম্যাট:</i>\n• <code>/find user@gmail.com</code>\n• <code>/find 6gIkjLQ0b2W3...</code>\n• <code>/find 01700000000</code>\n\nঅথবা সরাসরি শুধু UID বা ইমেইল মেসেজ হিসেবে পাঠালেও ইউজার ডিটেইলস চলে আসবে।`,
                    { parse_mode: "HTML" }
                );
            } else if (/^\/(find|user|search)\s+/i.test(rawCmd)) {
                searchUid = rawCmd.replace(/^\/(find|user|search)\s+/i, "").trim();
            } else if (!rawCmd.startsWith("/") && (rawCmd.includes("@") || rawCmd.length >= 8) && !rawCmd.includes(" ") && !rawCmd.includes("\n")) {
                searchUid = rawCmd;
            }
        }

        if (searchUid) {
            try {
                // ইউজার ফোন নম্বর খুঁজে বের করা (tg_bot_users থেকে)
                let userPhone = "";
                try {
                    const tgDoc = await db.collection("tg_bot_users").doc(searchUid).get();
                    if (tgDoc.exists) {
                        userPhone = tgDoc.data().phone || "";
                    } else {
                        const tgQ = await db.collection("tg_bot_users").where("websiteUid", "==", searchUid).limit(1).get();
                        if (!tgQ.empty) userPhone = tgQ.docs[0].data().phone || "";
                    }
                } catch (e) {}

                // ১. সবার আগে Cloudflare D1 এ দ্রুততম ইউজার সার্চ (UID, Email, Phone)
                let foundUser = null;
                try {
                    const cfRes = await cfFetch(`${CF_API}/api/user/find?q=${encodeURIComponent(searchUid)}`);
                    const cfData = await cfRes.json();
                    if (cfData && cfData.ok && cfData.user) {
                        foundUser = cfData.user;
                    }
                } catch (cfErr) {
                    console.warn("[CF User Search Warn]:", cfErr);
                }

                if (foundUser) {
                    if (!userPhone && foundUser.tgChatId) {
                        const tDoc = await db.collection("tg_bot_users").doc(foundUser.tgChatId.toString()).get().catch(() => null);
                        if (tDoc && tDoc.exists) userPhone = tDoc.data().phone || "";
                    }
                    const card = buildUserAdminCard(foundUser.uid, foundUser, userPhone);
                    return await userNotifyBot.sendMessage(msg.chat.id, card.text, { 
                        parse_mode: "HTML", 
                        reply_markup: card.reply_markup 
                    });
                }

                // ২. ক্লাউডফ্লেয়ারে সরাসরি না পেলে ফায়ারস্টোর মাল্টি-ফিল্ড ফলব্যাক (UID, Email, Phone)
                let uData = null;
                let finalUid = searchUid;

                // ২ক. সরাসরি UID ডকুমেন্ট হিসেবে চেক
                try {
                    const uDoc = await db.collection("users").doc(searchUid).get();
                    if (uDoc.exists) {
                        uData = uDoc.data();
                        finalUid = uDoc.id;
                    }
                } catch (e) {}

                // ২খ. ইমেইল দিয়ে ফায়ারস্টোরে কোয়েরি
                if (!uData && searchUid.includes("@")) {
                    try {
                        const emailSnap = await db.collection("users").where("email", "==", searchUid.toLowerCase().trim()).limit(1).get();
                        if (!emailSnap.empty) {
                            uData = emailSnap.docs[0].data();
                            finalUid = emailSnap.docs[0].id;
                        }
                    } catch (e) {}
                }

                // ২গ. ফোন নম্বর বা টেলিগ্রাম আইডি দিয়ে সার্চ
                if (!uData && /^[0-9+]+$/.test(searchUid)) {
                    try {
                        const phoneSnap = await db.collection("tg_bot_users").where("phone", "==", searchUid.trim()).limit(1).get();
                        if (!phoneSnap.empty) {
                            const pData = phoneSnap.docs[0].data();
                            userPhone = pData.phone || "";
                            if (pData.websiteUid) {
                                finalUid = pData.websiteUid;
                                const docSnap = await db.collection("users").doc(finalUid).get();
                                if (docSnap.exists) uData = docSnap.data();
                            }
                        }
                    } catch (e) {}
                }

                if (uData) {
                    if (!userPhone && uData.tgChatId) {
                        const tDoc = await db.collection("tg_bot_users").doc(uData.tgChatId.toString()).get().catch(() => null);
                        if (tDoc && tDoc.exists) userPhone = tDoc.data().phone || "";
                    }
                    const card = buildUserAdminCard(finalUid, uData, userPhone);
                    return await userNotifyBot.sendMessage(msg.chat.id, card.text, { 
                        parse_mode: "HTML", 
                        reply_markup: card.reply_markup 
                    });
                } else {
                    return await userNotifyBot.sendMessage(msg.chat.id, 
                        `❌ <code>${searchUid}</code> এই UID, ইমেইল বা ফোন নম্বর দিয়ে কোনো ইউজার পাওয়া যায়নি!\n\n💡 নিশ্চিত হয়ে আবার লিখুন: <code>/find user@gmail.com</code>`, 
                        { parse_mode: "HTML" }
                    );
                }
            } catch (err) {
                console.error("[ADMIN USER SEARCH ERR]:", err);
                return await userNotifyBot.sendMessage(msg.chat.id, `⚠️ ইউজার লোড করতে সমস্যা: ${err.message}`);
            }
        }

        if (isFromAdmin && replyTo && (text === "✅" || text === "❌" || text === "/approve" || text === "/reject" || text.toLowerCase() === "approve")) {
            const replyText = replyTo.text || replyTo.caption || "";
            const depMatch = replyText.match(/🆔\s*<b>DepID:<\/b>\s*<code>([A-Za-z0-9_-]+)<\/code>/i)
                          || replyText.match(/DepID:\s*([A-Za-z0-9_-]+)/i)
                          || replyText.match(/🔖\s*<b>TrxID:<\/b>\s*<code>([A-Za-z0-9_-]+)<\/code>/i);

            if (!depMatch) return;
            const identifier = depMatch[1].trim();

            if (text === "✅" || text === "/approve" || text.toLowerCase() === "approve") {
                let targetId = identifier;

                // রিপ্লাই মেসেজ থেকে TrxID, Amount, Coins ও Email সরাসরি এক্সট্র্যাক্ট করা
                const trxMatch = replyText.match(/TrxID:\s*([A-Za-z0-9_-]+)/i);
                const amtMatch = replyText.match(/Amount:\s*([\d.]+)/i);
                const coinsMatch = replyText.match(/Coins(?:\s*Credited)?:\s*\+?(\d+)/i);
                const emailMatch = replyText.match(/User:.*?\((\S+@\S+)\)/i);

                const cleanTrx = trxMatch ? trxMatch[1].trim().toUpperCase() : identifier.toUpperCase();
                const cleanAmt = amtMatch ? Number(amtMatch[1]) : 15;
                const cleanEmail = emailMatch ? emailMatch[1].trim().replace(/\)/g, '') : "";
                const cleanCoins = coinsMatch ? Number(coinsMatch[1]) : 0;

                try {
                    // ১. ইউজারকে Cloudflare D1 থেকে খোঁজা
                    let targetUid = "";
                    if (cleanEmail) {
                        try {
                            const uRes = await cfFetch(`${CF_API}/api/user/find?q=${encodeURIComponent(cleanEmail)}`);
                            const uData = await uRes.json();
                            if (uData && uData.ok && uData.user) targetUid = uData.user.uid;
                        } catch (e) {}
                    }

                    const rate = 7;

                    const methodMatch = replyText.match(/Method:\s*([A-Za-z ]+)/i);
                    const uidMatchDep = replyText.match(/UID:\s*([A-Za-z0-9_-]+)/i);
                    const cleanMethod = methodMatch ? methodMatch[1].trim() : "bKash";
                    let rawUid = uidMatchDep ? uidMatchDep[1].trim() : "";
                    if (rawUid === "—" || rawUid === "-" || rawUid.length < 5) rawUid = "";
                    const cleanUid = rawUid || targetUid;

                    // approveDepositById কল করা (ফায়ারবেস কোটা না থাকলেও সম্পূর্ণ ডেটাসহ Cloudflare D1-এ একবারই ক্রেডিট হবে)
                    const approvedData = await approveDepositById(targetId, "Admin_Telegram", {
                        uid: cleanUid,
                        email: cleanEmail,
                        trxId: cleanTrx,
                        amount: cleanAmt,
                        coins: cleanCoins,
                        method: cleanMethod
                    });
                    const finalCoins = cleanCoins || (approvedData && Number(approvedData.coins)) || Math.max(1, Math.floor(cleanAmt / rate));

                    if (approvedData && approvedData.alreadyApproved) {
                        await userNotifyBot.sendMessage(msg.chat.id, 
                            `⚠️ <b>এই ডিপোজিটটি ইতিমধ্যেই অ্যাপ্রুভ করা হয়েছে!</b>\n\n🔖 <b>TrxID:</b> <code>${cleanTrx}</code>`,
                            { parse_mode: "HTML", reply_to_message_id: msg.message_id }
                        );
                        return;
                    }

                    await userNotifyBot.sendMessage(msg.chat.id, 
                        `✅ <b>DEPOSIT APPROVED SUCCESSFULLY!</b>\n\n` +
                        `👤 <b>User:</b> ${cleanEmail || "User"}\n` +
                        `🪙 <b>Coins Added:</b> +${finalCoins} PP Coins\n` +
                        `💵 <b>Amount:</b> ${cleanAmt} BDT\n` +
                        `🔖 <b>TrxID:</b> <code>${cleanTrx}</code>\n\n` +
                        `<i>ইউজারের একাউন্টে সফলভাবে কয়েন যোগ হয়েছে এবং TrxID লক করা হয়েছে! 🚀</i>`,
                        { parse_mode: "HTML", reply_to_message_id: msg.message_id }
                    );
                } catch (err) {
                    await userNotifyBot.sendMessage(msg.chat.id, `⚠️ অ্যাপ্রুভ ব্যর্থ: ${err.message || 'Error'}`, { reply_to_message_id: msg.message_id });
                }
            } else if (text === "❌" || text === "/reject") {
                try {
                    await rejectDepositById(identifier);
                    await userNotifyBot.sendMessage(msg.chat.id, 
                        `❌ <b>ডিপোজিটটি বাতিল (Rejected) করা হয়েছে!</b>`,
                        { parse_mode: "HTML", reply_to_message_id: msg.message_id }
                    );
                } catch (err) {
                    await userNotifyBot.sendMessage(msg.chat.id, `⚠️ রিজেক্ট ব্যর্থ: ${err.message}`, { reply_to_message_id: msg.message_id });
                }
            }
        }
    } catch (e) {}
});

// ---------------- ULTRA-FAST TELEGRAM REFERRAL & LEADERBOARD HELPERS (D1-FIRST) ----------------
async function sendReferralDashboard(chatId, userId, userName = "", userUsername = "", editMessageId = null) {
    try {
        let refCount = 0;
        let refBal = 0;

        // Cloudflare D1 থেকে ইনস্ট্যান্ট ফেচ (৫০ মিলিসেকেন্ড) এবং ফায়ারস্টোর ফাস্ট রেস
        try {
            const [uRes, uSnap] = await Promise.all([
                cfFetch(`${CF_API}/api/bot/user?id=${userId}`).then(r => r.json()).catch(() => null),
                Promise.race([
                    db.collection("tg_bot_users").doc(userId).get(),
                    new Promise(r => setTimeout(() => r(null), 1000))
                ]).catch(() => null)
            ]);

            if (uRes && uRes.ok && uRes.user) {
                refCount = Number(uRes.user.referralCount) || 0;
                refBal = Number(uRes.user.refBalance) || 0;
            }

            if (uSnap && uSnap.exists) {
                const fbD = uSnap.data();
                const fbCount = Number(fbD.referralCount) || 0;
                const fbBal = Number(fbD.refBalance) || 0;
                if (fbCount > refCount) {
                    refCount = fbCount;
                    refBal = fbBal;
                    // D1 ব্যাকগ্রাউন্ড আপডেট (SET, যাতে বারবার যোগ হয়ে সংখ্যা না বাড়ে)
                    cfFetch(`${CF_API}/api/bot/user/update`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            id: userId,
                            name: userName || "User",
                            username: userUsername || "",
                            referralCount: fbCount,
                            refBalance: fbBal
                        })
                    }).catch(() => {});
                }
            }
        } catch (e) {}

        // ভেরিফিকেশন স্ট্যাটাস চেক (D1 ও Firestore উভয় স্থান থেকে)
        let isVerified = false;
        try {
            const [uCheckDoc, d1Check] = await Promise.all([
                db.collection("tg_bot_users").doc(userId).get().catch(() => null),
                cfFetch(`${CF_API}/api/bot/user?id=${userId}`).then(r => r.json()).catch(() => null)
            ]);
            if (uCheckDoc && uCheckDoc.exists && uCheckDoc.data().isVerified) isVerified = true;
            if (d1Check && d1Check.ok && d1Check.user && d1Check.user.isVerified) isVerified = true;
        } catch (e) {}

        const refLink = `https://t.me/${BOT_USERNAME}?start=ref_${userId}`;
        const bonusPerRef = (publicCache && publicCache.config && publicCache.config.tgRefBonus !== undefined)
            ? Number(publicCache.config.tgRefBonus)
            : 0.5;

        const statusBadge = isVerified 
            ? `✅ <b>ভেরিফিকেশন:</b> সম্পূর্ণ ভেরিফাইড (Active ✓)` 
            : `⚠️ <b>ভেরিফিকেশন:</b> আনভেরিফাইড (বোনাস পেতে ভেরিফাই করুন)`;

        const infoMsg = 
            `👥 <b>আপনার রেফারেল ড্যাশবোর্ড</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `🔗 <b>আপনার ইনভাইট লিংক:</b>\n<code>${refLink}</code>\n\n` +
            `💰 <b>রেফার ব্যালেন্স:</b> <b>${refBal} PP Coins</b>\n` +
            `📊 <b>মোট সফল রেফার:</b> <b>${refCount}</b> জন\n` +
            `🪙 <b>রেফার বোনাস:</b> প্রতি রেফারে <b>${bonusPerRef} Coins</b>\n` +
            `${statusBadge}\n` +
            `⚠️ <b>উইথড্র শর্ত:</b> ন্যূনতম ৩ কয়েন হলে রিডিম কোড নিতে পারবেন।\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `<i>আপনার লিংকটি বন্ধুদের শেয়ার করুন এবং পয়েন্ট জিতে নিন! 🚀</i>`;

        const actionButtons = [
            [{ text: `🎁 রিডিম কোড তৈরি করুন (${refBal} Coins)`, callback_data: "withdraw_ref_code" }]
        ];

        if (!isVerified) {
            actionButtons.push([{ text: "🔐 একাউন্ট ভেরিফাই করুন / Verify Account", callback_data: "verify_ref:none" }]);
        }

        actionButtons.push([
            { text: "🏆 লিডারবোর্ড", callback_data: "show_leaderboard" },
            { text: "📤 শেয়ার করুন", url: `https://t.me/share/url?url=${encodeURIComponent(refLink)}&text=${encodeURIComponent("PP QUEST-এ জয়েন করুন এবং ফ্রি গুগল প্লে পয়েন্ট জিতে নিন!")}` }
        ]);
        actionButtons.push([{ text: "🔄 Refresh Stats", callback_data: "my_ref_info" }]);

        const keyboard = { inline_keyboard: actionButtons };

        if (editMessageId) {
            try {
                return await userNotifyBot.editMessageText(infoMsg, {
                    chat_id: chatId,
                    message_id: editMessageId,
                    parse_mode: "HTML",
                    reply_markup: keyboard
                });
            } catch (err) {}
        }

        return await userNotifyBot.sendMessage(chatId, infoMsg, {
            parse_mode: "HTML",
            reply_markup: keyboard
        });
    } catch (e) {
        console.error("[sendReferralDashboard error]:", e.message);
    }
}

async function sendLeaderboard(chatId, userId, editMessageId = null) {
    try {
        let top10 = [];
        const now = Date.now();

        // ১. মেমোরি ক্যাশ চেক (১৫ সেকেন্ডের ক্যাশ থাকলে ইনস্ট্যান্ট ০ মিলিসেকেন্ডে রিটার্ন)
        if (cachedLeaderboardData.list && cachedLeaderboardData.list.length > 0 && (now - cachedLeaderboardData.updatedAt < 15000)) {
            top10 = cachedLeaderboardData.list;
        } else {
            // ২. Cloudflare D1 থেকে ইনস্ট্যান্ট ফেচ
            try {
                const lbRes = await cfFetch(`${CF_API}/api/bot/leaderboard`).then(r => r.json()).catch(() => null);
                if (lbRes && lbRes.ok && Array.isArray(lbRes.leaderboard) && lbRes.leaderboard.length > 0) {
                    top10 = lbRes.leaderboard;
                    cachedLeaderboardData.list = top10;
                    cachedLeaderboardData.updatedAt = now;
                }
            } catch (e) {}

            // ৩. যদি D1 এ ডাটা না থাকে, শুধুমাত্র তখনই ফায়ারস্টোর ব্যাকআপ (১.৫ সেকেন্ড টাইমআউট দিয়ে)
            if (top10.length === 0) {
                try {
                    const fbSnap = await Promise.race([
                        db.collection("tg_bot_users").orderBy("referralCount", "desc").limit(10).get(),
                        new Promise(r => setTimeout(() => r(null), 1500))
                    ]).catch(() => null);

                    if (fbSnap && !fbSnap.empty) {
                        fbSnap.forEach(docSnap => {
                            const d = docSnap.data();
                            const rCount = Number(d.referralCount || 0);
                            if (rCount > 0) {
                                top10.push({
                                    id: docSnap.id,
                                    name: d.name || d.username || "User",
                                    username: d.username || "",
                                    referralCount: rCount,
                                    refBalance: Number(d.refBalance || 0)
                                });
                            }
                        });
                        if (top10.length > 0) {
                            cachedLeaderboardData.list = top10;
                            cachedLeaderboardData.updatedAt = now;
                        }
                    }
                } catch (e) {}
            }
        }

        // ব্যবহারকারীর নিজের রেফারেল সংখ্যা বের করা (Cloudflare D1 থেকে ফাস্ট)
        let myRefCount = 0;
        try {
            const myRes = await cfFetch(`${CF_API}/api/bot/user?id=${userId}`).then(r => r.json()).catch(() => null);
            if (myRes && myRes.ok && myRes.user && myRes.user.referralCount) {
                myRefCount = Number(myRes.user.referralCount);
            }
        } catch (e) {}

        const isAdminViewer = isBotAdmin(userId);
        const medals = ["🥇", "🥈", "🥉", "4️⃣", "5️⃣", "6️⃣", "7️⃣", "8️⃣", "9️⃣", "🔟"];
        const rankLabels = ["1st Champion", "2nd Runner-up", "3rd Podium", "4th Rank", "5th Rank", "6th Rank", "7th Rank", "8th Rank", "9th Rank", "10th Rank"];

        let boardText = "";
        if (isAdminViewer) {
            boardText = 
                `👑 <b>EXECUTIVE ADMIN LEADERBOARD INTEL</b>\n` +
                `━━━━━━━━━━━━━━━━━━━━━━\n` +
                `⚡ <i>রিয়েলটাইম ড্যাশবোর্ড ও কুইক অ্যাকশন কন্ট্রোল</i>\n\n`;
        } else {
            boardText = 
                `🏆 <b>TOP 10 REFERRAL LEADERBOARD</b>\n` +
                `━━━━━━━━━━━━━━━━━━━━━━\n` +
                `✨ <i>সেরা টপ ১০ রেফারেল পারফর্মার তালিকা</i>\n\n`;
        }

        if (top10.length === 0) {
            boardText += `<i>এখনো কোনো সক্রিয় রেফারেল রেকর্ড নেই। রেফার করে টপে চলে আসুন!</i>\n\n`;
        } else {
            top10.forEach((u, idx) => {
                const medal = medals[idx] || `[${idx + 1}]`;
                const isMe = u.id === userId ? " 👈 (আপনি)" : "";
                const cleanName = (u.name || "User").replace(/[<>&]/g, "").slice(0, 22);
                const uEarnings = Number(u.refBalance || 0);

                if (isAdminViewer) {
                    const uHandle = u.username ? `@${u.username.replace(/^@/, '')}` : 'No Handle';
                    boardText += `${medal} <b>${cleanName}</b>${isMe}\n`;
                    boardText += `   ├ 🆔 <b>ID:</b> <code>${u.id}</code> (${uHandle})\n`;
                    boardText += `   ├ 👥 <b>রেফারেল:</b> <b>${u.referralCount}</b> জন\n`;
                    boardText += `   └ 💰 <b>ব্যালেন্স:</b> <b>${uEarnings} PP Coins</b>\n\n`;
                } else {
                    boardText += `${medal} <b>${cleanName}</b>${isMe}\n`;
                    boardText += `   ├ 🏅 স্থান: <i>${rankLabels[idx] || (idx + 1) + 'th Place'}</i>\n`;
                    boardText += `   └ 👥 সফল রেফার: <b>${u.referralCount} জন</b>\n\n`;
                }
            });
        }

        boardText += `━━━━━━━━━━━━━━━━━━━━━━\n`;
        boardText += `📍 <b>আপনার বর্তমান স্ট্যাটাস:</b> <b>${myRefCount > 0 ? "সক্রিয় পারফর্মার" : "নতুন পারফর্মার"}</b>\n`;
        boardText += `👥 <b>আপনার মোট সফল রেফার:</b> <b>${myRefCount} জন</b>\n`;
        boardText += `🎯 <i>বন্ধুদের ইনভাইট করুন এবং টপ লিডারবোর্ডে জায়গা করে নিন!</i>`;

        const keyboardRows = [
            [{ text: "🔄 Refresh Leaderboard", callback_data: "show_leaderboard" }],
            [{ text: "👥 Referral Stats", callback_data: "my_ref_info" }]
        ];

        // অ্যাডমিন হলে লিডারবোর্ডের নিচেই অডিট বাটন ও কন্ট্রোল প্যানেল বাটন থাকবে
        if (isAdminViewer) {
            keyboardRows.unshift([
                { text: "🔍 Audit & Clean Leavers (অডিট করুন)", callback_data: "adm_audit_leaderboard" },
                { text: "⚡ Admin Controls", callback_data: "adm_open_panel" }
            ]);
        }

        const keyboard = {
            inline_keyboard: keyboardRows
        };

        if (editMessageId) {
            try {
                return await userNotifyBot.editMessageText(boardText, {
                    chat_id: chatId,
                    message_id: editMessageId,
                    parse_mode: "HTML",
                    reply_markup: keyboard
                });
            } catch (err) {}
        }

        return await userNotifyBot.sendMessage(chatId, boardText, {
            parse_mode: "HTML",
            reply_markup: keyboard
        });
    } catch (e) {
        console.error("[sendLeaderboard error]:", e.message);
    }
}

// ---------------- GUARANTEED USER COMMAND: /referr & /refer (INSTANT D1 - 0.1 SEC) ----------------
userNotifyBot.onText(/^\/(?:referr|refer|referral|ref)(?:@\w+)?(?:\s+(.+))?$/i, async (msg) => {
    const chatId = msg.chat.id;
    const userId = msg.from.id.toString();
    const isJoined = await enforceChannelMembership(chatId, userId);
    if (!isJoined) return;
    const userName = `${msg.from.first_name || ""} ${msg.from.last_name || ""}`.trim();
    const userUsername = msg.from.username ? `@${msg.from.username}` : "";
    // ক্যাশ ক্লিয়ার করে একদম লাইভ রিয়েল-টাইম রেফারেল ডাটা লোড
    cachedLeaderboardData = { list: [], updatedAt: 0 };
    await sendReferralDashboard(chatId, userId, userName, userUsername, null);
});

// ---------------- GUARANTEED USER COMMAND: /leaderboard, /top & /lb (INSTANT D1) ----------------
userNotifyBot.onText(/^\/(?:leaderboard|top|lb)(?:@\w+)?(?:\s+(.+))?$/i, async (msg) => {
    const chatId = msg.chat.id;
    const userId = msg.from.id.toString();
    const isJoined = await enforceChannelMembership(chatId, userId);
    if (!isJoined) return;
    await sendLeaderboard(chatId, userId, null);
});

// ---------------- COMPLETE FULL-DETAIL USER PROFILE ENGINE ----------------
async function sendFullUserProfile(chatId, userId, msgFrom) {
    try {
        const isJoined = await enforceChannelMembership(chatId, userId);
        if (!isJoined) return;

        // ১. প্রথমে টেলিগ্রাম বট ডেটাবেজ থেকে রেফার ও লিংকড UID/Name ফেচ
        let tgData = {};
        try {
            const snap = await db.collection("tg_bot_users").doc(userId).get();
            if (snap.exists) tgData = snap.data();
        } catch (e) {}

        // ২. Cloudflare D1 ও Firestore থেকে ওয়েবসাইট অ্যাকাউন্ট লিংকড আছে কিনা চেক
        let webUser = null;
        const lookupKeys = [tgData.websiteUid, userId].filter(Boolean);
        for (const lk of lookupKeys) {
            if (webUser) break;
            try {
                const cfRes = await cfFetch(`${CF_API}/api/user/find?q=${encodeURIComponent(lk)}`);
                const cfData = await cfRes.json().catch(() => null);
                if (cfData && cfData.ok && cfData.user) {
                    webUser = cfData.user;
                }
            } catch (e) {}
        }

        if (!webUser && tgData.websiteUid) {
            try {
                const uDoc = await db.collection("users").doc(tgData.websiteUid).get();
                if (uDoc.exists) webUser = { uid: uDoc.id, ...uDoc.data() };
            } catch (e) {}
        }

        if (!webUser) {
            try {
                const uSnap = await db.collection("users").where("tgChatId", "==", userId).limit(1).get();
                if (!uSnap.empty) {
                    webUser = { uid: uSnap.docs[0].id, ...uSnap.docs[0].data() };
                }
            } catch (e) {}
        }

        const name = safeTgHtml((msgFrom && msgFrom.first_name) || tgData.name || "User");
        const username = (msgFrom && msgFrom.username) ? `@${msgFrom.username}` : (tgData.username || "None");
        const userPhone = tgData.phone ? `+${tgData.phone}` : "Not Shared";
        const isVerified = !!tgData.isVerified;

        const coinsBal = webUser ? Math.round(((Number(webUser.balance) || 0) + Number.EPSILON) * 10) / 10 : 0;
        const realBal = webUser ? Math.round(((Number(webUser.realBalance !== undefined ? webUser.realBalance : webUser.balance || 0)) + Number.EPSILON) * 10) / 10 : 0;
        const bonusBal = webUser ? Math.round(((Number(webUser.bonusBalance) || 0) + Number.EPSILON) * 10) / 10 : 0;
        const loyaltyStars = webUser ? Number(webUser.loyaltyStars || 0) : 0;

        const refCount = Number(tgData.referralCount || 0);
        const refEarnings = Number(tgData.refBalance || 0);

        let webStatusText = "";
        if (webUser) {
            const webAccName = safeTgHtml((webUser.name && webUser.name !== "User" ? webUser.name : "") || tgData.websiteName || webUser.email || "PP QUEST User");
            const webAccEmail = safeTgHtml(webUser.email || tgData.websiteEmail || "—");
            webStatusText = 
                `├ 🔗 <b>Status:</b> ✅ Connected (সংযুক্ত)\n` +
                `├ 📛 <b>Web Name:</b> <b>${webAccName}</b>\n` +
                `├ 📧 <b>Web Email:</b> <code>${webAccEmail}</code>\n` +
                `└ 🆔 <b>Web UID:</b> <code>${safeTgHtml(webUser.uid)}</code>\n`;
        } else {
            webStatusText = 
                `├ 🔗 <b>Status:</b> ⚠️ Not Linked (যুক্ত নেই)\n` +
                `└ 💡 <i>"🔗 Connect Web Account" বাটনে চাপ দিয়ে অথবা <code>/connect আপনার_জিমেইল</code> লিখে কানেক্ট করুন</i>\n`;
        }

        const profileMsg = 
            `👤 <b>YOUR ACCOUNT PROFILE</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `📛 <b>Telegram Name:</b> ${name}\n` +
            `✈️ <b>Username:</b> ${username}\n` +
            `🆔 <b>Telegram ID:</b> <code>${userId}</code>\n` +
            `📱 <b>Phone:</b> <code>${userPhone}</code> ${isVerified ? '(Verified ✓)' : '(Unverified)'}\n\n` +
            `🌐 <b>PP QUEST Web Connection:</b>\n` +
            webStatusText + `\n` +
            `💰 <b>YOUR BALANCES:</b>\n` +
            `├ 🪙 <b>Total PP Coins:</b> <b>${coinsBal} Coins</b>\n` +
            `│  ├ 💰 Real: <b>${realBal}</b> | 🎁 Bonus: <b>${bonusBal}</b>\n` +
            `└ 🎖️ <b>Loyalty Stars:</b> <b>${loyaltyStars} / 10 Stars</b>\n\n` +
            `👥 <b>REFERRAL STATS:</b>\n` +
            `├ 👥 <b>মোট সফল রেফার:</b> <b>${refCount} জন</b>\n` +
            `└ 💰 <b>রেফারেল আয়:</b> <b>${refEarnings} PP Coins</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `🚀 <a href="https://ppmods.netlify.app/">Open PP QUEST Web App</a>`;

        return userNotifyBot.sendMessage(chatId, profileMsg, {
            parse_mode: "HTML",
            disable_web_page_preview: true,
            reply_markup: {
                inline_keyboard: [
                    [{ text: webUser ? "🔄 Change / Reconnect Web Account" : "🔗 Connect Web Account", callback_data: "ask_connect_web" }],
                    [{ text: "👥 রেফারেল ড্যাশবোর্ড", callback_data: "my_ref_info" }, { text: "🏆 লিডারবোর্ড", callback_data: "show_leaderboard" }],
                    [{ text: "🌐 Open Web App", url: "https://ppmods.netlify.app/" }]
                ]
            }
        });
    } catch (err) {
        console.error("sendFullUserProfile err:", err);
    }
}

// ---------------- GUARANTEED USER COMMAND: /profile ----------------
userNotifyBot.onText(/^\/profile/i, async (msg) => {
    const chatId = msg.chat.id;
    const userId = msg.from.id.toString();
    await sendFullUserProfile(chatId, userId, msg.from);
});

// Helper: Admin Bot Panel Builder
function buildAdminPanelPayload(queryOrMsg, currentBonus, autoDep, isFakeLog) {
    const adminUsername = (queryOrMsg.from && queryOrMsg.from.username) ? `@${queryOrMsg.from.username}` : "Admin";
    const panelText = 
        `⚡ <b>PP QUEST EXECUTIVE ADMIN BOT PANEL</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `👑 <b>Admin:</b> Authorized (${adminUsername})\n` +
        `🎁 <b>Current Refer Bonus:</b> <b>${currentBonus} Coins / Invite</b>\n` +
        `⚡ <b>Auto Deposit Gateway:</b> ${autoDep ? '✅ ON' : '🛑 OFF'}\n` +
        `📢 <b>Channel Order Log:</b> ${isFakeLog ? '✅ ACTIVE' : '🛑 OFF'}\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `<i>নিচের কন্ট্রোল বাটনগুলো দিয়ে ইনস্ট্যান্ট কনফিগার করুন:</i>`;

    const keyboard = {
        inline_keyboard: [
            [
                { text: `➕ Ref Bonus (+0.1)`, callback_data: `panel_ref_mod:0.1` },
                { text: `➖ Ref Bonus (-0.1)`, callback_data: `panel_ref_mod:-0.1` }
            ],
            [
                { text: `Set 0.2c`, callback_data: `panel_ref_set:0.2` },
                { text: `Set 0.5c`, callback_data: `panel_ref_set:0.5` },
                { text: `Set 1.0c`, callback_data: `panel_ref_set:1.0` },
                { text: `Set 2.0c`, callback_data: `panel_ref_set:2.0` }
            ],
            [
                { text: autoDep ? "🛑 Disable Auto Dep" : "✅ Enable Auto Dep", callback_data: "panel_toggle_autodep" },
                { text: isFakeLog ? "🛑 Pause Order Log" : "✅ Resume Order Log", callback_data: "panel_toggle_fakelog" }
            ],
            [
                { text: "📊 Live Server Stats", callback_data: "panel_view_stats" },
                { text: "🔄 Refresh Panel", callback_data: "panel_refresh" }
            ],
            [
                { text: "⬅️ Back to Admin Controls", callback_data: "adm_open_panel" }
            ]
        ]
    };
    return { text: panelText, reply_markup: keyboard };
}

// ---------------- SECRET ADMIN PANEL: panel544 / /panel544 (Strictly Authorized Admins) ----------------
userNotifyBot.onText(/^\/?panel544$/i, async (msg) => {
    try {
        const chatId = msg.chat.id;
        const senderId = (msg.from && msg.from.id) ? msg.from.id.toString() : chatId.toString();

        if (!isBotAdmin(senderId)) return;

        let refBonus = (publicCache && publicCache.config && publicCache.config.tgRefBonus !== undefined)
            ? Number(publicCache.config.tgRefBonus)
            : 0.5;
        let autoDep = (publicCache && publicCache.config && publicCache.config.autoDeposit !== undefined)
            ? publicCache.config.autoDeposit
            : true;

        try {
            const cSnap = await db.collection("config").doc("app").get();
            if (cSnap.exists) {
                const cd = cSnap.data();
                if (cd.tgRefBonus !== undefined) refBonus = Number(cd.tgRefBonus);
                if (cd.autoDeposit !== undefined) autoDep = cd.autoDeposit;
                if (cd.autoFakeLog !== undefined) isAutoFakeLogEnabled = cd.autoFakeLog;
            }
        } catch (e) {}

        const payload = buildAdminPanelPayload(msg, refBonus, autoDep, isAutoFakeLogEnabled);
        return userNotifyBot.sendMessage(chatId, payload.text, {
            parse_mode: "HTML",
            reply_markup: payload.reply_markup
        });
    } catch (e) {}
});

userNotifyBot.onText(/^\/start(?:@\w+)?(?:\s+(.+))?$/i, async (msg, match) => {
    try {
        const chatId = msg.chat.id;
        const userId = msg.from.id.toString();
        const startParam = (match && match[1]) ? match[1].trim() : "";
        let inviterId = null;

        if (startParam.startsWith("ref_")) {
            inviterId = startParam.replace("ref_", "").trim();
        } else if (/^\d{5,15}$/.test(startParam)) {
            inviterId = startParam;
        }
        if (inviterId === userId) inviterId = null;

        // ১. চ্যানেল ও গ্রুপ মেম্বারশিপ চেক (না থাকলে জয়েন বাটন দিয়ে আটকে দেবে)
        const isJoined = await enforceChannelMembership(chatId, userId);
        if (!isJoined) {
            // ইনভাইটার আইডি ব্যাকগ্রাউন্ডে সেভ করে রাখা যাতে জয়েন শেষে ভেরিফাই করলে রেফারার বোনাস পায়
            if (inviterId) {
                db.collection("tg_bot_users").doc(userId).set({
                    id: userId,
                    inviterId: inviterId
                }, { merge: true }).catch(() => {});
            }
            return;
        }

        // ২. ইউজার ভেরিফাইড কি না চেক করা
        let isVerified = false;
        try {
            const uDoc = await db.collection("tg_bot_users").doc(userId).get().catch(() => null);
            if (uDoc && uDoc.exists && uDoc.data().isVerified) isVerified = true;
        } catch (e) {}

        const cleanFirstName = (msg.from.first_name || "ইউজার").replace(/[<>&]/g, "");
        const welcomeText = 
            `👑 <b>WELCOME TO PP QUEST OFFICIAL</b> 🚀\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `👋 <b>হ্যালো, ${cleanFirstName}!</b>\n\n` +
            `🎁 <b>রেফারেল বোনাস অফার:</b>\n` +
            `প্রতি সফল রেফারে পাবেন <b>০.৫ PP Coins</b>! মাত্র <b>৩ কয়েন</b> জমলেই সরাসরি ফ্রি রিডিম কোড তুলে নিতে পারবেন।\n\n` +
            `⚡ <b>আমাদের অফিসিয়াল কমিউনিটি (৫টি চ্যানেল ও গ্রুপ):</b>\n` +
            `├ 📢 <a href="https://t.me/googleplaypointhack">Main Channel</a>\n` +
            `├ 📋 <a href="https://t.me/ppmododderlog">All Order Logs</a>\n` +
            `├ 💬 <a href="https://t.me/GPPHMCOMMUNITY">Community Group</a>\n` +
            `├ 🎥 <a href="https://t.me/pptubeofc">PP Tube Official</a>\n` +
            `└ 🌟 <a href="https://t.me/ppmodfeedback">User Feedback</a>\n\n` +
            (isVerified
                ? `✅ <b>আপনার অ্যাকাউন্ট সম্পূর্ণ ভেরিফাইড!</b>\nনিচের "👥 Referral Stats" বাটনে চাপ দিয়ে আপনার ইনভাইট লিংক দেখতে পারবেন।\n`
                : `📌 <b>ভেরিফিকেশন আবশ্যক:</b>\nফেক রেফারেল প্রতিরোধে বট ব্যবহার ও রেফারেল লিংক পেতে নিচের <b>"🔐 একাউন্ট ভেরিফাই"</b> বাটনে চাপ দিয়ে ফোন নম্বর ও ওয়েবসাইট ভেরিফাই করুন।\n`) +
            `━━━━━━━━━━━━━━━━━━━━━━`;

        const keyboard = getJoinKeyboard(userId, inviterId, isVerified);

        // স্থায়ী বাটন মেনু কীবোর্ড নিচে সেট করা (অ্যাডমিন হলে অ্যাডমিন কন্ট্রোলস বাটন পাবে)
        const isAdminUser = isBotAdmin(userId);
        userNotifyBot.sendMessage(chatId, "👇 <b>নিচের মেনু বাটন ব্যবহার করুন:</b>", {
            parse_mode: "HTML",
            reply_markup: getMainMenuReplyKeyboard(isVerified, isAdminUser)
        }).catch(() => {});

        // ১. ইনস্ট্যান্ট ডেলিভারি (Zero Delay): cached file_id বা ব্যানার ইমেজ পাঠানো
        const sendPhotoTarget = cachedWelcomeBannerFileId || WELCOME_BANNER_IMG;
        userNotifyBot.sendPhoto(chatId, sendPhotoTarget, {
            caption: welcomeText,
            parse_mode: "HTML",
            reply_markup: keyboard
        }).then(sent => {
            if (sent && sent.photo && sent.photo.length) {
                cachedWelcomeBannerFileId = sent.photo[sent.photo.length - 1].file_id;
            }
        }).catch(() => {
            userNotifyBot.sendMessage(chatId, welcomeText, {
                parse_mode: "HTML",
                disable_web_page_preview: true,
                reply_markup: keyboard
            }).catch(() => {});
        });

        // ২. নন-ব্লকিং ব্যাকগ্রাউন্ডে ইউজার রেজিস্ট্রেশন ও সিঙ্ক (যাতে রেসপন্সে কোনো লেট না হয়)
        (async () => {
            try {
                const uName = `${msg.from.first_name || ""} ${msg.from.last_name || ""}`.trim() || "User";
                const uUser = msg.from.username ? `@${msg.from.username}` : "";

                // Cloudflare D1-এ সিঙ্ক
                cfFetch(`${CF_API}/api/bot/user/update`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        id: userId,
                        name: uName,
                        username: uUser,
                        addRefCount: 0,
                        addRefBalance: 0
                    })
                }).catch(() => {});

                // Firestore-এ সিঙ্ক
                const userDoc = await db.collection("tg_bot_users").doc(userId).get().catch(() => null);
                if (!userDoc || !userDoc.exists) {
                    await db.collection("tg_bot_users").doc(userId).set({
                        id: userId,
                        name: uName,
                        username: uUser,
                        inviterId: inviterId || null,
                        isVerified: false,
                        referralCount: 0,
                        rewardsEarned: 0,
                        createdAt: admin.firestore.FieldValue.serverTimestamp()
                    }).catch(() => {});
                } else if (!userDoc.data().isVerified && inviterId && !userDoc.data().inviterId) {
                    await db.collection("tg_bot_users").doc(userId).set({ inviterId }, { merge: true }).catch(() => {});
                }
            } catch (syncErr) {
                console.error("[Bot /start Sync Error]:", syncErr.message);
            }
        })();

    } catch (e) {
        console.error("[Bot /start Main Error]:", e);
    }
});

userNotifyBot.on("callback_query", async (query) => {
    try {
        const chatId = query.message.chat.id;
        const userId = query.from.id.toString();
        const data = query.data || "";

        // ---------------- ADMIN INTERACTIVE CONTROL PANEL CALLBACKS ----------------
        if (data === "adm_audit_leaderboard") {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id, { text: "Unauthorized" });
            await userNotifyBot.answerCallbackQuery(query.id, { text: "অডিট শুরু হচ্ছে..." });
            return auditLeaderboardMembers(chatId);
        }

        if (data === "adm_open_panel") {
            userNotifyBot.answerCallbackQuery(query.id).catch(() => {});
            if (!isBotAdmin(query.from.id)) return;
            const panel = buildAdminControlDashboard();
            try {
                return await userNotifyBot.editMessageText(panel.text, {
                    chat_id: chatId,
                    message_id: query.message.message_id,
                    parse_mode: "HTML",
                    reply_markup: panel.reply_markup
                });
            } catch (err) {
                return await userNotifyBot.sendMessage(chatId, panel.text, {
                    parse_mode: "HTML",
                    reply_markup: panel.reply_markup
                });
            }
        }

        if (data === "adm_ask_reset_all") {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id, { text: "Unauthorized" });
            await userNotifyBot.answerCallbackQuery(query.id);
            return userNotifyBot.sendMessage(chatId,
                `⚠️ <b>নিশ্চিতকরণ: সকল রেফারেল রিসেট</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                `আপনি কি নিশ্চিত যে ডাটাবেজের <b>সকল ইউজারের রেফারেল ও রেফার ব্যালেন্স শূন্য (০)</b> করতে চান?\n` +
                `এর ফলে পূর্বের সকল ফেক রেফারেল সম্পূর্ণ মুছে যাবে।`,
                {
                    parse_mode: "HTML",
                    reply_markup: {
                        inline_keyboard: [
                            [{ text: "⚠️ হ্যাঁ, সম্পূর্ণ রিসেট করুন (Reset All)", callback_data: "adm_do_reset_all" }],
                            [{ text: "✕ ফিরে যান (Cancel)", callback_data: "adm_open_panel" }]
                        ]
                    }
                }
            );
        }

        if (data === "adm_do_reset_all") {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id, { text: "Unauthorized" });
            await userNotifyBot.answerCallbackQuery(query.id, { text: "রিসেট শুরু হয়েছে..." });

            await cfFetch(`${CF_API}/api/bot/reset-all-referrals`, { method: "POST" }).catch(() => {});
            let count = 0;
            try {
                const snap = await db.collection("tg_bot_users").get();
                const docs = snap.docs;
                const CHUNK_SIZE = 400;
                for (let i = 0; i < docs.length; i += CHUNK_SIZE) {
                    const chunk = docs.slice(i, i + CHUNK_SIZE);
                    const batch = db.batch();
                    chunk.forEach(docSnap => {
                        count++;
                        batch.update(docSnap.ref, {
                            referralCount: 0,
                            refBalance: 0,
                            isVerified: false,
                            verificationStage: "not_verified",
                            captchaLockedUntil: null
                        });
                    });
                    await batch.commit();
                }
            } catch (e) {}
            cachedLeaderboardData = { list: [], updatedAt: 0 };
            return userNotifyBot.sendMessage(chatId,
                `✅ <b>সফলভাবে সকল ইউজারের রেফারেল ও ব্যালেন্স ০ করা হয়েছে!</b>\nমোট রিসেট: <b>${count} জন</b>।`,
                { parse_mode: "HTML" }
            );
        }

        if (data === "adm_ask_reset_user") {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id);
            await userNotifyBot.answerCallbackQuery(query.id);
            return userNotifyBot.sendMessage(chatId,
                `👤 <b>Reset User Referrals</b>\n\nযে ইউজারের রেফারেল মুছে ০ করতে চান, তার <b>Telegram ID</b> অথবা <b>@username</b> লিখে এই মেসেজে Reply দিন:`,
                { parse_mode: "HTML", reply_markup: { force_reply: true, selective: true } }
            );
        }

        if (data === "adm_ask_reset_bal") {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id);
            await userNotifyBot.answerCallbackQuery(query.id);
            return userNotifyBot.sendMessage(chatId,
                `💰 <b>Reset User Ref Balance</b>\n\nযে ইউজারের শুধু রেফার ব্যালেন্স ০ করতে চান, তার <b>Telegram ID</b> অথবা <b>@username</b> লিখে এই মেসেজে Reply দিন:`,
                { parse_mode: "HTML", reply_markup: { force_reply: true, selective: true } }
            );
        }

        if (data === "adm_ask_allow_phone") {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id);
            await userNotifyBot.answerCallbackQuery(query.id);
            return userNotifyBot.sendMessage(chatId,
                `📱 <b>Allow Probashi Phone Number</b>\n\nযে প্রবাসী বাংলাদেশির নম্বর অনুমোদন করতে চান, সেই ফোন নম্বরটি লিখে এই মেসেজে Reply দিন (যেমন: 966501234567 বা +971501234567):`,
                { parse_mode: "HTML", reply_markup: { force_reply: true, selective: true } }
            );
        }

        if (data === "adm_view_locked") {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id);
            await userNotifyBot.answerCallbackQuery(query.id);
            const nowTime = Date.now();
            const snap = await db.collection("tg_bot_users")
                .where("captchaLockedUntil", ">", nowTime)
                .limit(25)
                .get();

            if (snap.empty) {
                return userNotifyBot.sendMessage(chatId, "✅ <b>বর্তমানে কোনো ১২ ঘণ্টার লক হওয়া অ্যাকাউন্ট নেই!</b>", { parse_mode: "HTML" });
            }

            let msgOut = `🔒 <b>১২ ঘণ্টার লক হওয়া অ্যাকাউন্ট তালিকা (${snap.docs.length} জন):</b>\n━━━━━━━━━━━━━━━━━━━━━━\n\n`;
            const buttons = [];

            snap.docs.forEach((docSnap, i) => {
                const u = docSnap.data();
                const remMs = Number(u.captchaLockedUntil) - nowTime;
                const hoursLeft = Math.floor(remMs / (1000 * 60 * 60));
                const minsLeft = Math.ceil((remMs % (1000 * 60 * 60)) / (1000 * 60));
                const uName = safeTgHtml(u.name || "User");
                const uUser = u.username ? '@' + u.username.replace(/^@/, '') : 'None';
                const reason = u.captchaLockReason || "ক্যাপচা ব্যর্থতা";

                msgOut += `${i + 1}. <b>${uName}</b> (${uUser})\n` +
                          `   ├ 🆔 <code>${docSnap.id}</code>\n` +
                          `   ├ ⏳ বাকি সময়: <b>${hoursLeft}h ${minsLeft}m</b>\n` +
                          `   └ ⚠️ কারণ: <i>${reason}</i>\n\n`;

                buttons.push([{ text: `🔓 Unlock ${uName.slice(0, 15)} (${docSnap.id})`, callback_data: `adm_unlock:${docSnap.id}` }]);
            });

            return userNotifyBot.sendMessage(chatId, msgOut, {
                parse_mode: "HTML",
                reply_markup: { inline_keyboard: buttons }
            });
        }

        if (data === "adm_ask_unlock_user") {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id);
            await userNotifyBot.answerCallbackQuery(query.id);
            return userNotifyBot.sendMessage(chatId,
                `🔓 <b>Unlock User Account</b>\n\nযে ইউজারের ১২ ঘণ্টার লক তুলে দিতে চান, তার <b>Telegram ID</b> অথবা <b>@username</b> লিখে এই মেসেজে Reply দিন:`,
                { parse_mode: "HTML", reply_markup: { force_reply: true, selective: true } }
            );
        }

        if (data.startsWith("adm_unlock:")) {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id);
            const targetId = data.replace("adm_unlock:", "").trim();
            await userNotifyBot.answerCallbackQuery(query.id, { text: "Unlocking user..." });

            await db.collection("tg_bot_users").doc(targetId).set({
                captchaLockedUntil: null,
                captchaLockReason: null
            }, { merge: true });

            userNotifyBot.sendMessage(targetId,
                `🔓 <b>আপনার অ্যাকাউন্ট এডমিন কর্তৃক আনলক করা হয়েছে!</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                `এডমিন আপনার ১২ ঘণ্টার ক্যাপচা লক তুলে দিয়েছেন। এখন আপনি পুনরায় <b>/start</b> দিয়ে ভেরিফিকেশন সম্পন্ন করতে পারবেন।`,
                { parse_mode: "HTML" }
            ).catch(() => {});

            return userNotifyBot.sendMessage(chatId, `✅ <b>ইউজার [<code>${targetId}</code>] সফলভাবে আনলক হয়েছে!</b>`, { parse_mode: "HTML" });
        }

        // নতুন ছবি বা ২য় সুযোগের বাটন
        if (data.startsWith("new_cpt_img:")) {
            const uSnapL = await db.collection("tg_bot_users").doc(userId).get().catch(() => null);
            const uDL = (uSnapL && uSnapL.exists) ? uSnapL.data() : {};
            if (uDL.captchaLockedUntil && Number(uDL.captchaLockedUntil) > Date.now()) {
                return userNotifyBot.answerCallbackQuery(query.id, { text: "🚫 আপনার অ্যাকাউন্ট ১২ ঘণ্টার জন্য লক!", show_alert: true });
            }
            const curPending = pendingCaptchas.get(userId);
            const att = curPending ? curPending.attempts : (parseInt(data.replace("new_cpt_img:", ""), 10) || 1);
            await userNotifyBot.answerCallbackQuery(query.id);
            if (query.message && query.message.message_id) {
                userNotifyBot.deleteMessage(chatId, query.message.message_id).catch(() => {});
            }
            return sendRandomCaptcha(chatId, userId, att);
        }

        if (data === "cpt_second_chance") {
            const uSnapL = await db.collection("tg_bot_users").doc(userId).get().catch(() => null);
            const uDL = (uSnapL && uSnapL.exists) ? uSnapL.data() : {};
            if (uDL.captchaLockedUntil && Number(uDL.captchaLockedUntil) > Date.now()) {
                return userNotifyBot.answerCallbackQuery(query.id, { text: "🚫 আপনার অ্যাকাউন্ট ১২ ঘণ্টার জন্য লক!", show_alert: true });
            }
            await userNotifyBot.answerCallbackQuery(query.id);
            return sendRandomCaptcha(chatId, userId, 2);
        }

        // Admin User Management Button Handlers (Superfast Cloudflare D1 Backend)
        if (data.startsWith("u_toggle_ban:")) {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id, { text: "⛔ Admin access only!", show_alert: true });
            const targetUid = data.replace("u_toggle_ban:", "").trim();
            try {
                // ১. Cloudflare D1 থেকে বর্তমান ব্যান স্ট্যাটাস চেক
                const uRes = await cfFetch(`${CF_API}/api/user/find?q=${encodeURIComponent(targetUid)}`);
                const uData = await uRes.json();
                const curBanned = uData && uData.user && (uData.user.banned === 1 || uData.user.banned === true);
                const nextBanned = !curBanned;

                // ২. Cloudflare D1 এ সাথে সাথে ব্যান/আনব্যান
                const banNotice = nextBanned ? "নিয়ম ভঙ্গের কারণে অ্যাডমিন কর্তৃক অ্যাকাউন্ট স্থগিত করা হয়েছে।" : "";
                await cfFetch(`${CF_API}/api/user/ban`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ uid: targetUid, banned: nextBanned, banReason: banNotice })
                });

                // ফায়ারস্টোর ব্যাকগ্রাউন্ড সিঙ্ক
                db.collection("users").doc(targetUid).set({
                    banned: nextBanned,
                    banReason: banNotice,
                    bannedAt: nextBanned ? admin.firestore.FieldValue.serverTimestamp() : null
                }, { merge: true }).catch(() => {});

                await userNotifyBot.answerCallbackQuery(query.id, {
                    text: nextBanned ? "🚫 ইউজার ব্যান করা হয়েছে!" : "✅ ইউজার আনব্যান করা হয়েছে!",
                    show_alert: true
                });

                const freshObj = uData.user ? { ...uData.user, banned: nextBanned ? 1 : 0 } : { uid: targetUid, banned: nextBanned };
                const card = buildUserAdminCard(targetUid, freshObj);
                return userNotifyBot.editMessageText(card.text, {
                    chat_id: chatId,
                    message_id: query.message.message_id,
                    parse_mode: "HTML",
                    reply_markup: card.reply_markup
                });
            } catch (e) {
                return userNotifyBot.answerCallbackQuery(query.id, { text: "Error: " + e.message });
            }
        }

        if (data.startsWith("u_ask_add_real:")) {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id, { text: "⛔ Admin access only!", show_alert: true });
            const targetUid = data.replace("u_ask_add_real:", "").trim();
            await userNotifyBot.answerCallbackQuery(query.id);
            return userNotifyBot.sendMessage(chatId,
                `➕ <b>ব্যালেন্স যোগ করুন [REAL]</b>\n🆔 <b>UID:</b> <code>${targetUid}</code>\n\nকত রিয়েল কয়েন যোগ করতে চান? সংখ্যাটি লিখে এই মেসেজে Reply দিন (যেমন: 10 বা 50):`,
                { parse_mode: "HTML", reply_markup: { force_reply: true, selective: true } }
            );
        }

        if (data.startsWith("u_ask_sub_real:")) {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id, { text: "⛔ Admin access only!", show_alert: true });
            const targetUid = data.replace("u_ask_sub_real:", "").trim();
            await userNotifyBot.answerCallbackQuery(query.id);
            return userNotifyBot.sendMessage(chatId,
                `➖ <b>ব্যালেন্স কাটুন [REAL]</b>\n🆔 <b>UID:</b> <code>${targetUid}</code>\n\nকত রিয়েল কয়েন কাটতে চান? সংখ্যাটি লিখে এই মেসেজে Reply দিন (যেমন: 5 বা 20):`,
                { parse_mode: "HTML", reply_markup: { force_reply: true, selective: true } }
            );
        }

        if (data.startsWith("u_ask_add_bonus:")) {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id, { text: "⛔ Admin access only!", show_alert: true });
            const targetUid = data.replace("u_ask_add_bonus:", "").trim();
            await userNotifyBot.answerCallbackQuery(query.id);
            return userNotifyBot.sendMessage(chatId,
                `➕ <b>ব্যালেন্স যোগ করুন [BONUS]</b>\n🆔 <b>UID:</b> <code>${targetUid}</code>\n\nকত বোনাস কয়েন যোগ করতে চান? সংখ্যাটি লিখে এই মেসেজে Reply দিন (যেমন: 5 বা 10):`,
                { parse_mode: "HTML", reply_markup: { force_reply: true, selective: true } }
            );
        }

        if (data.startsWith("u_ask_sub_bonus:")) {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id, { text: "⛔ Admin access only!", show_alert: true });
            const targetUid = data.replace("u_ask_sub_bonus:", "").trim();
            await userNotifyBot.answerCallbackQuery(query.id);
            return userNotifyBot.sendMessage(chatId,
                `➖ <b>ব্যালেন্স কাটুন [BONUS]</b>\n🆔 <b>UID:</b> <code>${targetUid}</code>\n\nকত বোনাস কয়েন কাটতে চান? সংখ্যাটি লিখে এই মেসেজে Reply দিন (যেমন: 5 বা 10):`,
                { parse_mode: "HTML", reply_markup: { force_reply: true, selective: true } }
            );
        }

        if (data.startsWith("u_mod_star:")) {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id, { text: "⛔ Admin access only!", show_alert: true });
            const parts = data.split(":");
            const targetUid = parts[1];
            const change = Number(parts[2]) || 0;

            try {
                // ১. Cloudflare D1 থেকে বর্তমান স্টার আনা
                const uRes = await cfFetch(`${CF_API}/api/user/find?q=${encodeURIComponent(targetUid)}`);
                const uData = await uRes.json();
                const cur = Number((uData && uData.user && uData.user.loyaltyStars) || 0);
                const newStars = Math.max(0, Math.min(10, cur + change));

                // ২. Cloudflare D1 এ সাথে সাথে স্টার আপডেট
                await cfFetch(`${CF_API}/api/wallet/set-balance`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ uid: targetUid, loyaltyStars: newStars })
                });

                // ফায়ারস্টোর ব্যাকগ্রাউন্ড সিঙ্ক
                db.collection("users").doc(targetUid).update({ loyaltyStars: newStars }).catch(() => {});

                await userNotifyBot.answerCallbackQuery(query.id, { text: `⭐ Stars: ${newStars}/10 applied!` });
                const freshObj = uData.user ? { ...uData.user, loyaltyStars: newStars } : { uid: targetUid, loyaltyStars: newStars };
                const card = buildUserAdminCard(targetUid, freshObj);
                return userNotifyBot.editMessageText(card.text, {
                    chat_id: chatId,
                    message_id: query.message.message_id,
                    parse_mode: "HTML",
                    reply_markup: card.reply_markup
                });
            } catch (e) {
                return userNotifyBot.answerCallbackQuery(query.id, { text: "Error: " + e.message });
            }
        }

        if (data.startsWith("u_refresh:")) {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id, { text: "⛔ Admin access only!", show_alert: true });
            const targetUid = data.replace("u_refresh:", "").trim();
            const uSnap = await db.collection("users").doc(targetUid).get();
            if (uSnap.exists) {
                await userNotifyBot.answerCallbackQuery(query.id, { text: "Refreshed! 🔄" });
                const card = buildUserAdminCard(targetUid, uSnap.data());
                return userNotifyBot.editMessageText(card.text, {
                    chat_id: chatId,
                    message_id: query.message.message_id,
                    parse_mode: "HTML",
                    reply_markup: card.reply_markup
                });
            }
            return userNotifyBot.answerCallbackQuery(query.id, { text: "User not found" });
        }

        if (data.startsWith("u_view:")) {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id, { text: "⛔ Admin access only!", show_alert: true });
            const targetUid = data.replace("u_view:", "").trim();
            try {
                await userNotifyBot.answerCallbackQuery(query.id);
                const cfRes = await cfFetch(`${CF_API}/api/user/find?q=${encodeURIComponent(targetUid)}`);
                const cfData = await cfRes.json();
                const uObj = (cfData && cfData.ok && cfData.user) ? cfData.user : { uid: targetUid };
                const card = buildUserAdminCard(targetUid, uObj);
                return userNotifyBot.sendMessage(chatId, card.text, {
                    parse_mode: "HTML",
                    reply_markup: card.reply_markup
                });
            } catch (e) {
                return userNotifyBot.answerCallbackQuery(query.id, { text: "Error loading user" });
            }
        }

        // ---------------- ORDER MANAGEMENT CALLBACKS (Zero Lag) ----------------
        if (data.startsWith("ord_complete:")) {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id, { text: "⛔ Admin access only!", show_alert: true });
            const orderId = data.replace("ord_complete:", "").trim();
            try {
                let ordData = null;
                const ordDoc = await db.collection("orders").doc(orderId).get();
                if (ordDoc.exists) ordData = ordDoc.data();
                if (!ordData) {
                    const cfRes = await cfFetch(`${CF_API}/api/orders/status?id=${orderId}`);
                    const cfJson = await cfRes.json();
                    if (cfJson && cfJson.ok && cfJson.order) ordData = cfJson.order;
                }
                if (!ordData) return userNotifyBot.answerCallbackQuery(query.id, { text: "Order not found" });

                if (ordData.status === "completed") {
                    return userNotifyBot.answerCallbackQuery(query.id, { text: "Already completed!" });
                }

                // Firestore & Cloudflare D1 আপডেট
                await db.collection("orders").doc(orderId).update({
                    status: "completed",
                    adminMsg: "অভিনন্দন! আপনার কাজটি সফলভাবে সম্পন্ন হয়েছে। 🎉",
                    completedAt: admin.firestore.FieldValue.serverTimestamp(),
                    botProcessing: false,
                    inQueue: false
                }).catch(() => {});

                await cfFetch(`${CF_API}/api/orders/update`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        orderId,
                        status: "completed",
                        adminMsg: "অভিনন্দন! আপনার কাজটি সফলভাবে সম্পন্ন হয়েছে। 🎉",
                        inQueue: false
                    })
                }).catch(() => {});

                // লয়্যালটি স্টার ক্রেডিট (শুধুমাত্র রিয়েল ব্যালেন্সের সম্পন্ন অর্ডারে +1 Star, ফ্রি টাস্কে 0 রিসেট)
                if (ordData.uid && ordData.uid !== "guest") {
                    const isFreeManual = !!ordData.isFreeTask || Number(ordData.amount) === 0;
                    const paidRealManual = Number(ordData.paidWithReal !== undefined ? ordData.paidWithReal : (ordData.amount || 3));
                    if (isFreeManual) {
                        await cfFetch(`${CF_API}/api/wallet/credit`, {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ uid: ordData.uid, resetLoyaltyStars: true })
                        }).catch(() => {});
                        db.collection("users").doc(ordData.uid).update({ loyaltyStars: 0 }).catch(() => {});
                    } else if (paidRealManual > 0) {
                        await cfFetch(`${CF_API}/api/wallet/credit`, {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ uid: ordData.uid, loyaltyStarsInc: 1 })
                        }).catch(() => {});
                        db.collection("users").doc(ordData.uid).update({
                            loyaltyStars: admin.firestore.FieldValue.increment(1)
                        }).catch(() => {});
                    }
                }

                // ইউজারকে টেলিগ্রাম নোটিফিকেশন
                if (ordData.userTgId || ordData.uid) {
                    const notifyId = await getUserTgId(ordData.uid, ordData.userTgId);
                    await notifyUserTelegram(notifyId,
                        `🎉 <b>টাস্ক সম্পন্ন হয়েছে! (Task Completed)</b>\n\n` +
                        `🎮 <b>গেম:</b> ${ordData.game || "Task"}\n` +
                        `🪙 <b>ফি:</b> ${ordData.amount || 3} PP Coins\n\n` +
                        `🎁 এখনই আপনার Google Play Store > Play Points অপশনে গিয়ে পয়েন্ট ক্লেইম করুন! 🚀`
                    ).catch(() => {});
                }

                await userNotifyBot.answerCallbackQuery(query.id, { text: "✅ Task marked completed!", show_alert: true });

                const oldText = query.message.text || "";
                return userNotifyBot.editMessageText(
                    oldText + `\n\n✅ <b>STATUS: COMPLETED BY ADMIN (${new Date().toLocaleTimeString('en-GB')})</b>`,
                    {
                        chat_id: chatId,
                        message_id: query.message.message_id,
                        parse_mode: "HTML"
                    }
                ).catch(() => {});
            } catch (err) {
                return userNotifyBot.answerCallbackQuery(query.id, { text: "Error: " + err.message });
            }
        }

        if (data.startsWith("ord_refund:")) {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id, { text: "⛔ Admin access only!", show_alert: true });
            const orderId = data.replace("ord_refund:", "").trim();
            try {
                let ordData = null;
                const ordDoc = await db.collection("orders").doc(orderId).get();
                if (ordDoc.exists) ordData = ordDoc.data();
                if (!ordData) {
                    const cfRes = await cfFetch(`${CF_API}/api/orders/status?id=${orderId}`);
                    const cfJson = await cfRes.json();
                    if (cfJson && cfJson.ok && cfJson.order) ordData = cfJson.order;
                }
                if (!ordData) return userNotifyBot.answerCallbackQuery(query.id, { text: "Order not found" });

                if (ordData.status === "refunded") {
                    return userNotifyBot.answerCallbackQuery(query.id, { text: "Already refunded!" });
                }

                await refundOrder(orderId, ordData.uid, "❌ এডমিন দ্বারা টাস্কটি বাতিল ও কয়েন রিফান্ড করা হয়েছে।", ordData.userTgId);

                await userNotifyBot.answerCallbackQuery(query.id, { text: "❌ Order refunded!", show_alert: true });

                const oldText = query.message.text || "";
                return userNotifyBot.editMessageText(
                    oldText + `\n\n❌ <b>STATUS: REFUNDED BY ADMIN (${new Date().toLocaleTimeString('en-GB')})</b>`,
                    {
                        chat_id: chatId,
                        message_id: query.message.message_id,
                        parse_mode: "HTML"
                    }
                ).catch(() => {});
            } catch (err) {
                return userNotifyBot.answerCallbackQuery(query.id, { text: "Error: " + err.message });
            }
        }

        if (data.startsWith("ord_ask_code:")) {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id, { text: "⛔ Admin access only!", show_alert: true });
            const orderId = data.replace("ord_ask_code:", "").trim();
            try {
                const codePrompt = "🔑 আপনার ফোনের স্ক্রিনে ভেসে ওঠা জিমেইল সিকিউরিটি ভেরিফিকেশন কোড / ট্যাপ অনুমোদন করুন!";
                await db.collection("orders").doc(orderId).update({ adminMsg: codePrompt }).catch(() => {});
                await cfFetch(`${CF_API}/api/orders/update`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ orderId, adminMsg: codePrompt })
                }).catch(() => {});

                // ইউজারকে টেলিগ্রামেও বার্তা পাঠানো
                let ordData = null;
                const ordDoc = await db.collection("orders").doc(orderId).get();
                if (ordDoc.exists) ordData = ordDoc.data();
                if (ordData && (ordData.userTgId || ordData.uid)) {
                    const notifyId = await getUserTgId(ordData.uid, ordData.userTgId);
                    await notifyUserTelegram(notifyId,
                        `🔑 <b>জিমেইল কোড / ভেরিফিকেশন প্রয়োজন!</b>\n\n` +
                        `আপনার টাস্ক প্রসেস করার জন্য সিকিউরিটি অনুমোদন বা কোড দরকার। দয়া করে ফোনে আসা নোটিফিকেশনে ট্যাপ করুন অথবা অ্যাপে কোড দিন!`
                    ).catch(() => {});
                }

                await userNotifyBot.answerCallbackQuery(query.id, { text: "💬 Code request sent to user!", show_alert: true });
            } catch (err) {
                return userNotifyBot.answerCallbackQuery(query.id, { text: "Error: " + err.message });
            }
        }

        if (data.startsWith("ord_ask_msg:")) {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id, { text: "⛔ Admin access only!", show_alert: true });
            const orderId = data.replace("ord_ask_msg:", "").trim();
            await userNotifyBot.answerCallbackQuery(query.id);
            return userNotifyBot.sendMessage(chatId,
                `✉️ <b>ইউজারকে মেসেজ পাঠান</b>\n` +
                `🔖 <b>Order ID:</b> <code>${orderId}</code>\n\n` +
                `ইউজারের অ্যাপ ও টেলিগ্রামে যে মেসেজ দেখাতে চান, তা লিখে এই মেসেজে Reply দিন (যেমন: 'পাসওয়ার্ড ভুল, সঠিকটি দিন'):`,
                { parse_mode: "HTML", reply_markup: { force_reply: true, selective: true } }
            );
        }

        if (data.startsWith("ord_refresh:")) {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id, { text: "⛔ Admin access only!", show_alert: true });
            const orderId = data.replace("ord_refresh:", "").trim();
            let ordData = null;
            const ordDoc = await db.collection("orders").doc(orderId).get();
            if (ordDoc.exists) ordData = ordDoc.data();
            if (!ordData) {
                const cfRes = await cfFetch(`${CF_API}/api/orders/status?id=${orderId}`);
                const cfJson = await cfRes.json();
                if (cfJson && cfJson.ok && cfJson.order) ordData = cfJson.order;
            }
            if (ordData) {
                await userNotifyBot.answerCallbackQuery(query.id, { text: `Status: ${ordData.status} 🔄` });
            } else {
                await userNotifyBot.answerCallbackQuery(query.id, { text: "Refreshed!" });
            }
        }

        // ---------------- ADMIN PANEL CALLBACKS (panel544) ----------------
        if (data.startsWith("panel_ref_mod:") || data.startsWith("panel_ref_set:")) {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id, { text: "Unauthorized" });

            let newRate = 0.5;
            const curRate = (publicCache && publicCache.config && publicCache.config.tgRefBonus !== undefined)
                ? Number(publicCache.config.tgRefBonus)
                : 0.5;

            if (data.startsWith("panel_ref_mod:")) {
                const delta = parseFloat(data.replace("panel_ref_mod:", ""));
                newRate = Math.max(0.1, Math.round((curRate + delta + Number.EPSILON) * 100) / 100);
            } else {
                newRate = parseFloat(data.replace("panel_ref_set:", ""));
            }

            // ১. ইন-মেমোরি ক্যাশ সাথে সাথে আপডেট
            if (publicCache.config) publicCache.config.tgRefBonus = newRate;

            // ২. ফায়ারস্টোরে সেভ
            await db.collection("config").doc("app").set({ tgRefBonus: newRate }, { merge: true }).catch(() => {});
            await userNotifyBot.answerCallbackQuery(query.id, { text: `✅ Ref Bonus: ${newRate} Coins!` });

            // ৩. প্যানেল মেসেজ লাইভ এডিট
            const autoDep = (publicCache.config && publicCache.config.autoDeposit !== undefined) ? publicCache.config.autoDeposit : true;
            const payload = buildAdminPanelPayload(query, newRate, autoDep, isAutoFakeLogEnabled);

            return userNotifyBot.editMessageText(payload.text, {
                chat_id: chatId,
                message_id: query.message.message_id,
                parse_mode: "HTML",
                reply_markup: payload.reply_markup
            }).catch(() => {});
        }

        if (data === "panel_toggle_autodep") {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id);
            const curState = (publicCache.config && publicCache.config.autoDeposit !== undefined) ? publicCache.config.autoDeposit : true;
            const nextState = !curState;
            if (publicCache.config) publicCache.config.autoDeposit = nextState;

            await db.collection("config").doc("app").set({ autoDeposit: nextState }, { merge: true }).catch(() => {});
            await userNotifyBot.answerCallbackQuery(query.id, { text: `Auto Deposit: ${nextState ? 'ON' : 'OFF'}` });

            const curRate = (publicCache.config && publicCache.config.tgRefBonus !== undefined) ? Number(publicCache.config.tgRefBonus) : 0.5;
            const payload = buildAdminPanelPayload(query, curRate, nextState, isAutoFakeLogEnabled);

            return userNotifyBot.editMessageText(payload.text, {
                chat_id: chatId,
                message_id: query.message.message_id,
                parse_mode: "HTML",
                reply_markup: payload.reply_markup
            }).catch(() => {});
        }

        if (data === "panel_toggle_fakelog") {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id);
            isAutoFakeLogEnabled = !isAutoFakeLogEnabled;
            if (publicCache.config) publicCache.config.autoFakeLog = isAutoFakeLogEnabled;

            await db.collection("config").doc("app").set({ autoFakeLog: isAutoFakeLogEnabled }, { merge: true });
            await userNotifyBot.answerCallbackQuery(query.id, { text: `Channel Order Log: ${isAutoFakeLogEnabled ? 'ACTIVE' : 'OFF'}` });

            const curRate = (publicCache.config && publicCache.config.tgRefBonus !== undefined) ? Number(publicCache.config.tgRefBonus) : 0.5;
            const autoDep = (publicCache.config && publicCache.config.autoDeposit !== undefined) ? publicCache.config.autoDeposit : true;
            const payload = buildAdminPanelPayload(query, curRate, autoDep, isAutoFakeLogEnabled);

            return userNotifyBot.editMessageText(payload.text, {
                chat_id: chatId,
                message_id: query.message.message_id,
                parse_mode: "HTML",
                reply_markup: payload.reply_markup
            }).catch(() => {});
        }

        if (data === "panel_view_stats") {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id);
            await userNotifyBot.answerCallbackQuery(query.id, { text: "Loading Stats..." });

            const [usersSnap, tgUsersSnap, depSnap] = await Promise.all([
                db.collection("users").count().get().catch(() => ({ data: () => ({ count: 0 }) })),
                db.collection("tg_bot_users").count().get().catch(() => ({ data: () => ({ count: 0 }) })),
                db.collection("deposits").where("status", "==", "pending").count().get().catch(() => ({ data: () => ({ count: 0 }) }))
            ]);

            const statsMsg = 
                `📊 <b>LIVE SYSTEM STATISTICS</b>\n` +
                `━━━━━━━━━━━━━━━━━━━━━━\n` +
                `👥 <b>Web Users:</b> ${usersSnap.data().count} accounts\n` +
                `🤖 <b>Bot Verified Users:</b> ${tgUsersSnap.data().count} users\n` +
                `⏳ <b>Pending Deposits:</b> ${depSnap.data().count} requests\n` +
                `🔋 <b>Active Prime Clients:</b> ${primeClients.size} online\n` +
                `━━━━━━━━━━━━━━━━━━━━━━`;

            return userNotifyBot.sendMessage(chatId, statsMsg, { parse_mode: "HTML" });
        }

        if (data === "panel_refresh") {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id);
            await userNotifyBot.answerCallbackQuery(query.id, { text: "Refreshed!" });

            let curRate = 0.5, autoDep = true, isFake = isAutoFakeLogEnabled;
            try {
                const cSnap = await db.collection("config").doc("app").get();
                if (cSnap.exists) {
                    const cd = cSnap.data();
                    if (cd.tgRefBonus !== undefined) curRate = Number(cd.tgRefBonus);
                    if (cd.autoDeposit !== undefined) autoDep = cd.autoDeposit;
                    if (cd.autoFakeLog !== undefined) {
                        isFake = cd.autoFakeLog;
                        isAutoFakeLogEnabled = isFake;
                    }
                    if (publicCache.config) publicCache.config = { ...publicCache.config, ...cd };
                }
            } catch (e) {}

            const payload = buildAdminPanelPayload(query, curRate, autoDep, isFake);
            return userNotifyBot.editMessageText(payload.text, {
                chat_id: chatId,
                message_id: query.message.message_id,
                parse_mode: "HTML",
                reply_markup: payload.reply_markup
            }).catch(() => {});
        }

        if (data === "ask_connect_web") {
            await userNotifyBot.answerCallbackQuery(query.id).catch(() => {});
            pendingWebConnect.set(userId, Date.now());
            return userNotifyBot.sendMessage(chatId,
                `🔗 <b>ওয়েব অ্যাকাউন্ট কানেক্ট করুন</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                `আপনার <b>PP QUEST</b> ওয়েবসাইটের <b>Gmail</b> অথবা <b>Profile > UID</b> লিখে পাঠান:\n\n` +
                `<i>উদাহরণ: <code>example@gmail.com</code> অথবা আপনার UID</i>`,
                { parse_mode: "HTML" }
            );
        }

        if (data === "refresh_profile_view") {
            await userNotifyBot.answerCallbackQuery(query.id, { text: "Loading Profile..." }).catch(() => {});
            return sendFullUserProfile(chatId, userId, query.from);
        }

        if (data.startsWith("verify_ref:")) {
            const userRef = db.collection("tg_bot_users").doc(userId);
            const userSnap = await userRef.get().catch(() => null);
            const userData = (userSnap && userSnap.exists) ? userSnap.data() : {};

            if (userData.isVerified) {
                await userNotifyBot.answerCallbackQuery(query.id, { text: "✅ ইতিমধ্যেই ভেরিফাইড!", show_alert: true }).catch(() => {});
                return userNotifyBot.sendMessage(chatId, "✅ <b>আপনার অ্যাকাউন্ট ইতিমধ্যে সম্পূর্ণ ভেরিফাইড!</b>", {
                    parse_mode: "HTML",
                    reply_markup: getMainMenuReplyKeyboard(true, isBotAdmin(userId))
                });
            }

            // ১২ ঘণ্টার লকআউট চেক
            if (userData.captchaLockedUntil) {
                const lockMs = Number(userData.captchaLockedUntil) - Date.now();
                if (lockMs > 0) {
                    const hoursLeft = Math.floor(lockMs / (1000 * 60 * 60));
                    const minsLeft = Math.ceil((lockMs % (1000 * 60 * 60)) / (1000 * 60));
                    return userNotifyBot.answerCallbackQuery(query.id, {
                        text: `🚫 আপনার ভেরিফিকেশন ১২ ঘণ্টার জন্য লক করা আছে! আর ${hoursLeft} ঘণ্টা ${minsLeft} মিনিট পর চেষ্টা করুন।`,
                        show_alert: true
                    });
                }
            }

            const isAllJoined = await checkUserMembership(userId);
            if (!isAllJoined) {
                await userNotifyBot.answerCallbackQuery(query.id, {
                    text: "❌ দয়া করে সবগুলো চ্যানেল ও গ্রুপে জয়েন করুন!",
                    show_alert: true
                }).catch(() => {});
                return userNotifyBot.sendMessage(chatId,
                    `❌ <b>আপনি এখনও সবগুলো চ্যানেল বা গ্রুপে জয়েন করেননি!</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                    `দয়া করে নিচের বাটনে চাপ দিয়ে আমাদের ৫টি চ্যানেল ও গ্রুপে জয়েন করুন এবং এরপর ভেরিফাই করুন:\n` +
                    `👉 <a href="${FOLDER_INVITE_LINK}">1-Click All Channels Folder</a>`,
                    {
                        parse_mode: "HTML",
                        reply_markup: {
                            inline_keyboard: [
                                [{ text: "🚀 Join Channels (1-Click)", url: FOLDER_INVITE_LINK }],
                                [{ text: "🔄 জয়েন করেছি, চেক করুন", callback_data: "recheck_channels" }]
                            ]
                        }
                    }
                );
            }

            const dataParts = data.split(":");
            const passedInviterId = (dataParts[1] && dataParts[1] !== "none") ? dataParts[1].trim() : null;
            const targetInviterId = userData.inviterId || passedInviterId;

            // ইনভাইটার আইডি সেভ করা (আগে থেকে না থাকলে)
            if (targetInviterId && targetInviterId !== userId && !userData.inviterId) {
                await userRef.set({
                    id: userId,
                    inviterId: targetInviterId
                }, { merge: true });
            }

            await userNotifyBot.answerCallbackQuery(query.id).catch(() => {});

            // যদি ফোন নম্বর আগেই শেয়ার করা থাকে, সরাসরি ক্যাপচা শুরু করবে
            if (userData.phone) {
                return sendRandomCaptcha(chatId, userId, 1);
            }

            // অন্যথায় ফোন কন্টাক্ট শেয়ারের প্রম্পট পাঠাবে
            return userNotifyBot.sendMessage(chatId,
                `🛡️ <b>অ্যাকাউন্ট ভেরিফিকেশন (ধাপ ১ / ২)</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                `বট ব্যবহার ও রেফারেল সুবিধা পেতে নিচের ২টি সহজ ধাপ সম্পন্ন করুন:\n\n` +
                `📱 <b>ধাপ ১:</b> নিচের <b>"📱 Share Contact / ফোন নম্বর ভেরিফাই"</b> বাটনে চাপ দিন।\n` +
                `🖼️ <b>ধাপ ২:</b> ছবিতে থাকা ক্যাপচা কোডটি পূরণ করুন।\n\n` +
                `🇧🇩 <b>অনুমোদিত দেশ:</b> শুধুমাত্র <b>বাংলাদেশি নম্বর (+880)</b> অনুমোদিত।\n` +
                `<i>(প্রবাসী বাংলাদেশিরা নম্বর ভেরিফাই করতে এডমিনের সাথে যোগাযোগ করুন: @Blackmoney54)</i>\n━━━━━━━━━━━━━━━━━━━━━━`,
                {
                    parse_mode: "HTML",
                    reply_markup: {
                        keyboard: [
                            [{ text: "📱 Share Contact / ফোন নম্বর ভেরিফাই", request_contact: true }]
                        ],
                        resize_keyboard: true,
                        one_time_keyboard: true
                    }
                }
            );
        }

        // ---------------- STEP 2: CAPTCHA START CALLBACK ----------------
        if (data === "start_captcha") {
            const isAllJoined = await checkUserMembership(userId);
            if (!isAllJoined) {
                await userNotifyBot.answerCallbackQuery(query.id, {
                    text: "❌ আপনি সবগুলো চ্যানেলে জয়েন করেননি! সবগুলোতে জয়েন করে আবার চাপুন।",
                    show_alert: true
                });
                return enforceChannelMembership(chatId, userId);
            }

            const userRef = db.collection("tg_bot_users").doc(userId);
            const userSnap = await userRef.get().catch(() => null);
            const userData = (userSnap && userSnap.exists) ? userSnap.data() : {};

            if (userData.isVerified) {
                return userNotifyBot.answerCallbackQuery(query.id, {
                    text: "✅ আপনি ইতিমধ্যে ভেরিফাইড!",
                    show_alert: true
                });
            }

            // ১২ ঘণ্টার লকআউট চেক
            if (userData.captchaLockedUntil) {
                const lockMs = Number(userData.captchaLockedUntil) - Date.now();
                if (lockMs > 0) {
                    const hoursLeft = Math.floor(lockMs / (1000 * 60 * 60));
                    const minsLeft = Math.ceil((lockMs % (1000 * 60 * 60)) / (1000 * 60));
                    return userNotifyBot.answerCallbackQuery(query.id, {
                        text: `🚫 আপনার ভেরিফিকেশন ১২ ঘণ্টার জন্য লক করা আছে! আর ${hoursLeft} ঘণ্টা ${minsLeft} মিনিট পর চেষ্টা করুন।`,
                        show_alert: true
                    });
                }
            }

            // আগে ফোন শেয়ার করা আছে কি না যাচাই
            if (!userData.phone) {
                await userNotifyBot.answerCallbackQuery(query.id, {
                    text: "📱 প্রথমে ধাপ ১ (ফোন নম্বর শেয়ার) সম্পন্ন করুন!",
                    show_alert: true
                });
                return userNotifyBot.sendMessage(chatId,
                    `📱 <b>ধাপ ১: ফোন নম্বর শেয়ার করুন</b>\n\nনিচের বাটনে চাপ দিয়ে আপনার নিজস্ব টেলিগ্রাম অ্যাকাউন্টের কন্টাক্ট শেয়ার করুন:`,
                    {
                        parse_mode: "HTML",
                        reply_markup: {
                            keyboard: [[{ text: "📱 Share Contact / ফোন নম্বর ভেরিফাই", request_contact: true }]],
                            resize_keyboard: true,
                            one_time_keyboard: true
                        }
                    }
                );
            }

            await userNotifyBot.answerCallbackQuery(query.id);
            return sendRandomCaptcha(chatId, userId, 1);
        }

        // ---------------- CAPTCHA ANSWER HANDLER (WITH 12-HOUR LOCKOUT) ----------------
        if (data.startsWith("cpt_ans:")) {
            const parts = data.split(":");
            const tok = parts[1];
            const chosen = parts[2];

            const userRef = db.collection("tg_bot_users").doc(userId);
            const userSnap = await userRef.get().catch(() => null);
            const userData = (userSnap && userSnap.exists) ? userSnap.data() : {};

            // ১. ১২ ঘণ্টার লকআউট চেক
            if (userData.captchaLockedUntil) {
                const lockMs = Number(userData.captchaLockedUntil) - Date.now();
                if (lockMs > 0) {
                    const hoursLeft = Math.floor(lockMs / (1000 * 60 * 60));
                    const minsLeft = Math.ceil((lockMs % (1000 * 60 * 60)) / (1000 * 60));
                    return userNotifyBot.answerCallbackQuery(query.id, {
                        text: `🚫 আপনার ভেরিফিকেশন ১২ ঘণ্টার জন্য লক! আর ${hoursLeft} ঘণ্টা ${minsLeft} মিনিট পর চেষ্টা করুন।`,
                        show_alert: true
                    });
                }
            }

            const pending = pendingCaptchas.get(userId);
            if (!pending || pending.token !== tok || Date.now() > pending.expires) {
                pendingCaptchas.delete(userId);
                await userNotifyBot.answerCallbackQuery(query.id, {
                    text: "⌛ ক্যাপচার সময় শেষ হয়ে গেছে! নতুন ক্যাপচা পাঠানো হচ্ছে।",
                    show_alert: true
                });
                return sendRandomCaptcha(chatId, userId, query.message ? query.message.message_id : null);
            }

            // ২. ক্যাপচা উত্তর চেক করা
            if (chosen === pending.correctEmoji) {
                // ✅ সঠিক উত্তর — সম্পূর্ণ ভেরিফাইড!
                pendingCaptchas.delete(userId);

                await userRef.set({
                    id: userId,
                    isVerified: true,
                    verificationStage: "completed",
                    captchaLockedUntil: null,
                    referralRewarded: true,
                    verifiedAt: admin.firestore.FieldValue.serverTimestamp()
                }, { merge: true });

                const uName = `${query.from.first_name || ""} ${query.from.last_name || ""}`.trim() || "User";
                const uUsername = query.from.username ? `@${query.from.username}` : "";

                // Cloudflare D1 সিঙ্ক
                cfFetch(`${CF_API}/api/bot/user/update`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        id: userId,
                        name: uName,
                        username: uUsername,
                        phone: userData.phone || "",
                        isVerified: 1
                    })
                }).catch(() => {});

                await userNotifyBot.answerCallbackQuery(query.id, {
                    text: "🎉 ক্যাপচা সফল হয়েছে! আপনি সম্পূর্ণ ভেরিফাইড।",
                    show_alert: true
                });

                // ভেরিফাইড ইউজার মেনু কীবোর্ড সক্রিয় করা
                userNotifyBot.sendMessage(chatId, "✅ <b>আপনার অ্যাকাউন্ট সফলভাবে ভেরিফাইড হয়েছে!</b>", {
                    parse_mode: "HTML",
                    reply_markup: getMainMenuReplyKeyboard(true, isBotAdmin(userId))
                }).catch(() => {});

                const successMsg = 
                    `🎉 <b>অভিনন্দন! আপনার অ্যাকাউন্ট সফলভাবে সম্পূর্ণ ভেরিফাইড হয়েছে!</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                    `📱 ফোন নম্বর: <b>+${userData.phone || "Verified"}</b>\n` +
                    `🧩 ক্যাপচা স্ট্যাটাস: <b>উত্তীর্ণ (মানব ব্যবহারকারী)</b>\n` +
                    `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
                    `এখন থেকে আপনি সম্পূর্ণ সুরক্ষিতভাবে বট ব্যবহার করতে পারবেন এবং বন্ধুদের রেফার করে কয়েন জিততে পারবেন!`;

                const successKb = {
                    inline_keyboard: [
                        [{ text: "👥 আমার রেফারেল ড্যাশবোর্ড", callback_data: "my_ref_info" }],
                        [{ text: "🏆 লিডারবোর্ড দেখুন", callback_data: "show_leaderboard" }]
                    ]
                };

                if (query.message) {
                    try {
                        await userNotifyBot.editMessageText(successMsg, {
                            chat_id: chatId,
                            message_id: query.message.message_id,
                            parse_mode: "HTML",
                            reply_markup: successKb
                        });
                    } catch (e) {
                        await userNotifyBot.sendMessage(chatId, successMsg, { parse_mode: "HTML", reply_markup: successKb });
                    }
                } else {
                    await userNotifyBot.sendMessage(chatId, successMsg, { parse_mode: "HTML", reply_markup: successKb });
                }

                // ৩. রেফারারকে বোনাস প্রদান (+০.৫ Coins ও +১ রেফারেল — কেবল জীবনে ১ বার)
                const targetInviterId = userData.inviterId;
                if (targetInviterId && targetInviterId !== userId && !userData.referralRewarded) {
                    const bonusToAdd = (publicCache && publicCache.config && publicCache.config.tgRefBonus !== undefined)
                        ? Number(publicCache.config.tgRefBonus)
                        : 0.5;

                    let newCount = 1;
                    let newBal = bonusToAdd;

                    let inviterName = "User";
                    let inviterUsername = "";
                    try {
                        const invChat = await userNotifyBot.getChat(targetInviterId).catch(() => null);
                        if (invChat) {
                            inviterName = `${invChat.first_name || ""} ${invChat.last_name || ""}`.trim() || invChat.username || "User";
                            inviterUsername = invChat.username ? `@${invChat.username}` : "";
                        }
                    } catch (e) {}

                    try {
                        const refUpRes = await cfFetch(`${CF_API}/api/bot/user/update`, {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({
                                id: targetInviterId,
                                name: inviterName,
                                username: inviterUsername,
                                addRefCount: 1,
                                addRefBalance: bonusToAdd
                            })
                        });
                        const refUpData = await refUpRes.json().catch(() => null);
                        if (refUpData && refUpData.ok) {
                            newCount = refUpData.referralCount;
                            newBal = refUpData.refBalance;
                        }
                    } catch (e) {}

                    db.collection("tg_bot_users").doc(targetInviterId).set({
                        id: targetInviterId,
                        referralCount: admin.firestore.FieldValue.increment(1),
                        refBalance: admin.firestore.FieldValue.increment(bonusToAdd)
                    }, { merge: true }).catch(() => {});

                    await userNotifyBot.sendMessage(targetInviterId,
                        `🎉 <b>নতুন সম্পূর্ণ ভেরিফাইড রেফার!</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                        `👤 ইউজার: <b>${safeTgHtml(query.from.first_name || "User")}</b>\n` +
                        `📱 ফোন ও ক্যাপচা ভেরিফিকেশন সফলভাবে সম্পন্ন হয়েছে।\n` +
                        `🪙 <b>+${bonusToAdd} PP Coins</b> আপনার রেফার ব্যালেন্সে যুক্ত হয়েছে!\n\n` +
                        `💰 বর্তমান ব্যালেন্স: <b>${newBal} PP Coins</b>\n` +
                        `👥 মোট সফল রেফার: <b>${newCount}</b> জন\n` +
                        `━━━━━━━━━━━━━━━━━━━━━━`,
                        { parse_mode: "HTML" }
                    ).catch(() => {});
                }

                return;
            } else {
                // ❌ ভুল উত্তর -> সরাসরি ১২ ঘণ্টার জন্য ভেরিফিকেশন লক!
                pendingCaptchas.delete(userId);
                const lockDuration = 12 * 60 * 60 * 1000; // ১২ ঘণ্টা
                const lockedUntil = Date.now() + lockDuration;

                await userRef.set({
                    captchaLockedUntil: lockedUntil
                }, { merge: true }).catch(() => {});

                await userNotifyBot.answerCallbackQuery(query.id, {
                    text: "❌ ভুল উত্তর! আপনার ভেরিফিকেশন ১২ ঘণ্টার জন্য লক করা হয়েছে।",
                    show_alert: true
                });

                const lockMsg = 
                    `❌ <b>ভুল উত্তর! ভেরিফিকেশন ১২ ঘণ্টা লক</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                    `আপনি সঠিক ইমোজিতে চাপ দেননি। রোবট ও ফেক রেফারেল প্রতিরোধের জন্য আপনার অ্যাকাউন্ট ভেরিফিকেশন <b>১২ ঘণ্টার জন্য লক</b> করা হয়েছে।\n\n` +
                    `⏳ <b>লক খোলার সময়:</b> ১২ ঘণ্টা পর আপনি পুনরায় ভেরিফাই করার সুযোগ পাবেন।\n` +
                    `━━━━━━━━━━━━━━━━━━━━━━`;

                if (query.message) {
                    try {
                        return await userNotifyBot.editMessageText(lockMsg, {
                            chat_id: chatId,
                            message_id: query.message.message_id,
                            parse_mode: "HTML"
                        });
                    } catch (e) {}
                }
                return await userNotifyBot.sendMessage(chatId, lockMsg, { parse_mode: "HTML" });
            }
        }

        if (data === "recheck_channels") {
            const isAllJoined = await checkUserMembership(userId);
            if (!isAllJoined) {
                return userNotifyBot.answerCallbackQuery(query.id, {
                    text: "❌ এখনও সবগুলো চ্যানেল বা গ্রুপে জয়েন পাওয়া যায়নি! সবগুলোতে জয়েন করে আবার চাপুন।",
                    show_alert: true
                });
            }

            await userNotifyBot.answerCallbackQuery(query.id, {
                text: "✅ চ্যানেল ও গ্রুপে জয়েন নিশ্চিত হয়েছে!",
                show_alert: false
            });

            const userRef = db.collection("tg_bot_users").doc(userId);
            const userSnap = await userRef.get().catch(() => null);
            const userData = (userSnap && userSnap.exists) ? userSnap.data() : {};

            // ১২ ঘণ্টা লকআউট চেক
            if (userData.captchaLockedUntil) {
                const lockMs = Number(userData.captchaLockedUntil) - Date.now();
                if (lockMs > 0) {
                    const hoursLeft = Math.floor(lockMs / (1000 * 60 * 60));
                    const minsLeft = Math.ceil((lockMs % (1000 * 60 * 60)) / (1000 * 60));
                    return userNotifyBot.sendMessage(chatId, `🚫 <b>আপনার ভেরিফিকেশন ১২ ঘণ্টার জন্য লক!</b> আর ${hoursLeft} ঘণ্টা ${minsLeft} মিনিট পর চেষ্টা করুন।`, { parse_mode: "HTML" });
                }
            }

            // কন্টাক্ট আগে থেকেই শেয়ার করা থাকলে সরাসরি ইমেজ ক্যাপচায় নিয়ে যাবে
            if (userData.phone) {
                await userNotifyBot.sendMessage(chatId, "✅ <b>জয়েন নিশ্চিত হয়েছে!</b>\nএখন নিচের ছবিতে থাকা কোডটি ৩০ সেকেন্ডের মধ্যে লিখে ভেরিফাই সম্পন্ন করুন:", { parse_mode: "HTML" });
                return sendRandomCaptcha(chatId, userId, 1);
            }

            // কন্টাক্ট না থাকলে ফোন নম্বর শেয়ারের জন্য বলবে
            return userNotifyBot.sendMessage(chatId,
                `🛡️ <b>অ্যাকাউন্ট ভেরিফিকেশন (ধাপ ১ / ২)</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                `বট ব্যবহার করতে নিচের বাটনে চাপ দিয়ে ফোন নম্বর শেয়ার করুন:\n\n` +
                `🇧🇩 <b>অনুমোদিত দেশ:</b> শুধুমাত্র <b>বাংলাদেশি নম্বর (+880)</b> অনুমোদিত।`,
                {
                    parse_mode: "HTML",
                    reply_markup: {
                        keyboard: [
                            [{ text: "📱 Share Contact / ফোন নম্বর ভেরিফাই", request_contact: true }]
                        ],
                        resize_keyboard: true,
                        one_time_keyboard: true
                    }
                }
            );
        }

        if (data === "my_ref_info") {
            await userNotifyBot.answerCallbackQuery(query.id).catch(() => {});
            const userName = `${query.from.first_name || ""} ${query.from.last_name || ""}`.trim();
            const userUsername = query.from.username ? `@${query.from.username}` : "";
            await sendReferralDashboard(chatId, userId, userName, userUsername, query.message ? query.message.message_id : null);
            return;
        }

        // ---------------- DYNAMIC REDEEM CODE WITHDRAW HANDLER ----------------
        if (data === "withdraw_ref_code") {
            if (global._pendingRefWithdrawals && global._pendingRefWithdrawals.has(userId)) {
                return userNotifyBot.answerCallbackQuery(query.id, { text: "⏳ প্রসেস হচ্ছে, দয়া করে অপেক্ষা করুন...", show_alert: true });
            }
            if (!global._pendingRefWithdrawals) global._pendingRefWithdrawals = new Set();
            global._pendingRefWithdrawals.add(userId);
            const uRef = db.collection("tg_bot_users").doc(userId);
            
            try {
                // Cloudflare D1 থেকে লাইভ ব্যালেন্স চেক করে Firestore আপডেট
                try {
                    const cfU = await cfFetch(`${CF_API}/api/bot/user?id=${userId}`).then(r => r.json()).catch(() => null);
                    if (cfU && cfU.ok && cfU.user && Number(cfU.user.refBalance || 0) > 0) {
                        const d1Bal = Number(cfU.user.refBalance);
                        const curDoc = await uRef.get().catch(() => null);
                        const fbBal = (curDoc && curDoc.exists) ? Number(curDoc.data().refBalance || 0) : 0;
                        if (d1Bal > fbBal) {
                            await uRef.set({ refBalance: d1Bal }, { merge: true }).catch(() => {});
                        }
                    }
                } catch (e) {}

                let codeGenerated = null;
                let withdrawnAmount = 0;

                await db.runTransaction(async (t) => {
                    const uSnap = await t.get(uRef);
                    if (!uSnap.exists) throw new Error("NO_USER");
                    const uData = uSnap.data();
                    const curBal = Number(uData.refBalance || 0);

                    if (curBal < 3) {
                        throw new Error("LOW_BALANCE");
                    }

                    withdrawnAmount = Math.round((curBal + Number.EPSILON) * 100) / 100;
                    codeGenerated = generateReferralCode();

                    // ব্যালেন্স ০ করা এবং উইথড্র লগ রাখা
                    t.update(uRef, {
                        refBalance: 0,
                        totalWithdrawn: admin.firestore.FieldValue.increment(withdrawnAmount),
                        lastWithdrawnAt: admin.firestore.FieldValue.serverTimestamp()
                    });

                    // codes কালেকশনে ফুল ব্যালেন্সের কোড তৈরি
                    const codeRef = db.collection("codes").doc(codeGenerated);
                    t.set(codeRef, {
                        amount: withdrawnAmount,
                        maxUses: 1,
                        used: 0,
                        active: true,
                        creatorTgId: userId,
                        note: `Referral Balance Withdrawal (${withdrawnAmount} Coins)`,
                        createdAt: admin.firestore.FieldValue.serverTimestamp()
                    });
                });

                // Cloudflare D1 ব্যালেন্স রিডিউস করা
                cfFetch(`${CF_API}/api/bot/user/update`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        id: userId,
                        name: query.from.first_name || "User",
                        username: query.from.username ? `@${query.from.username}` : "",
                        addRefCount: 0,
                        addRefBalance: -withdrawnAmount
                    })
                }).catch(() => {});

                await userNotifyBot.answerCallbackQuery(query.id, {
                    text: `✅ ${withdrawnAmount} Coins-এর রিডিম কোড তৈরি হয়েছে!`,
                    show_alert: true
                });

                const successMsg = 
                    `🎁 <b>অভিনন্দন! রিডিম কোড সফলভাবে তৈরি হয়েছে!</b> 🎉\n` +
                    `━━━━━━━━━━━━━━━━━━━━━━\n` +
                    `🪙 <b>কয়েন পরিমাণ:</b> <b>${withdrawnAmount} PP Coins</b>\n` +
                    `🔖 <b>আপনার রিডিম কোড:</b>\n<code>${codeGenerated}</code>\n\n` +
                    `👉 <b>ক্লেইম করার নিয়ম:</b>\n` +
                    `১. কোডটি কপি করতে কোডের ওপর চাপুন।\n` +
                    `২. <b>PP QUEST</b> অ্যাপ ওপেন করে <b>Profile > Redeem Code</b> বক্সে কোডটি পেস্ট করুন।\n` +
                    `৩. সাথে সাথে আপনার ওয়ালেটে <b>${withdrawnAmount} PP Coins</b> যোগ হয়ে যাবে! 🚀\n` +
                    `━━━━━━━━━━━━━━━━━━━━━━`;

                return userNotifyBot.sendMessage(chatId, successMsg, { parse_mode: "HTML" });

            } catch (err) {
                if (err.message === "LOW_BALANCE") {
                    const curDoc = await uRef.get();
                    const nowBal = curDoc.exists ? (curDoc.data().refBalance || 0) : 0;
                    const needed = Math.max(0, Math.round((3 - nowBal) * 100) / 100);
                    return userNotifyBot.answerCallbackQuery(query.id, {
                        text: `❌ ন্যূনতম ৩ কয়েন লাগবে!\nআপনার ব্যালেন্স: ${nowBal} Coins। আরো ${needed} Coins প্রয়োজন।`,
                        show_alert: true
                    });
                }
                return userNotifyBot.answerCallbackQuery(query.id, {
                    text: "⚠️ কোড তৈরিতে সমস্যা হয়েছে! আবার চেষ্টা করুন।",
                    show_alert: true
                });
            } finally {
                if (global._pendingRefWithdrawals) global._pendingRefWithdrawals.delete(userId);
            }
        }

        // ---------------- LEADERBOARD HANDLER (ULTRA-FAST D1 - ZERO LAG) ----------------
        if (data === "show_leaderboard") {
            await userNotifyBot.answerCallbackQuery(query.id).catch(() => {});
            await sendLeaderboard(chatId, userId, query.message ? query.message.message_id : null);
            return;
        }
    } catch (e) {}
});

// ---------------- 6. MULTI-PRIME AUTO-RESPONDER (many accounts, same time) ----------------
function attachPrimeHandler(client, label) {
    client.addEventHandler(async (event) => {
        try {
            const msg = event.message;
            if (!msg || msg.out) return;

            // ১. কঠোর গ্রুপ/চ্যানেল ফিল্টার: কোনো গ্রুপ বা চ্যানেলের মেসেজ হলে পুরোপুরি বাদ
            if (msg.isGroup || msg.isChannel) return;
            if (msg.peerId && (msg.peerId.className === "PeerChat" || msg.peerId.className === "PeerChannel")) return;

            // শুধুমাত্র ইউজার-টু-ইউজার ১-অন-১ প্রাইভেট ইনবক্স নিশ্চিত করা
            const isStrictPrivateUser = (msg.peerId && msg.peerId.className === "PeerUser") || (msg.isPrivate && !msg.isGroup);
            if (!isStrictPrivateUser) return;

            let sender = null;
            try { sender = await msg.getSender(); } catch (e) {}
            if (sender && sender.bot) return; // অন্য কোনো বটের মেসেজে রিপ্লাই দেবে না

            let senderId = (sender && sender.id) ? sender.id.toString() : null;
            if (!senderId && msg.senderId) senderId = msg.senderId.toString();
            if (!senderId && msg.peerId && msg.peerId.userId) senderId = msg.peerId.userId.toString();
            if (!senderId) return;

            // মেসেজের টেক্সট পরীক্ষা (বাংলা বা ইংরেজিতে লিংক চেয়েছে কিনা)
            const incomingText = (msg.message || "").toLowerCase().trim();
            const isAskingLink = /(?:^|\s)(?:link|links|site|website|web|লিংক|লেংক|সাইট|ওয়েবসাইট)(?:$|\s|[?!.,])/i.test(incomingText)
                                || incomingText.includes("link")
                                || incomingText.includes("লিংক")
                                || incomingText.includes("লেংক");

            const LINK_REPLY_TEXT = `🔗 <b>PP QUEST অফিশিয়াল ওয়েবসাইট লিংক:</b>\n\n` +
                                   `আমাদের সমস্ত কোয়েস্ট ও সার্ভিস ব্যবহার করতে নিচের লিংকে ক্লিক করুন:\n` +
                                   `👉 <a href="https://ppmods.netlify.app/">https://ppmods.netlify.app/</a>\n\n` +
                                   `⚡ <i>মাত্র ৩ সেকেন্ডে প্লে পয়েন্ট টাস্ক সম্পন্ন করুন!</i> ✨`;

            // ২. দিনে কঠোরভাবে ঠিক ১ বার (Strict 1-Time Daily across all primes) অটো-রিপ্লাই চেক
            // বাংলাদেশ সময় রাত ১২:০০ টা (UTC+6 Midnight) এ নতুন দিন শুরু হলেই কেবল রিপ্লাই পাবে
            const canReplyToday = await primeCooldownClaim(senderId);

            if (canReplyToday) {
                console.log(`[PRIME] 📩 Strict 1-Time Daily Reply to [${senderId}] on [${label}]...`);
                await new Promise((r) => setTimeout(r, 800));

                try {
                    await msg.reply({
                        file: PRIME_AUTO_REPLY_IMG,
                        message: PRIME_AUTO_REPLY_CAPTION,
                        parseMode: "html"
                    });
                    console.log(`[PRIME] ✅ Daily auto-reply sent to [${senderId}]! Locked until next midnight.`);
                } catch (e1) {
                    try {
                        await msg.reply({
                            message: PRIME_AUTO_REPLY_CAPTION,
                            parseMode: "html"
                        });
                    } catch (e2) {}
                }
            }
            // আজকের দিনের জন্য পুরোপুরি লক — ব্যবহারকারী সারাদিনে আর যাই লিখুক কোনো মেসেজ পাঠানো হবে না।
            return;
        } catch (err) {
            console.error(`[PRIME HANDLER ERROR]:`, err.message);
        }
    }, new NewMessage({ incoming: true }));
}

async function initPrimeAutoResponder() {
    try {
        const snap = await db.collection("tg_accounts").get();
        if (snap.empty) {
            for (const [ph, rec] of primeClients) {
                try { await rec.client.disconnect(); } catch (e) {}
            }
            primeClients.clear();
            primeClient = null;
            primePhone = null;
            return;
        }

        // যদি কোনো একাউন্টে isPrime: true করা থাকে তা নেবে
        // আর কোনো একাউন্টে Prime অন করা না থাকলেও স্বয়ংক্রিয়ভাবে প্রথম একটিভ একাউন্ট দিয়েই রিপ্লাই চালু রাখবে
        let primeDocs = snap.docs.filter(d => (d.data() || {}).isPrime === true);
        if (primeDocs.length === 0) {
            const firstActive = snap.docs.find(d => (d.data() || {}).active !== false && (d.data() || {}).session);
            if (firstActive) {
                primeDocs = [firstActive];
                console.log(`[PRIME] No prime explicitly set. Auto-selected [${firstActive.id}] as Prime responder.`);
            }
        }

        const wanted = new Map(); // phone -> { id, session }
        primeDocs.forEach(d => {
            const v = d.data() || {};
            const phone = v.phone || d.id;
            if (v.session) wanted.set(phone, { id: d.id, session: v.session, phone });
        });

        // আর prime নেই এমন client disconnect করো
        for (const [ph, rec] of primeClients) {
            if (!wanted.has(ph)) {
                try { await rec.client.disconnect(); } catch (e) {}
                primeClients.delete(ph);
                console.log(`[PRIME] Disconnected removed prime: ${ph}`);
            }
        }

        // নতুন prime connect করো (already connected skip)
        for (const [phone, info] of wanted) {
            if (primeClients.has(phone)) continue;
            try {
                const client = new TelegramClient(new StringSession(info.session), DEFAULT_API_ID, DEFAULT_API_HASH, {
                    connectionRetries: 10,
                    autoReconnect: true
                });
                await client.connect();
                // ইভেন্ট লিসেনিং অন করতে সেশন সিঙ্ক করা
                await client.getDialogs({ limit: 1 }).catch(() => {});
                const me = await client.getMe().catch(() => null);
                attachPrimeHandler(client, phone);
                primeClients.set(phone, { client, connectedAt: Date.now(), docId: info.id });
                console.log(`[PRIME] Multi-prime online & listening: ${phone} (${me ? me.firstName : 'Active'}) [Total: ${primeClients.size}]`);
            } catch (e) {
                console.warn(`[PRIME] Connect failed ${phone}:`, (e && e.message) || e);
            }
        }

        // compat: প্রথমটাকে primeClient রাখো
        const first = primeClients.keys().next();
        if (!first.done) {
            primePhone = first.value;
            primeClient = primeClients.get(primePhone).client;
        } else {
            primeClient = null;
            primePhone = null;
        }
        if (wanted.size) console.log(`[PRIME] Pool status: ${primeClients.size}/${wanted.size} online`);
    } catch (e) {}
}

// রিয়েলটাইম রেস-কন্ডিশন ব্লক করার জন্য তাৎক্ষণিক মেমোরি লক
const instantReplyLock = new Set();

async function primeCooldownClaim(senderId) {
    // দিনে ঠিক ১ বার মাত্র অটো রিপ্লাই যাবে (সব অ্যাকাউন্ট মিলিয়ে গ্লোবাল লক)
    const today = dhakaDay(0);
    const key = String(senderId).replace(/[^a-zA-Z0-9_-]/g, '');

    // ১. ইনস্ট্যান্ট মেমোরি লক (একই মিলিসেকেন্ডে একাধিক প্রাইম অ্যাকাউন্ট ব্লক করা)
    if (instantReplyLock.has(key)) return false;

    // ২. আজকের দিনের মেমোরি রেকর্ড চেক
    const mem = autoReplyCooldown.get(key);
    if (mem && mem === today) {
        return false;
    }

    // তৎক্ষণাৎ লক করা
    instantReplyLock.add(key);

    try {
        const ref = db.collection("tg_autoreply").doc(key);
        const snap = await ref.get();
        if (snap.exists) {
            const data = snap.data();
            if (data.day === today) {
                autoReplyCooldown.set(key, today);
                return false; // আজকের দিনে অলরেডি রিপ্লাই পেয়ে গেছে
            }
        }

        // আজকের জন্য পার্মানেন্ট লক করা
        autoReplyCooldown.set(key, today);
        setTimeout(() => instantReplyLock.delete(key), 15000); // ১৫ সেকেন্ড পর টেম্পোরারি লক রিলিজ
        await ref.set({
            day: today,
            senderId: senderId,
            lastAt: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });

        return true;
    } catch (e) {
        if (mem && mem === today) return false;
        autoReplyCooldown.set(key, today);
        setTimeout(() => instantReplyLock.delete(key), 15000);
        return true;
    }
}

// Multi-prime live status (TelegramWorker থেকে দেখা যাবে)
app.get("/api/tg/prime-status", async (req, res) => {
    try {
        const snap = await db.collection("tg_accounts").where("isPrime", "==", true).get();
        const wanted = [];
        snap.forEach(d => wanted.push(d.data().phone || d.id));
        const online = Array.from(primeClients.keys());
        return res.json({ ok: true, wanted, online, count: { wanted: wanted.length, online: online.length } });
    } catch (e) {
        return res.status(500).json({ ok: false, error: e.message });
    }
});

// ---------------- 7. OFFICIAL WEB-LIKE SESSION GENERATOR ENGINE ----------------
app.post("/api/tg/send-otp", async (req, res) => {
    const rawInput = req.body.phone || "";
    const phone = formatBdPhone(rawInput);
    const chosenApiId = parseInt(req.body.apiId || DEFAULT_API_ID, 10);
    const chosenApiHash = (req.body.apiHash || DEFAULT_API_HASH).trim();

    console.log(`[SESSION GEN] Requesting Telegram Code for: ${phone} (API_ID: ${chosenApiId})`);

    if (!phone || phone.length < 13) {
        return res.status(400).json({ ok: false, error: "সঠিক মোবাইল নম্বর দিন (যেমন: 017XXXXXXXX)" });
    }

    try {
        const client = new TelegramClient(new StringSession(""), chosenApiId, chosenApiHash, {
            connectionRetries: 5,
            useWSS: false,
            deviceModel: "Chrome Web 122",
            systemVersion: "Windows 11",
            appVersion: "1.0.0",
            langCode: "en",
            systemLangCode: "en"
        });

        await client.connect();

        const result = await client.sendCode({
            apiId: chosenApiId,
            apiHash: chosenApiHash
        }, phone);

        pendingAuthClients.set(phone, {
            client: client,
            apiId: chosenApiId,
            apiHash: chosenApiHash,
            phoneCodeHash: result.phoneCodeHash,
            createdAt: Date.now()
        });

        console.log(`[SESSION GEN] Code Sent Successfully to: ${phone}`);
        return res.json({ ok: true, message: "টেলিগ্রামে লগইন কোড পাঠানো হয়েছে!", phone });
    } catch (err) {
        console.error(`[SESSION GEN ERR]:`, err);
        return res.status(500).json({ ok: false, error: err.errorMessage || err.message || "Failed to send code" });
    }
});

async function handleTelegram2FALogin(client, password) {
    // অফিশিয়াল GramJS 2FA Password হ্যান্ডলার
    if (typeof client.signInWithPassword === "function") {
        return await client.signInWithPassword({ password });
    }

    let computeFn = null;
    try {
        const pwdMod = require("telegram/Password");
        computeFn = pwdMod.computeCheckPassword || (pwdMod.default && pwdMod.default.computeCheckPassword) || pwdMod;
    } catch (e1) {
        try {
            const tlMod = require("telegram");
            computeFn = tlMod.computeCheckPassword || (tlMod.Password && tlMod.Password.computeCheckPassword);
        } catch (e2) {}
    }

    const passwordInfo = await client.invoke(new Api.account.GetPassword());
    if (typeof computeFn === "function") {
        const passwordSrpHash = await computeFn(passwordInfo, password);
        return await client.invoke(new Api.auth.CheckPassword({ password: passwordSrpHash }));
    }

    // অল্টারনেটিভ চেক পাসওয়ার্ড কল
    if (typeof client.checkPassword === "function") {
        return await client.checkPassword(password);
    }
    throw new Error("টেলিগ্রাম 2FA পাসওয়ার্ড প্রসেস করা সম্ভব হয়নি");
}

app.post("/api/tg/verify-otp", async (req, res) => {
    const phone = formatBdPhone(req.body.phone || "");
    const code = (req.body.code || "").toString().trim();
    const password = (req.body.password || "").toString().trim();

    const item = pendingAuthClients.get(phone);
    if (!item) return res.status(400).json({ ok: false, error: "সেশনের মেয়াদ শেষ! আবার নম্বর দিন।" });

    try {
        try {
            await item.client.invoke(new Api.auth.SignIn({
                phoneNumber: phone,
                phoneCodeHash: item.phoneCodeHash,
                phoneCode: code
            }));
        } catch (signInErr) {
            const errStr = (signInErr.errorMessage || signInErr.message || "").toUpperCase();
            if (errStr.includes("SESSION_PASSWORD_NEEDED") || errStr.includes("2FA") || errStr.includes("PASSWORD")) {
                if (!password) return res.status(400).json({ ok: false, error: "আপনার টেলিগ্রামে 2FA চালু আছে! পাসওয়ার্ডটি দিন।" });

                await handleTelegram2FALogin(item.client, password);
            } else {
                throw signInErr;
            }
        }

        const sessionString = item.client.session.save();
        console.log(`[SESSION CREATED] Generated Session for ${phone}`);

        const docId = phone.replace('+', '');
        await db.collection("tg_accounts").doc(docId).set({
            phone,
            session: sessionString,
            balance: 0,
            active: true,
            isPrime: false,
            addedAt: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });

        pendingAuthClients.delete(phone);
        return res.json({ ok: true, message: "অ্যাকাউন্ট সফলভাবে কানেক্ট হয়েছে!", phone, session: sessionString });
    } catch (err) {
        return res.status(500).json({ ok: false, error: err.errorMessage || err.message || "ভেরিফিকেশন ব্যর্থ" });
    }
});

// ---------------- 7b. DIRECT SESSION CONNECT API ----------------
app.post("/api/tg/connect-session", async (req, res) => {
    const rawInput = req.body.phone || "";
    const phone = formatBdPhone(rawInput);
    const sessionString = (req.body.session || "").toString().trim();

    if (!phone || !sessionString) {
        return res.status(400).json({ ok: false, error: "ফোন নম্বর ও সেশন উভয়ই প্রয়োজন" });
    }

    try {
        // সেশনটি আসলেই কাজ করছে কিনা তাৎক্ষণিক টেস্ট
        const testClient = new TelegramClient(new StringSession(sessionString), DEFAULT_API_ID, DEFAULT_API_HASH, {
            connectionRetries: 3
        });
        await testClient.connect();
        const me = await testClient.getMe().catch(() => null);

        if (!me) {
            await testClient.disconnect();
            return res.status(400).json({ ok: false, error: "সেশনটি অবৈধ বা মেয়াদোত্তীর্ণ!" });
        }

        const docId = phone.replace('+', '');
        await db.collection("tg_accounts").doc(docId).set({
            phone,
            session: sessionString,
            balance: 0,
            active: true,
            isPrime: false, // ডিফল্টভাবে টাস্ক ওয়ার্কার হিসেবে যুক্ত হবে (প্রাইম শুধুমাত্র অটো-রিপ্লাইয়ের জন্য)
            firstName: me.firstName || "Telegram User",
            addedAt: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });

        await testClient.disconnect();
        console.log(`[DIRECT SESSION CONNECTED] Successfully attached account ${phone} (${me.firstName})`);
        
        // তাৎক্ষণিক প্রাইম রেসপন্ডার রিলোড
        setTimeout(() => {
            initPrimeAutoResponder().catch(() => {});
        }, 1000);

        return res.json({ ok: true, message: "অ্যাকাউন্ট সফলভাবে কানেক্ট হয়েছে!", phone, name: me.firstName });
    } catch (err) {
        console.error("[DIRECT SESSION ERR]:", err);
        return res.status(500).json({ ok: false, error: err.message || "কানেক্ট ব্যর্থ হয়েছে" });
    }
});

// ---------------- 8. REAL BALANCE AUDIT API ----------------
function parseBotBalance(text) {
    if (!text) return null;
    const match = text.match(/(?:balance|new balance|current balance)\s*[:\-]?\s*(\d+)/i) 
               || text.match(/(\d+)\s*(?:tokens|token|🪙)/i);
    return match ? Number(match[1]) : null;
}

app.post("/api/tg/check-balance", async (req, res) => {
    try {
        const snap = await db.collection("tg_accounts").get();
        if (snap.empty) return res.json({ ok: false, error: "কোনো অ্যাকাউন্ট নেই" });

        let totalBalance = 0;
        const results = [];

        for (const docSnap of snap.docs) {
            const acc = docSnap.data();
            const phone = acc.phone || docSnap.id;
            if (!acc.session) continue;

            try {
                const tempClient = new TelegramClient(new StringSession(acc.session), DEFAULT_API_ID, DEFAULT_API_HASH, { connectionRetries: 5 });
                await tempClient.connect();
                await tempClient.sendMessage(TARGET_BOT, { message: "🚀 Start Process" });
                await new Promise((r) => setTimeout(r, 2500));

                const msgs = await tempClient.getMessages(TARGET_BOT, { limit: 1 });
                let b = null;
                if (msgs && msgs.length > 0) b = parseBotBalance(msgs[0].message);

                if (b !== null) {
                    await db.collection("tg_accounts").doc(docSnap.id).update({
                        balance: b, lastCheckedAt: admin.firestore.FieldValue.serverTimestamp()
                    });
                    totalBalance += b;
                    results.push({ phone, balance: b });
                } else {
                    results.push({ phone, balance: acc.balance || 0 });
                }
                await tempClient.disconnect();
            } catch (err) {
                results.push({ phone, balance: acc.balance || 0 });
            }
        }

        await db.collection("config").doc("app").set({
            botTokensTotal: totalBalance, botTokensLastSync: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });

        return res.json({ ok: true, total: totalBalance, accounts: results });
    } catch (e) {
        return res.status(500).json({ ok: false, error: e.message });
    }
});

// ---------------- 8b. MASS PROMO & DAILY CLAIM ----------------
function normalizeGameStr(str) {
    let s = (str || "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "") // é -> e, è -> e ইত্যাদি রূপান্তর
        .toLowerCase()
        .replace(/\s*\(\d+\)|\s*\(all\)|\s*\(pts\)/gi, "") // (50), (All), (Pts) পয়েন্ট ট্যাগ রিমুভ
        .replace(/[^a-z0-9]/g, " ")     // ™, |, (), ব্র্যাকেট সব স্পেস করে ফেলা
        .replace(/\s+/g, " ")
        .trim();

    // ওয়েবসাইট টাইটেলের বাড়তি শব্দ (যেমন: Task, Quest, Points, Fast, HD, SD, Official) স্বয়ংক্রিয়ভাবে ফিল্টার করা
    s = s.replace(/\b(quest|quests|task|tasks|points|pts|fast|instant|new|free|game|play|hd|sd|3d|official)\b/gi, "").replace(/\s+/g, " ").trim();

    // ১. Hay Day ভ্যারিয়েন্ট (ha day, hey day, hay day, hay day hd ইত্যাদি)
    if (s.includes("ha day") || s.includes("hey day") || s.includes("hayday") || s.includes("heyday") || s === "hay" || s === "ha") {
        s = "hay day";
    }

    // ২. 8 Ball Pool
    if (s === "8ball" || s === "8ball pool" || s === "8 ball" || s.includes("8 ball")) {
        s = "8 ball pool";
    }

    // ৩. Farm Heroes
    if (s.includes("farm heroes saga") || s === "farm heroes") {
        s = "farm heroes";
    }

    // ৪. Mobile Legends (US বনাম Global আলাদা রাখা)
    if (s.includes("mobile leg us") || s.includes("mobile legends us") || s.includes("mlbb us")) {
        s = "mobile legends us";
    } else if (s.includes("mobile leg") || s.includes("mobile legends Bang Bang") || s.includes("mobile legends") || s === "mlbb") {
        s = "mobile legends";
    }

    // ৫. Pokemon ভ্যারিয়েন্ট (TCG Pocket বনাম Masters EX বনাম Unite আলাদা করা)
    if (s.includes("pokemon") || s.includes("tcg") || s.includes("tcgp") || s.includes("pocket") || s.includes("mex") || s.includes("masters ex") || s.includes("master ex")) {
        if (s.includes("tcg") || s.includes("tcgp") || s.includes("pocket") || s.includes("card")) {
            s = "pokemon tcg pocket";
        } else if (s.includes("ex") || s.includes("mex") || s.includes("master")) {
            s = "pokemon masters ex";
        } else if (s.includes("unite")) {
            s = "pokemon unite";
        } else if (s.includes("go")) {
            s = "pokemon go";
        }
    }

    // ৬. Warzone বনাম War Machines কঠোর বিভাজন
    if (s.includes("warzone") || s.includes("war zone") || s.includes("cod warzone")) {
        s = "warzone";
    } else if (s.includes("war machine") || s.includes("warmachine") || s.includes("war machines")) {
        s = "war machines";
    }

    // ৭. অন্যান্য সাধারণ গেমের নাম রূপান্তর
    if (s.includes("fc mobile") || s.includes("fifa mobile") || s.includes("fc soccer") || s.includes("ea sports fc") || s.includes("fifa") || s.includes("fc 27")) s = "ea sports fc soccer mobile 27";
    if (s.includes("free fire") || s === "ff" || s === "freefire") s = "free fire";
    if (s.includes("zenless zone") || s === "zzz") s = "zenless zone";
    if (s.includes("dice dream")) s = "dice dreams";
    if (s.includes("domino dream")) s = "domino dreams";
    if (s.includes("candy crush soda") || s.includes("soda saga")) s = "candy crush soda saga";
    else if (s.includes("candy crush")) s = "candy crush saga";
    if (s.includes("gossip harbor")) s = "gossip harbor";
    if (s.includes("angry birds")) s = "angry birds 2";

    return s;
}

async function triggerButtonClick(message, button, client, rIdx = null, cIdx = null) {
    const activeClient = client || currentClient;
    if (!message || !button) return false;

    // ১. টেলিগ্রামের অফিসিয়াল GetBotCallbackAnswer মেথড (ইনলাইন বাটনে ১০০% সফলতার জন্য)
    if (activeClient && button.data) {
        try {
            await activeClient.invoke(new Api.messages.GetBotCallbackAnswer({
                peer: TARGET_BOT,
                msgId: message.id,
                data: button.data
            }));
            return true;
        } catch (e1) {}
    }

    // ২. রো এবং কলাম ইনডেক্স দিয়ে GramJS ক্লিক
    try {
        if (rIdx !== null && cIdx !== null) {
            await message.click(rIdx, cIdx);
            return true;
        }
    } catch (e2) {}

    // ৩. বাটন টেক্সট দিয়ে ক্লিক
    try {
        await message.click({ text: button.text });
        return true;
    } catch (e3) {}

    // ৪. সাধারণ কীবোর্ড বাটন হলে মেসেজ সেন্ড
    if (activeClient && button.text && !button.data) {
        try {
            await activeClient.sendMessage(TARGET_BOT, { message: button.text });
            return true;
        } catch (e4) {}
    }

    return false;
}

async function clickChestButton(message, gameName, client = null) {
    if (!message || !message.replyMarkup || !message.replyMarkup.rows) return false;
    const normTarget = normalizeGameStr(gameName.replace(/\(.*?\)/g, "").replace(/\|\d+\|/g, ""));
    const cleanTarget = normTarget.replace(/\s+/g, "");
    const targetWords = normTarget.split(" ").filter(w => w.length >= 2 && w !== "game" && w !== "the");

    let bestBtn = null;
    let bestScore = -9999;
    let bestR = 0, bestC = 0;

    let rIdx = 0;
    for (const row of message.replyMarkup.rows) {
        let cIdx = 0;
        for (const button of row.buttons) {
            if (!button.text) { cIdx++; continue; }
            const rawBtnText = button.text;
            const normBtn = normalizeGameStr(rawBtnText);
            const cleanBtn = normBtn.replace(/\s+/g, "");

            let score = 0;

            // ১. হুবহু ম্যাচ
            if (normBtn === normTarget || cleanBtn === cleanTarget) {
                score = 1000;
            }
            // ২. সম্পূর্ণ সাবস্ট্রিং ম্যাচ (যাতে ছোট ৩ অক্ষরের শব্দ বড় গেমের ভেতর ভুলবশত ম্যাচ না হয়ে যায়)
            else if ((cleanBtn.includes(cleanTarget) || cleanTarget.includes(cleanBtn)) && Math.min(cleanBtn.length, cleanTarget.length) >= 5) {
                const ratio = Math.min(cleanBtn.length, cleanTarget.length) / Math.max(cleanBtn.length, cleanTarget.length);
                if (ratio >= 0.6) {
                    score = 600;
                }
            } else {
                // ৩. ওয়ার্ড-লেভেল ম্যাচিং (শুধুমাত্র পূর্ণাঙ্গ শব্দের মিল, কোনো আংশিক শব্দের মিল নয়)
                const btnWords = normBtn.split(" ").filter(w => w.length >= 2);
                let matchedWords = 0;
                for (const tw of targetWords) {
                    if (btnWords.includes(tw)) matchedWords++;
                }
                if (matchedWords > 0) {
                    score = matchedWords * 150;
                }
            }

            // ৪. পোকেমন ও সাব-গেম স্পেসিফিক সুরক্ষা (যাতে Pokemon TCG Pocket চাইলে Pokemon Masters EX ক্লিক না হয়)
            const isTargetTcg = normTarget.includes("tcg") || normTarget.includes("pocket") || normTarget.includes("tcgp");
            const isBtnTcg = normBtn.includes("tcg") || normBtn.includes("pocket") || normBtn.includes("tcgp");
            const isTargetEx = normTarget.includes("ex") || normTarget.includes("master");
            const isBtnEx = normBtn.includes("ex") || normBtn.includes("master");

            if (isTargetTcg && !isBtnTcg) score -= 800;
            if (isTargetEx && !isBtnEx) score -= 800;
            if (!isTargetTcg && isBtnTcg) score -= 800;
            if (!isTargetEx && isBtnEx) score -= 800;

            // ৫. Mobile Legends US বনাম গ্লোবাল সুরক্ষা
            const isTargetUS = normTarget.includes("us");
            const isBtnUS = normBtn.includes("us");
            if (isTargetUS && isBtnUS) score += 300;
            if (isTargetUS && !isBtnUS) score -= 400;
            if (!isTargetUS && isBtnUS) score -= 400;

            // ৬. Dreams গেম (Dice Dreams বনাম Domino Dreams)
            if (normTarget.includes("dice") && normBtn.includes("domino")) score -= 800;
            if (normTarget.includes("domino") && normBtn.includes("dice")) score -= 800;

            // ৭. Candy Crush Saga বনাম Soda Saga
            if (normTarget.includes("soda") && !normBtn.includes("soda")) score -= 800;
            if (!normTarget.includes("soda") && normBtn.includes("soda")) score -= 800;

            // ৮. Hay Day ভ্যারিয়েন্ট সুরক্ষা
            if (normTarget === "hay day" && normBtn === "hay day") score += 500;

            // ৯. Warzone বনাম War machines কঠোর সুরক্ষা (একটি অন্যটির সাথে কখনোই মিলবে না)
            if (normTarget.includes("warzone") && !normBtn.includes("warzone")) score -= 1500;
            if (!normTarget.includes("warzone") && normBtn.includes("warzone")) score -= 1500;
            if (normTarget.includes("war machine") && !normBtn.includes("war machine")) score -= 1500;
            if (!normTarget.includes("war machine") && normBtn.includes("war machine")) score -= 1500;

            if (score > bestScore) {
                bestScore = score;
                bestBtn = button;
                bestR = rIdx;
                bestC = cIdx;
            }
            cIdx++;
        }
        rIdx++;
    }

    if (bestBtn && bestScore >= 400) {
        console.log(`[CHEST CLICK SMART] Matched button "${bestBtn.text}" (score: ${bestScore}) with target "${gameName}"`);
        return await triggerButtonClick(message, bestBtn, client, bestR, bestC);
    }

    return false;
}

async function clickInlineButton(message, textPattern, client = null) {
    if (!message || !message.replyMarkup || !message.replyMarkup.rows) return false;
    let rIdx = 0;
    for (const row of message.replyMarkup.rows) {
        let cIdx = 0;
        for (const button of row.buttons) {
            if (button.text && button.text.toLowerCase().includes(textPattern.toLowerCase())) {
                return await triggerButtonClick(message, button, client, rIdx, cIdx);
            }
            cIdx++;
        }
        rIdx++;
    }
    return false;
}

app.post("/api/tg/claim-daily-all", async (req, res) => {
    try {
        const snap = await db.collection("tg_accounts").where("active", "==", true).get();
        if (snap.empty) return res.json({ ok: false, error: "কোনো অ্যাকাউন্ট নেই" });

        const results = [];
        for (const docSnap of snap.docs) {
            const acc = docSnap.data();
            const phone = acc.phone || docSnap.id;
            if (!acc.session) continue;

            const temp = new TelegramClient(new StringSession(acc.session), DEFAULT_API_ID, DEFAULT_API_HASH, { connectionRetries: 5 });
            try {
                await temp.connect();
                await temp.sendMessage(TARGET_BOT, { message: "🎁 Rewards Hub" });
                await new Promise((r) => setTimeout(r, 2200));
                const msgs = await temp.getMessages(TARGET_BOT, { limit: 2 });
                const targetMsg = (msgs && msgs.length > 0) ? (msgs.find(m => !m.out) || msgs[0]) : null;

                if (targetMsg) {
                    // বটের বাটনে Claim, Daily Streak, Claim Today ইত্যাদির সাপোর্ট
                    let clicked = await clickInlineButton(targetMsg, "Claim Today");
                    if (!clicked) clicked = await clickInlineButton(targetMsg, "Claim");
                    if (!clicked) clicked = await clickInlineButton(targetMsg, "Daily");

                    const msgTxt = (targetMsg.message || "").toLowerCase();
                    if (clicked) {
                        results.push({ phone, ok: true, message: "Daily Reward Claimed! 🎁" });
                    } else if (msgTxt.includes("claimed") || msgTxt.includes("left")) {
                        results.push({ phone, ok: true, message: "Already Claimed Today (Streak Active)" });
                    } else {
                        results.push({ phone, ok: false, message: "Could not claim or button not active" });
                    }
                }
            } catch (e) {
                results.push({ phone, ok: false, message: e.message });
            } finally {
                try { await temp.disconnect(); } catch (e) {}
            }
            await new Promise((r) => setTimeout(r, 1500));
        }
        return res.json({ ok: true, results });
    } catch (e) {
        return res.status(500).json({ ok: false, error: e.message });
    }
});

app.post("/api/tg/redeem-code-all", async (req, res) => {
    const code = (req.body.code || "").toString().trim();
    if (!code) return res.status(400).json({ ok: false, error: "প্রোমো কোডটি দিন" });

    try {
        const snap = await db.collection("tg_accounts").where("active", "==", true).get();
        if (snap.empty) return res.json({ ok: false, error: "কোনো অ্যাকাউন্ট নেই" });

        const results = [];
        for (const docSnap of snap.docs) {
            const acc = docSnap.data();
            const phone = acc.phone || docSnap.id;
            if (!acc.session) continue;

            const temp = new TelegramClient(new StringSession(acc.session), DEFAULT_API_ID, DEFAULT_API_HASH, { connectionRetries: 5 });
            try {
                await temp.connect();
                await temp.sendMessage(TARGET_BOT, { message: "🎁 Rewards Hub" });
                await new Promise((r) => setTimeout(r, 2000));
                const msgs = await temp.getMessages(TARGET_BOT, { limit: 1 });
                if (msgs && msgs.length > 0) {
                    await clickInlineButton(msgs[0], "Redeem Promo");
                    await new Promise((r) => setTimeout(r, 2000));
                    await temp.sendMessage(TARGET_BOT, { message: code });
                    results.push({ phone, ok: true, message: "Promo Sent!" });
                }
            } catch (e) {
                results.push({ phone, ok: false, message: e.message });
            } finally {
                try { await temp.disconnect(); } catch (e) {}
            }
            await new Promise((r) => setTimeout(r, 2000));
        }
        return res.json({ ok: true, results });
    } catch (e) {
        return res.status(500).json({ ok: false, error: e.message });
    }
});

// ---------------- 10. USER NOTIFY HELPER (@ppquest_bot) ----------------
function maskGmail(email) {
    const e = (email || "").toString().trim();
    if (!e || !e.includes("@")) return "use+++@gmail.com";
    const at = e.indexOf("@");
    const user = e.slice(0, at);
    const domain = e.slice(at + 1) || "gmail.com";
    const prefix = user.length <= 3 ? user.charAt(0) : user.slice(0, 3);
    return `${prefix}+++@${domain}`;
}

function maskProfileName(name) {
    const n = (name || "").toString().trim();
    if (!n || n === "—" || n === "---" || n.toLowerCase() === "user" || n.toLowerCase() === "direct portal" || n.toLowerCase() === "not given") {
        return "---";
    }
    const clean = n.replace(/^Gamer_/i, "").replace(/[^a-zA-Z0-9_\-\s]/g, "").trim();
    if (!clean) return "---";
    if (clean.length <= 2) return clean + "+++";
    return clean.slice(0, 3) + "+++";
}

async function sendOrderLog(text, buttonUrl = "https://ppmods.netlify.app/", buttonText = "🌐 Visit Website (ppmods.netlify.app)") {
    if (!text) return;
    try {
        await fetch(`https://api.telegram.org/bot${USER_NOTIFY_BOT_TOKEN}/sendMessage`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                chat_id: ORDER_LOG_CHANNEL,
                text: text,
                parse_mode: "HTML",
                reply_markup: {
                    inline_keyboard: [
                        [{ text: buttonText, url: buttonUrl }]
                    ]
                }
            })
        });
    } catch (e) {
        console.error("[sendOrderLog error]:", e.message);
    }
}

// Channel auto fake log state
var isAutoFakeLogEnabled = true;

// ডাটাবেজ থেকে অটো-লগের অবস্থা চেক
(async () => {
    try {
        const cSnap = await db.collection("config").doc("app").get();
        if (cSnap.exists && cSnap.data().autoFakeLog !== undefined) {
            isAutoFakeLogEnabled = cSnap.data().autoFakeLog;
        }
    } catch (e) {}
})();

const POPULAR_GAMES_LOG = [
    "8 Ball Pool", "Angry Birds 2", "Best Fiends", "Dice Dreams",
    "Domino Dreams", "Farm Heroes Saga", "Hay Day", "Lords Mobile",
    "Mobile Legends: Bang Bang", "Summoners War", "Fruit Ninja", "Zenless Zone Zero",
    "War Machines", "Yalla Ludo", "Arknights: Endfield", "Coin Master", "Monopoly GO!"
];
const EMAIL_SNIPPETS = ["has", "rak", "tan", "784", "902", "sh", "joy", "fah", "321", "nah", "kab", "551", "al", "sak", "619", "mim", "ron", "tah", "abd", "ari"];
const REALISTIC_GAMER_TAGS = [
    "FullElucidation", "FactiousRecord", "ShadowHunter", "ApexPredator", "SkyWalker",
    "PhoenixRise", "CyberGhost", "ThunderStrike", "FrostBite", "ViperStrike",
    "NeonRider", "IronClad", "DarkKnight", "SilverWolf", "StormBringer",
    "DragonSlayer", "BlazeRider", "TitanForce", "MysticMage", "GhostRider"
];

// ডাইনামিক গেম লিস্ট ও ডাইনামিক কয়েন প্রাইস ক্যাশ (অ্যাডমিনের নতুন অফিসিয়াল গেম ও প্রাইস স্বয়ংক্রিয়ভাবে লগে যাবে — র‍্যান্ডম গেম বাদ)
let dynamicGamesList = [...POPULAR_GAMES_LOG];
let dynamicTaskCoinFee = 3;
let lastGamesFetchTime = 0;

async function refreshDynamicGames() {
    // ১. অ্যাডমিন কনফিগ থেকে লাইভ টাস্ক কয়েন ফি আনা (দাম কমালে বা বাড়ালে সাথে সাথে লগে আপডেট হবে)
    try {
        if (publicCache && publicCache.config && publicCache.config.fee !== undefined) {
            const fVal = Number(publicCache.config.fee);
            if (!isNaN(fVal) && fVal > 0) dynamicTaskCoinFee = fVal;
        } else {
            const cSnap = await db.collection("config").doc("app").get();
            if (cSnap.exists && cSnap.data() && cSnap.data().fee !== undefined) {
                const fVal = Number(cSnap.data().fee);
                if (!isNaN(fVal) && fVal > 0) dynamicTaskCoinFee = fVal;
            }
        }
    } catch (e) { }

    // ২. লাইভ পোর্টাল থেকে শুধুমাত্র Active OFFICIAL কোয়েস্ট গেমগুলো আনা (Random/Unofficial এবং Level-Up গেম বাদ!)
    try {
        let services = [];
        try {
            const res = await fetch(`https://pp-mod-auto-quest.onrender.com/api/portal/services?_t=${Date.now()}`);
            if (res.ok) {
                const d = await res.json();
                if (d && d.ok && Array.isArray(d.services)) services = d.services;
            }
        } catch (e) { }

        if (!services.length) {
            try {
                const cfRes = await fetch(`https://ppmod-api.tredarskvt.workers.dev/api/cloud/portal-services?_t=${Date.now()}`);
                if (cfRes.ok) {
                    const cfD = await cfRes.json();
                    const obj = (cfD && cfD.data) ? cfD.data : cfD;
                    if (obj && typeof obj === "object") {
                        services = Object.entries(obj)
                            .filter(([k, v]) => !String(k).startsWith("__") && v && typeof v === "object")
                            .map(([, v]) => v);
                    }
                }
            } catch (e) { }
        }

        if (services.length > 0) {
            const officialList = [];
            for (const s of services) {
                if (!s || s.enabled === false) continue;
                if (s.section === "level_up" || s.category === "level_up") continue;
                // শুধুমাত্র অফিসিয়াল গেম নেওয়া হবে — র‍্যান্ডম/আনঅফিসিয়াল গেম বাদ!
                if (s.is_official === false || Boolean(s.unofficial_note)) continue;
                const rawTitle = (s.title || "").trim();
                if (!rawTitle || rawTitle.toLowerCase() === "game") continue;
                const cleanTitle = rawTitle.replace(/\s*\(\d+\)$/i, "").replace(/\s*\(All\)$/i, "").trim();
                if (cleanTitle) officialList.push(cleanTitle);
            }
            if (officialList.length > 0) {
                dynamicGamesList = Array.from(new Set(officialList));
                lastGamesFetchTime = Date.now();
                return;
            }
        }
    } catch (e) {
        console.warn("[refreshDynamicGames portal error]:", e.message);
    }

    // ৩. ফলব্যাক: Firestore offers (যদি পোর্টাল API না পাওয়া যায়)
    try {
        const snap = await db.collection("offers").get();
        if (!snap.empty) {
            const list = [];
            snap.forEach(doc => {
                const data = doc.data() || {};
                if (data.active !== false && data.name && data.is_official !== false && !data.unofficial_note) {
                    const cleanTitle = data.name.replace(/\s*\(\d+\)$/i, "").replace(/\s*\(All\)$/i, "").trim();
                    list.push(cleanTitle);
                }
            });
            if (list.length > 0) {
                dynamicGamesList = Array.from(new Set(list));
                lastGamesFetchTime = Date.now();
            }
        }
    } catch (e) {
        console.warn("[refreshDynamicGames error]:", e.message);
    }
}

// প্রসেস শুরুর সময় গেম লিস্ট ও প্রাইস রিফ্রেশ
refreshDynamicGames();

function generateRealisticFakeLog() {
    const games = (dynamicGamesList && dynamicGamesList.length > 0) ? dynamicGamesList : POPULAR_GAMES_LOG;
    const rawGame = games[Math.floor(Math.random() * games.length)];
    const game = (rawGame || "8 Ball Pool").replace(/\s*\(\d+\)$/i, "").replace(/\s*\(All\)$/i, "").trim();
    const snip = EMAIL_SNIPPETS[Math.floor(Math.random() * EMAIL_SNIPPETS.length)];
    const maskedEmail = `${snip}+++@gmail.com`;
    const elapsed = Math.floor(Math.random() * 3) + 1;
    const ordId = "ORD-" + (Date.now() - Math.floor(Math.random() * 15000));
    // অ্যাডমিন কনফিগের লাইভ কয়েন প্রাইস (দাম কমালে বা বাড়ালে সেটাই যাবে!)
    const liveFee = (publicCache && publicCache.config && Number(publicCache.config.fee) > 0)
        ? Number(publicCache.config.fee)
        : (Number(dynamicTaskCoinFee) > 0 ? Number(dynamicTaskCoinFee) : 3);
    const coinsDeducted = Math.round((liveFee + Number.EPSILON) * 100) / 100;

    // ২০% অর্ডারে প্রোফাইল নাম থাকে না ('---'), আর ৮০% অর্ডারে রিয়েল গেমার ট্যাগ মাস্ক হয়ে দেখায় (যেমন 'Sha+++', 'Ful+++')
    let gamerTag = "---";
    if (Math.random() > 0.20) {
        const rawTag = REALISTIC_GAMER_TAGS[Math.floor(Math.random() * REALISTIC_GAMER_TAGS.length)];
        gamerTag = maskProfileName(rawTag);
    }

    return `⚡ <b>QUEST COMPLETED!</b> 🎉\n\n` +
           `🎮 <b>Game:</b> ${game}\n` +
           `👤 <b>Play Gamer:</b> ${gamerTag}\n` +
           `📧 <b>Email:</b> <code>${maskedEmail}</code>\n` +
           `⏱️ <b>Time Taken:</b> ~${elapsed}s\n` +
           `🪙 <b>Coins Deducted:</b> ${coinsDeducted} Coins\n` +
           `🆔 <b>Order ID:</b> <code>${ordId}</code>\n` +
           `✅ <b>Status:</b> COMPLETED`;
}

// বাংলাদেশ সময় অনুযায়ী রাত ২টা থেকে সকাল ৮টা পর্যন্ত কম লগ পাঠানোর লজিক
function getNextLogDelayMs() {
    // বাংলাদেশ সময়: UTC + 6
    const bdtHour = (new Date().getUTCHours() + 6) % 24;
    const isNight = bdtHour >= 2 && bdtHour < 8; // রাত ২:০০ থেকে সকাল ৭:৫৯:৫৯

    let randomMinutes;
    if (isNight) {
        // গভীর রাতে অর্ডার অনেক কম হয়, তাই মোট ৬ ঘণ্টায় মাত্র ৭ থেকে ১০টি লগের মতো যাবে
        // ৩৬ থেকে ৫২ মিনিট ব্যবধান (গড় ৪৪ মিনিট -> ৬ ঘণ্টায় ~৮-৯টি লগ)
        randomMinutes = Math.floor(Math.random() * (52 - 36 + 1)) + 36;
    } else {
        // দিনের স্বাভাবিক সময়: ৮ থেকে ২৫ মিনিট পর পর
        randomMinutes = Math.floor(Math.random() * (25 - 8 + 1)) + 8;
    }
    return randomMinutes * 60 * 1000;
}

function scheduleNextFakeOrderLog() {
    const delayMs = getNextLogDelayMs();
    setTimeout(async () => {
        try {
            if (isAutoFakeLogEnabled) {
                // প্রতি ৫ মিনিট অন্তর লাইভ অফিসিয়াল গেম লিস্ট ও এডমিন কয়েন প্রাইস আপডেট
                if (Date.now() - lastGamesFetchTime > 5 * 60 * 1000) {
                    await refreshDynamicGames();
                }
                const fakeLog = generateRealisticFakeLog();
                await sendOrderLog(fakeLog);
            }
        } catch (e) {}
        scheduleNextFakeOrderLog();
    }, delayMs);
}

async function getUserTgId(uid, fallback) {
    try {
        if (uid) {
            const uSnap = await db.collection("users").doc(uid).get();
            if (uSnap.exists) {
                const t = (uSnap.data().tgChatId || "").toString().trim();
                if (t) return t;
            }
        }
    } catch (e) {}
    return fallback || "";
}

async function notifyUserTelegram(chatId, text) {
    if (!chatId) return;
    try {
        const cleanChatId = chatId.toString().replace(/[^0-9]/g, "");
        if (cleanChatId.length >= 5) {
            const url = `https://api.telegram.org/bot${USER_NOTIFY_BOT_TOKEN}/sendMessage`;
            await fetch(url, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ chat_id: cleanChatId, text: text, parse_mode: "HTML" })
            });
        }
    } catch (e) {}
}

function extractPromptNumber(text) {
    if (!text) return null;
    const clean = text.replace(/[*_`]/g, " ");
    // সব ধরনের Google Tap Prompt ফরম্যাট ডিটেকশন (যেমন: Tap 45, Tap [45], Number: 45, Press 45)
    const match = clean.match(/(?:tap\s*number|tap|select|press|code|number|yes\s*on)\s*[:\-\[\(]*\s*(\d{1,2})\b/i)
               || clean.match(/(?:notification to your phone|google prompt|check your phone).*?\b(\d{1,2})\b/i)
               || clean.match(/\[\s*(\d{1,2})\s*\]/);
    return match ? match[1] : null;
}

function extractDeviceModel(text) {
    if (!text) return "";
    const m = text.match(/phone\s*\(([^)]+)\)/i);
    return m ? m[1].trim() : "";
}

function extractBotElapsedTime(text) {
    if (!text) return null;
    const m = text.match(/(?:time\s*elapsed|elapsed|time|completed\s*in|took)\s*[:\-~=\s]*~?\s*([\d.]+)\s*(?:s|sec|seconds)?/i)
           || text.match(/⏱️\s*~?\s*([\d.]+)\s*(?:s|sec)?/i);
    return m ? Math.round(parseFloat(m[1])) : null;
}

function sanitizeBotReason(rawText) {
    if (!rawText) return null;
    const txt = rawText.toLowerCase();

    // সেফগার্ড: মেসেজে যদি গুগল প্রম্পট, ফোন অনুমোদন বা কাজ শেষের টেক্সট থাকে, তবে কখনোই এরর ধরবে না
    if (txt.includes("tap") || txt.includes("notification to your phone") || txt.includes("confirmed from your phone") || 
        txt.includes("unlocking task") || txt.includes("all quests") || txt.includes("completed") || txt.includes("claim your points")) {
        return null;
    }

    // ১. ভুল জিমেইল বা গুগল একাউন্ট না পাওয়ার সব এরর হ্যান্ডলার
    if (txt.includes("couldn't find your google account") || txt.includes("could not find your google account") ||
        txt.includes("find your google account") || txt.includes("no account found") || 
        txt.includes("account does not exist") || txt.includes("invalid email") || 
        txt.includes("wrong email") || txt.includes("email not found") || 
        txt.includes("enter a valid email") || txt.includes("doesn't match our records")) {
        return "📧 <b>জিমেইল ভুল / পাওয়া যায়নি!</b>\n\nগুগলে এই জিমেইল অ্যাড্রেসটি পাওয়া যায়নি। অনুগ্রহ করে সঠিক জিমেইল দিয়ে পুনরায় চেষ্টা করুন।";
    }

    if (txt.includes("format:") || txt.includes("invalid format") || txt.includes("send format")) {
        return "⚠️ <b>ফরম্যাট ত্রুটি!</b>\n\nইমেইল বা পাসওয়ার্ডের ফরম্যাট বটের কাছে পৌঁছায়নি। অনুগ্রহ করে পুনরায় সঠিক তথ্য সাবমিট করুন।";
    }

    // শুধুমাত্র খাঁটি অথেন্টিকেটর কি চাচ্ছে কিনা চেক (কোনো সাধারণ সংখ্যা 32/34 এর সাথে মিলবে না)
    if (txt.includes("authenticator app") || txt.includes("totp key") || txt.includes("2fa secret key") || txt.includes("enter 32-character")) {
        return "🔑 <b>জিমেইলে অথেন্টিকেটর অ্যাপ সিকিউরিটি চালু আছে!</b>\n\nলগইন সম্পন্ন করতে সাময়িকভাবে Authenticator 2FA বন্ধ করে আবার সাবমিট করুন।";
    }

    if (txt.includes("password error") || txt.includes("incorrect password") || txt.includes("wrong password") || txt.includes("invalid password") || txt.includes("bad password")) {
        return "🔑 <b>জিমেইল পাসওয়ার্ড ভুল হয়েছে!</b>\n\nআপনার দেওয়া পাসওয়ার্ড দিয়ে গুগলে লগইন করা যাচ্ছে না। দয়া করে সঠিক পাসওয়ার্ড দিয়ে পুনরায় সাবমিট করুন।";
    }

    if (txt.includes("play games profile") || txt.includes("gamer tag") || txt.includes("profile not created") || txt.includes("open play games")) {
        return "🎮 <b>Play Games প্রোফাইল তৈরি করা নেই!</b>\n\nআপনার এই জিমেইলে এখনও Google Play Games প্রোফাইল সেটআপ করা হয়নি।\n💡 <b>করণীয়:</b> আপনার ফোনের Play Games অ্যাপটি ওপেন করে একটি গেমার ট্যাগ/নাম সিলেক্ট করে প্রোফাইল বানিয়ে তারপর আবার সাবমিট করুন।";
    }

    if (txt.includes("no quests") || txt.includes("quest not started") || txt.includes("not enrolled") || txt.includes("already completed") || txt.includes("not found") || txt.includes("quest unavailable")) {
        return "⚠️ <b>গেমটি বর্তমানে মেইনটেনেন্সে আছে!</b>\n\nএই গেমটি এই মুহূর্তে সার্ভারে পাওয়া যাচ্ছে না অথবা মেইনটেনেন্স চলছে। অনুগ্রহ করে অ্যাডমিনের সাথে যোগাযোগ করে কাজটি সম্পন্ন করে নিন: @Blackmoney54";
    }

    if (isCaptchaFailureText(txt)) {
        return "🤖 <b>ক্যাপচা ভেরিফিকেশন ব্যর্থ হয়েছে!</b>\n\nভুল ক্যাপচা কোড দেওয়া হয়েছে অথবা বট ক্যাপচা গ্রহণ করেনি। অনুগ্রহ করে পুনরায় অর্ডার করে সঠিক ক্যাপচা দিন।";
    }

    if (txt.includes("google rejected") || txt.includes("couldn't sign you in") || txt.includes("disabled") || txt.includes("suspended")) {
        return "🚫 <b>গুগল লগইন প্রত্যাখ্যান করেছে!</b>\n\nজিমেইলের কান্ট্রি সাপোর্ট করছে না অথবা লগইন রিজেক্ট হয়েছে। অন্য একটি সচল জিমেইল ব্যবহার করুন।";
    }

    if (txt.includes("security code") || txt.includes("8-digit") || txt.includes("backup code")) {
        return "🔐 <b>অতিরিক্ত টু-স্টেপ সিকিউরিটি কোড প্রয়োজন!</b>\n\nগুগল ব্যাকআপ সিকিউরিটি কোড চাচ্ছে। ঝামেলামুক্ত কাজের জন্য সাময়িকভাবে 2FA বন্ধ করে আবার সাবমিট করুন।";
    }

    return null;
}

function isMessageCaptchaMedia(m) {
    if (!m || m.out) return false;
    if (m.photo) return true;
    const media = m.media;
    if (!media) return false;
    if (media.photo || media.className === "MessageMediaPhoto") return true;
    const doc = m.document || media.document;
    if (doc && doc.mimeType && String(doc.mimeType).toLowerCase().startsWith("image/")) {
        return true;
    }
    return false;
}

function isCaptchaFailureText(rawLower) {
    if (!rawLower) return false;
    const t = rawLower.toLowerCase();
    const mentionsCaptcha = t.includes("captcha") || t.includes("verification code") || t.includes("code");
    if (!mentionsCaptcha) return false;
    return (
        t.includes("wrong captcha") ||
        t.includes("invalid captcha") ||
        t.includes("incorrect captcha") ||
        t.includes("captcha failed") ||
        t.includes("captcha fail") ||
        t.includes("captcha error") ||
        t.includes("captcha expired") ||
        t.includes("captcha timeout") ||
        t.includes("captcha timed out") ||
        t.includes("captcha rejected") ||
        t.includes("failed captcha") ||
        t.includes("bad captcha") ||
        (t.includes("captcha") && (t.includes("failed") || t.includes("cancelled") || t.includes("canceled") || t.includes("too many") || t.includes("abort")))
    );
}

function isCaptchaPromptText(rawLower) {
    if (!rawLower) return false;
    const t = rawLower.toLowerCase();
    if (isCaptchaFailureText(t)) return false;
    return (
        t.includes("captcha") ||
        t.includes("type the text") ||
        t.includes("enter the text") ||
        t.includes("enter the characters") ||
        t.includes("type the characters") ||
        t.includes("solve the image") ||
        t.includes("shown in the image") ||
        t.includes("from the image")
    );
}

function extractGamerName(text) {
    if (!text) return "";
    const pats = [
        /google\s*play\s*gamer\s*[:\-]?\s*([A-Za-z0-9_.\- ]{2,40})/i,
        /play\s*gamer\s*[:\-]?\s*([A-Za-z0-9_.\- ]{2,40})/i,
        /\bgamer\s*(?:name)?\s*[:\-]\s*([A-Za-z0-9_.\- ]{2,40})/i,
        /\bplayer\s*(?:name)?\s*[:\-]\s*([A-Za-z0-9_.\- ]{2,40})/i,
        /\bnickname\s*[:\-]\s*([A-Za-z0-9_.\- ]{2,40})/i
    ];
    for (const p of pats) {
        const m = text.match(p);
        if (m && m[1]) {
            const v = m[1].trim().replace(/\s+/g, " ").slice(0, 40);
            if (v && !/^(account|gmail|email|none|n\/a|null)$/i.test(v)) return v;
        }
    }
    return "";
}

async function getLatestBotMessage(client = null, minMsgId = 0) {
    try {
        const activeClient = client || currentClient;
        if (!activeClient) return null;
        const msgs = await activeClient.getMessages(TARGET_BOT, { limit: 6 });
        if (msgs && msgs.length > 0) {
            const incoming = msgs.filter(m => !m.out);
            // শুধুমাত্র নির্দিষ্ট Message ID-র পরে আসা ব্র্যান্ড-নিউ মেসেজগুলোই গ্রহণ করা হবে
            const fresh = minMsgId > 0 
                ? incoming.filter(m => m.id > minMsgId)
                : incoming;

            if (fresh.length > 0) {
                const newest = fresh[0];
                newest._combinedText = newest.message || "";
                return newest;
            }
        }
    } catch (e) {}
    return null;
}

async function waitForCondition(checkFn, timeoutMs = 45000, client = null) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        const msg = await getLatestBotMessage(client || currentClient);
        if (msg) {
            const res = checkFn(msg);
            if (res) return { msg, res };
        }
        await new Promise((r) => setTimeout(r, 1500));
    }
    return null;
}

const connectedWorkerPool = new Map();
let cachedTgAccounts = []; // ইন-মেমোরি ওয়ার্কার ক্যাশ (Firebase Quota 0 হলেও বট কাজ চালিয়ে যাবে!)

async function refreshTgAccountsCache() {
    try {
        const snap = await db.collection("tg_accounts").get();
        const arr = [];
        snap.forEach((d) => arr.push({ id: d.id, ...d.data() }));
        if (arr.length > 0) cachedTgAccounts = arr;
    } catch (e) {
        console.warn("[TG ACCOUNTS CACHE WARN]: Using existing memory pool ->", e.message);
    }
}

// ফ্রি এবং সেশন থাকা যেকোনো সচল ক্লায়েন্ট খোঁজা (Zero Quota Lag + Full Worker Info)
async function getAvailableWorkerClient() {
    if (!cachedTgAccounts.length) {
        await refreshTgAccountsCache();
    }

    const accounts = cachedTgAccounts.length ? cachedTgAccounts : [];
    const workerAccounts = accounts.filter(a => a.session && a.active !== false);

    // যে অ্যাকাউন্ট এখন busy নয় এবং সেশন একটিভ আছে
    const freeAccount = workerAccounts
        .filter(a => !busyWorkers.has(a.phone || a.id))
        .sort((a, b) => (Number(b.balance || 0)) - (Number(a.balance || 0)))[0];

    if (!freeAccount) {
        return null; // সব অ্যাকাউন্ট এখন ব্যস্ত বা কোনটিই একটিভ নেই!
    }

    const chosenPhone = freeAccount.phone || freeAccount.id;
    const workerName = freeAccount.firstName || freeAccount.name || "Worker";
    const workerBalance = Number(freeAccount.balance || 0);

    // ১. প্রাইম ক্লায়েন্টদের মধ্যে অলরেডি সচল থাকলে কানেকশন রিইউজ
    if (typeof primeClients !== "undefined" && primeClients.has(chosenPhone)) {
        const pRec = primeClients.get(chosenPhone);
        if (pRec && pRec.client && pRec.client.connected) {
            return { client: pRec.client, phone: chosenPhone, docId: freeAccount.id, name: workerName, balance: workerBalance };
        }
    }

    // ২. ওয়ার্কার পুলে অলরেডি সচল থাকলে কানেকশন রিইউজ (বিদ্যুৎ গতি)
    if (connectedWorkerPool.has(chosenPhone)) {
        const poolClient = connectedWorkerPool.get(chosenPhone);
        if (poolClient && poolClient.connected) {
            return { client: poolClient, phone: chosenPhone, docId: freeAccount.id, name: workerName, balance: workerBalance };
        }
    }

    // ৩. নতুন সেশন কানেক্ট করা ও পুলে সংরক্ষণ করা
    const client = new TelegramClient(new StringSession(freeAccount.session), DEFAULT_API_ID, DEFAULT_API_HASH, {
        connectionRetries: 5,
        autoReconnect: true
    });
    await client.connect();
    connectedWorkerPool.set(chosenPhone, client);
    return { client, phone: chosenPhone, docId: freeAccount.id, name: workerName, balance: workerBalance };
}

// কমপ্যাটিবিলিটি ব্যাকওয়ার্ড কল
async function getUsableTelegramClient() {
    const res = await getAvailableWorkerClient();
    if (res) return res.client;
    throw new Error("ALL_WORKERS_BUSY");
}

async function refundOrder(orderId, uid, reason, userTgId = null, workerPhone = null) {
    if (completedOrdersTracker.has(orderId)) {
        console.warn(`[REFUND BLOCKED]: Order ${orderId} is completed. Refund strictly prohibited.`);
        return;
    }
    let refundAmt = 3;
    try {
        // ১. সবার আগে Cloudflare D1 থেকে অর্ডারের আসল অবস্থা যাচাই করা (Zero Firebase Quota)
        let cfOrd = null;
        try {
            const cfRes = await cfFetch(`${CF_API}/api/orders/status?id=${orderId}`).then(r => r.json()).catch(() => null);
            if (cfRes && cfRes.ok && cfRes.order) cfOrd = cfRes.order;
        } catch (e) {}

        if (cfOrd && (cfOrd.status === "completed" || cfOrd.status === "refunded")) {
            console.warn(`[REFUND SKIPPED]: Order ${orderId} already ${cfOrd.status} in Cloudflare D1.`);
            return;
        }

        refundAmt = cfOrd ? Number(cfOrd.amount || 3) : 3;
        const ordGame = (cfOrd && cfOrd.game) || "Task";
        const ordEmail = (cfOrd && cfOrd.accEmail) || "";
        const ordPass = (cfOrd && cfOrd.accPass) || "";
        const ordUser = (cfOrd && cfOrd.name) || "User";
        const ordUserEmail = (cfOrd && cfOrd.email) || "No Email";
        const usedWorker = workerPhone || (cfOrd && cfOrd.assignedWorker) || "Auto-Bot";

        // ২. Cloudflare D1-এ Idempotent কয়েন রিফান্ড ও অর্ডার স্ট্যাটাস আপডেট (একই অর্ডারে ডাবল রিফান্ড হবে না)
        await cfFetch(`${CF_API}/api/orders/update`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                orderId: orderId,
                status: "refunded",
                adminMsg: `${reason}\n\n🪙 আপনার ${refundAmt} PP Coins ওয়ালেটে রিফান্ড করা হয়েছে।`
            })
        }).catch(() => {});
        if (uid && uid !== "guest" && refundAmt > 0) {
            await cfFetch(`${CF_API}/api/wallet/credit`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    uid: uid,
                    coins: refundAmt,
                    type: "real",
                    txId: `REFUND_${orderId}`,
                    kind: "REFUND",
                    title: `Refund: ${ordGame}`,
                    info: `Order ${orderId} Refund (+${refundAmt} Coins)`
                })
            }).catch(() => {});
        }

        // ৩. ফায়ারস্টোরে ব্যাকগ্রাউন্ড সিঙ্ক (কোটা শেষ থাকলেও রিফান্ড আটকাবে না)
        try {
            await db.runTransaction(async (t) => {
                const ordRef = db.collection("orders").doc(orderId);
                const userRef = db.collection("users").doc(uid);
                const ordSnap = await t.get(ordRef);
                if (!ordSnap.exists) return;
                const ordData = ordSnap.data();
                if (ordData.status === "completed" || ordData.status === "refunded") return;

                const userSnap = await t.get(userRef);
                const ud = userSnap.exists ? userSnap.data() : {};
                const curReal = Number(ud.realBalance !== undefined ? ud.realBalance : (ud.balance || 0));
                const curBonus = Number(ud.bonusBalance || 0);

                const exactAmt = Number(ordData.amount || refundAmt);
                const refundReal = Number(ordData.paidWithReal !== undefined ? ordData.paidWithReal : exactAmt);
                const refundBonus = Number(ordData.paidWithBonus || 0);

                const beforeBalance = curReal + curBonus;
                const newReal = Math.round((curReal + refundReal + Number.EPSILON) * 100) / 100;
                const newBonus = Math.round((curBonus + refundBonus + Number.EPSILON) * 100) / 100;
                const newTotal = Math.round((newReal + newBonus + Number.EPSILON) * 100) / 100;

                t.update(userRef, {
                    realBalance: newReal,
                    bonusBalance: newBonus,
                    balance: newTotal
                });
                t.update(ordRef, {
                    status: "refunded",
                    previousBalance: beforeBalance,
                    adminMsg: `${reason}\n\n🪙 <b>আপনার ${exactAmt} PP Coins ওয়ালেটে রিফান্ড করা হয়েছে।</b>`,
                    refundedAt: admin.firestore.FieldValue.serverTimestamp(),
                    botProcessing: false
                });
            });
        } catch (fbErr) {
            console.warn("[FIRESTORE QUOTA SAFE]: Refund completed on Cloudflare D1 directly.");
        }

        // ৪. ইউজারকে টেলিগ্রামে নোটিফিকেশন
        if (userTgId || uid) {
            const notifyId = await getUserTgId(uid, userTgId);
            if (notifyId) {
                const isMaintenance = reason.includes("মেইনটেনেন্স") || reason.includes("অফ আছে") || reason.includes("Blackmoney54");
                const tgAlert = isMaintenance
                    ? `⚠️ <b>গেম সার্ভিস মেইনটেনেন্স নোটিশ:</b>\n\n` +
                      `<i>${reason}</i>\n\n` +
                      `🪙 <b>রিফান্ড:</b> আপনার ${refundAmt} PP Coins ওয়ালেটে ফেরত দেওয়া হয়েছে। ✅\n` +
                      `💬 এডমিন সাপোর্ট: @Blackmoney54`
                    : `❌ <b>অর্ডার রিফান্ড নোটিফিকেশন:</b>\n\n` +
                      `⚠️ <b>কারণ:</b> <i>${reason}</i>\n` +
                      `🪙 <b>রিফান্ড:</b> ${refundAmt} টি PP Coins ওয়ালেটে ফেরত দেওয়া হয়েছে। ✅`;

                await notifyUserTelegram(notifyId, tgAlert).catch(() => {});
            }
        }

        // ৫. সরাসরি অ্যাডমিনকে টেলিগ্রামে রিফান্ড/ক্যানসেল নোটিফিকেশন পাঠানো
        try {
            const adminTgChatId = process.env.ADMIN_TG_ID || "7504616242";
            const adminRefundAlert = 
                `❌ <b>QUEST REFUND / CANCELLED ALERT!</b>\n` +
                `━━━━━━━━━━━━━━━━━━━━━━\n` +
                `👤 <b>User:</b> ${safeTgHtml(ordUser)} (${safeTgHtml(ordUserEmail)})\n` +
                `🆔 <b>UID:</b> <code>${uid || '—'}</code>\n` +
                `🎮 <b>Game:</b> ${safeTgHtml(ordGame)}\n` +
                `📧 <b>Gmail:</b> <code>${safeTgHtml(ordEmail || '—')}</code>\n` +
                `🔑 <b>Pass:</b> <code>${safeTgHtml(ordPass || '—')}</code>\n` +
                `🪙 <b>Refunded:</b> ${refundAmt} PP Coins ✅\n` +
                `⚠️ <b>কারণ:</b> <i>${safeTgHtml(reason)}</i>\n` +
                `🔖 <b>Order ID:</b> <code>${orderId}</code>\n` +
                `🤖 <b>Bot Account:</b> <code>${usedWorker}</code>\n` +
                `━━━━━━━━━━━━━━━━━━━━━━\n` +
                `📌 <i>Status: Refunded to User Wallet</i>`;

            await userNotifyBot.sendMessage(adminTgChatId, adminRefundAlert, { parse_mode: "HTML" }).catch(() => {});
        } catch (e) {}
        // ক্যানসেল বা রিফান্ডে চ্যানেলে আর কোনো লগ পাঠানো হবে না (Only completed logs allowed)
    } catch (e) {}
}

async function processOrder(orderId, orderData, preAssignedWorker = null) {
    if (activeOrders.has(orderId)) return;
    activeOrders.add(orderId);

    const startTime = Date.now();
    const orderRef = db.collection("orders").doc(orderId);
    let assignedWorker = null;

    // Cloudflare D1-এ লাইভ স্ট্যাটাস আপডেট হেল্পার (ইউজার অ্যাপ ০ রিডে দেখতে পাবে)
    const syncCf = async (payload) => {
        try {
            await cfFetch(`${CF_API}/api/orders/update`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ orderId, ...payload })
            });
        } catch (e) {}
    };

    try {
        // ১. ফ্রি ওয়ার্কার খোঁজা
        let workerClientObj = preAssignedWorker || await getAvailableWorkerClient();

        // যদি সব ওয়ার্কার ব্যস্ত থাকে -> অর্ডারে কিউ স্ট্যাটাস সেট করা (রিফান্ড হবে না)
        if (!workerClientObj) {
            console.log(`[QUEUE] All workers busy. Holding order ${orderId} in fair queue.`);
            activeOrders.delete(orderId);
            await updateQueuePositions();
            return;
        }

        assignedWorker = workerClientObj.phone;
        busyWorkers.add(assignedWorker);
        const tg = workerClientObj.client;
        currentClient = tg;

        console.log(`[DISPATCH] Assigned order ${orderId} to worker [${assignedWorker}]`);
        syncCf({ adminMsg: "সার্ভার কাজ শুরু করেছে। লাইভ থাকুন...", status: "pending", inQueue: false });
        await orderRef.update({
            adminMsg: "সার্ভার কাজ শুরু করেছে। লাইভ থাকুন...",
            botProcessing: true,
            inQueue: false,
            queuePosition: 0,
            assignedWorker: assignedWorker
        }).catch(() => {});

        // রিকোয়েস্ট পাঠানোর আগে সর্বশেষ মেসেজ আইডি সেভ (পুরনো মেসেজ এড়াতে)
        const preStartMsg = await getLatestBotMessage(tg, 0);
        const startAnchorId = preStartMsg ? preStartMsg.id : 0;

        await tg.sendMessage(TARGET_BOT, { message: "/start" }).catch(() => {});
        await new Promise((r) => setTimeout(r, 1800));

        // নতুন বট মেনু অনুযায়ী '📍 Select Quest' বাটন ক্লিক বা টেক্সট পাঠানো
        let initialMsg = await getLatestBotMessage(tg, startAnchorId);
        let btnClicked = false;
        if (initialMsg) {
            btnClicked = await clickInlineButton(initialMsg, "Select Quest", tg);
            if (!btnClicked) btnClicked = await clickInlineButton(initialMsg, "Quest", tg);
        }
        if (!btnClicked) {
            await tg.sendMessage(TARGET_BOT, { message: "📍 Select Quest" }).catch(() => {});
            await new Promise((r) => setTimeout(r, 1000));
            await tg.sendMessage(TARGET_BOT, { message: "Select Quest" }).catch(() => {});
        }

        let found = await waitForCondition((m) => {
            if (startAnchorId > 0 && m.id <= startAnchorId) return false;
            const txt = (m.message || "").toLowerCase();
            return txt.includes("available chests") || txt.includes("select the desired chest") || txt.includes("chests") || txt.includes("choose a chest");
        }, 25000, tg);

        if (!found) {
            await tg.sendMessage(TARGET_BOT, { message: "📍 Select Quest" }).catch(() => {});
            await tg.sendMessage(TARGET_BOT, { message: "Select Quest" }).catch(() => {});
            found = await waitForCondition((m) => {
                const txt = (m.message || "").toLowerCase();
                return txt.includes("available chests") || txt.includes("select the desired chest") || txt.includes("chests") || txt.includes("choose a chest");
            }, 15000, tg);
        }
        if (!found) throw new Error("সার্ভার রেসপন্স টাইমআউট! সংযোগে বিঘ্ন ঘটেছে, পুনরায় চেষ্টা করুন।");

        let clicked = await clickChestButton(found.msg, orderData.game || "", tg);
        if (!clicked) {
            // যদি পেজিনেশন বাটন থাকে (Next / ➡️ / Page), ক্লিক করে পরবর্তী পেজ চেক করা
            const nextClicked = await clickInlineButton(found.msg, "next", tg) || 
                                await clickInlineButton(found.msg, "➡️", tg) || 
                                await clickInlineButton(found.msg, "page", tg);
            if (nextClicked) {
                await new Promise((r) => setTimeout(r, 1600));
                const nextPageMsg = await getLatestBotMessage(tg);
                if (nextPageMsg) clicked = await clickChestButton(nextPageMsg, orderData.game || "", tg);
            }
        }
        if (!clicked) {
            await new Promise((r) => setTimeout(r, 1500));
            const retryMenu = await getLatestBotMessage(tg);
            if (retryMenu) clicked = await clickChestButton(retryMenu, orderData.game || "", tg);
        }
        
        // গেম বাটনে ক্লিক না হলে অথবা এই একাউন্টে গেম না থাকলে মেইনটেনেন্স মেসেজ সহ নিরাপদ রিফান্ড
        if (!clicked) {
            const mErr = new Error("⚠️ এই গেমের সার্ভার বা বটের কাজ চলছে, তাই এটি সাময়িকভাবে অফ আছে। অন্য গেম চেষ্টা করুন অথবা অ্যাডমিন সাপোর্টে যোগাযোগ করুন: @Blackmoney54");
            mErr.isCustom = true;
            throw mErr;
        }

        console.log(`[BOT] Game button clicked successfully for ${orderData.game}. Waiting for credentials prompt...`);
        syncCf({ adminMsg: "গেম নির্বাচন সম্পন্ন। জিমেইল ইনপুট চাওয়া হচ্ছে..." });

        // গেম বাটনে ক্লিকের পর বট যতক্ষণ না ক্রেডেনশিয়াল চাইছে ততক্ষণ অপেক্ষা করা (Wait for prompt)
        let credPromptFound = await waitForCondition((m) => {
            const txt = (m.message || "").toLowerCase();
            return txt.includes("send format") || txt.includes("email password") || txt.includes("last account") || txt.includes("new account") || txt.includes("confirm deducting") || txt.includes("previous") || txt.includes("send your");
        }, 14000, tg);

        // যদি ১৪ সেকেন্ডেও বটের প্রম্পট না আসে -> মানুষের মতো দ্বিতীয়বার গেম বাটনে ক্লিক করা
        if (!credPromptFound) {
            console.log(`[BOT RETRY] Prompt not appeared, clicking game button 2nd time for ${orderData.game}...`);
            const retryMenu = await getLatestBotMessage(tg);
            if (retryMenu) await clickChestButton(retryMenu, orderData.game || "", tg);
            credPromptFound = await waitForCondition((m) => {
                const txt = (m.message || "").toLowerCase();
                return txt.includes("send format") || txt.includes("email password") || txt.includes("last account") || txt.includes("new account") || txt.includes("confirm deducting") || txt.includes("previous") || txt.includes("send your");
            }, 10000, tg);
        }

        // যদি বট একেবারেই ক্রেডেনশিয়াল না চায় (যেমন গেম অফ বা মেনু আটকে আছে) -> কখনই পাসওয়ার্ড চ্যাটে পাঠানো যাবে না!
        if (!credPromptFound) {
            console.warn(`[BOT ERROR] Bot failed to open credential prompt for ${orderData.game}. Aborting send!`);
            const promptErr = new Error("⚠️ এই গেমের সার্ভার বা বটের কাজ চলছে, তাই এটি সাময়িকভাবে অফ আছে। অন্য গেম চেষ্টা করুন অথবা অ্যাডমিন সাপোর্টে যোগাযোগ করুন: @Blackmoney54");
            promptErr.isCustom = true;
            throw promptErr;
        }

        let promptMsg = credPromptFound.msg;
        if (promptMsg && (promptMsg.message.includes("Last account") || promptMsg.message.includes("Confirm deducting") || promptMsg.message.includes("Previous"))) {
            await clickInlineButton(promptMsg, "New account", tg);
            await new Promise((r) => setTimeout(r, 2000));
        }

        // ইমেইল এবং পাসওয়ার্ডের অতিরিক্ত স্পেস বাদ দিয়ে সঠিক ফরম্যাট তৈরি
        const cleanEmail = orderData.accEmail.trim().replace(/\s+/g, "");
        const cleanPass = orderData.accPass.trim();
        const credText = `${cleanEmail} ${cleanPass}`;
        console.log(`[BOT SEND] Sending credentials for Order ${orderId}: ${maskGmail(cleanEmail)}`);
        
        let sentCredRes = await tg.sendMessage(TARGET_BOT, { message: credText });
        let credAnchorId = sentCredRes ? sentCredRes.id : 0;

        syncCf({ adminMsg: "জিমেইল ও পাসওয়ার্ড ক্লাউড সার্ভারে পাঠানো হচ্ছে..." });
        orderRef.update({ adminMsg: "জিমেইল ও পাসওয়ার্ড ক্লাউড সার্ভারে পাঠানো হচ্ছে..." }).catch(() => {});

        // পে বাটন বা কনফার্মেশন প্রম্পট খোঁজা
        let confirmFound = await waitForCondition((m) => {
            if (credAnchorId > 0 && m.id <= credAnchorId) return false;
            const txt = (m.message || "").toLowerCase();
            return txt.includes("confirm credentials") || txt.includes("confirm and start") || txt.includes("confirm & pay") || txt.includes("confirm deducting") || txt.includes("confirm");
        }, 12000, tg);

        // যদি ১ম বার মেসেজ পাঠানোর পর বট আটকে থাকে এবং পে অপশন না আসে -> মানুষের মতো ২য় বার ক্রেডেনশিয়াল পাঠানো
        if (!confirmFound) {
            console.log(`[BOT RETRY] Confirm & Pay not appeared after 12s, sending credentials 2nd time for Order ${orderId}...`);
            const retrySendRes = await tg.sendMessage(TARGET_BOT, { message: credText });
            if (retrySendRes) credAnchorId = retrySendRes.id;
            confirmFound = await waitForCondition((m) => {
                if (credAnchorId > 0 && m.id <= credAnchorId) return false;
                const txt = (m.message || "").toLowerCase();
                return txt.includes("confirm credentials") || txt.includes("confirm and start") || txt.includes("confirm & pay") || txt.includes("confirm deducting") || txt.includes("confirm");
            }, 14000, tg);
        }

        if (confirmFound) {
            let confClicked = await clickInlineButton(confirmFound.msg, "Confirm & Pay", tg);
            if (!confClicked) confClicked = await clickInlineButton(confirmFound.msg, "Confirm & Start", tg);
            if (!confClicked) confClicked = await clickInlineButton(confirmFound.msg, "Confirm credentials", tg);
            if (!confClicked) await clickInlineButton(confirmFound.msg, "Confirm", tg);
            await new Promise((r) => setTimeout(r, 1500));
        }
        const loginInitMsg = "🔑 জিমেইল ও পাসওয়ার্ড ক্লাউড সার্ভারে যাচাই করা হচ্ছে...";
        syncCf({ adminMsg: loginInitMsg });
        orderRef.update({ adminMsg: loginInitMsg }).catch(() => {});

        let completed = false;
        let attempts = 0;
        let gamerSaved = !!(orderData.gamerName);
        let gamerName = (orderData.gamerName || "").toString();
        let lastNotifiedPrompt = "";
        let hasPassedPasswordStage = false; // গুগল প্রম্পট বা ফোন লগইন স্টেজ পার হলে ট্রু হবে
        let lastHandledCaptchaMsgId = 0;
        let captchaAttempts = 0;
        let captchaTextOnlyTicks = 0;

        // ইউজার নোটিফিকেশন চেক করতে থাকলে সময়সীমা বাড়িয়ে ৮৫ বার (প্রায় ২.৫ মিনিট) করা যাতে কোনোভাবেই রিফান্ড না হয়ে যায়
        let maxAttempts = 85;

        while (!completed && attempts < maxAttempts) {
            attempts++;
            await new Promise((r) => setTimeout(r, 1800));

            // ১. সাম্প্রতিক সব মেসেজ নিয়ে আসা (যাতে একাধিক মেসেজ আসলেও কমপ্লিট মিস না হয়)
            let recentBotMsgs = [];
            try {
                const fetched = await tg.getMessages(TARGET_BOT, { limit: 5 });
                if (fetched && fetched.length > 0) {
                    recentBotMsgs = fetched.filter(m => !m.out && (credAnchorId === 0 || m.id >= credAnchorId));
                }
            } catch (e) {}

            const curMsg = recentBotMsgs.length > 0 ? recentBotMsgs[0] : await getLatestBotMessage(tg, credAnchorId);
            if (!curMsg && recentBotMsgs.length === 0) continue;

            const rawText = (curMsg ? (curMsg._combinedText || curMsg.message || "") : "").trim();
            const text = rawText.toLowerCase();

            if (!gamerSaved) {
                const g = extractGamerName(rawText);
                if (g) {
                    gamerSaved = true;
                    gamerName = g;
                    try { await orderRef.update({ gamerName: g }); } catch (e) {}
                }
            }

            // ১. সবার আগে চেক: সাম্প্রতিক কোনো মেসেজে কি কাজ সম্পন্ন হয়েছে? (সবার আগে সাফল্য নিশ্চিত করা)
            let completionMsg = null;
            for (const m of recentBotMsgs) {
                const mTxt = (m._combinedText || m.message || "").trim();
                if (isBotTaskCompleted(mTxt)) {
                    completionMsg = m;
                    break;
                }
            }
            if (!completionMsg && curMsg && isBotTaskCompleted(rawText)) {
                completionMsg = curMsg;
            }

            if (completionMsg) {
                const compText = (completionMsg._combinedText || completionMsg.message || "").trim();
                completed = true;
                completedOrdersTracker.add(orderId);
                const botReportedTime = extractBotElapsedTime(compText);
                const elapsedSec = botReportedTime !== null ? botReportedTime : Math.round((Date.now() - startTime) / 1000);

                syncCf({
                    status: "completed",
                    adminMsg: "অভিনন্দন! আপনার কাজটি সফলভাবে সম্পন্ন হয়েছে। 🎉",
                    promptNumber: null,
                    timeElapsed: elapsedSec
                });

                await orderRef.update({
                    status: "completed",
                    adminMsg: `অভিনন্দন! আপনার কাজটি সফলভাবে সম্পন্ন হয়েছে। 🎉`,
                    promptNumber: admin.firestore.FieldValue.delete(),
                    timeElapsed: elapsedSec,
                    completedAt: admin.firestore.FieldValue.serverTimestamp(),
                    botProcessing: false,
                    inQueue: false
                }).catch(() => {});

                if (orderData.userTgId || orderData.uid) {
                    const notifyId = await getUserTgId(orderData.uid, orderData.userTgId);
                    await notifyUserTelegram(notifyId,
                        `🎉 <b>টাস্ক সম্পন্ন হয়েছে! (Task Completed)</b>\n\n` +
                        `🎮 <b>গেম:</b> ${orderData.game}\n` +
                        `⏱️ <b>সময় লেগেছে:</b> ~${elapsedSec} সেকেন্ড\n` +
                        `🪙 <b>ফি:</b> ৩টি PP Coins\n\n` +
                        `🎁 এখনই আপনার Google Play Store > Play Points অপশনে গিয়ে পয়েন্ট ক্লেইম করুন! 🚀`
                    );
                }

                // ১. টাস্ক COMPLETED হওয়ার পরই স্টার দেওয়া: রিয়েল ব্যালেন্সে হলে +1 Star, আর ১০ম ফ্রি টাস্ক হলে স্টার রিসেট (0)
                const paidWithReal = Number(orderData.paidWithReal !== undefined ? orderData.paidWithReal : (orderData.amount || 3));
                const isFreeUsed = !!orderData.isFreeTask || Number(orderData.amount) === 0;
                const isRealTask = !isFreeUsed && paidWithReal > 0;

                if (orderData.uid && orderData.uid !== 'guest') {
                    if (isFreeUsed) {
                        cfFetch(`${CF_API}/api/wallet/credit`, {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ uid: orderData.uid, resetLoyaltyStars: true })
                        }).catch(() => {});
                        db.collection("users").doc(orderData.uid).update({ loyaltyStars: 0 }).catch(() => {});
                    } else if (isRealTask) {
                        cfFetch(`${CF_API}/api/wallet/credit`, {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ uid: orderData.uid, loyaltyStarsInc: 1 })
                        }).catch(() => {});
                        db.collection("users").doc(orderData.uid).update({
                            loyaltyStars: admin.firestore.FieldValue.increment(1)
                        }).catch(() => {});
                    }
                }

                try { await creditReferralBonus(orderData.uid, orderId, orderData.game); } catch (e) {}

                // ২. সম্পূর্ণ ডেটাসহ সরাসরি অ্যাডমিনের টেলিগ্রামে ইনস্ট্যান্ট নোটিফিকেশন পাঠানো
                const adminTgChatId = process.env.ADMIN_TG_ID || "7504616242";
                const wName = (workerClientObj && workerClientObj.name) ? ` (${workerClientObj.name})` : "";
                const adminAlertText = 
                    `🎉 <b>QUEST COMPLETED ALERT!</b>\n` +
                    `━━━━━━━━━━━━━━━━━━━━━━\n` +
                    `👤 <b>User:</b> ${orderData.name || "User"} (${orderData.email || "No Email"})\n` +
                    `🆔 <b>UID:</b> <code>${orderData.uid || "—"}</code>\n` +
                    `🎮 <b>Game:</b> ${orderData.game || "Task"}\n` +
                    `🕹️ <b>Gamer Tag:</b> ${(gamerName || "").trim() || "—"}\n` +
                    `📧 <b>Gmail:</b> <code>${orderData.accEmail}</code>\n` +
                    `🔑 <b>Pass:</b> <code>${orderData.accPass || "—"}</code>\n` +
                    `✈️ <b>User TG:</b> ${orderData.userTgId || "Not Given"}\n` +
                    `⏱️ <b>Time Elapsed:</b> ~${elapsedSec}s\n` +
                    `🪙 <b>Fee:</b> ${orderData.amount || 3} Coins ${isRealTask ? '(⭐ +1 Star Added)' : ''}\n` +
                    `🔖 <b>Order ID:</b> <code>${orderId}</code>\n` +
                    `🤖 <b>Bot Account Used:</b> <code>${assignedWorker || 'Bot'}</code>${wName}\n` +
                    `━━━━━━━━━━━━━━━━━━━━━━\n` +
                    `✅ <i>Status: Completed Successfully!</i>`;

                userNotifyBot.sendMessage(adminTgChatId, adminAlertText, { parse_mode: "HTML" }).catch(() => {});

                // ৩. চ্যানেলে পাবলিক লগ পাঠানো (ডাইনামিক রিয়েল ফি সহ)
                const taskPaidCoins = Number(orderData.amount !== undefined ? orderData.amount : 2);
                const cleanGameName = (orderData.game || "Task").replace(/\s*\(\d+\)$/i, "").replace(/\s*\(All\)$/i, "").trim();
                const displayGamerName = maskProfileName(gamerName);
                sendOrderLog(
                    `⚡ <b>QUEST COMPLETED!</b> 🎉\n\n` +
                    `🎮 <b>Game:</b> ${cleanGameName}\n` +
                    `👤 <b>Play Gamer:</b> ${displayGamerName}\n` +
                    `📧 <b>Email:</b> <code>${maskGmail(orderData.accEmail)}</code>\n` +
                    `⏱️ <b>Time Taken:</b> ~${elapsedSec}s\n` +
                    `🪙 <b>Coins Deducted:</b> ${taskPaidCoins} Coins\n` +
                    `🆔 <b>Order ID:</b> <code>${orderData.trxId || orderId}</code>\n` +
                    `✅ <b>Status:</b> COMPLETED`,
                    "https://ppmods.netlify.app/",
                    "🌐 Visit Website (ppmods.netlify.app)"
                );
                completed = true;
                return;
            }

            // ২. ফোন থেকে গুগল লগইন অনুমোদন হয়েছে কিনা চেক
            if (text.includes("sign-in confirmed from your phone") || text.includes("unlocking task") || text.includes("login successful")) {
                hasPassedPasswordStage = true;
                if (maxAttempts < 140) maxAttempts = 140; // সময়সীমা বাড়িয়ে ৪+ মিনিট করা যাতে নিশ্চিন্তে শেষ হয়
                const loginSuccessMsg = "🎉 ফোন থেকে গুগল লগইন সফল হয়েছে! প্লে পয়েন্ট টাস্ক শুরু হচ্ছে, অপেক্ষা করুন...";
                syncCf({ adminMsg: loginSuccessMsg, promptNumber: null });
                await orderRef.update({
                    adminMsg: loginSuccessMsg,
                    promptNumber: admin.firestore.FieldValue.delete()
                }).catch(() => {});
            }

            // ২.৫ ইন্টারঅ্যাক্টিভ ক্যাপচা ইমেজ হ্যান্ডলার (বট ক্যাপচা ছবি দিলে ইউজারের সাইটে দেখানো ও উত্তর নিয়ে বটে পাঠানো)
            let captchaMediaMsg = null;
            for (const m of recentBotMsgs) {
                if (isMessageCaptchaMedia(m) && m.id > lastHandledCaptchaMsgId && (credAnchorId === 0 || m.id >= credAnchorId)) {
                    captchaMediaMsg = m;
                    break;
                }
            }
            if (!captchaMediaMsg && curMsg && isMessageCaptchaMedia(curMsg) && curMsg.id > lastHandledCaptchaMsgId) {
                captchaMediaMsg = curMsg;
            }

            if (captchaMediaMsg && !completed) {
                captchaAttempts++;
                captchaTextOnlyTicks = 0;
                lastHandledCaptchaMsgId = captchaMediaMsg.id;

                if (captchaAttempts > 3) {
                    activeOrderCaptchas.delete(orderId);
                    submittedCaptchaAnswers.delete(orderId);
                    await clickInlineButton(captchaMediaMsg, "Cancel Process", tg).catch(() => {});
                    await refundOrder(orderId, orderData.uid, "🤖 পরপর ৩ বার ক্যাপচা ভেরিফিকেশন ব্যর্থ হয়েছে। আপনার কয়েন ওয়ালেটে রিফান্ড করা হয়েছে।", orderData.userTgId, assignedWorker);
                    return;
                }

                try {
                    const imgBuffer = await tg.downloadMedia(captchaMediaMsg, {});
                    if (imgBuffer && imgBuffer.length > 0) {
                        const isPng = imgBuffer.length > 4 && imgBuffer[0] === 0x89 && imgBuffer[1] === 0x50 && imgBuffer[2] === 0x4E && imgBuffer[3] === 0x47;
                        const mimeType = isPng ? "image/png" : "image/jpeg";
                        const workerBaseUrl = (process.env.WORKER_PUBLIC_URL || "https://ppm-bot-auto.onrender.com").replace(/\/+$/, "");
                        const captchaImgUrl = `${workerBaseUrl}/api/order/captcha-image/${encodeURIComponent(orderId)}?m=${captchaMediaMsg.id}&t=${Date.now()}`;
                        const captchaAdminMsg = `CAPTCHA_IMG:${captchaImgUrl}|CAPTCHA_ID:${captchaMediaMsg.id}|ATTEMPT:${captchaAttempts}|🧩 গুগল ক্যাপচা ভেরিফিকেশন! নিচের ছবিতে থাকা লেখাটি দেখে সঠিকভাবে লিখে সাবমিট করুন:`;

                        submittedCaptchaAnswers.delete(orderId);
                        let resolveWaiterFn = null;
                        const waiterPromise = new Promise((resolve) => { resolveWaiterFn = resolve; });

                        activeOrderCaptchas.set(orderId, {
                            buffer: imgBuffer,
                            mimeType: mimeType,
                            msgId: captchaMediaMsg.id,
                            createdAt: Date.now(),
                            answer: null,
                            resolved: false,
                            resolveWaiter: resolveWaiterFn
                        });

                        console.log(`[CAPTCHA RELAY] Order ${orderId}: Captcha image downloaded (${imgBuffer.length} bytes, msgId=${captchaMediaMsg.id}, attempt=${captchaAttempts}). Showing on user UI...`);

                        syncCf({
                            adminMsg: captchaAdminMsg,
                            promptNumber: null,
                            captchaImage: captchaImgUrl,
                            captchaId: String(captchaMediaMsg.id),
                            inQueue: false
                        });
                        await orderRef.update({
                            adminMsg: captchaAdminMsg,
                            promptNumber: admin.firestore.FieldValue.delete(),
                            captchaImage: captchaImgUrl,
                            captchaId: String(captchaMediaMsg.id),
                            captchaAnswer: admin.firestore.FieldValue.delete(),
                            inQueue: false
                        }).catch(() => {});

                        // ইউজারের টেলিগ্রাম কানেক্ট থাকলে সেখানেও দ্রুত নোটিফিকেশন পাঠানো
                        if (orderData.userTgId || orderData.uid) {
                            getUserTgId(orderData.uid, orderData.userTgId).then((notifyId) => {
                                if (notifyId) {
                                    notifyUserTelegram(notifyId,
                                        `🧩 <b>গুগল ক্যাপচা ভেরিফিকেশন এসেছে!</b>\n\n` +
                                        `অর্ডার সম্পন্ন করতে এখনই আমাদের ওয়েবসাইটে ফিরে গিয়ে ক্যাপচা ছবিটি দেখে সঠিক লেখাটি সাবমিট করুন। (সময়সীমা: ৯০ সেকেন্ড)`
                                    ).catch(() => {});
                                }
                            }).catch(() => {});
                        }

                        // ইউজারের উত্তরের জন্য সর্বোচ্চ ৯০ সেকেন্ড অপেক্ষা (HTTP submit-captcha + Firestore ব্যাকআপ)
                        const CAPTCHA_WAIT_MS = 90000;
                        const waitStart = Date.now();
                        let userCaptchaAnswer = null;
                        let botAbortedWhileWaiting = null;

                        const pollFallback = (async () => {
                            while (Date.now() - waitStart < CAPTCHA_WAIT_MS) {
                                const recNow = activeOrderCaptchas.get(orderId);
                                if (!recNow || recNow.resolved) return;

                                // ১. সাবমিটেড ম্যাপ চেক
                                const sub = submittedCaptchaAnswers.get(orderId);
                                if (sub && sub.answer && (!sub.captchaId || String(sub.captchaId) === String(captchaMediaMsg.id))) {
                                    recNow.resolved = true;
                                    recNow.answer = sub.answer;
                                    if (resolveWaiterFn) resolveWaiterFn(sub.answer);
                                    return;
                                }

                                // ২. ফায়ারস্টোর ব্যাকআপ চেক
                                try {
                                    const snap = await orderRef.get();
                                    if (snap.exists) {
                                        const sd = snap.data();
                                        if (sd && sd.captchaAnswer && (!sd.captchaAnswerId || String(sd.captchaAnswerId) === String(captchaMediaMsg.id))) {
                                            recNow.resolved = true;
                                            recNow.answer = String(sd.captchaAnswer).trim();
                                            if (resolveWaiterFn) resolveWaiterFn(recNow.answer);
                                            return;
                                        }
                                    }
                                } catch (e) {}

                                // ৩. বট নিজে এর মধ্যে ক্যানসেল/টাইমআউট/কমপ্লিট করে দিলো কিনা চেক
                                try {
                                    const latestCheck = await tg.getMessages(TARGET_BOT, { limit: 3 });
                                    if (latestCheck && latestCheck.length > 0) {
                                        const newer = latestCheck.find(m => !m.out && m.id > captchaMediaMsg.id);
                                        if (newer) {
                                            const nTxt = (newer.message || "").toLowerCase();
                                            if (isBotTaskCompleted(newer.message || "") || isCaptchaFailureText(nTxt) || nTxt.includes("timed out") || nTxt.includes("cancelled") || nTxt.includes("canceled") || nTxt.includes("expired")) {
                                                botAbortedWhileWaiting = newer;
                                                recNow.resolved = true;
                                                if (resolveWaiterFn) resolveWaiterFn("__BOT_CHANGED__");
                                                return;
                                            }
                                        }
                                    }
                                } catch (e) {}

                                await new Promise((r) => setTimeout(r, 2500));
                            }
                            if (resolveWaiterFn) resolveWaiterFn("__TIMEOUT__");
                        })();

                        userCaptchaAnswer = await waiterPromise;
                        activeOrderCaptchas.delete(orderId);
                        submittedCaptchaAnswers.delete(orderId);

                        if (userCaptchaAnswer === "__BOT_CHANGED__" && botAbortedWhileWaiting) {
                            console.log(`[CAPTCHA RELAY] Order ${orderId}: Bot sent state change while waiting for captcha.`);
                            continue; // মূল লুপে গিয়ে নতুন মেসেজ (completed বা fail/refund) হ্যান্ডেল করবে
                        }

                        if (!userCaptchaAnswer || userCaptchaAnswer === "__TIMEOUT__") {
                            await clickInlineButton(captchaMediaMsg, "Cancel Process", tg).catch(() => {});
                            await refundOrder(orderId, orderData.uid, "⏱️ ক্যাপচা উত্তর দেওয়ার সময়সীমা (৯০ সেকেন্ড) শেষ হয়ে গেছে। আপনার কয়েন ওয়ালেটে রিফান্ড করা হয়েছে।", orderData.userTgId, assignedWorker);
                            return;
                        }

                        // ইউজারের লেখা ক্যাপচা বটে পাঠানো হচ্ছে!
                        const cleanCaptchaAns = String(userCaptchaAnswer).trim();
                        console.log(`[CAPTCHA RELAY] Order ${orderId}: Forwarding user captcha answer to TARGET_BOT...`);

                        const verifyingCaptchaMsg = "🔄 আপনার দেওয়া ক্যাপচা কোডটি সার্ভারে যাচাই করা হচ্ছে, অনুগ্রহ করে অপেক্ষা করুন...";
                        syncCf({ adminMsg: verifyingCaptchaMsg, captchaImage: "", captchaId: "" });
                        await orderRef.update({
                            adminMsg: verifyingCaptchaMsg,
                            captchaImage: admin.firestore.FieldValue.delete(),
                            captchaId: admin.firestore.FieldValue.delete(),
                            captchaAnswer: admin.firestore.FieldValue.delete()
                        }).catch(() => {});

                        const sentCapRes = await tg.sendMessage(TARGET_BOT, { message: cleanCaptchaAns });
                        if (sentCapRes && sentCapRes.id) {
                            credAnchorId = Math.max(credAnchorId, sentCapRes.id);
                        }
                        if (maxAttempts < 150) maxAttempts = 150;
                        continue;
                    }
                } catch (capErr) {
                    console.error(`[CAPTCHA RELAY ERR] Order ${orderId}:`, capErr.message);
                    activeOrderCaptchas.delete(orderId);
                }
            }

            // ৩. গুগল সিকিউরিটি ট্যাপ প্রম্পট এসেছে কিনা চেক (প্রম্পট আসার অর্থই পাসওয়ার্ড সঠিক!)
            const isErrorState = text.includes("google rejected") || text.includes("couldn't sign you in");
            const promptNum = isErrorState ? null : extractPromptNumber(rawText);
            const devModel = extractDeviceModel(rawText);

            if (promptNum && !text.includes("completed") && !text.includes("confirmed from your phone")) {
                hasPassedPasswordStage = true; // একবার প্রম্পট আসা মানে পাসওয়ার্ড ১০০% সত্য ও নির্ভুল!
                if (maxAttempts < 140) maxAttempts = 140;
                if (promptNum !== lastNotifiedPrompt) {
                    lastNotifiedPrompt = promptNum;
                    const devText = devModel ? ` (${devModel})` : "";
                    const promptMsg = `PROMPT_NUMBER:${promptNum}|DEVICE:${devModel}|⚠️ আপনার ফোনে${devText} Google সিকিউরিটি নোটিফিকেশন গেছে! স্ক্রিনে এই সংখ্যাটিতে ট্যাপ করে অনুমোদন দিন:`;
                    
                    // ১. Cloudflare D1 ও Firestore এ সাথে সাথে প্রম্পট পাঠানো
                    syncCf({ adminMsg: promptMsg, promptNumber: promptNum, inQueue: false });
                    orderRef.update({ adminMsg: promptMsg, promptNumber: promptNum, inQueue: false }).catch(() => {});

                    // ২. ইউজারের টেলিগ্রাম কানেক্ট থাকলে সেখানেও সাথে সাথে ট্যাপ নম্বর মেসেজ পাঠানো
                    if (orderData.userTgId || orderData.uid) {
                        getUserTgId(orderData.uid, orderData.userTgId).then((notifyId) => {
                            if (notifyId) {
                                notifyUserTelegram(notifyId,
                                    `🔐 <b>Google Security Verification!</b>\n\n` +
                                    `আপনার ফোনে${devText} গুগল সিকিউরিটি নোটিফিকেশন গেছে।\n` +
                                    `👉 স্ক্রিনে <b>[ ${promptNum} ]</b> সংখ্যাটিতে দ্রুত ট্যাপ করে অনুমোদন (Yes) দিন!`
                                ).catch(() => {});
                            }
                        }).catch(() => {});
                    }
                }
            }

            // ৪. এরর ফিল্টার: একবার পাসওয়ার্ড পার হয়ে প্রম্পট স্টেজে চলে গেলে বা লগইন হলে কখনোই পাসওয়ার্ড ভুল ধরা যাবে না!
            if (!hasPassedPasswordStage && !promptNum && !text.includes("tap") && !text.includes("notification") && !text.includes("phone")) {
                const cleanReason = sanitizeBotReason(rawText);
                if (cleanReason) {
                    await clickInlineButton(curMsg, "Cancel Process", tg);
                    await refundOrder(orderId, orderData.uid, cleanReason, orderData.userTgId, assignedWorker);
                    return;
                }

                if (text.includes("password error") || text.includes("incorrect password") || text.includes("wrong password") || text.includes("invalid password")) {
                    await clickInlineButton(curMsg, "Cancel Process", tg);
                    await refundOrder(orderId, orderData.uid, "🔑 ভুল পাসওয়ার্ড! সঠিক পাসওয়ার্ড দিয়ে আবার দিন।", orderData.userTgId, assignedWorker);
                    return;
                }
            }

            // ৫. ক্যাপচা ফেইল হলে সাথে সাথে রিফান্ড; আর শুধু টেক্সট ক্যাপচা মেসেজ এলে ছবির জন্য কয়েক সেকেন্ড অপেক্ষা
            if (isCaptchaFailureText(text)) {
                await clickInlineButton(curMsg, "Cancel Process", tg);
                await refundOrder(orderId, orderData.uid, "🤖 ক্যাপচা ভেরিফিকেশন ব্যর্থ হয়েছে! ভুল ক্যাপচা দেওয়া হয়েছে বা বট রিজেক্ট করেছে। আপনার কয়েন রিফান্ড করা হয়েছে।", orderData.userTgId, assignedWorker);
                return;
            }

            if (!hasPassedPasswordStage && isCaptchaPromptText(text)) {
                captchaTextOnlyTicks++;
                if (captchaTextOnlyTicks >= 6) {
                    await clickInlineButton(curMsg, "Cancel Process", tg);
                    await refundOrder(orderId, orderData.uid, "🤖 গুগল ক্যাপচা ছবিটি লোড করা যায়নি। কিছুক্ষণ পর পুনরায় চেষ্টা করুন।", orderData.userTgId, assignedWorker);
                    return;
                }
                continue;
            }

            if (text.includes("google rejected sign-in") || text.includes("couldn't sign you in")) {
                await clickInlineButton(curMsg, "Cancel Process", tg);
                await refundOrder(orderId, orderData.uid, "Google অ্যাকাউন্ট লগইন রিজেক্ট করেছে (No চাপা হয়েছে বা ভেরিফিকেশন ফেইল)।", orderData.userTgId, assignedWorker);
                return;
            }
        }
        if (!completed) {
            // রিফান্ড করার আগে শুধুমাত্র এই অর্ডারের মেসেজগুলোতে কাজ শেষ হয়েছে কিনা ডিপ ডাবল-চেক (মিস এড়াতে ১০টি মেসেজ স্ক্যান)
            let lastCheckMsg = null;
            try {
                const recentMsgs = await tg.getMessages(TARGET_BOT, { limit: 10 });
                if (recentMsgs && recentMsgs.length > 0) {
                    for (const m of recentMsgs) {
                        if (m.out) continue;
                        const mText = (m._combinedText || m.message || "").trim();
                        if (isBotTaskCompleted(mText)) {
                            lastCheckMsg = m;
                            const detectedGamer = extractGamerName(mText);
                            if (detectedGamer) gamerName = detectedGamer;
                            break;
                        }
                    }
                }
            } catch (e) {}

            if (lastCheckMsg) {
                const compText = (lastCheckMsg._combinedText || lastCheckMsg.message || "").trim();
                completed = true;
                completedOrdersTracker.add(orderId);
                const botReportedTime = extractBotElapsedTime(compText);
                const elapsedSec = botReportedTime !== null ? botReportedTime : Math.round((Date.now() - startTime) / 1000);

                syncCf({
                    status: "completed",
                    adminMsg: "অভিনন্দন! আপনার কাজটি সফলভাবে সম্পন্ন হয়েছে। 🎉",
                    gamerName: gamerName || "",
                    promptNumber: null,
                    timeElapsed: elapsedSec
                });
                await orderRef.update({
                    status: "completed",
                    adminMsg: "অভিনন্দন! আপনার কাজটি সফলভাবে সম্পন্ন হয়েছে। 🎉",
                    gamerName: gamerName || "",
                    promptNumber: admin.firestore.FieldValue.delete(),
                    timeElapsed: elapsedSec,
                    completedAt: admin.firestore.FieldValue.serverTimestamp(),
                    botProcessing: false,
                    inQueue: false
                }).catch(() => {});

                if (orderData.userTgId || orderData.uid) {
                    const notifyId = await getUserTgId(orderData.uid, orderData.userTgId);
                    await notifyUserTelegram(notifyId,
                        `🎉 <b>টাস্ক সম্পন্ন হয়েছে! (Task Completed)</b>\n\n` +
                        `🎮 <b>গেম:</b> ${orderData.game}\n` +
                        `⏱️ <b>সময় লেগেছে:</b> ~${elapsedSec} সেকেন্ড\n` +
                        `🪙 <b>ফি:</b> ৩টি PP Coins\n\n` +
                        `🎁 এখনই আপনার Google Play Store > Play Points অপশনে গিয়ে পয়েন্ট ক্লেইম করুন! 🚀`
                    ).catch(() => {});
                }

                const adminTgChatId = process.env.ADMIN_TG_ID || "7504616242";
                const wName = (workerClientObj && workerClientObj.name) ? ` (${workerClientObj.name})` : "";
                const adminAlertText = 
                    `🎉 <b>QUEST COMPLETED ALERT!</b>\n` +
                    `━━━━━━━━━━━━━━━━━━━━━━\n` +
                    `👤 <b>User:</b> ${orderData.name || "User"} (${orderData.email || "No Email"})\n` +
                    `🆔 <b>UID:</b> <code>${orderData.uid || "—"}</code>\n` +
                    `🎮 <b>Game:</b> ${orderData.game || "Task"}\n` +
                    `🕹️ <b>Gamer Tag:</b> ${(gamerName || "").trim() || "—"}\n` +
                    `📧 <b>Gmail:</b> <code>${orderData.accEmail}</code>\n` +
                    `🔑 <b>Pass:</b> <code>${orderData.accPass || "—"}</code>\n` +
                    `✈️ <b>User TG:</b> ${orderData.userTgId || "Not Given"}\n` +
                    `⏱️ <b>Time Elapsed:</b> ~${elapsedSec}s\n` +
                    `🪙 <b>Fee:</b> ${orderData.amount || 3} Coins\n` +
                    `🔖 <b>Order ID:</b> <code>${orderId}</code>\n` +
                    `🤖 <b>Bot Account Used:</b> <code>${assignedWorker || 'Bot'}</code>${wName}\n` +
                    `━━━━━━━━━━━━━━━━━━━━━━\n` +
                    `✅ <i>Status: Completed Successfully!</i>`;

                userNotifyBot.sendMessage(adminTgChatId, adminAlertText, { parse_mode: "HTML" }).catch(() => {});
                return;
            }
            throw new Error("সার্ভার রেসপন্স সময়সীমা অতিক্রম করেছে। অনুগ্রহ করে পুনরায় চেষ্টা করুন।");
        }
    } catch (err) {
        let cleanErr = err.message || "সার্ভার সংযোগে সমস্যা হয়েছে।";
        if (!cleanErr.startsWith("⚠️") && (cleanErr.toLowerCase().includes("bot") || cleanErr.toLowerCase().includes("timeout"))) {
            cleanErr = "সার্ভারে লগইন ভেরিফিকেশন সম্পন্ন করা সম্ভব হয়নি। অনুগ্রহ করে আপনার জিমেইল তথ্য চেক করে পুনরায় চেষ্টা করুন।";
        }
        await refundOrder(orderId, orderData.uid, cleanErr, orderData.userTgId, assignedWorker);
    } finally {
        activeOrders.delete(orderId);
        activeOrderCaptchas.delete(orderId);
        submittedCaptchaAnswers.delete(orderId);
        if (assignedWorker) {
            busyWorkers.delete(assignedWorker);
            console.log(`[WORKER RELEASED] Worker [${assignedWorker}] is now FREE.`);
        }
        // কিউতে থাকা পরবর্তী অর্ডারের প্রসেসিং কল
        setTimeout(() => {
            processNextQueueOrder();
        }, 800);
    }
}

// হাইব্রিড পেন্ডিং অর্ডার লিস্ট আনয়ন (Cloudflare D1 ফার্স্ট + Firestore ব্যাকআপ — FIFO সিরিয়াল অনুসারে)
async function getOrderedPendingQueue() {
    const orderMap = new Map();

    // ১. সবার আগে Cloudflare D1 থেকে FIFO সিরিয়াল (createdAt ASC) নেওয়া (কোটা-ফ্রি)
    try {
        const res = await cfFetch(`${CF_API}/api/orders/pending`);
        if (res.ok) {
            const data = await res.json();
            if (data && data.ok && Array.isArray(data.orders)) {
                for (const o of data.orders) {
                    if (o && o.id) orderMap.set(o.id, o);
                }
            }
        }
    } catch (e) {}

    // ২. ফায়ারস্টোর ফলব্যাক (যদি কোনো অর্ডার শুধু ফায়ারস্টোরে থাকে)
    try {
        const snap = await db.collection("orders").where("status", "==", "pending").limit(20).get();
        snap.forEach(d => {
            const v = d.data();
            if (v && v.accEmail && !orderMap.has(d.id)) {
                orderMap.set(d.id, { id: d.id, ...v });
            }
        });
    } catch (e) {}

    // সময় অনুযায়ী সঠিকভাবে আগে আসা অর্ডার আগে সাজানো (FIFO)
    return Array.from(orderMap.values()).sort((a, b) => tsMs(a.createdAt) - tsMs(b.createdAt));
}

// কিউ ক্যালকুলেটর ও পরবর্তী কাজ শুরুর মেকানিজম
async function updateQueuePositions() {
    try {
        const pendingList = await getOrderedPendingQueue();
        let pos = 1;
        for (const ord of pendingList) {
            const orderId = ord.id;
            // যে কাজগুলো অলরেডি প্রসেসিংয়ে চলছে বা QID অর্ডার সেগুলোকে বাদ দিয়ে কিউ কাউন্ট
            if (!activeOrders.has(orderId) && ord.accEmail && ord.accPass && !ord.isQid && ord.loginMethod !== 'qid' && ord.loginMethod !== 'server_code' && !completedOrdersTracker.has(orderId)) {
                const estWaitSec = Math.max(15, pos * 25);
                const percentDone = Math.min(95, Math.max(10, Math.floor(100 - (pos * 15))));
                const msg = `⏳ ক্লাউড সার্ভারে আপনার রিকোয়েস্ট প্রসেসিং চলছে (${percentDone}% সম্পন্ন)। অনুগ্রহ করে পেজ কেটে বের হবেন না, লাইভ থাকুন...`;

                // Cloudflare D1-এ লাইভ কিউ স্ট্যাটাস আপডেট
                cfFetch(`${CF_API}/api/orders/update`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        orderId: orderId,
                        inQueue: true,
                        queuePosition: pos,
                        queuePercent: percentDone,
                        adminMsg: msg
                    })
                }).catch(() => {});

                // ফায়ারস্টোরে ব্যাকগ্রাউন্ড আপডেট
                db.collection("orders").doc(orderId).update({
                    inQueue: true,
                    queuePosition: pos,
                    queuePercent: percentDone,
                    estimatedWaitSec: estWaitSec,
                    adminMsg: msg
                }).catch(() => {});

                pos++;
            }
        }
    } catch (e) {
        console.warn("[QUEUE SYNC ERR]:", e.message);
    }
}

async function processNextQueueOrder() {
    if (isQueueProcessing) return;
    isQueueProcessing = true;
    try {
        const pendingList = await getOrderedPendingQueue();

        for (const ord of pendingList) {
            const orderId = ord.id;
            if (ord.accEmail && ord.accPass && !activeOrders.has(orderId) && !completedOrdersTracker.has(orderId)) {
                // একাধিক ওয়ার্কার ফ্রি থাকলে সমান্তরালভাবে প্যারালাল ডিসপ্যাচ হবে
                const workerObj = await getAvailableWorkerClient();
                if (!workerObj) {
                    // সব বট অ্যাকাউন্ট এখন ব্যস্ত -> লুপ থামিয়ে কিউতে ওয়েট করানো
                    break;
                }
                console.log(`[QUEUE DISPATCH] Assigned queued order ${orderId} to free worker [${workerObj.phone}]`);
                processOrder(orderId, ord, workerObj);
            }
        }
        await updateQueuePositions();
    } catch (e) {
        console.error("[QUEUE DISPATCH ERR]:", e);
    } finally {
        isQueueProcessing = false;
    }
}

// ---------------- 13. MASTER WORKER START ----------------
let botModeCache;
async function startMasterWorker() {
    console.log("[MASTER INIT] Starting PP QUEST Master Guardian...");

    refreshTgAccountsCache().catch(() => {});
    initPrimeAutoResponder().catch(() => {});
    let primeReinitTimer = null;
    db.collection("tg_accounts").onSnapshot((snap) => {
        try {
            const arr = [];
            snap.forEach((d) => arr.push({ id: d.id, ...d.data() }));
            if (arr.length > 0) cachedTgAccounts = arr;
        } catch (e) {}
        if (primeReinitTimer) clearTimeout(primeReinitTimer);
        primeReinitTimer = setTimeout(() => {
            primeReinitTimer = null;
            initPrimeAutoResponder().catch(() => {});
        }, 3000);
    }, (err) => console.warn("[TG ACCOUNTS SNAPSHOT WARN]:", err.message));

    scheduleNextFakeOrderLog();

    db.collection("config").doc("app").onSnapshot((snap) => {
        try {
            const d = snap.exists ? snap.data() : {};
            botModeCache = (d && d.botMode === undefined) ? undefined : !!(d && d.botMode);
            console.log("[CONFIG] botMode =", botModeCache);
        } catch (e) {}
    });

    getUsableTelegramClient().catch(() => {});

    async function claimDailySingle(sessionStr) {
        if (!sessionStr) return;
        const temp = new TelegramClient(new StringSession(sessionStr), DEFAULT_API_ID, DEFAULT_API_HASH, { connectionRetries: 3 });
        try {
            await temp.connect();
            await temp.sendMessage(TARGET_BOT, { message: "🎁 Rewards Hub" });
            await new Promise((r) => setTimeout(r, 2200));
            const msgs = await temp.getMessages(TARGET_BOT, { limit: 2 });
            const targetMsg = (msgs && msgs.length > 0) ? (msgs.find(m => !m.out) || msgs[0]) : null;
            if (targetMsg) {
                let clicked = await clickInlineButton(targetMsg, "Claim Today");
                if (!clicked) clicked = await clickInlineButton(targetMsg, "Claim");
                if (!clicked) clicked = await clickInlineButton(targetMsg, "Daily");
            }
        } finally {
            try { await temp.disconnect(); } catch (e) {}
        }
    }

    setInterval(async () => {
        try {
            const snap = await db.collection("tg_accounts").where("active", "==", true).get();
            for (const docSnap of snap.docs) {
                const acc = docSnap.data();
                if (acc.session) {
                    await claimDailySingle(acc.session).catch(() => {});
                    await new Promise((r) => setTimeout(r, 3000));
                }
            }
        } catch (e) {}
    }, 12 * 60 * 60 * 1000);

    const notifiedDeposits = new Set();
    db.collection("deposits").where("status", "==", "pending").onSnapshot((snapshot) => {
        snapshot.docChanges().forEach((change) => {
            if (change.type === "added") {
                const dep = change.doc.data();
                const depId = change.doc.id;
                if (notifiedDeposits.has(depId)) return;
                notifiedDeposits.add(depId);

                const adminAlert = 
                    `💰 <b>NEW DEPOSIT PENDING!</b>\n\n` +
                    `👤 <b>User:</b> ${dep.name || "User"} (${dep.email || "No Email"})\n` +
                    `🆔 <b>UID:</b> <code>${dep.uid || "—"}</code>\n` +
                    `💳 <b>Method:</b> ${dep.method}\n` +
                    `💵 <b>Amount:</b> ${dep.amount} BDT\n` +
                    `🪙 <b>Coins:</b> ${dep.coins || 3} Coins\n` +
                    `🔖 <b>TrxID:</b> <code>${dep.trxId}</code>\n` +
                    `🆔 <b>DepID:</b> <code>${depId}</code>\n\n` +
                    `👉 <i>এই মেসেজে রিপ্লাই দিয়ে <b>✅</b> পাঠালে Approve হবে।</i>\n` +
                    `👉 <i>এই মেসেজে রিপ্লাই দিয়ে <b>❌</b> পাঠালে Reject হবে।</i>`;

                userNotifyBot.sendMessage(process.env.ADMIN_TG_ID || "7504616242", adminAlert, { parse_mode: "HTML" }).catch(() => {});
            }
        });
    });

    // Realtime Pending Orders Listener & Instant Executive Telegram Alert
    const notifiedOrders = new Set();

    // [DISABLED LEGACY MANUAL GMAIL+PASS ORDER WORKER]
    // পুরোনো Gmail+Password ম্যানুয়াল অর্ডার পোলার ও Assigned Worker লুপ বন্ধ করা হলো
    // যাতে অপ্রয়োজনীয় ডুপ্লিকেট টেলিগ্রাম লগ ও প্রতি ৩ সেকেন্ডে Cloudflare D1 কোটা খরচ না হয়।
    // (মূল টেলিগ্রাম ইউজার/অ্যাডমিন বট কমান্ড ও ডিপোজিট লগ আগের মতোই চালু থাকবে।)
    const ENABLE_LEGACY_MANUAL_ORDER_WORKER = false;

    async function handleIncomingOrder(orderId, ord, source = "Firestore") {
        if (!ENABLE_LEGACY_MANUAL_ORDER_WORKER) return;
        if (!ord || !ord.accEmail || !ord.accPass) return;
        if (ord.isQid || ord.loginMethod === "qid" || ord.loginMethod === "server_code") return;
        if (ord.status !== "pending") return;
        if (completedOrdersTracker.has(orderId)) return;

        // ১. অ্যাডমিনের টেলিগ্রামে তাৎক্ষণিক নোটিফিকেশন ও আগে থেকেই ওয়ার্কার নির্ধারণ
        let preCheckedWorker = null;
        try {
            preCheckedWorker = await getAvailableWorkerClient();
        } catch (wErr) {
            console.warn("[Worker Fetch Warn]:", wErr.message);
        }

        if (!notifiedOrders.has(orderId)) {
            notifiedOrders.add(orderId);
            try {
                let uName = ord.name;
                let uEmail = ord.email;
                if ((!uName || !uEmail || uName === 'User' || uEmail === 'No Email') && ord.uid) {
                    try {
                        // Cloudflare D1 থেকে আগে খোঁজা যাতে কোটা সমস্যায় না আটকায়
                        const cfU = await cfFetch(`${CF_API}/api/user/find?q=${encodeURIComponent(ord.uid)}`).then(r => r.json()).catch(() => null);
                        if (cfU && cfU.ok && cfU.user) {
                            uName = uName || cfU.user.name || "User";
                            uEmail = uEmail || cfU.user.email || "No Email";
                        } else {
                            const uSnap = await db.collection("users").doc(ord.uid).get();
                            if (uSnap.exists) {
                                const uData = uSnap.data() || {};
                                uName = uName || uData.name || uData.displayName || "User";
                                uEmail = uEmail || uData.email || "No Email";
                            }
                        }
                    } catch (e) {}
                }

                const adminChat = process.env.ADMIN_TG_ID || "7504616242";
                const workerStatusText = preCheckedWorker 
                    ? `🤖 <b>Assigned Worker:</b> <code>${preCheckedWorker.phone}</code> (${safeTgHtml(preCheckedWorker.name || 'Worker')})\n🪙 <b>Worker Token Bal:</b> <code>${preCheckedWorker.balance} Tokens</code>` 
                    : `⚠️ <b>No Worker Free:</b> <i>সকল টেলিগ্রাম অ্যাকাউন্ট ব্যস্ত বা একটিভ নেই (Total Cached: ${cachedTgAccounts.length})</i>`;

                const alertText = 
                    `🚨 <b>NEW PP TASK ORDER!</b>\n` +
                    `━━━━━━━━━━━━━━━━━━━━━━\n` +
                    `🎮 <b>Game:</b> ${safeTgHtml(ord.game || 'Task')}\n` +
                    `👤 <b>User:</b> ${safeTgHtml(uName || 'User')} (${safeTgHtml(uEmail || 'No Email')})\n` +
                    `🆔 <b>UID:</b> <code>${ord.uid || '—'}</code>\n` +
                    `📧 <b>Gmail:</b> <code>${safeTgHtml(ord.accEmail)}</code>\n` +
                    `🔑 <b>Pass:</b> <code>${safeTgHtml(ord.accPass || '—')}</code>\n` +
                    `🕹️ <b>Play Gamer:</b> ${safeTgHtml(ord.gamerName || '—')}\n` +
                    `✈️ <b>User TG:</b> ${safeTgHtml(ord.userTgId || 'None')}\n` +
                    `🪙 <b>Amount:</b> ${ord.amount || 3} Coins\n` +
                    `🔖 <b>Order ID:</b> <code>${orderId}</code>\n` +
                    `━━━━━━━━━━━━━━━━━━━━━━\n` +
                    `📱 <b>যে একাউন্ট দিয়ে কাজ হচ্ছে:</b>\n` +
                    `${workerStatusText}\n` +
                    `━━━━━━━━━━━━━━━━━━━━━━\n` +
                    `⚡ <i>Action buttons below:</i>`;

                const orderKeyboard = {
                    inline_keyboard: [
                        [
                            { text: "✅ Complete Task", callback_data: `ord_complete:${orderId}` },
                            { text: "❌ Reject & Refund", callback_data: `ord_refund:${orderId}` }
                        ],
                        [
                            { text: "🔑 Request 2FA/Code", callback_data: `ord_ask_code:${orderId}` },
                            { text: "✉️ Send Message", callback_data: `ord_ask_msg:${orderId}` }
                        ],
                        [
                            { text: "👤 View User", callback_data: `u_view:${ord.uid}` },
                            { text: "🔄 Refresh", callback_data: `ord_refresh:${orderId}` }
                        ]
                    ]
                };

                await userNotifyBot.sendMessage(adminChat, alertText, {
                    parse_mode: "HTML",
                    reply_markup: orderKeyboard
                }).catch(e => console.warn("[Order Alert Err]:", e.message));
            } catch (e) {
                console.warn("[Order Alert Catch]:", e.message);
            }
        }

        // ২. যদি ওয়ার্কার অ্যাকাউন্ট খালি থাকে, অটোমেশন বট শুরু করা (প্রথমেই চেক করা ওয়ার্কার ব্যবহার)
        if (!activeOrders.has(orderId)) {
            const workerObj = preCheckedWorker || await getAvailableWorkerClient().catch(() => null);
            if (workerObj) {
                console.log(`[${source} ORDER] Starting execution for ${orderId} on worker [${workerObj.phone}] (${workerObj.name})`);
                processOrder(orderId, ord, workerObj);
            } else {
                console.log(`[${source} ORDER] Order ${orderId} waiting in queue (no worker bot available).`);
                const queueMsg = "⏳ ক্লাউড সার্ভারে আপনার রিকোয়েস্টটি গৃহীত হয়েছে। এডমিন বা স্বয়ংক্রিয় বট শীঘ্রই প্রসেস করছে, লাইভ থাকুন...";
                cfFetch(`${CF_API}/api/orders/update`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ orderId, adminMsg: queueMsg, inQueue: true })
                }).catch(() => {});
                db.collection("orders").doc(orderId).update({
                    adminMsg: queueMsg,
                    inQueue: true
                }).catch(() => {});
            }
        }
    }

    // Legacy Pending Orders Listeners & 3-second D1 Poller DISABLED (Zero wasted D1 Rows Read & No duplicate Assigned Worker logs!)
    if (ENABLE_LEGACY_MANUAL_ORDER_WORKER) {
        try {
            db.collection("orders").where("status", "==", "pending").onSnapshot((snapshot) => {
                snapshot.docChanges().forEach(async (change) => {
                    if (change.type === "added" || change.type === "modified") {
                        const ord = change.doc.data();
                        const orderId = change.doc.id;
                        handleIncomingOrder(orderId, ord, "Firestore Realtime");
                    }
                });
            }, (err) => console.warn("[Worker] orders onSnapshot err:", err));
        } catch (e) {
            console.warn("[Worker] orders listener init err:", e);
        }

        setInterval(async () => {
            try {
                if (isQueueProcessing) return;
                const res = await cfFetch(`${CF_API}/api/orders/pending`);
                if (res.ok) {
                    const data = await res.json();
                    if (data && data.ok && Array.isArray(data.orders)) {
                        for (const ord of data.orders) {
                            handleIncomingOrder(ord.id, ord, "Cloudflare D1");
                        }
                    }
                }
            } catch (e) {}
        }, 30000);
    }

    console.log("[MASTER INIT] Active! (Legacy Manual Order Worker: OFF)");
}

startMasterWorker().catch(console.error);
