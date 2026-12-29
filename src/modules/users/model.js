const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      trim: true,
    },
    email: {
      type: String,
      unique: true,
      required: true,
      lowercase: true,
      trim: true,
    },
    username: {
      type: String,
      required: true,
      unique: true
    },
    password: {
      type: String,
      required: true,
      minlength: 8
    },
    isEmailVerified: {
      type: Boolean,
      default: false,
    },
    passwordChangedAt: { type: Date, default: null },
    resetToken: { type: String, default: "" },

    resetTokenExpiry: { type: Date, default: null },
    profilePicture: {
      type: String,
      default: null,
    },
    userType: {
      // 'owner'  — platform operator: creates client companies, belongs to no
      //            workspace, and is never set through the API (see
      //            scripts/promotePlatformOwner.js). Keeping it script-only
      //            means no request can escalate a user into it.
      // 'admin'  — administrator of one workspace.
      // 'member' — invited into one workspace.
      type: String,
      enum: ['owner', 'admin', 'member', 'donor'],
      default: 'member',
      required: true,
    },
    role: {
      type: String,
      enum: ['admin', 'viewer', 'editor'],
      default: 'admin',
      required: true,
    },

    rate: {
      type: Number,
      default: 0,
    },

    workspaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Workspace',
      default: null,
      index: true,
    },
    invitationStatus: {
      type: String,
      enum: ["pending", "accepted", "rejected", "archived"],
      default: "accepted"
    },
    lastLoggedIn: {
      type: Date,
      default: null
    },
    lastActive: {
      type: Date,
      default: null
    },
    // When the latest invitation email was handed to the mail provider, so the
    // person who sent it can see that it went out and when.
    invitationSentAt: {
      type: Date,
      default: null
    },

    // ── Brute-force protection ──────────────────────────────────────────────
    // Per-account, and deliberately separate from the per-IP rate limiter in
    // app.js: on serverless each instance keeps its own in-memory counter, so
    // that limiter is far weaker than it looks. These live in the database and
    // therefore hold however many instances are running, and they also stop an
    // attacker spreading attempts across many addresses against one account.
    failedLoginAttempts: {
      type: Number,
      default: 0
    },
    lockedUntil: {
      type: Date,
      default: null
    },
    lastFailedLoginAt: {
      type: Date,
      default: null
    },

    // ── Two-step sign-in (optional, per person; see users/twoFactor.js) ─────
    // Only hashes are stored, and they never leave the server.
    twoFactorEnabled: { type: Boolean, default: false },
    twoFactorChallenge: { type: String, default: null, select: false, index: true },
    twoFactorCode: { type: String, default: null, select: false },
    twoFactorExpires: { type: Date, default: null, select: false },
    twoFactorAttempts: { type: Number, default: 0, select: false },
  },
  { timestamps: true }
);

userSchema.pre('save', async function (next) {
  if (this.isModified('password')) {
    this.password = await bcrypt.hash(this.password, 8);
    // Sessions signed before this moment stop working (see middlewares/auth).
    // A second back, because a token's issue time is in whole seconds and the
    // session handed out right after this save must stay valid.
    if (!this.isNew) this.passwordChangedAt = new Date(Date.now() - 1000);
  }
  next();
});

userSchema.statics.isEmailTaken = async function (email, excludeUserId) {
  const user = await this.findOne({ email, _id: { $ne: excludeUserId } });
  return !!user;
};


userSchema.methods.isPasswordMatch = async function (password) {
  return bcrypt.compare(password, this.password);
};

const User = mongoose.model('User', userSchema);
module.exports = User;
