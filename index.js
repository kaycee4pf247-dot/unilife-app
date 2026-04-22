// ============================================================
// UNILIFE — Node.js Express Backend
// File: server/index.js
// ============================================================

const express = require("express");
const cors = require("cors");
const rateLimit = require("express-rate-limit");
const helmet = require("helmet");
const axios = require("axios");
const admin = require("firebase-admin");
require("dotenv").config();

// ─── FIREBASE ADMIN INIT ──────────────────────────────────
// Download your service account key from Firebase Console:
// Project Settings → Service Accounts → Generate New Private Key
const serviceAccount = require("./serviceAccountKey.json");

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  databaseURL: `https://${process.env.FIREBASE_PROJECT_ID}.firebaseio.com`,
});

const db = admin.firestore();
const auth = admin.auth();

// ─── EXPRESS SETUP ────────────────────────────────────────
const app = express();

app.use(helmet());
app.use(express.json({ limit: "10kb" }));
app.use(
  cors({
    origin: process.env.FRONTEND_URL || "http://localhost:3000",
    credentials: true,
  })
);

// ─── RATE LIMITING ────────────────────────────────────────
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100,
  message: { error: "Too many requests. Please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
});

const paymentLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10,
  message: { error: "Too many payment attempts. Please try again in an hour." },
});

app.use(generalLimiter);

// ─── AUTH MIDDLEWARE ──────────────────────────────────────
// Verifies Firebase ID token from Authorization: Bearer <token>
const requireAuth = async (req, res, next) => {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Missing or invalid authorization header." });
  }
  const idToken = header.split("Bearer ")[1];
  try {
    const decoded = await auth.verifyIdToken(idToken);
    req.user = decoded;
    next();
  } catch (err) {
    console.error("Auth error:", err.message);
    return res.status(401).json({ error: "Unauthorized. Token expired or invalid." });
  }
};

// ─── INPUT VALIDATION ─────────────────────────────────────
const isValidReference = (ref) => typeof ref === "string" && /^[a-zA-Z0-9_-]{5,100}$/.test(ref);

// ─── HEALTH CHECK ─────────────────────────────────────────
app.get("/health", (req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString(), service: "unilife-backend" });
});

