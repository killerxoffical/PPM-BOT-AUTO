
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
const fs = require("fs");
const path = require("path");
const express = require("express");
const cors = require("cors");
const admin = require("firebase-admin");
const TelegramBot = require("node-telegram-bot-api");
const { TelegramClient } = require("telegram");
const { StringSession } = require("telegram/sessions");
const { NewMessage } = require("telegram/events");

const DEFAULT_API_ID = parseInt(process.env.TG_API_ID || "39447470", 10);
const DEFAULT_API_HASH = (process.env.TG_API_HASH || "eb7cac1c8ad9935d4b208dc0da076d8c").trim();
const PRIME_AUTO_REPLY_IMG = "https://pub-4c6b2dbf3a0c4862a8964b1546de6283.r2.dev/1791345238749_file_000000003d348211a5a894b5cf98d67c.png";
const PRIME_AUTO_REPLY_CAPTION = `👋 <b>হ্যালো!</b>\n\nএডমিন অনলাইনে আসলে আপনার মেসেজের রিপ্লাই দেওয়া হবে। আপনার কী প্রয়োজন তা নিচে লিখে রাখুন।\n\n⚡ <b>Auto Quest Complete মাত্র ৩ সেকেন্ডে:</b>\n👉 <a href="https://ppmods.netlify.app/">https://ppmods.netlify.app/</a>\n\n📢 <b>আমাদের সকল চ্যানেল ও গ্রুপ (১-ক্লিক ফোল্ডার):</b>\n👉 <a href="https://t.me/addlist/BmHpnIKMpzQzN2Fl">https://t.me/addlist/BmHpnIKMpzQzN2Fl</a>\n\nধন্যবাদ! ✨`;

const primeClients = new Map();
const autoReplyCooldown = new Map();
const instantReplyLock = new Set();
let cachedTgAccounts = [];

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

// Render Port Instant Listening
app.listen(PORT, "0.0.0.0", () => console.log(`[HTTP] Server active on port ${PORT}`));

// ---------------- 0. HIGH-SPEED IN-MEMORY CACHE FOR FIREBASE ----------------
// Channel auto fake log state
var isAutoFakeLogEnabled = true;
const publicCache = {
    config: {},
    offers: [],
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
                    allOffers: publicCache.allOffers || publicCache.offers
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
        if (total) console.log("[RETENTION] 10d+ purono " + total + " doc deleted");
    } catch (e) {}
}
setInterval(runRetentionOnce, 12 * 60 * 60 * 1000);
setTimeout(runRetentionOnce, 5 * 60 * 1000);

// ---------------- 3. CONFIGURATIONS ----------------
const _rawEnvBotToken = (process.env.USER_NOTIFY_BOT_TOKEN || "").trim();
const USER_NOTIFY_BOT_TOKEN = (_rawEnvBotToken && !_rawEnvBotToken.startsWith("8906230491:") && !_rawEnvBotToken.includes("AAFx9ul92fQuKZ"))
    ? _rawEnvBotToken
    : "9167796298:AAHQt--xMDgB01_2cIuK7VYElvuf8lKk5AE";
const ORDER_LOG_CHANNEL = process.env.ORDER_LOG_CHANNEL || "@ppmododderlog";

// Webhook mode (wakes Render automatically when any user messages @ppquest_bot; prevents 409 Conflict)
const WEBHOOK_BASE = (process.env.RENDER_EXTERNAL_URL || "https://ppm-bot-auto.onrender.com").replace(/\/+$/, "");
const WEBHOOK_PATH = "/tg-bot-webhook";
const userNotifyBot = new TelegramBot(USER_NOTIFY_BOT_TOKEN, { polling: false });
app.post(WEBHOOK_PATH, (req, res) => {
    res.sendStatus(200);
    try {
        if (req.body && typeof req.body === "object") {
            userNotifyBot.processUpdate(req.body);
        }
    } catch (e) {}
});
async function ensureBotWebhook() {
    const targetUrl = `${WEBHOOK_BASE}${WEBHOOK_PATH}`;
    try {
        const info = await userNotifyBot.getWebHookInfo();
        if (!info || info.url !== targetUrl) {
            await userNotifyBot.setWebHook(targetUrl, { drop_pending_updates: false });
            console.log(`[Bot] Webhook restored -> ${targetUrl}`);
        }
    } catch (e) {
        try { await userNotifyBot.setWebHook(targetUrl, { drop_pending_updates: false }); } catch (_) {}
    }
}
ensureBotWebhook();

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

