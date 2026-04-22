// ============================================================
// UNILIFE — Firebase Client Configuration
// File: src/firebase.js
// ============================================================

import { initializeApp } from "firebase/app";
import { getAuth, onAuthStateChanged } from "firebase/auth";
import { getFirestore } from "firebase/firestore";

// 🔥 Replace with your Firebase project config:
// Firebase Console → Project Settings → Your apps → SDK setup
const firebaseConfig = {
  apiKey: process.env.REACT_APP_FIREBASE_API_KEY,
  authDomain: process.env.REACT_APP_FIREBASE_AUTH_DOMAIN,
  projectId: process.env.REACT_APP_FIREBASE_PROJECT_ID,
  storageBucket: process.env.REACT_APP_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: process.env.REACT_APP_FIREBASE_MESSAGING_SENDER_ID,
  appId: process.env.REACT_APP_FIREBASE_APP_ID,
};

const app = initializeApp(firebaseConfig);

export const auth = getAuth(app);
export const db = getFirestore(app);
export default app;


// ============================================================
// UNILIFE — Frontend API Service (calls Node.js backend)
// File: src/services/api.js
// ============================================================

import { auth } from "../firebase";

const API_BASE = process.env.REACT_APP_API_URL || "http://localhost:4000";

// Helper: get current user's ID token
const getToken = async () => {
  const user = auth.currentUser;
  if (!user) throw new Error("Not authenticated");
  return user.getIdToken(true); // true = force refresh
};

// ── Generic authenticated fetch ──
const apiFetch = async (path, options = {}) => {
  const token = await getToken();
  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...(options.headers || {}),
    },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
};

// ── Payment: verify Paystack transaction on backend ──
// IMPORTANT: Never verify on frontend. Always go through backend.
export const verifyPayment = (reference, plan) =>
  apiFetch("/api/verify-payment", {
    method: "POST",
    body: JSON.stringify({ reference, plan }),
  });

// ── Get user premium status from backend (not localStorage) ──
export const getUserStatus = () => apiFetch("/api/user/status");

// ── Academics ──
export const getCourses = () => apiFetch("/api/courses");
export const addCourse = (course) =>
  apiFetch("/api/courses", { method: "POST", body: JSON.stringify(course) });

// ── Budget ──
export const getExpenses = () => apiFetch("/api/expenses");
export const addExpense = (expense) =>
  apiFetch("/api/expenses", { method: "POST", body: JSON.stringify(expense) });

// ── Premium: GPA Prediction ──
export const getGpaPrediction = () => apiFetch("/api/premium/gpa-prediction");


// ============================================================
// UNILIFE — Paystack Integration Hook
// File: src/hooks/usePaystack.js
// ============================================================
// In production, load the Paystack inline script once:
// <script src="https://js.paystack.co/v1/inline.js"></script>

import { useState } from "react";
import { verifyPayment } from "../services/api";

export const PLAN_AMOUNTS = {
  monthly: 250000,   // ₦2,500 in kobo
  semester: 600000,  // ₦6,000 in kobo
};

export function usePaystack({ user, onSuccess, onError }) {
  const [processing, setProcessing] = useState(false);

  const initiatePayment = (plan) => {
    if (!window.PaystackPop) {
      onError("Paystack failed to load. Please refresh and try again.");
      return;
    }

    const handler = window.PaystackPop.setup({
      key: process.env.REACT_APP_PAYSTACK_PUBLIC_KEY,
      email: user.email,
      amount: PLAN_AMOUNTS[plan],
      currency: "NGN",
      ref: `UNILIFE_${Date.now()}_${user.uid.slice(0, 8)}`,
      metadata: {
        custom_fields: [
          { display_name: "Plan", variable_name: "plan", value: plan },
          { display_name: "User ID", variable_name: "uid", value: user.uid },
        ],
      },

      // ── SECURITY: Only frontend reference is passed to backend ──
      // Backend verifies the reference independently with Paystack API
      callback: async (response) => {
        setProcessing(true);
        try {
          // ✅ Backend does all verification — never trust frontend amount
          const result = await verifyPayment(response.reference, plan);
          if (result.success) {
            onSuccess(result.user);
          } else {
            onError("Payment could not be verified. Please contact support.");
          }
        } catch (err) {
          onError(err.message || "Verification failed.");
        } finally {
          setProcessing(false);
        }
      },

      onClose: () => {
        // User closed payment modal — no action
        setProcessing(false);
      },
    });

    handler.openIframe();
  };

  return { initiatePayment, processing };
}


// ============================================================
// UNILIFE — Auth Context
// File: src/contexts/AuthContext.jsx
// ============================================================

import React, { createContext, useContext, useState, useEffect } from "react";
import { auth } from "../firebase";
import { onAuthStateChanged, signOut } from "firebase/auth";
import { getUserStatus } from "../services/api";

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (firebaseUser) => {
      if (firebaseUser) {
        try {
          // ✅ Always fetch premium status from backend — not localStorage
          const status = await getUserStatus();
          setUser({
            uid: firebaseUser.uid,
            email: firebaseUser.email,
            displayName: firebaseUser.displayName || "Student",
            avatar: (firebaseUser.displayName || "S").slice(0, 2).toUpperCase(),
            isPremium: status.isPremium,
            subscriptionExpiry: status.subscriptionExpiry,
            subscriptionPlan: status.subscriptionPlan,
          });
        } catch {
          setUser({ uid: firebaseUser.uid, email: firebaseUser.email, isPremium: false });
        }
      } else {
        setUser(null);
      }
      setLoading(false);
    });
    return unsub;
  }, []);

  const refreshStatus = async () => {
    if (!auth.currentUser) return;
    const status = await getUserStatus();
    setUser(u => ({ ...u, ...status }));
  };

  const logout = () => signOut(auth);

  return (
    <AuthContext.Provider value={{ user, loading, logout, refreshStatus }}>
      {!loading && children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => useContext(AuthContext);
