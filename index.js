// Some networks resolve IPv6 addresses for Google APIs (Gemini, etc.) that
// aren't actually routable, and Node <20's fetch doesn't fall back to IPv4
// the way curl/browsers do — causing outbound calls to hang and time out.
require("dns").setDefaultResultOrder("ipv4first");

const mongoose = require("mongoose");
const { createServer } = require("http");
const { Server } = require("socket.io");
const app = require("./app.js");
const config = require("./src/config/config.js");
const jwt = require("jsonwebtoken");
const { setIo, roomForUser } = require("./src/services/realtime");

const { connectDb } = require("./src/config/database");

// Start connecting as soon as this server copy loads. Requests also wait for
// the connection (see the handler at the bottom), and retry it if it failed.
connectDb(config.mongoose.url).catch(() => {});

// For local development and socket support
if (require.main === module) {
  const PORT = parseInt(config.port, 10) || 5000;
  const server = createServer(app);
  const io = new Server(server, {
    cors: { origin: true, credentials: true },
    transports: ["websocket", "polling"],
  });

  // Only signed-in users may connect, and each joins only their own room —
  // the identity comes from the verified token, never from anything the
  // browser claims. Previously any client could connect without logging in.
  io.use((socket, next) => {
    try {
      const token = socket.handshake.auth?.token || "";
      const payload = jwt.verify(token, config.secrets.jwtSecretKey);
      socket.userId = String(payload.userId);
      return next();
    } catch (err) {
      return next(new Error("unauthorized"));
    }
  });

  io.on("connection", (socket) => {
    socket.join(roomForUser(socket.userId));
    socket.on("disconnect", () => {});
  });

  setIo(io);

  // ── Graceful error handler — catches EADDRINUSE so nodemon doesn't loop ──
  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      console.error(
        `[Server] Port ${PORT} is already in use.\n` +
          `Run: npx kill-port ${PORT}   (or: netstat -ano | findstr :${PORT})\n` +
          `Then restart the server.`,
      );
      process.exit(1); // exit cleanly so nodemon won't keep retrying
    } else {
      console.error("[Server] Unexpected error:", err);
      process.exit(1);
    }
  });

  server.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });

  // ── Graceful shutdown on SIGTERM / SIGINT ─────────────────────────────────
  const shutdown = (signal) => {
    console.log(`\n[Server] ${signal} received — shutting down gracefully`);
    server.close(() => {
      console.log("[Server] HTTP server closed");
      mongoose.connection.close(false, () => {
        console.log("[Server] MongoDB connection closed");
        process.exit(0);
      });
    });
    // Force exit if not done within 10s
    setTimeout(() => process.exit(1), 10_000);
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

// Vercel entry: make sure the database is connected before the app handles
// the request. If it still can't connect, the request goes through anyway and
// gets the app's normal error reply (with CORS headers), and the next request
// tries to connect again.
module.exports = async (req, res) => {
  try {
    await connectDb(config.mongoose.url);
  } catch (_) {
    /* already logged in connectDb */
  }
  return app(req, res);
};