const processedTrxSet = new Set();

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
    if (isAdminUser) {
        return {
            keyboard: [
                [{ text: "🚀 Auto Quest (3s)" }, { text: "🎯 Tasks" }],
                [{ text: "👤 Profile" }, { text: "👥 Referral" }],
                [{ text: "🏆 Leaderboard" }, { text: "🔒 Claim TrxID" }],
                [{ text: isVerified ? "🔗 Connect Web" : "🔐 Verify Account" }, { text: "⚡ Admin Controls" }],
                [{ text: "💬 Support" }]
            ],
            resize_keyboard: true,
            is_persistent: true
        };
    }

    return {
        keyboard: [
            [{ text: "🚀 Auto Quest (3s)" }, { text: "🎯 Tasks" }],
            [{ text: "👤 Profile" }, { text: "👥 Referral" }],
            [{ text: "🏆 Leaderboard" }, { text: isVerified ? "🔗 Connect Web" : "🔐 Verify Account" }],
            [{ text: "💬 Support" }]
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
        `নিচের বাটনগুলো দিয়ে TrxID Claim/Lock, রেফারেল অডিট, রিসেট এবং সিস্টেম কন্ট্রোল করুন:\n\n` +
        `├ 🔒 <b>Claim TrxID:</b> যেকোনো TrxID পার্সোনাল হিসেবে ক্লেইম ও লক (ইউজার আর ব্যবহার করতে পারবে না)\n` +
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
                { text: "🔒 Claim TrxID (Lock)", callback_data: "adm_ask_claim_trx" }
            ],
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
// Helper: User Dashboard Card Formatter (100% Unified Cloudflare D1 Balance — No Old Bonus Split)
function buildUserAdminCard(uid, uData, phoneNo = "") {
    const cleanBal = Math.round(((Number(uData.balance) || 0) + Number.EPSILON) * 100) / 100;
    const isBanned = (uData.banned === true || uData.banned === 1 || uData.banned === "1");
    const joinDate = uData.createdAt && uData.createdAt.toDate
        ? uData.createdAt.toDate().toLocaleString("en-GB", { timeZone: "Asia/Dhaka" })
        : (uData.updatedAt ? new Date(Number(uData.updatedAt)).toLocaleString("en-GB", { timeZone: "Asia/Dhaka" }) : "—");

    const curStars = Number(uData.loyaltyStars || 0);
    const cleanName = (uData.name || "User").replace(/[<>&]/g, "").trim().slice(0, 30);
    const cleanEmail = (uData.email || "No Email").replace(/[<>&]/g, "").trim();
    const cleanPhone = phoneNo || uData.phone || "Not Shared";

    const text =
        `👤 <b>USER PROFILE MANAGEMENT (D1 LIVE)</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
        `📛 <b>Name:</b> ${cleanName}\n` +
        `📧 <b>Email:</b> <code>${cleanEmail}</code>\n` +
        `🆔 <b>UID:</b> <code>${uid}</code>\n` +
        `📱 <b>Phone:</b> <code>${cleanPhone.startsWith("+") ? cleanPhone : (cleanPhone !== "Not Shared" ? "+" + cleanPhone : cleanPhone)}</code>\n\n` +
        `🪙 <b>Wallet Balance:</b> <b>${cleanBal} PP Coins</b>\n` +
        `⭐ <b>Loyalty Stars:</b> <b>${curStars} / 10 Stars</b>\n` +
        `✈️ <b>Telegram:</b> ${uData.tgChatId || "Not Connected"}\n` +
        `📅 <b>Updated:</b> ${joinDate}\n` +
        `📌 <b>Status:</b> ${isBanned ? "🚫 <b>BANNED</b>" : "✅ <b>ACTIVE</b>"}`;

    const keyboard = {
        inline_keyboard: [
            [
                { text: isBanned ? "✅ Unban User" : "🚫 Ban User", callback_data: `u_toggle_ban:${uid}` },
                { text: "🔄 Refresh D1", callback_data: `u_refresh:${uid}` }
            ],
            [
                { text: "➕ Add Coins", callback_data: `u_ask_add_coin:${uid}` },
                { text: "➖ Deduct Coins", callback_data: `u_ask_sub_coin:${uid}` }
            ],
            [
                { text: "📜 Coin Audit History", callback_data: `u_ledger:${uid}` }
            ],
            [
                { text: "⭐ +1 Star", callback_data: `u_mod_star:${uid}:1` },
                { text: "⭐ -1 Star", callback_data: `u_mod_star:${uid}:-1` }
            ]
        ]
    };

    return { text, reply_markup: keyboard };
}

// Pending Admin Balance Prompt (chatId -> { uid, mode: 'add'|'sub', at }) so BOTH direct message AND swipe-reply work!
const pendingAdminCoinPrompt = new Map();

// Web Connect Pending Prompts (userId -> timestamp)
const pendingWebConnect = new Map();
const pendingTaskAfterConnect = new Map();
const pendingTaskAfterVerify = new Map();
const pendingAdminClaimTrx = new Map();

function extractTrxIdFromInput(rawInput) {
    const raw = String(rawInput || "").trim();
    if (!raw) return "";
    // If Admin pasted a full bKash/Nagad/Rocket SMS, smart-extract the TrxID!
    const m = raw.match(/(?:TrxID|TxnID|TxnId|Txn_ID|Transaction\s*ID|Txn|আইডি)[:\s]*([A-Za-z0-9]{6,20})/i);
    if (m) return m[1].trim().toUpperCase();
    // Otherwise clean raw TrxID token
    const token = raw.split(/\s+/)[0].replace(/[^A-Za-z0-9_-]/g, "").toUpperCase();
    return (token.length >= 6 && token.length <= 24) ? token : "";
}

async function executeAdminClaimTrx(chatId, adminFrom, rawTrxInput) {
    const cleanTrx = extractTrxIdFromInput(rawTrxInput);
    if (!cleanTrx) {
        return userNotifyBot.sendMessage(chatId,
            `⚠️ <b>সঠিক TrxID পাওয়া যায়নি!</b>\nঅনুগ্রহ করে সঠিক TrxID (যেমন: <code>DB89X2K1LP</code>) অথবা পুরো পেমেন্ট SMS পেস্ট করে পাঠান।`,
            { parse_mode: "HTML" }
        );
    }

    const adminName = adminFrom
        ? (`${adminFrom.first_name || ""} ${adminFrom.last_name || ""}`.trim() || (adminFrom.username ? "@" + adminFrom.username : "Admin"))
        : "Admin";

    try {
        const res = await cfFetch(`${CF_API}/api/gateway/admin-claim`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                trxId: cleanTrx,
                lockOnly: true,
                adminName: `TG Bot (${adminName})`,
                reason: "Claimed & Locked via Admin Bot"
            })
        });
        const data = await res.json().catch(() => null);

        if (!data) {
            return userNotifyBot.sendMessage(chatId, `❌ Cloudflare সার্ভার থেকে রেসপন্স পাওয়া যায়নি। কিছুক্ষণ পর আবার চেষ্টা করুন।`, { parse_mode: "HTML" });
        }

        if (!data.ok) {
            const buttons = data.alreadyLocked
                ? [[{ text: `🔓 Unlock ${cleanTrx}`, callback_data: `adm_unlock_trx:${cleanTrx}` }], [{ text: "🔒 আরেকটি TrxID Claim করুন", callback_data: "adm_ask_claim_trx" }]]
                : [[{ text: "🔒 আরেকটি TrxID Claim করুন", callback_data: "adm_ask_claim_trx" }]];
            return userNotifyBot.sendMessage(chatId,
                `${safeTgHtml(data.error || "⚠️ এই TrxID টি Claim করা যায়নি!")}`,
                { parse_mode: "HTML", reply_markup: { inline_keyboard: buttons } }
            );
        }

        const amtLine = data.amount > 0 ? `\n💵 <b>Amount:</b> ৳${data.amount} BDT` : "";
        const methodLine = data.method ? `\n💳 <b>Method:</b> ${safeTgHtml(data.method)}` : "";
        const smsNote = data.foundInSms
            ? `\n📡 <b>Gateway SMS:</b> পাওয়া গেছে ও লক করা হয়েছে`
            : `\n🛡️ <b>Pre-Lock Active:</b> SMS আসার আগেই লক করা হয়েছে`;

        return userNotifyBot.sendMessage(chatId,
            `✅ <b>TrxID সফলভাবে CLAIM & LOCK হয়েছে!</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
            `🔖 <b>TrxID:</b> <code>${safeTgHtml(cleanTrx)}</code>` +
            `${methodLine}${amtLine}${smsNote}\n` +
            `👤 <b>Claimed By:</b> ${safeTgHtml(adminName)}\n\n` +
            `🚫 <i>এই TrxID টি স্থায়ীভাবে লক করা হয়েছে — কোনো ইউজার আর এটি দিয়ে ডিপোজিট করতে পারবে না।</i>`,
            {
                parse_mode: "HTML",
                reply_markup: {
                    inline_keyboard: [
                        [{ text: "🔒 আরেকটি TrxID Claim করুন", callback_data: "adm_ask_claim_trx" }],
                        [{ text: `🔓 ভুল হলে Unlock করুন`, callback_data: `adm_unlock_trx:${cleanTrx}` }]
                    ]
                }
            }
        );
    } catch (e) {
        return userNotifyBot.sendMessage(chatId, `❌ TrxID Claim ত্রুটি: <code>${safeTgHtml(e.message || "Network error")}</code>`, { parse_mode: "HTML" });
    }
}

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

    await userNotifyBot.sendMessage(chatId,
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

    if (pendingTaskAfterConnect.has(String(tgUserId))) {
        const ts = pendingTaskAfterConnect.get(String(tgUserId));
        pendingTaskAfterConnect.delete(String(tgUserId));
        if (Date.now() - ts < 10 * 60 * 1000) {
            return sendCpaLeadTasks(chatId, String(tgUserId));
        }
    }
}