// ─── PAYMENT VERIFICATION ENDPOINT ───────────────────────
//
//  POST /api/verify-payment
//  Headers: Authorization: Bearer <firebase_id_token>
//  Body: { reference: "paystack_reference" }
//
//  Flow:
//  1. Verify Firebase ID token → get uid
//  2. Validate Paystack reference format
//  3. Call Paystack API to verify transaction
//  4. If paid and amount matches → update Firestore user record
//  5. Return updated premium status to frontend
//
app.post("/api/verify-payment", requireAuth, paymentLimiter, async (req, res) => {
  const { reference, plan } = req.body;
  const uid = req.user.uid;

  // ── Input Validation ──
  if (!reference || !isValidReference(reference)) {
    return res.status(400).json({ error: "Invalid payment reference format." });
  }

  if (!plan || !["monthly", "semester"].includes(plan)) {
    return res.status(400).json({ error: "Invalid plan selected." });
  }

  const PLAN_AMOUNTS = {
    monthly: 250000,   // ₦2,500 in kobo
    semester: 600000,  // ₦6,000 in kobo
  };

  const expectedAmount = PLAN_AMOUNTS[plan];

  try {
    // ── Step 1: Verify with Paystack ──
    const paystackRes = await axios.get(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
      {
        headers: {
          Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
          "Content-Type": "application/json",
        },
        timeout: 10000,
      }
    );

    const txn = paystackRes.data?.data;

    if (!txn) {
      return res.status(400).json({ error: "Could not retrieve transaction details." });
    }

    // ── Step 2: Validate Transaction ──
    if (txn.status !== "success") {
      return res.status(402).json({
        error: "Payment was not successful.",
        paystackStatus: txn.status,
      });
    }

    if (txn.amount !== expectedAmount) {
      console.warn(`Amount mismatch: expected ${expectedAmount}, got ${txn.amount}. uid=${uid}`);
      return res.status(400).json({ error: "Payment amount does not match the selected plan." });
    }

    // ── Step 3: Check for Duplicate Verification ──
    // Prevent double-spending the same reference
    const existingRef = await db
      .collection("payment_references")
      .doc(reference)
      .get();

    if (existingRef.exists) {
      console.warn(`Duplicate reference attempt: ${reference}, uid=${uid}`);
      return res.status(409).json({ error: "This payment reference has already been used." });
    }

    // ── Step 4: Calculate Expiry Date ──
    const now = new Date();
    const expiryDate = new Date(now);
    if (plan === "monthly") {
      expiryDate.setMonth(expiryDate.getMonth() + 1);
    } else {
      expiryDate.setMonth(expiryDate.getMonth() + 4); // ~1 semester
    }

    const expiryISO = expiryDate.toISOString();

    // ── Step 5: Atomic Firestore Update ──
    const batch = db.batch();

    // Update user document
    const userRef = db.collection("users").doc(uid);
    batch.set(
      userRef,
      {
        uid,
        email: txn.customer?.email || req.user.email,
        isPremium: true,
        subscriptionPlan: plan,
        subscriptionExpiry: expiryISO,
        upgradedAt: admin.firestore.FieldValue.serverTimestamp(),
        lastPaystackReference: reference,
      },
      { merge: true }
    );

    // Record used reference to prevent replay attacks
    const refDoc = db.collection("payment_references").doc(reference);
    batch.set(refDoc, {
      uid,
      plan,
      amount: txn.amount,
      usedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    await batch.commit();

    // ── Step 6: Update Firebase Auth Custom Claims ──
    // This is read by the frontend on next token refresh
    await auth.setCustomUserClaims(uid, {
      isPremium: true,
      subscriptionExpiry: expiryISO,
      plan,
    });

    console.log(`✅ Premium activated: uid=${uid}, plan=${plan}, ref=${reference}`);

    return res.status(200).json({
      success: true,
      message: "Premium access activated successfully.",
      user: {
        uid,
        isPremium: true,
        subscriptionPlan: plan,
        subscriptionExpiry: expiryISO,
      },
    });
  } catch (err) {
    // Paystack API error
    if (err.response) {
      console.error("Paystack error:", err.response.status, err.response.data);
      return res.status(502).json({
        error: "Payment verification service unavailable. Please contact support.",
      });
    }
    console.error("Verify payment error:", err.message);
    return res.status(500).json({ error: "Internal server error during payment verification." });
  }
});

// ─── USER STATUS ENDPOINT ─────────────────────────────────
//
//  GET /api/user/status
//  Returns premium status from Firestore (single source of truth)
//
app.get("/api/user/status", requireAuth, async (req, res) => {
  const uid = req.user.uid;
  try {
    const userDoc = await db.collection("users").doc(uid).get();

    if (!userDoc.exists) {
      return res.json({
        uid,
        isPremium: false,
        subscriptionExpiry: null,
        subscriptionPlan: null,
      });
    }

    const data = userDoc.data();
    const now = new Date();
    const expiry = data.subscriptionExpiry ? new Date(data.subscriptionExpiry) : null;

    // Auto-revoke expired subscriptions
    if (data.isPremium && expiry && expiry < now) {
      await db.collection("users").doc(uid).update({ isPremium: false });
      await auth.setCustomUserClaims(uid, { isPremium: false });
      return res.json({ uid, isPremium: false, subscriptionExpiry: data.subscriptionExpiry, expired: true });
    }

    return res.json({
      uid: data.uid,
      isPremium: data.isPremium || false,
      subscriptionExpiry: data.subscriptionExpiry || null,
      subscriptionPlan: data.subscriptionPlan || null,
    });
  } catch (err) {
    console.error("User status error:", err.message);
    return res.status(500).json({ error: "Failed to retrieve user status." });
  }
});

// ─── CREATE/UPDATE USER PROFILE ───────────────────────────
app.post("/api/user/profile", requireAuth, async (req, res) => {
  const uid = req.user.uid;
  const allowed = ["displayName", "university", "department", "level", "studentId"];
  const update = {};
  for (const key of allowed) {
    if (req.body[key] !== undefined) {
      const val = String(req.body[key]).trim().slice(0, 200);
      if (val) update[key] = val;
    }
  }

  try {
    await db.collection("users").doc(uid).set(
      { ...update, uid, updatedAt: admin.firestore.FieldValue.serverTimestamp() },
      { merge: true }
    );
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ error: "Failed to update profile." });
  }
});

