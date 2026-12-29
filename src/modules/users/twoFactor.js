const crypto = require('crypto');
const httpStatus = require('http-status');
const { User } = require('../../models');
const ApiError = require('../../utils/ApiError');
const emailService = require('../../services/email.service');

// Two-step sign-in: after the right password, a 6-digit code goes to the
// account's email and the session is only handed out once that code comes back.
// Optional per person, so nobody is locked out by turning it on for them.
//
// The browser holds a random challenge (never the code); the database keeps
// only hashes of both, so a database read does not reveal a usable code.

const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;

const MSG = {
  enterCode: 'Enter the 6-digit code from your email.',
  expired: 'This code has expired. Please sign in again to get a new one.',
  wrong: 'That code is not right. Check the latest email and try again.',
  tooMany: 'Too many wrong codes. Please sign in again to get a new one.',
  sendFailed: "We couldn't send your sign-in code. Please try again in a minute.",
};

const sha = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const codeHash = (challenge, code) => sha(`${challenge}:${code}`);

const CLEAR = { twoFactorChallenge: null, twoFactorCode: null, twoFactorExpires: null, twoFactorAttempts: 0 };

/** "m****@company.com" — enough for the person to recognise, not to harvest. */
const maskEmail = (email = '') => {
  const [name, domain] = String(email).split('@');
  if (!domain) return '';
  return `${name.slice(0, 1)}${'*'.repeat(Math.max(1, Math.min(name.length - 1, 4)))}@${domain}`;
};

/** Password was right: send a code and return the challenge the browser keeps. */
const startChallenge = async (user) => {
  const challenge = crypto.randomBytes(32).toString('hex');
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');

  await User.updateOne(
    { _id: user._id },
    {
      $set: {
        twoFactorChallenge: sha(challenge),
        twoFactorCode: codeHash(challenge, code),
        twoFactorExpires: new Date(Date.now() + CODE_TTL_MS),
        twoFactorAttempts: 0,
      },
    },
  );

  try {
    await emailService.sendSignInCode(user.email, code, user.name);
  } catch (err) {
    await User.updateOne({ _id: user._id }, { $set: CLEAR });
    throw new ApiError(httpStatus.SERVICE_UNAVAILABLE, MSG.sendFailed);
  }

  return { challenge, sentTo: maskEmail(user.email), expiresInMinutes: CODE_TTL_MS / 60000 };
};

/** Returns the user once the code matches; every outcome is single-use. */
const verifyChallenge = async (challenge, rawCode) => {
  const code = String(rawCode || '').replace(/\s+/g, '');
  if (typeof challenge !== 'string' || !/^[a-f0-9]{64}$/.test(challenge) || !/^\d{6}$/.test(code)) {
    throw new ApiError(httpStatus.BAD_REQUEST, MSG.enterCode);
  }
  const challengeHash = sha(challenge);

  // Count the attempt first and atomically, so parallel guesses can't exceed it.
  const counted = await User.findOneAndUpdate(
    { twoFactorChallenge: challengeHash, twoFactorExpires: { $gt: new Date() }, twoFactorAttempts: { $lt: MAX_ATTEMPTS } },
    { $inc: { twoFactorAttempts: 1 } },
    { new: true },
  ).select('+twoFactorCode +twoFactorAttempts');

  if (!counted) {
    const pending = await User.findOne({ twoFactorChallenge: challengeHash }).select('+twoFactorAttempts +twoFactorExpires');
    if (pending) await User.updateOne({ _id: pending._id }, { $set: CLEAR });
    const outOfTries = pending && pending.twoFactorExpires > new Date();
    throw new ApiError(outOfTries ? httpStatus.TOO_MANY_REQUESTS : httpStatus.BAD_REQUEST, outOfTries ? MSG.tooMany : MSG.expired);
  }

  const expected = Buffer.from(counted.twoFactorCode || '', 'hex');
  const given = Buffer.from(codeHash(challenge, code), 'hex');
  const matches = expected.length === given.length && crypto.timingSafeEqual(expected, given);

  if (!matches) {
    if (counted.twoFactorAttempts >= MAX_ATTEMPTS) {
      await User.updateOne({ _id: counted._id, twoFactorChallenge: challengeHash }, { $set: CLEAR });
      throw new ApiError(httpStatus.TOO_MANY_REQUESTS, MSG.tooMany);
    }
    throw new ApiError(httpStatus.BAD_REQUEST, MSG.wrong);
  }

  // Consume it: whoever gets here first wins, a replay of the same code fails.
  const consumed = await User.findOneAndUpdate(
    { _id: counted._id, twoFactorChallenge: challengeHash },
    { $set: { ...CLEAR, lastLoggedIn: new Date() } },
    { new: true },
  );
  if (!consumed) throw new ApiError(httpStatus.BAD_REQUEST, MSG.expired);
  return consumed;
};

/** Turn it on or off; the current password is required either way. */
const setEnabled = async (userId, { enabled, password }) => {
  if (typeof enabled !== 'boolean') {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Choose whether to turn two-step sign-in on or off.');
  }
  const user = await User.findById(userId);
  if (!user) throw new ApiError(httpStatus.NOT_FOUND, 'User not found');
  // 400, not 401: the app signs people out on any 401.
  if (!password || !(await user.isPasswordMatch(password))) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Your current password is not correct.');
  }
  if (!!user.twoFactorEnabled === enabled) return user;

  await User.updateOne({ _id: user._id }, { $set: { twoFactorEnabled: enabled, ...CLEAR } });
  user.twoFactorEnabled = enabled;

  // A notice to the inbox, so a change the person didn't make gets noticed.
  emailService.sendTwoFactorChanged(user.email, enabled, user.name).catch(() => {});
  return user;
};

module.exports = { startChallenge, verifyChallenge, setEnabled, maskEmail, MAX_ATTEMPTS, CODE_TTL_MS };
