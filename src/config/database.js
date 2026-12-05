/**
 * Database connection that survives slow or failed first attempts
 * ---------------------------------------------------------------
 * On Vercel every new server copy connects on its own. Before this, each copy
 * tried once at start-up; if that one try was slow or failed, the copy stayed
 * broken and every request it served timed out ("buffering timed out after
 * 10000ms"). Now each request waits for a working connection, and a failed
 * attempt is retried, both straight away and on the next request.
 */

"use strict";

const mongoose = require("mongoose");

const ATTEMPTS = 3;
const SELECTION_TIMEOUT_MS = 8000;

let pending = null;

/** Resolves once connected. Concurrent callers share one attempt. */
function connectDb(url, { attempts = ATTEMPTS, connect = (u, o) => mongoose.connect(u, o) } = {}) {
  if (mongoose.connection.readyState === 1) return Promise.resolve();
  if (!url) return Promise.reject(new Error("MONGODB_URL is not set"));
  if (!pending) {
    pending = (async () => {
      let lastErr;
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
          await connect(url, { serverSelectionTimeoutMS: SELECTION_TIMEOUT_MS });
          console.log(`MongoDB connected${attempt > 1 ? ` (attempt ${attempt})` : ""}`);
          return;
        } catch (err) {
          lastErr = err;
          console.log(`MongoDB connection attempt ${attempt}/${attempts} failed: ${err.message}`);
        }
      }
      throw lastErr;
    })().finally(() => {
      pending = null;
    });
  }
  return pending;
}

module.exports = { connectDb };