// ─── ACADEMICS ENDPOINTS ──────────────────────────────────
app.get("/api/courses", requireAuth, async (req, res) => {
  try {
    const snap = await db.collection("users").doc(req.user.uid).collection("courses").get();
    const courses = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    return res.json({ courses });
  } catch (err) {
    return res.status(500).json({ error: "Failed to fetch courses." });
  }
});

app.post("/api/courses", requireAuth, async (req, res) => {
  const { name, code, credits, score } = req.body;
  if (!name || !code || !credits || score === undefined) {
    return res.status(400).json({ error: "Missing required course fields." });
  }
  const validatedScore = Math.min(100, Math.max(0, Number(score)));
  const validatedCredits = Math.min(6, Math.max(1, parseInt(credits)));
  try {
    const ref = await db
      .collection("users").doc(req.user.uid)
      .collection("courses").add({
        name: String(name).slice(0, 100),
        code: String(code).slice(0, 10).toUpperCase(),
        credits: validatedCredits,
        score: validatedScore,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    return res.json({ success: true, id: ref.id });
  } catch (err) {
    return res.status(500).json({ error: "Failed to add course." });
  }
});

// ─── BUDGET ENDPOINTS ─────────────────────────────────────
app.get("/api/expenses", requireAuth, async (req, res) => {
  try {
    const snap = await db
      .collection("users").doc(req.user.uid)
      .collection("expenses")
      .orderBy("createdAt", "desc")
      .limit(100)
      .get();
    const expenses = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    return res.json({ expenses });
  } catch (err) {
    return res.status(500).json({ error: "Failed to fetch expenses." });
  }
});

app.post("/api/expenses", requireAuth, async (req, res) => {
  const { description, amount, category } = req.body;
  if (!description || !amount || !category) {
    return res.status(400).json({ error: "Missing required expense fields." });
  }
  const validatedAmount = Math.min(10000000, Math.max(1, Number(amount)));
  try {
    const ref = await db
      .collection("users").doc(req.user.uid)
      .collection("expenses").add({
        description: String(description).slice(0, 200),
        amount: validatedAmount,
        category: String(category).slice(0, 50),
        date: new Date().toISOString().split("T")[0],
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    return res.json({ success: true, id: ref.id });
  } catch (err) {
    return res.status(500).json({ error: "Failed to add expense." });
  }
});

// ─── PREMIUM-ONLY: GPA PREDICTION ─────────────────────────
app.get("/api/premium/gpa-prediction", requireAuth, async (req, res) => {
  // Verify premium status server-side — NEVER trust frontend
  const userDoc = await db.collection("users").doc(req.user.uid).get();
  const user = userDoc.data();

  if (!user?.isPremium) {
    return res.status(403).json({ error: "This feature requires a Premium subscription." });
  }

  const expiry = user.subscriptionExpiry ? new Date(user.subscriptionExpiry) : null;
  if (expiry && expiry < new Date()) {
    return res.status(403).json({ error: "Your Premium subscription has expired." });
  }

  // Return GPA prediction logic (simplified)
  const coursesSnap = await db
    .collection("users").doc(req.user.uid)
    .collection("courses").get();
  const courses = coursesSnap.docs.map(d => d.data());

  const predictions = courses.map(c => ({
    code: c.code,
    currentScore: c.score,
    predictedFinalScore: Math.min(100, c.score + Math.random() * 10 - 2),
    minimumToPass: Math.max(0, 50 - c.score + 15),
    recommendation: c.score < 50 ? "Urgent: Schedule extra study sessions" : c.score < 70 ? "Keep steady — you're on track" : "Excellent! Maintain momentum",
  }));

  return res.json({ predictions });
});

// ─── 404 ──────────────────────────────────────────────────
app.use((req, res) => res.status(404).json({ error: "Route not found." }));

// ─── ERROR HANDLER ────────────────────────────────────────
app.use((err, req, res, next) => {
  console.error("Unhandled error:", err.message);
  res.status(500).json({ error: "An unexpected error occurred." });
});

// ─── START ────────────────────────────────────────────────
const PORT = process.env.PORT || 4000;
app.listen(PORT, () => {
  console.log(`🚀 Unilife backend running on http://localhost:${PORT}`);
  console.log(`   Environment: ${process.env.NODE_ENV || "development"}`);
});

module.exports = app;