userNotifyBot.onText(/^\/connect(?:@\w+)?(?:\s+(.+))?$/i, async (msg, match) => {
    if (!msg.chat || msg.chat.type !== "private") return;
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
        if (!msg.chat || msg.chat.type !== "private") return;
        const text = (msg.text || "").trim();
        const chatId = msg.chat.id;
        const fromId = msg.from ? msg.from.id.toString() : chatId.toString();

        // অ্যাডমিন স্ট্যাটাস সবার উপরে নিশ্চিতভাবে চেক করা
        const isFromAdmin = isBotAdmin(chatId) || (msg.from && isBotAdmin(msg.from.id));

        // Admin Interactive TrxID Claim Flow (Just send TrxID or paste SMS!)
        if (isFromAdmin && pendingAdminClaimTrx.has(fromId) && !text.startsWith("/") && !msg.contact) {
            const askedAt = pendingAdminClaimTrx.get(fromId);
            const menuBtns = ["🚀 Auto Quest (3s)", "🎯 Tasks", "🔗 Connect Web", "🌐 Visit Website", "👤 Profile", "👥 Referral", "🏆 Leaderboard", "⚡ Admin Controls", "🔒 Claim TrxID", "🔐 Verify Account", "💬 Support"];
            if (Date.now() - askedAt < 5 * 60 * 1000 && text && !menuBtns.includes(text)) {
                pendingAdminClaimTrx.delete(fromId);
                return executeAdminClaimTrx(chatId, msg.from, text);
            }
            pendingAdminClaimTrx.delete(fromId);
        }

        // Web Connect Interactive Flow (UID/Email text reply)
        if (pendingWebConnect.has(fromId) && !text.startsWith("/") && !msg.contact) {
            const askedAt = pendingWebConnect.get(fromId);
            if (Date.now() - askedAt < 5 * 60 * 1000 && text && !["🚀 Auto Quest (3s)", "🎯 Tasks", "🔗 Connect Web", "🌐 Visit Website", "👤 Profile", "👥 Referral", "🏆 Leaderboard", "⚡ Admin Controls", "🔒 Claim TrxID", "🔐 Verify Account", "💬 Support"].includes(text)) {
                pendingWebConnect.delete(fromId);
                return linkTelegramToWebAccount(chatId, fromId, text, msg.from);
            }
            pendingWebConnect.delete(fromId);
        }

        // স্থায়ী মেনু বাটন হ্যান্ডলার
        if (text === "🎯 Tasks" || text === "/tasks") {
            return sendCpaLeadTasks(chatId, fromId);
        }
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
        if (text === "🔒 Claim TrxID" && isFromAdmin) {
            pendingAdminClaimTrx.set(fromId, Date.now());
            return userNotifyBot.sendMessage(chatId,
                `🔒 <b>TrxID CLAIM & PERMANENT LOCK</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                `যে <b>TrxID</b> টি ক্লেইম (পার্সোনাল লক) করতে চান সেটি নিচে লিখে পাঠান (অথবা পুরো bKash/Nagad/Rocket SMS পেস্ট করে দিন):\n\n` +
                `💡 <i>সরাসরি কমান্ড:</i> <code>/claim DB89X2K1LP</code>`,
                {
                    parse_mode: "HTML",
                    reply_markup: {
                        inline_keyboard: [[{ text: "✕ Cancel", callback_data: "adm_cancel_claim_trx" }]]
                    }
                }
            );
        }
        if (/^\/(?:claim|claimtrx)(?:@\w+)?(?:\s+(.+))?$/is.test(text) && isFromAdmin) {
            const arg = text.replace(/^\/(?:claim|claimtrx)(?:@\w+)?\s*/i, "").trim();
            if (!arg) {
                pendingAdminClaimTrx.set(fromId, Date.now());
                return userNotifyBot.sendMessage(chatId,
                    `🔒 <b>TrxID CLAIM & LOCK</b>\nযে TrxID টি লক করতে চান সেটি লিখে পাঠান (যেমন: <code>DB89X2K1LP</code>):`,
                    { parse_mode: "HTML" }
                );
            }
            pendingAdminClaimTrx.delete(fromId);
            return executeAdminClaimTrx(chatId, msg.from, arg);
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

        // অ্যাডমিন ডাইরেক্ট পেন্ডিং কয়েন ইনপুট (swipe-reply ছাড়া সরাসরি সংখ্যা লিখলেও কাজ করবে!)
        if (isFromAdmin && pendingAdminCoinPrompt.has(String(chatId)) && !text.startsWith("/") && !replyTo) {
            const pAct = pendingAdminCoinPrompt.get(String(chatId));
            if (Date.now() - pAct.at < 5 * 60 * 1000) {
                const rawVal = parseFloat(text);
                if (!isNaN(rawVal) && rawVal !== 0) {
                    pendingAdminCoinPrompt.delete(String(chatId));
                    const absVal = Math.abs(rawVal);
                    const isSub = (pAct.mode === "sub" || rawVal < 0);
                    const changeAmt = isSub ? -absVal : absVal;
                    const targetUid = pAct.uid;
                    try {
                        const cfRes = await cfFetch(`${CF_API}/api/wallet/credit`, {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({
                                uid: targetUid,
                                coins: changeAmt,
                                type: "real",
                                byAdmin: true,
                                kind: isSub ? "BOT_DEDUCT" : "BOT_ADD",
                                title: isSub ? `Telegram Bot Deduct (-${absVal} Coins)` : `Telegram Bot Add (+${absVal} Coins)`,
                                info: `Telegram Bot Admin (${fromId}) | ${isSub ? "-" : "+"}${absVal} Coins`
                            })
                        });
                        const cfData = await cfRes.json().catch(() => null);
                        if (!cfData || !cfData.ok) {
                            return userNotifyBot.sendMessage(chatId, `❌ কয়েন আপডেট ব্যর্থ: ${(cfData && cfData.error) || "D1 Error"}`, { parse_mode: "HTML" });
                        }
                        const newTotal = cfData.balance;
                        const prevTotal = cfData.previousBalance !== undefined ? cfData.previousBalance : "—";
                        const userFreshRes = await cfFetch(`${CF_API}/api/user/find?q=${encodeURIComponent(targetUid)}`);
                        const userFreshData = await userFreshRes.json().catch(() => null);
                        const uObj = (userFreshData && userFreshData.user) ? userFreshData.user : { uid: targetUid, balance: newTotal };
                        const card = buildUserAdminCard(targetUid, uObj);
                        await userNotifyBot.sendMessage(chatId,
                            `✅ <b>ব্যালেন্স আপডেট সফল (Cloudflare D1)!</b>\n🪙 পরিবর্তন: <b>${isSub ? "-" : "+"}${absVal} Coins</b>\n📊 হিসাব: <b>${prevTotal} ➔ ${newTotal} PP Coins</b>\n📝 অডিট লগে সেভ হয়েছে।`,
                            { parse_mode: "HTML", reply_to_message_id: msg.message_id }
                        );
                        return userNotifyBot.sendMessage(chatId, card.text, { parse_mode: "HTML", reply_markup: card.reply_markup });
                    } catch (e) {
                        return userNotifyBot.sendMessage(chatId, `❌ এরর: ${safeTgHtml(e.message)}`, { parse_mode: "HTML" });
                    }
                }
            } else {
                pendingAdminCoinPrompt.delete(String(chatId));
            }
        }

        // অ্যাডমিন ডাইরেক্ট শর্টকাট কমান্ড: /addcoin <email/uid> <amount>, /subcoin <email/uid> <amount>, /history <email/uid>
        if (isFromAdmin && /^\/(addcoin|subcoin|setcoin|history)\s+/i.test(text)) {
            const parts = text.trim().split(/\s+/);
            const cmd = parts[0].toLowerCase();
            const qTarget = parts[1] || "";
            const amtArg = parseFloat(parts[2]);
            try {
                const fRes = await cfFetch(`${CF_API}/api/user/find?q=${encodeURIComponent(qTarget)}`);
                const fData = await fRes.json().catch(() => null);
                if (!fData || !fData.ok || !fData.user) {
                    return userNotifyBot.sendMessage(chatId, `❌ <code>${safeTgHtml(qTarget)}</code> দিয়ে Cloudflare D1-এ কোনো ইউজার পাওয়া যায়নি।`, { parse_mode: "HTML" });
                }
                const targetUid = fData.user.uid;
                if (cmd === "/history") {
                    const lRes = await cfFetch(`${CF_API}/api/admin/user-ledger?uid=${encodeURIComponent(targetUid)}&limit=15`);
                    const lData = await lRes.json().catch(() => null);
                    if (!lData || !lData.ok) return userNotifyBot.sendMessage(chatId, "❌ অডিট হিস্ট্রি লোড করা যায়নি।");
                    const s = lData.summary || {};
                    let msgL = `📜 <b>COIN AUDIT LEDGER</b>\n👤 ${safeTgHtml(fData.user.name || "User")} (<code>${safeTgHtml(fData.user.email || targetUid)}</code>)\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                        `🪙 <b>বর্তমান ব্যালেন্স:</b> <b>${s.currentBalance || 0} Coins</b>\n` +
                        `💳 Deposit: +${s.depositCoins || 0} | 🛠️ Admin: +${s.adminAddedCoins || 0} / -${s.adminDeductedCoins || 0}\n` +
                        `🤖 Bot: +${s.botAddedCoins || 0} / -${s.botDeductedCoins || 0} | ↩️ Refund: +${s.refundCoins || 0}\n` +
                        `🎁 Bonus/Task: +${s.bonusAndTaskCoins || 0} | 🎮 Quest Spent: -${s.questSpentCoins || 0}\n━━━━━━━━━━━━━━━━━━━━━━\n`;
                    (lData.ledger || []).slice(0, 10).forEach((r, idx) => {
                        const sign = r.signedCoins >= 0 ? `+${r.signedCoins}` : `${r.signedCoins}`;
                        msgL += `${idx + 1}. <b>${sign}</b> • ${safeTgHtml(r.title)}\n`;
                    });
                    return userNotifyBot.sendMessage(chatId, msgL, { parse_mode: "HTML" });
                }
                if (isNaN(amtArg) || (cmd !== "/setcoin" && amtArg <= 0) || (cmd === "/setcoin" && amtArg < 0)) {
                    return userNotifyBot.sendMessage(chatId, `💡 সঠিক নিয়ম:\n<code>/addcoin email@gmail.com 10</code>\n<code>/subcoin email@gmail.com 5</code>\n<code>/setcoin email@gmail.com 25</code>\n<code>/history email@gmail.com</code>`, { parse_mode: "HTML" });
                }
                if (cmd === "/setcoin") {
                    const sRes = await cfFetch(`${CF_API}/api/wallet/set-balance`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ uid: targetUid, balance: amtArg, source: "Telegram Bot", note: `Bot /setcoin by ${fromId}` })
                    });
                    const sData = await sRes.json().catch(() => null);
                    return userNotifyBot.sendMessage(chatId, `✅ <b>ব্যালেন্স সেট সফল!</b>\n👤 ${safeTgHtml(fData.user.name || targetUid)}\n📊 <b>${sData && sData.previousBalance !== undefined ? sData.previousBalance : "—"} ➔ ${sData ? sData.balance : amtArg} PP Coins</b>`, { parse_mode: "HTML" });
                }
                const isSub = (cmd === "/subcoin");
                const cRes = await cfFetch(`${CF_API}/api/wallet/credit`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        uid: targetUid,
                        coins: isSub ? -Math.abs(amtArg) : Math.abs(amtArg),
                        type: "real",
                        byAdmin: true,
                        kind: isSub ? "BOT_DEDUCT" : "BOT_ADD",
                        title: isSub ? `Telegram Bot Deduct (-${Math.abs(amtArg)} Coins)` : `Telegram Bot Add (+${Math.abs(amtArg)} Coins)`,
                        info: `Telegram Bot Command (${cmd}) by ${fromId}`
                    })
                });
                const cData = await cRes.json().catch(() => null);
                return userNotifyBot.sendMessage(chatId, `✅ <b>কয়েন আপডেট সফল (D1)!</b>\n👤 ${safeTgHtml(fData.user.name || targetUid)}\n🪙 পরিবর্তন: <b>${isSub ? "-" : "+"}${Math.abs(amtArg)} Coins</b>\n📊 <b>${cData && cData.previousBalance !== undefined ? cData.previousBalance : "—"} ➔ ${cData ? cData.balance : "—"} PP Coins</b>`, { parse_mode: "HTML" });
            } catch (err) {
                return userNotifyBot.sendMessage(chatId, `❌ কমান্ড এরর: ${safeTgHtml(err.message)}`, { parse_mode: "HTML" });
            }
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
                        pendingAdminCoinPrompt.delete(String(chatId));

                        // ১০০% Cloudflare D1-এ সরাসরি ইউনিফাইড কয়েন যোগ/কাটা + স্থায়ী অডিট লগ (কোনো পুরোনো Bonus/Firestore মিক্স নয়!)
                        let newTotal = 0, prevTotal = 0;
                        try {
                            const cfRes = await cfFetch(`${CF_API}/api/wallet/credit`, {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({
                                    uid: targetUid,
                                    coins: changeAmt,
                                    type: "real",
                                    byAdmin: true,
                                    kind: isSub ? "BOT_DEDUCT" : "BOT_ADD",
                                    title: isSub ? `Telegram Bot Deduct (-${absVal} Coins)` : `Telegram Bot Add (+${absVal} Coins)`,
                                    info: `Telegram Bot Admin (${fromId}) | ${isSub ? "-" : "+"}${absVal} Coins`
                                })
                            });
                            const cfData = await cfRes.json().catch(() => null);
                            if (!cfData || !cfData.ok) {
                                return userNotifyBot.sendMessage(chatId, `❌ D1 ব্যালেন্স আপডেট ব্যর্থ: ${(cfData && cfData.error) || "Error"}`, { parse_mode: "HTML" });
                            }
                            newTotal = cfData.balance;
                            prevTotal = cfData.previousBalance !== undefined ? cfData.previousBalance : newTotal;
                        } catch (e) {
                            return userNotifyBot.sendMessage(chatId, `❌ নেটওয়ার্ক এরর: ${safeTgHtml(e.message)}`, { parse_mode: "HTML" });
                        }

                        // সাথে সাথে ফ্রেশ D1 ইউজার কার্ড তৈরি করে পাঠানো
                        const userFreshRes = await cfFetch(`${CF_API}/api/user/find?q=${encodeURIComponent(targetUid)}`);
                        const userFreshData = await userFreshRes.json().catch(() => null);
                        const uObj = (userFreshData && userFreshData.user) ? userFreshData.user : { uid: targetUid, balance: newTotal };
                        const card = buildUserAdminCard(targetUid, uObj);

                        await userNotifyBot.sendMessage(chatId,
                            `✅ <b>ব্যালেন্স আপডেট সফল (Cloudflare D1)!</b>\n🪙 পরিবর্তন: <b>${isSub ? '-' : '+'}${absVal} Coins</b>\n📊 ব্যালেন্স: <b>${prevTotal} ➔ ${newTotal} PP Coins</b>\n📝 অডিট হিস্ট্রিতে রেকর্ড হয়েছে।`,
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
        if (!isFromAdmin && !replyTo && text && !text.startsWith("/") && !["🚀 Auto Quest (3s)", "🎯 Tasks", "🌐 Visit Website", "🔗 Connect Web", "👤 Profile", "👥 Referral", "🏆 Leaderboard", "🔐 Verify Account", "💬 Support", "📱 Share Contact / ফোন নম্বর ভেরিফাই"].includes(text)) {
            return userNotifyBot.sendMessage(chatId,
                `👋 <b>হ্যালো ${safeTgHtml(msg.from ? (msg.from.first_name || "বন্ধু") : "বন্ধু")}!</b>\n\n` +
                `আপনার মেসেজটি আমরা পেয়েছি। এডমিন অনলাইনে আসলে উত্তর দেওয়া হবে। জরুরি প্রয়োজনে সরাসরি এডমিনকে মেসেজ দিন।\n\n` +
                `⚡ <b>Auto Quest Complete মাত্র ৩ সেকেন্ডে:</b>\n👉 <a href="https://ppmods.netlify.app/">https://ppmods.netlify.app/</a>\n` +
                `💬 <b>Admin Support:</b> @Blackmoney54`,
                {
                    parse_mode: "HTML",
                    reply_markup: {
                        inline_keyboard: [
                            [{ text: "🚀 Auto Quest (3s)", url: "https://ppmods.netlify.app/" }],
                            [{ text: "💬 Admin Support (@Blackmoney54)", url: "https://t.me/Blackmoney54" }]
                        ]
                    }
                }
            ).catch(() => {});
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
    if (!msg.chat || msg.chat.type !== "private") return;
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
    if (!msg.chat || msg.chat.type !== "private") return;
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
    if (!msg.chat || msg.chat.type !== "private") return;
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
        if (!msg.chat || msg.chat.type !== "private") return;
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
        if (!msg.chat || msg.chat.type !== "private") return;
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
        if (!query.message || !query.message.chat || query.message.chat.type !== "private") {
            return userNotifyBot.answerCallbackQuery(query.id).catch(() => {});
        }
        const chatId = query.message.chat.id;
        const userId = query.from.id.toString();
        const data = query.data || "";

        if (data === "refresh_cpalead_tasks") {
            await userNotifyBot.answerCallbackQuery(query.id, { text: "🔄 নতুন টাস্ক লোড হচ্ছে..." }).catch(() => {});
            return sendCpaLeadTasks(chatId, userId, true, query.message.message_id);
        }

        if (data === "cpa_back_list") {
            await userNotifyBot.answerCallbackQuery(query.id).catch(() => {});
            return sendCpaLeadTasks(chatId, userId, true, query.message.message_id);
        }

        if (data.startsWith("cpa_offer:")) {
            const offerId = data.replace("cpa_offer:", "").trim();
            await userNotifyBot.answerCallbackQuery(query.id).catch(() => {});
            return sendCpaLeadOfferDetail(chatId, userId, offerId, query.message.message_id);
        }

        // ---------------- ADMIN INTERACTIVE CONTROL PANEL CALLBACKS ----------------
        if (data === "adm_ask_claim_trx") {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id, { text: "Unauthorized" });
            await userNotifyBot.answerCallbackQuery(query.id);
            pendingAdminClaimTrx.set(userId, Date.now());
            return userNotifyBot.sendMessage(chatId,
                `🔒 <b>TrxID CLAIM & PERMANENT LOCK</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                `যে <b>TrxID</b> টি ক্লেইম (লক) করতে চান সেটি এখন লিখে পাঠান (অথবা পুরো পেমেন্ট SMS পেস্ট করুন):\n\n` +
                `🚫 <i>Claim হয়ে গেলে কোনো ইউজার আর এই TrxID ব্যবহার করতে পারবে না।</i>`,
                {
                    parse_mode: "HTML",
                    reply_markup: {
                        inline_keyboard: [[{ text: "✕ Cancel", callback_data: "adm_cancel_claim_trx" }]]
                    }
                }
            );
        }

        if (data === "adm_cancel_claim_trx") {
            pendingAdminClaimTrx.delete(userId);
            await userNotifyBot.answerCallbackQuery(query.id, { text: "Cancelled" });
            return userNotifyBot.editMessageText("✕ <b>TrxID Claim বাতিল করা হয়েছে।</b>", {
                chat_id: chatId,
                message_id: query.message.message_id,
                parse_mode: "HTML"
            }).catch(() => {});
        }

        if (data.startsWith("adm_unlock_trx:")) {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id, { text: "Unauthorized" });
            const trxToUnlock = data.replace("adm_unlock_trx:", "").trim().toUpperCase();
            await userNotifyBot.answerCallbackQuery(query.id, { text: "Unlocking..." });
            try {
                const uRes = await cfFetch(`${CF_API}/api/gateway/admin-unlock-trx`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ trxId: trxToUnlock })
                });
                const uData = await uRes.json().catch(() => null);
                if (uData && uData.ok) {
                    return userNotifyBot.sendMessage(chatId,
                        `🔓 <b>TrxID আনলক সফল!</b>\n🔖 <code>${safeTgHtml(trxToUnlock)}</code> আনলক করা হয়েছে — এখন ইউজার এটি ব্যবহার করতে পারবে।`,
                        { parse_mode: "HTML" }
                    );
                }
                return userNotifyBot.sendMessage(chatId, `❌ ${safeTgHtml((uData && uData.error) || "আনলক করা যায়নি!")}`, { parse_mode: "HTML" });
            } catch (err) {
                return userNotifyBot.sendMessage(chatId, `❌ Unlock ত্রুটি: ${safeTgHtml(err.message)}`, { parse_mode: "HTML" });
            }
        }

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

        if (data.startsWith("u_ask_add_coin:") || data.startsWith("u_ask_add_real:") || data.startsWith("u_ask_add_bonus:")) {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id, { text: "⛔ Admin access only!", show_alert: true });
            const targetUid = data.split(":").slice(1).join(":").trim();
            pendingAdminCoinPrompt.set(String(chatId), { uid: targetUid, mode: "add", at: Date.now() });
            await userNotifyBot.answerCallbackQuery(query.id);
            return userNotifyBot.sendMessage(chatId,
                `➕ <b>কয়েন যোগ করুন (PP Coins)</b>\n🆔 <b>UID:</b> <code>${targetUid}</code>\n\nকত কয়েন যোগ করতে চান? সংখ্যাটি লিখুন বা Reply দিন (যেমন: 10 বা 50):`,
                { parse_mode: "HTML", reply_markup: { force_reply: true, selective: true } }
            );
        }

        if (data.startsWith("u_ask_sub_coin:") || data.startsWith("u_ask_sub_real:") || data.startsWith("u_ask_sub_bonus:")) {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id, { text: "⛔ Admin access only!", show_alert: true });
            const targetUid = data.split(":").slice(1).join(":").trim();
            pendingAdminCoinPrompt.set(String(chatId), { uid: targetUid, mode: "sub", at: Date.now() });
            await userNotifyBot.answerCallbackQuery(query.id);
            return userNotifyBot.sendMessage(chatId,
                `➖ <b>কয়েন কাটুন (PP Coins)</b>\n🆔 <b>UID:</b> <code>${targetUid}</code>\n\nকত কয়েন কাটতে চান? সংখ্যাটি লিখুন বা Reply দিন (যেমন: 5 বা 20):`,
                { parse_mode: "HTML", reply_markup: { force_reply: true, selective: true } }
            );
        }

        if (data.startsWith("u_ledger:")) {
            if (!isBotAdmin(query.from.id)) return userNotifyBot.answerCallbackQuery(query.id, { text: "⛔ Admin access only!", show_alert: true });
            const targetUid = data.replace("u_ledger:", "").trim();
            await userNotifyBot.answerCallbackQuery(query.id, { text: "Loading Coin Audit..." });
            try {
                const lRes = await cfFetch(`${CF_API}/api/admin/user-ledger?uid=${encodeURIComponent(targetUid)}&limit=15`);
                const lData = await lRes.json().catch(() => null);
                if (!lData || !lData.ok) return userNotifyBot.sendMessage(chatId, "❌ অডিট হিস্ট্রি লোড করা যায়নি।");
                const s = lData.summary || {};
                const w = lData.wallet || {};
                let msgL = `📜 <b>COIN AUDIT LEDGER (D1)</b>\n👤 <b>${safeTgHtml(w.name || "User")}</b> (<code>${safeTgHtml(w.email || targetUid)}</code>)\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                    `🪙 <b>বর্তমান ব্যালেন্স:</b> <b>${s.currentBalance || 0} Coins</b>\n` +
                    `💳 Deposit: <b>+${s.depositCoins || 0}</b>\n` +
                    `🛠️ Admin Panel: <b>+${s.adminAddedCoins || 0}</b> / <b>-${s.adminDeductedCoins || 0}</b>\n` +
                    `🤖 Telegram Bot: <b>+${s.botAddedCoins || 0}</b> / <b>-${s.botDeductedCoins || 0}</b>\n` +
                    `↩️ Refund (Auto/Admin): <b>+${s.refundCoins || 0}</b>\n` +
                    `🎁 Ad Task / Bonus: <b>+${s.bonusAndTaskCoins || 0}</b>\n` +
                    `🎮 Quest Spent: <b>-${s.questSpentCoins || 0}</b>\n━━━━━━━━━━━━━━━━━━━━━━\n`;
                const items = (lData.ledger || []).slice(0, 10);
                if (!items.length) msgL += `<i>কোনো কয়েন হিস্ট্রি পাওয়া যায়নি।</i>`;
                else items.forEach((r, idx) => {
                    const sign = r.signedCoins >= 0 ? `+${r.signedCoins}` : `${r.signedCoins}`;
                    const ba = (r.balance_before !== null && r.balance_after !== null) ? ` (${r.balance_before}➔${r.balance_after})` : "";
                    msgL += `${idx + 1}. <b>${sign}</b>${ba} • ${safeTgHtml(r.title)}\n`;
                });
                return userNotifyBot.sendMessage(chatId, msgL, { parse_mode: "HTML" });
            } catch (e) {
                return userNotifyBot.sendMessage(chatId, `❌ Error: ${safeTgHtml(e.message)}`);
            }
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
            try {
                const cfRes = await cfFetch(`${CF_API}/api/user/find?q=${encodeURIComponent(targetUid)}`);
                const cfData = await cfRes.json().catch(() => null);
                if (cfData && cfData.ok && cfData.user) {
                    await userNotifyBot.answerCallbackQuery(query.id, { text: "Refreshed from D1! 🔄" });
                    const card = buildUserAdminCard(targetUid, cfData.user);
                    return userNotifyBot.editMessageText(card.text, {
                        chat_id: chatId,
                        message_id: query.message.message_id,
                        parse_mode: "HTML",
                        reply_markup: card.reply_markup
                    }).catch(() => {});
                }
            } catch (e) {}
            return userNotifyBot.answerCallbackQuery(query.id, { text: "User not found in D1" });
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

                if (pendingTaskAfterVerify.has(userId)) {
                    const vTs = pendingTaskAfterVerify.get(userId);
                    pendingTaskAfterVerify.delete(userId);
                    if (Date.now() - vTs < 10 * 60 * 1000) {
                        sendCpaLeadTasks(chatId, userId).catch(() => {});
                    }
                }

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

async function refundOrder(orderId, uid, reason, userTgId = null) {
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
        const ordUser = (cfOrd && cfOrd.name) || "User";
        const ordUserEmail = (cfOrd && cfOrd.email) || "No Email";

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
                `🪙 <b>Refunded:</b> ${refundAmt} PP Coins ✅\n` +
                `⚠️ <b>কারণ:</b> <i>${safeTgHtml(reason)}</i>\n` +
                `🔖 <b>Order ID:</b> <code>${orderId}</code>\n` +
                `━━━━━━━━━━━━━━━━━━━━━━\n` +
                `📌 <i>Status: Refunded to User Wallet</i>`;

            await userNotifyBot.sendMessage(adminTgChatId, adminRefundAlert, { parse_mode: "HTML" }).catch(() => {});
        } catch (e) {}
        // ক্যানসেল বা রিফান্ডে চ্যানেলে আর কোনো লগ পাঠানো হবে না (Only completed logs allowed)
    } catch (e) {}
}

// ---------------- 13. MULTI-PRIME TELEGRAM AUTO-RESPONDER & MASTER WORKER ----------------
async function primeCooldownClaim(senderId) {
    const today = dhakaDay(0);
    const key = String(senderId).replace(/[^a-zA-Z0-9_-]/g, "");
    if (!key) return false;
    if (instantReplyLock.has(key)) return false;

    const mem = autoReplyCooldown.get(key);
    if (mem && mem === today) return false;

    instantReplyLock.add(key);
    setTimeout(() => instantReplyLock.delete(key), 15000);

    try {
        const ref = db.collection("tg_autoreply").doc(key);
        const snap = await ref.get();
        if (snap.exists) {
            const data = snap.data() || {};
            if (data.day === today) {
                autoReplyCooldown.set(key, today);
                return false;
            }
        }
        autoReplyCooldown.set(key, today);
        await ref.set({
            day: today,
            senderId: String(senderId),
            lastAt: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
        return true;
    } catch (e) {
        if (mem && mem === today) return false;
        autoReplyCooldown.set(key, today);
        return true;
    }
}

function attachPrimeHandler(client, label) {
    client.addEventHandler(async (event) => {
        try {
            const msg = event.message;
            if (!msg || msg.out) return;

            if (msg.isGroup || msg.isChannel) return;
            if (msg.peerId && (msg.peerId.className === "PeerChat" || msg.peerId.className === "PeerChannel")) return;

            const isStrictPrivateUser = (msg.peerId && msg.peerId.className === "PeerUser") || (msg.isPrivate && !msg.isGroup);
            if (!isStrictPrivateUser) return;

            let sender = null;
            try { sender = await msg.getSender(); } catch (e) {}
            if (sender && sender.bot) return;

            let senderId = (sender && sender.id) ? sender.id.toString() : null;
            if (!senderId && msg.senderId) senderId = msg.senderId.toString();
            if (!senderId && msg.peerId && msg.peerId.userId) senderId = msg.peerId.userId.toString();
            if (!senderId) return;

            const canReplyToday = await primeCooldownClaim(senderId);
            if (!canReplyToday) return;

            console.log(`[PRIME] Strict 1-Time Daily Auto-Reply to [${senderId}] via [${label}]`);
            await new Promise((r) => setTimeout(r, 800));
            try {
                await msg.reply({
                    file: PRIME_AUTO_REPLY_IMG,
                    message: PRIME_AUTO_REPLY_CAPTION,
                    parseMode: "html"
                });
            } catch (e1) {
                await msg.reply({
                    message: PRIME_AUTO_REPLY_CAPTION,
                    parseMode: "html"
                }).catch(() => {});
            }
        } catch (err) {
            console.warn("[PRIME HANDLER WARN]:", (err && err.message) || err);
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
            return;
        }

        let primeDocs = snap.docs.filter((d) => (d.data() || {}).isPrime === true);
        if (primeDocs.length === 0) {
            const firstActive = snap.docs.find((d) => (d.data() || {}).active !== false && (d.data() || {}).session);
            if (firstActive) primeDocs = [firstActive];
        }

        const wanted = new Map();
        primeDocs.forEach((d) => {
            const v = d.data() || {};
            const phone = v.phone || d.id;
            if (v.session) wanted.set(phone, { id: d.id, session: v.session, phone });
        });

        for (const [ph, rec] of primeClients) {
            let alive = false;
            if (wanted.has(ph) && rec && rec.client && rec.client.connected) {
                try {
                    await Promise.race([
                        rec.client.getMe(),
                        new Promise((_, rej) => setTimeout(() => rej(new Error("ping timeout")), 8000))
                    ]);
                    alive = true;
                } catch (e) {
                    alive = false;
                }
            }
            if (!wanted.has(ph) || !alive) {
                console.warn(`[PRIME] Reconnecting stale/removed client: ${ph}`);
                try { await rec.client.disconnect(); } catch (e) {}
                primeClients.delete(ph);
            }
        }

        for (const [phone, info] of wanted) {
            if (primeClients.has(phone)) continue;
            try {
                const client = new TelegramClient(new StringSession(info.session), DEFAULT_API_ID, DEFAULT_API_HASH, {
                    connectionRetries: -1,
                    retryDelay: 3000,
                    autoReconnect: true
                });
                await client.connect();
                await client.getDialogs({ limit: 1 }).catch(() => {});
                attachPrimeHandler(client, phone);
                primeClients.set(phone, { client, connectedAt: Date.now(), docId: info.id });
                console.log(`[PRIME] Auto-Responder online: ${phone}`);
            } catch (e) {
                console.warn(`[PRIME] Connect failed ${phone}:`, (e && e.message) || e);
            }
        }
    } catch (e) {
        console.warn("[PRIME INIT WARN]:", (e && e.message) || e);
    }
}

app.get("/api/tg/prime-status", async (req, res) => {
    try {
        const wanted = cachedTgAccounts.filter((a) => a.isPrime === true).map((a) => a.phone || a.id);
        return res.json({ ok: true, wanted, online: Array.from(primeClients.keys()), count: { wanted: wanted.length, online: primeClients.size } });
    } catch (e) {
        return res.status(500).json({ ok: false, error: e.message });
    }
});

// ---------------- 14. MASTER WORKER START ----------------
let botModeCache;
async function startMasterWorker() {
    console.log("[MASTER INIT] Starting PP QUEST Master Guardian...");

    initPrimeAutoResponder().catch(() => {});
    setInterval(() => {
        initPrimeAutoResponder().catch(() => {});
        ensureBotWebhook().catch(() => {});
    }, 5 * 60 * 1000);
    let primeReinitTimer = null;
    db.collection("tg_accounts").onSnapshot((snap) => {
        try {
            const arr = [];
            snap.forEach((d) => arr.push({ id: d.id, ...d.data() }));
            cachedTgAccounts = arr;
        } catch (e) {}
        if (primeReinitTimer) clearTimeout(primeReinitTimer);
        primeReinitTimer = setTimeout(() => {
            primeReinitTimer = null;
            initPrimeAutoResponder().catch(() => {});
    setInterval(() => {
        initPrimeAutoResponder().catch(() => {});
        ensureBotWebhook().catch(() => {});
    }, 5 * 60 * 1000);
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

    console.log("[MASTER INIT] Active! (PP Quest Notification and Gateway Engine Ready)");
}

startMasterWorker().catch(console.error);

// ---------------- CPAlead LIVE TASKS & BANGLA VOICE GUIDE ----------------
const CPALEAD_PUB_ID = (process.env.CPALEAD_PUB_ID || "3375315").trim();
const CPALEAD_API_KEY = (process.env.CPALEAD_API_KEY || "d477bd51fe0041bb88573fbe03abc745").trim();
const cpaOfferCache = new Map(); // offerId -> { offer, cachedAt }

function calcCpaLeadCoins(usdAmount) {
    const usd = Math.max(0, Number(usdAmount || 0));
    if (usd <= 0) return 0.5;
    if (usd < 0.50) {
        return Math.max(0.5, Number((usd * 10).toFixed(1)));
    }
    return Number((8 + (usd - 0.50) * 10).toFixed(1));
}

function formatCoinsLabel(coins) {
    const n = Number(coins || 0);
    return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

async function fetchCpaLeadOffers() {
    const apiUrl = `https://www.cpalead.com/api/offers?id=${encodeURIComponent(CPALEAD_PUB_ID)}&key=${encodeURIComponent(CPALEAD_API_KEY)}&country=BD`;
    const res = await fetch(apiUrl, {
        headers: { "User-Agent": "Mozilla/5.0", "Accept": "application/json" }
    });
    const data = await res.json().catch(() => null);
    let offers = (data && Array.isArray(data.offers)) ? data.offers : [];

    if (offers.length === 0) {
        const fallbackUrl = `https://www.cpalead.com/api/offers?id=${encodeURIComponent(CPALEAD_PUB_ID)}&key=${encodeURIComponent(CPALEAD_API_KEY)}`;
        const fRes = await fetch(fallbackUrl, { headers: { "Accept": "application/json" } });
        const fData = await fRes.json().catch(() => null);
        if (fData && Array.isArray(fData.offers)) offers = fData.offers;
    }

    const now = Date.now();
    for (const o of offers) {
        if (o && o.id !== undefined) {
            cpaOfferCache.set(String(o.id), { offer: o, cachedAt: now });
        }
    }
    return offers;
}

async function getConnectedWebUserForTasks(userId) {
    let tgData = {};
    try {
        const snap = await db.collection("tg_bot_users").doc(String(userId)).get();
        if (snap.exists) tgData = snap.data() || {};
    } catch (e) {}

    let webUser = null;
    const lookupKeys = [tgData.websiteUid, String(userId)].filter(Boolean);
    for (const lk of lookupKeys) {
        if (webUser) break;
        try {
            const cfRes = await cfFetch(`${CF_API}/api/user/find?q=${encodeURIComponent(lk)}`);
            const cfData = await cfRes.json().catch(() => null);
            if (cfData && cfData.ok && cfData.user && cfData.user.uid) {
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
            const uSnap = await db.collection("users").where("tgChatId", "==", String(userId)).limit(1).get();
            if (!uSnap.empty) webUser = { uid: uSnap.docs[0].id, ...uSnap.docs[0].data() };
        } catch (e) {}
    }

    return { webUser, tgData, isVerified: !!tgData.isVerified };
}

async function sendCpaLeadTasks(chatId, userId, isRefresh = false, editMessageId = null) {
    try {
        const uidStr = String(userId);
        const isJoined = await enforceChannelMembership(chatId, uidStr);
        if (!isJoined) return;

        // ০) আগে ওয়েব অ্যাকাউন্ট কানেক্ট ও অ্যাকাউন্ট ভেরিফিকেশন চেক করা
        const { webUser, tgData, isVerified } = await getConnectedWebUserForTasks(uidStr);
        if (!webUser || !webUser.uid) {
            pendingTaskAfterConnect.set(uidStr, Date.now());
            pendingWebConnect.set(uidStr, Date.now());
            return userNotifyBot.sendMessage(chatId,
                `🔗 <b>টাস্ক শুরু করতে আগে ওয়েব অ্যাকাউন্ট কানেক্ট করুন</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                `আপনার টাস্কের কয়েন সরাসরি <b>PP QUEST</b> ওয়েবসাইট ওয়ালেটে যোগ হবে।\n\n` +
                `👉 এখন আপনার ওয়েবসাইটে লগইন করা <b>Gmail</b> অথবা <b>Profile > UID</b> নিচে লিখে পাঠান (অথবা <code>/connect your@gmail.com</code> লিখুন):`,
                {
                    parse_mode: "HTML",
                    reply_markup: {
                        inline_keyboard: [[{ text: "🌐 একাউন্ট নেই? ওয়েবসাইটে লগইন করুন", url: "https://ppmods.netlify.app/" }]]
                    }
                }
            );
        }

        if (!isVerified) {
            if (tgData.captchaLockedUntil) {
                const lockMs = Number(tgData.captchaLockedUntil) - Date.now();
                if (lockMs > 0) {
                    const hoursLeft = Math.floor(lockMs / (1000 * 60 * 60));
                    const minsLeft = Math.ceil((lockMs % (1000 * 60 * 60)) / (1000 * 60));
                    return userNotifyBot.sendMessage(chatId,
                        `🚫 <b>আপনার ভেরিফিকেশন ১২ ঘণ্টার জন্য লক!</b>\n⏳ আর <b>${hoursLeft} ঘণ্টা ${minsLeft} মিনিট</b> পর চেষ্টা করুন অথবা এডমিনের সাথে যোগাযোগ করুন: @Blackmoney54`,
                        { parse_mode: "HTML" }
                    );
                }
            }
            pendingTaskAfterVerify.set(uidStr, Date.now());
            if (tgData.phone) {
                return sendRandomCaptcha(chatId, uidStr, 1);
            }
            return userNotifyBot.sendMessage(chatId,
                `🛡️ <b>অ্যাকাউন্ট ভেরিফিকেশন (ধাপ ১ / ২)</b>\n━━━━━━━━━━━━━━━━━━━━━━\n` +
                `টাস্ক আনলক করতে আপনার টেলিগ্রাম ফোন নম্বর ভেরিফাই করুন (সিকিউরিটি চেক):\n\n` +
                `👇 নিচের <b>"📱 Share Contact / ফোন নম্বর ভেরিফাই"</b> বাটনে চাপ দিন:`,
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

        // ১) টাস্ক গাইড ভয়েস নোট পাঠানো (প্রতিবার Task বাটনে চাপ দিলে যাবে)
        if (!isRefresh && !editMessageId) {
            const voicePath = path.join(__dirname, "task_guide.ogg");
            if (fs.existsSync(voicePath)) {
                await userNotifyBot.sendVoice(chatId, fs.createReadStream(voicePath), {
                    caption:
                        `🎙️ <b>টাস্ক করার আগে ভয়েস গাইডটি মন দিয়ে শুনুন!</b>\n` +
                        `⚠️ <i>১টি মোবাইল/আইপি থেকে প্রতিটি অফার ১ বারই অ্যাপ্রুভ হবে। VPN বা মাল্টিপল একাউন্ট ব্যবহার করবেন না।</i>`,
                    parse_mode: "HTML"
                }).catch((e) => console.warn("[TASK VOICE WARN]:", e.message));
            }
        }

        // ২) CPAlead থেকে লাইভ অফার ফেচ করা
        const offers = await fetchCpaLeadOffers();

        if (offers.length === 0) {
            const emptyText = `📭 <b>এই মুহূর্তে কোনো নতুন টাস্ক নেই!</b>\n\nকিছুক্ষণ পর আবার <b>🎯 Tasks</b> বাটনে চাপ দিয়ে চেক করুন।`;
            const emptyMarkup = { inline_keyboard: [[{ text: "🔄 Refresh Tasks", callback_data: "refresh_cpalead_tasks" }]] };
            if (editMessageId) {
                return userNotifyBot.editMessageText(emptyText, { chat_id: chatId, message_id: editMessageId, parse_mode: "HTML", reply_markup: emptyMarkup }).catch(() => {});
            }
            return userNotifyBot.sendMessage(chatId, emptyText, { parse_mode: "HTML", reply_markup: emptyMarkup });
        }

        const topOffers = offers.slice(0, 10);
        const msgText =
            `🎯 <b>AVAILABLE TASKS (BD LIVE)</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `নিচের যেকোনো একটি টাস্কে ক্লিক করলে সেটি কীভাবে পূরণ করবেন তার সম্পূর্ণ নিয়ম ও লিংক দেখতে পাবেন:\n\n` +
            `⚠️ <i>মনে রাখবেন: কোনো অফার ১ বারের বেশি অ্যাপ্রুভ হবে না এবং VPN ব্যবহার করলে কয়েন পাবেন না।</i>`;

        const inlineButtons = topOffers.map((offer, idx) => {
            const title = String(offer.title || "Special Task").trim();
            const hasEvents = Array.isArray(offer.events) && offer.events.length > 0;
            const coins = hasEvents
                ? Number(offer.events.reduce((sum, ev) => sum + calcCpaLeadCoins(ev.amount), 0).toFixed(1))
                : calcCpaLeadCoins(offer.amount);
            const coinsLabel = formatCoinsLabel(coins);
            const questTag = hasEvents ? ` (${offer.events.length}Q)` : "";
            const maxTitleLen = hasEvents ? 22 : 28;
            const shortTitle = title.length > maxTitleLen ? title.slice(0, maxTitleLen - 3) + "..." : title;
            return [{
                text: `${idx + 1}. ${shortTitle}${questTag} — +${coinsLabel} 🪙`,
                callback_data: `cpa_offer:${offer.id}`
            }];
        });

        inlineButtons.push([{ text: "🔄 Refresh Tasks", callback_data: "refresh_cpalead_tasks" }]);

        if (editMessageId) {
            return userNotifyBot.editMessageText(msgText, {
                chat_id: chatId,
                message_id: editMessageId,
                parse_mode: "HTML",
                reply_markup: { inline_keyboard: inlineButtons }
            }).catch(() => userNotifyBot.sendMessage(chatId, msgText, {
                parse_mode: "HTML",
                reply_markup: { inline_keyboard: inlineButtons }
            }));
        }

        return userNotifyBot.sendMessage(chatId, msgText, {
            parse_mode: "HTML",
            reply_markup: { inline_keyboard: inlineButtons }
        });
    } catch (err) {
        console.warn("[CPALEAD TASKS ERR]:", err.message);
        return userNotifyBot.sendMessage(chatId,
            `❌ টাস্ক লোড করতে সমস্যা হয়েছে: ${safeTgHtml(err.message)}`,
            {
                parse_mode: "HTML",
                reply_markup: { inline_keyboard: [[{ text: "🔄 আবার চেষ্টা করুন", callback_data: "refresh_cpalead_tasks" }]] }
            }
        ).catch(() => {});
    }
}

async function sendCpaLeadOfferDetail(chatId, userId, offerId, editMessageId = null) {
    try {
        let cached = cpaOfferCache.get(String(offerId));
        let offer = (cached && (Date.now() - cached.cachedAt < 20 * 60 * 1000)) ? cached.offer : null;
        if (!offer) {
            const offers = await fetchCpaLeadOffers();
            offer = offers.find((o) => String(o.id) === String(offerId)) || null;
        }

        if (!offer) {
            return userNotifyBot.sendMessage(chatId,
                `⚠️ এই টাস্কটি এখন আর পাওয়া যাচ্ছে না। নতুন টাস্ক দেখতে নিচে Refresh চাপুন।`,
                {
                    parse_mode: "HTML",
                    reply_markup: { inline_keyboard: [[{ text: "⬅️ Back to Tasks", callback_data: "cpa_back_list" }]] }
                }
            );
        }

        const title = String(offer.title || "Special Task").trim();
        const eventsList = Array.isArray(offer.events) ? offer.events : [];
        const hasEvents = eventsList.length > 0;
        const totalCoins = hasEvents
            ? Number(eventsList.reduce((sum, ev) => sum + calcCpaLeadCoins(ev.amount), 0).toFixed(1))
            : calcCpaLeadCoins(offer.amount);
        const coinsLabel = formatCoinsLabel(totalCoins);
        const conv = String(offer.conversion || "").replace(/\s+/g, " ").trim();
        const desc = String(offer.description || "").replace(/\s+/g, " ").trim();
        const longDesc = String(offer.long_description || "").replace(/\s+/g, " ").trim();
        const devRaw = String(offer.device || "all_devices").toLowerCase();
        const devLabel = devRaw.includes("android") ? "Android" : (devRaw.includes("ios") || devRaw.includes("iphone")) ? "iOS" : "Mobile / PC";

        const combinedText = `${title} ${conv} ${desc} ${longDesc} ${eventsList.map((e) => e.name || "").join(" ")}`;
        const isPinSubmit = /pin\s*submit|carrier\s*billing|sms\s*subscribe/i.test(combinedText);
        const isPaidTask = /\b(deposit|make\s+a\s+purchase|in-app\s+purchase|credit\s+card|debit\s+card|recharge|top\s*up|paid\s+subscription)\b/i.test(combinedText);

        const subid = `tg_${userId}`;
        const baseLink = String(offer.link || "").trim();
        const trackedLink = baseLink
            ? `${baseLink}${baseLink.includes("?") ? "&" : "?"}subid=${encodeURIComponent(subid)}`
            : "";

        let mainInstr = conv || desc || "লিংকে গিয়ে অ্যাপটি ডাউনলোড/ওপেন করে নির্দেশনা অনুযায়ী কাজ সম্পন্ন করুন।";
        if (isPinSubmit && mainInstr.toLowerCase() === "pin submit") {
            mainInstr = "অফার লিংকে গিয়ে আপনার মোবাইল নম্বর দিন, ফোনে আসা OTP/PIN কোডটি বসিয়ে সাবমিট করুন।";
        }

        let detailText =
            `🎯 <b>${safeTgHtml(title)}</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `🪙 <b>মোট রিওয়ার্ড:</b> ${hasEvents ? `Up to +${coinsLabel} Coins` : `+${coinsLabel} Coins`}\n` +
            `📱 <b>ডিভাইস:</b> ${devLabel}\n\n` +
            `📋 <b>কীভাবে পূরণ করবেন:</b>\n` +
            `👉 ${safeTgHtml(mainInstr)}\n`;

        if (longDesc && longDesc.toLowerCase() !== mainInstr.toLowerCase()) {
            detailText += `\n📝 <b>বিস্তারিত:</b> ${safeTgHtml(longDesc.length > 350 ? longDesc.slice(0, 347) + "..." : longDesc)}\n`;
        } else if (desc && desc.toLowerCase() !== mainInstr.toLowerCase() && !mainInstr.toLowerCase().includes(desc.toLowerCase())) {
            detailText += `\n📝 <b>নোট:</b> ${safeTgHtml(desc.length > 220 ? desc.slice(0, 217) + "..." : desc)}\n`;
        }

        if (hasEvents) {
            detailText += `\n🎮 <b>MULTI-QUEST ধাপসমূহ (${eventsList.length}টি কুয়েস্ট):</b>\n`;
            eventsList.forEach((ev, idx) => {
                const evName = safeTgHtml(String(ev.name || `Quest ${idx + 1}`).trim());
                const evCoins = formatCoinsLabel(calcCpaLeadCoins(ev.amount));
                const evPaid = /\b(deposit|purchase|buy|pay|top\s*up|recharge)\b/i.test(String(ev.name || ""));
                detailText += `${idx + 1}. ${evName} — <b>+${evCoins} 🪙</b>${evPaid ? " 💳" : ""}\n`;
            });
        }

        if (isPinSubmit) {
            detailText += `\n📱 <b>গুরুত্বপূর্ণ সতর্কতা (Pin Submit / ব্যালেন্স অফার):</b>\n<i>এই অফারে আপনার সিম থেকে ২০–৩০ টাকা মোবাইল ব্যালেন্স কাটতে পারে। কোনো অবস্থাতেই একাধিক সিম বা আইডি দিয়ে করবেন না — ১ বারের বেশি অ্যাপ্রুভ হবে না।</i>\n`;
        } else if (isPaidTask) {
            detailText += `\n💳 <b>গুরুত্বপূর্ণ সতর্কতা (টাকার অফার):</b>\n<i>এই টাস্কে পেমেন্ট বা ডিপোজিট লাগতে পারে। এটি কখনোই একাধিক আইডি দিয়ে করবেন না — করলে অ্যাপ্রুভ নাও হতে পারে এবং আপনার টাকা মার যাবে।</i>\n`;
        }

        detailText +=
            `\n⚠️ <b>নিয়ম:</b>\n` +
            `• এক মোবাইল ও এক ইন্টারনেটে ১ বারই অ্যাপ্রুভ হবে।\n` +
            `• কোনো অবস্থাতেই VPN ব্যবহার করবেন না।\n` +
            `• কাজ শেষ হলে ১–২ মিনিটের মধ্যে অটো কয়েন যোগ হবে।`;

        if (detailText.length > 3950) {
            detailText = detailText.slice(0, 3940) + "\n...";
        }

        const keyboard = [];
        if (trackedLink) {
            keyboard.push([{ text: `🚀 Start Task (+${coinsLabel} 🪙)`, url: trackedLink }]);
        }
        keyboard.push([{ text: "⬅️ Back to Tasks", callback_data: "cpa_back_list" }]);

        if (editMessageId) {
            return userNotifyBot.editMessageText(detailText, {
                chat_id: chatId,
                message_id: editMessageId,
                parse_mode: "HTML",
                disable_web_page_preview: true,
                reply_markup: { inline_keyboard: keyboard }
            }).catch(() => userNotifyBot.sendMessage(chatId, detailText, {
                parse_mode: "HTML",
                disable_web_page_preview: true,
                reply_markup: { inline_keyboard: keyboard }
            }));
        }

        return userNotifyBot.sendMessage(chatId, detailText, {
            parse_mode: "HTML",
            disable_web_page_preview: true,
            reply_markup: { inline_keyboard: keyboard }
        });
    } catch (err) {
        console.warn("[CPALEAD DETAIL ERR]:", err.message);
        return userNotifyBot.sendMessage(chatId, `❌ টাস্কের বিস্তারিত লোড করা যায়নি: ${safeTgHtml(err.message)}`, { parse_mode: "HTML" }).catch(() => {});
    }
}
