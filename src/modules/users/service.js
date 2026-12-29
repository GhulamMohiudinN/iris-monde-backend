const httpStatus = require('http-status');
const { User, Workspace } = require('../../models');
const ApiError = require('../../utils/ApiError');
const config = require('../../config/config');
const crypto = require('crypto');
const emailService = require('../../services/email.service');
const jwt = require('jsonwebtoken');
const { tokenTypes } = require('../../config/tokens');

// ─── Token lifetimes ─────────────────────────────────────────────────────────
// Treated as floors, not plain defaults, deliberately: the expiry checks below
// were disabled for a long time, so the configured values (10 minutes) were
// never a real policy — nothing enforced them. Now that they're enforced, a
// 10-minute window would actively break users:
//   • the signup screen promises "the verification link will expire in 24 hours"
//   • an expired invite strands the invitee, because inviteTeamMember refuses
//     to re-invite an email that already exists
// Raising these via env still works; lowering them below the floor does not.
const mongoose = require('mongoose');
const MINUTE = 60 * 1000;
const VERIFY_EMAIL_WINDOW_MINUTES = Math.max(
    Number(config.jwt.verifyEmailExpirationMinutes) || 0,
    24 * 60,
);
const RESET_PASSWORD_WINDOW_MINUTES = Math.max(
    Number(config.jwt.resetPasswordExpirationMinutes) || 0,
    60,
);
const INVITATION_WINDOW_MINUTES = 7 * 24 * 60;

async function generateToken(payload) {
    const token = jwt.sign(payload, config.secrets.jwtSecretKey, {
        expiresIn: config.secrets.jwtTokenExp,
    });
    return token;
}

async function generateRefreshToken(payload) {
    const token = jwt.sign({ ...payload, typ: 'refresh' }, config.secrets.jwtSecretKey, {
        expiresIn: config.secrets.jwtRefreshExp,
    });
    return token;
}

const generateUniqueUsername = async (name = 'user') => {
    const base = (name || 'user')
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '') || 'user';

    let candidate = base;
    let attempt = 0;

    while (await User.findOne({ username: candidate })) {
        attempt += 1;
        candidate = `${base}_${Math.floor(1000 + Math.random() * 9000)}`;
        if (attempt > 20) {
            candidate = `${base}_${Date.now()}`;
            break;
        }
    }

    return candidate;
};

const createUser = async (userBody) => {
    const { email } = userBody;
    if (await User.isEmailTaken(email)) {
        throw new ApiError(httpStatus.BAD_REQUEST, 'Email already taken');
    }
    return User.create(userBody);
};

const createSignUpUser = async ({ email, name, password }) => {
    const existing = await User.findOne({ email });

    if (existing) {
        // Already fully onboarded — nothing to resume, just sign in.
        if (existing.workspaceId) {
            throw new ApiError(httpStatus.BAD_REQUEST, 'An account with this email already exists. Please sign in.');
        }

        // Verified but the workspace-setup wizard was never finished (tab
        // closed, browser crashed, etc.) — the account and password already
        // work, so send them to sign in and resume instead of signing up again.
        if (existing.isEmailVerified) {
            throw new ApiError(httpStatus.BAD_REQUEST, 'This email is already verified. Please sign in to finish setting up your workspace.');
        }

        // Signed up but never clicked the verification link — safe to let
        // them resume: overwrite the stale, unverified record instead of
        // permanently blocking the email forever.
        const resetToken = crypto.randomBytes(32).toString('hex');
        const resetTokenExpiry = new Date(Date.now() + VERIFY_EMAIL_WINDOW_MINUTES * MINUTE);

        existing.name = name;
        existing.password = password;
        existing.resetToken = resetToken;
        existing.resetTokenExpiry = resetTokenExpiry;
        await existing.save();

        await emailService.sendVerificationEmail(email, resetToken);

        return {
            id: existing._id,
            name: existing.name,
            email: existing.email,
            username: existing.username,
            isEmailVerified: existing.isEmailVerified,
        };
    }

    const username = await generateUniqueUsername(name);
    const resetToken = crypto.randomBytes(32).toString('hex');
    const resetTokenExpiry = new Date(Date.now() + VERIFY_EMAIL_WINDOW_MINUTES * MINUTE);

    const user = await User.create({
        name,
        email,
        password,
        username,
        userType: 'admin',
        isEmailVerified: false,
        workspaceId: null,
        invitationStatus: 'accepted',
        resetToken,
        resetTokenExpiry,
    });

    await emailService.sendVerificationEmail(email, resetToken);

    return {
        id: user._id,
        name: user.name,
        email: user.email,
        username: user.username,
        isEmailVerified: user.isEmailVerified,
    };
};

const verifyEmailToken = async (token) => {
    const user = await User.findOne({
        resetToken: token,
        resetTokenExpiry: { $gt: new Date() },
    });

    if (!user) {
        throw new ApiError(httpStatus.BAD_REQUEST, 'Invalid or expired verification token');
    }

    user.isEmailVerified = true;
    user.resetToken = '';
    user.resetTokenExpiry = null;
    user.lastActive = new Date();
    await user.save();

    return buildAuthResponse(user);
};

const buildAuthResponse = async (user) => {
    const tokenContext = {
        username: user.username,
        email: user.email,
        userId: user._id,
    };

    const jwtToken = await generateToken(tokenContext);
    const refreshToken = await generateRefreshToken(tokenContext);
    const tokenPayload = jwt.decode(jwtToken);
    const refreshPayload = jwt.decode(refreshToken);

    return {
        user: {
            id: user._id,
            name: user.name,
            email: user.email,
            username: user.username,
            isEmailVerified: user.isEmailVerified,
            userType: user.userType,
            role: user.role,
            workspaceId: user.workspaceId,
            invitationStatus: user.invitationStatus,
            twoFactorEnabled: !!user.twoFactorEnabled,
        },
        token: jwtToken,
        refreshToken,
        tokenExpiresAt: new Date(tokenPayload.exp * 1000),
        refreshTokenExpiresAt: new Date(refreshPayload.exp * 1000),
    };
};

/**
 * Swap a refresh token for a new session. Only a token marked as a refresh
 * token is accepted, and only while its account still exists, still has its
 * workspace and has not changed its password since the token was issued.
 */
const refreshSession = async (refreshToken) => {
    const { isOrphaned, isSignedBeforePasswordChange } = require('../../middlewares/auth');
    const expired = () => new ApiError(httpStatus.UNAUTHORIZED, 'Token expired or invalid');
    let decoded;
    try {
        decoded = jwt.verify(String(refreshToken || ''), config.secrets.jwtSecretKey);
    } catch {
        throw expired();
    }
    if (decoded?.typ !== 'refresh' || !mongoose.Types.ObjectId.isValid(decoded.userId)) throw expired();
    const user = await User.findById(decoded.userId);
    if (!user || isSignedBeforePasswordChange(user, decoded)) throw expired();
    const { Workspace } = require('../../models');
    const workspace = user.workspaceId ? await Workspace.findById(user.workspaceId) : null;
    if (isOrphaned(user, workspace)) throw expired();
    return { ...(await buildAuthResponse(user)), workspace };
};

const getUserById = async (id) => {
    return User.findById(id);
};

const getUserByEmail = async (email, includePassword = false) => {
    const query = User.findOne({ email });
    if (includePassword) {
        query.select('+password');
    }
    return query;
};

const updateUserById = async (userId, updateBody) => {
    const user = await getUserById(userId);
    if (!user) {
        throw new ApiError(httpStatus.NOT_FOUND, 'User not found');
    }
    if (updateBody.email && (await User.isEmailTaken(updateBody.email, userId))) {
        throw new ApiError(httpStatus.BAD_REQUEST, 'Email already taken');
    }

    // This function assigns whatever it is handed, so the only thing standing
    // between a request body and the platform role is the Joi schema on each
    // route that calls it. That is one forgotten stripUnknown away from a
    // privilege escalation, so the rule lives here too, next to the write.
    // Granting 'owner' is script-only — see scripts/createPlatformOwner.js.
    const { userType, role, ...safeUpdate } = updateBody;
    if (userType !== undefined && userType !== user.userType) {
        throw new ApiError(httpStatus.FORBIDDEN, 'userType cannot be changed through this API');
    }
    // Role now carries real permission — a member with role 'admin' administers
    // the workspace — so a user setting their own role would be a Viewer making
    // themselves an Admin. Roles are changed only by a workspace admin, through
    // updateTeamMemberBySuperAdmin, which never comes through here.
    if (role !== undefined && role !== user.role) {
        throw new ApiError(httpStatus.FORBIDDEN, 'Your role can only be changed by a workspace admin');
    }

    Object.assign(user, safeUpdate);
    await user.save();
    return user;
};

const createForgotPasswordToken = async (email) => {
    const user = await User.findOne({ email });
    if (!user) {
        throw new ApiError(httpStatus.NOT_FOUND, 'User not found');
    }

    const resetToken = crypto.randomBytes(32).toString('hex');
    user.resetToken = resetToken;
    user.resetTokenExpiry = new Date(Date.now() + RESET_PASSWORD_WINDOW_MINUTES * MINUTE);
    await user.save();

    return {
        user,
        resetToken,
    };
};

const resetPasswordByToken = async ({ token, password }) => {
    const user = await User.findOne({
        resetToken: token,
        resetTokenExpiry: { $gt: new Date() },
    });

    if (!user) {
        throw new ApiError(httpStatus.BAD_REQUEST, 'Invalid or expired reset token');
    }

    user.password = password;
    user.resetToken = '';
    user.resetTokenExpiry = null;
    user.lastActive = new Date();
    // Clears any brute-force lock. The lockout message tells the user a reset
    // will get them back in sooner, which has to actually be true — and someone
    // holding a valid reset token has proved control of the mailbox anyway.
    user.failedLoginAttempts = 0;
    user.lockedUntil = null;
    // Following a reset link proves control of the mailbox, which is the only
    // thing email verification ever established. Marking it here is not a
    // shortcut, it is the same proof arriving by a different route — and it is
    // now the only route: verification emails were sent solely by public
    // sign-up, which is closed, so without this an unverified account can never
    // become verified and its owner is locked out permanently.
    user.isEmailVerified = true;
    await user.save();

    return {
        id: user._id,
        email: user.email,
    };
};

const getUsersByWorkspaceId = async ({ workspaceId, page = 1, limit = 10, role, search }) => {
    const filter = { workspaceId };
    if (role) filter.role = role;
    if (search) {
        filter.$or = [
            { name: { $regex: search, $options: 'i' } },
            { email: { $regex: search, $options: 'i' } },
        ];
    }

    const skip = (page - 1) * limit;

    const [users, total, analyticsRaw] = await Promise.all([
        User.find(filter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .select('-password -resetToken -resetTokenExpiry')
            .lean(),
        User.countDocuments(filter),
        User.aggregate([
            { $match: { workspaceId } },
            { $group: { _id: '$role', count: { $sum: 1 } } },
        ]),
    ]);

    const roleCounts = analyticsRaw.reduce((acc, { _id, count }) => {
        if (_id) acc[_id] = count;
        return acc;
    }, {});

    const analytics = {
        total: Object.values(roleCounts).reduce((s, c) => s + c, 0),
        admins: roleCounts['admin'] || 0,
        editors: roleCounts['editor'] || 0,
        viewers: roleCounts['viewer'] || 0,
    };

    return {
        users,
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        analytics,
    };
};

/**
 * Removes a team member from the caller's own workspace.
 *
 * This used to delete whatever user id it was given. Nothing checked that the
 * target belonged to the caller's workspace, so an admin of one company could
 * delete users of another — their administrators included — or the platform
 * operator, or the owner of their own workspace. A user outside the caller's
 * workspace is reported as not found, so the response does not confirm that
 * the id exists somewhere else.
 */
const deleteUserById = async (userId, actor) => {
    if (!actor?.workspaceId) {
        throw new ApiError(httpStatus.FORBIDDEN, 'You do not belong to a workspace');
    }

    const user = await User.findOne({ _id: userId, workspaceId: actor.workspaceId });
    if (!user) {
        throw new ApiError(httpStatus.NOT_FOUND, 'User not found');
    }
    if (String(user._id) === String(actor._id)) {
        throw new ApiError(httpStatus.BAD_REQUEST, 'You cannot remove yourself from the workspace');
    }
    if (user.userType !== 'member') {
        throw new ApiError(httpStatus.FORBIDDEN, 'The owner of a workspace cannot be removed from it');
    }

    await User.deleteOne({ _id: user._id });

    // Offboarding: once someone is removed, nothing should keep reaching them.
    // Required here, not at the top, to avoid a load-order cycle with models.
    const { IrisReportingRequirement } = require('../irisReporting/model');
    const { Step } = require('../step/model');
    const { Process } = require('../process/model');
    const { Notification } = require('../notification/model');
    const scoped = { workspaceId: actor.workspaceId };

    const [obligations] = await Promise.all([
        // The daily job emails ownerEmail, so a departed owner would keep
        // receiving reminders (with obligation titles) at their own address.
        // The owner name is kept so admins can see whose work to reassign.
        user.email
            ? IrisReportingRequirement.updateMany(
                { ...scoped, ownerEmail: String(user.email).toLowerCase() },
                { $set: { ownerEmail: '' } }
            )
            : { modifiedCount: 0 },
        Step.updateMany({ ...scoped, assignee: user._id }, { $set: { assignee: null } }),
        Process.updateMany({ ...scoped, assignees: user._id }, { $pull: { assignees: user._id } }),
        Notification.deleteMany({ userId: user._id }),
    ]);

    return { id: userId, obligationsUnassigned: obligations.modifiedCount || 0 };
};

const inviteTeamMember = async ({ adminUser, payload }) => {
    if (!adminUser?.workspaceId) {
        throw new ApiError(httpStatus.BAD_REQUEST, 'Admin workspace not found');
    }

    const existing = await User.findOne({ email: payload.email });
    const invitationToken = crypto.randomBytes(32).toString('hex');
    const resetTokenExpiry = new Date(Date.now() + INVITATION_WINDOW_MINUTES * MINUTE);

    // Re-invite: the invite was never accepted (link expired, email lost, typo
    // in the role). Without this, the email is permanently unusable — the check
    // below would reject it forever and the person could never be invited again.
    if (existing) {
        const isResendable =
            existing.userType === 'member' &&
            existing.invitationStatus === 'pending' &&
            String(existing.workspaceId || '') === String(adminUser.workspaceId);

        if (!isResendable) {
            throw new ApiError(httpStatus.BAD_REQUEST, 'Email already taken');
        }

        existing.name = payload.name;
        existing.role = payload.role;
        if (payload.rate !== undefined) existing.rate = payload.rate;
        existing.resetToken = invitationToken;
        existing.resetTokenExpiry = resetTokenExpiry;
        await existing.save();

        const existingWorkspace = await Workspace.findById(adminUser.workspaceId).select('companyName userName');
        await emailService.sendAddMemberInvitation({
            to: existing.email,
            adminName: adminUser.name || 'Admin',
            workspaceName: existingWorkspace?.companyName || existingWorkspace?.userName || 'Workspace',
            token: invitationToken,
        });
        existing.invitationSentAt = new Date();
        await existing.save();

        return {
            id: existing._id,
            name: existing.name,
            email: existing.email,
            username: existing.username,
            role: existing.role,
            rate: existing.rate,
            userType: existing.userType,
            workspaceId: existing.workspaceId,
            isEmailVerified: existing.isEmailVerified,
            invitationStatus: existing.invitationStatus,
        };
    }

    const username = await generateUniqueUsername(payload.name);

    const invitedMember = await User.create({
        name: payload.name,
        email: payload.email,
        role: payload.role,
        rate: payload.rate ?? 0,
        username,
        password: '12345678As',
        isEmailVerified: false,
        userType: 'member',
        invitationStatus: 'pending',
        workspaceId: adminUser.workspaceId,
        resetToken: invitationToken,
        resetTokenExpiry,
    });

    const workspace = await Workspace.findById(adminUser.workspaceId).select('companyName userName');

    await emailService.sendAddMemberInvitation({
        to: invitedMember.email,
        adminName: adminUser.name || 'Admin',
        workspaceName: workspace?.companyName || workspace?.userName || 'Workspace',
        token: invitationToken,
    });
    invitedMember.invitationSentAt = new Date();
    await invitedMember.save();

    return {
        id: invitedMember._id,
        name: invitedMember.name,
        email: invitedMember.email,
        username: invitedMember.username,
        role: invitedMember.role,
        rate: invitedMember.rate,
        userType: invitedMember.userType,
        workspaceId: invitedMember.workspaceId,
        isEmailVerified: invitedMember.isEmailVerified,
        invitationStatus: invitedMember.invitationStatus,
    };
};

/**
 * Sends a pending member a fresh invitation from the Users list.
 *
 * Re-inviting was possible before only by typing the same person into Add
 * member again, which nobody would guess. A new token is minted each time, so
 * an expired link becomes usable again and the previous one stops working.
 */
const resendMemberInvitation = async ({ adminUser, memberId }) => {
    if (!adminUser?.workspaceId) {
        throw new ApiError(httpStatus.BAD_REQUEST, 'Admin workspace not found');
    }
    const member = mongoose.isValidObjectId(memberId) ? await User.findById(memberId) : null;
    if (!member || String(member.workspaceId || '') !== String(adminUser.workspaceId) || member.userType !== 'member') {
        throw new ApiError(httpStatus.NOT_FOUND, 'Team member not found');
    }
    if (member.invitationStatus !== 'pending') {
        throw new ApiError(httpStatus.BAD_REQUEST, `${member.email} has already joined the workspace.`);
    }

    member.resetToken = crypto.randomBytes(32).toString('hex');
    member.resetTokenExpiry = new Date(Date.now() + INVITATION_WINDOW_MINUTES * MINUTE);
    await member.save();

    const workspace = await Workspace.findById(adminUser.workspaceId).select('companyName userName');
    await emailService.sendAddMemberInvitation({
        to: member.email,
        adminName: adminUser.name || 'Admin',
        workspaceName: workspace?.companyName || workspace?.userName || 'Workspace',
        token: member.resetToken,
    });
    member.invitationSentAt = new Date();
    await member.save();

    return { id: member._id, email: member.email, invitationSentAt: member.invitationSentAt };
};

const updateTeamMemberBySuperAdmin = async ({ adminUser, memberId, payload }) => {
    if (!adminUser?.workspaceId) {
        throw new ApiError(httpStatus.BAD_REQUEST, 'Admin workspace not found');
    }

    const member = await User.findById(memberId);
    if (!member) {
        throw new ApiError(httpStatus.NOT_FOUND, 'Team member not found');
    }

    if (String(member.workspaceId || '') !== String(adminUser.workspaceId)) {
        throw new ApiError(httpStatus.FORBIDDEN, 'You can only update members from your workspace');
    }

    if (member.userType !== 'member') {
        throw new ApiError(httpStatus.BAD_REQUEST, 'Only member users can be updated from this API');
    }

    member.name = payload.name;
    member.role = payload.role;
    if (payload.rate !== undefined) {
        member.rate = payload.rate;
    }
    await member.save();

    return {
        id: member._id,
        name: member.name,
        email: member.email,
        username: member.username,
        role: member.role,
        rate: member.rate,
        userType: member.userType,
        workspaceId: member.workspaceId,
        invitationStatus: member.invitationStatus,
    };
};

const acceptInvitationByToken = async ({ token, password }) => {
    const user = await User.findOne({
        resetToken: token,
        resetTokenExpiry: { $gt: new Date() },
        // 'admin' is included because a client company's first administrator is
        // now invited the same way a team member is, and would otherwise be
        // unable to accept their own invitation. 'owner' stays excluded: the
        // platform role is only ever granted by script, never by a link.
        userType: { $in: ['member', 'admin'] },
    });

    if (!user) {
        throw new ApiError(httpStatus.BAD_REQUEST, 'Invalid or expired invitation token');
    }

    user.password = password;
    user.isEmailVerified = true;
    user.invitationStatus = 'accepted';
    user.resetToken = '';
    user.resetTokenExpiry = null;
    user.lastActive = new Date();
    await user.save();

    await require('../notification/service').notifyWorkspaceAdmins({
        workspaceId: user.workspaceId,
        excludeUserId: user._id,
        type: 'invitation_accepted',
        title: `${user.name || user.email} joined the workspace`,
        message: user.email,
        link: '/users',
    });

    return {
        id: user._id,
        name: user.name,
        email: user.email,
        username: user.username,
        role: user.role,
        rate: user.rate,
        isEmailVerified: user.isEmailVerified,
        invitationStatus: user.invitationStatus,
        workspaceId: user.workspaceId,
        userType: user.userType,
    };
};

const changeUserPassword = async (userId, { oldPassword, newPassword }) => {
    const user = await getUserById(userId);
    if (!user) {
        throw new ApiError(httpStatus.NOT_FOUND, 'User not found');
    }

    if (!(await user.isPasswordMatch(oldPassword))) {
        throw new ApiError(httpStatus.UNAUTHORIZED, 'Incorrect old password');
    }

    user.password = newPassword;
    await user.save();

    return user;
};

module.exports = {
    createSignUpUser,
    generateUniqueUsername,
    verifyEmailToken,
    createUser,
    getUserById,
    getUserByEmail,
    updateUserById,
    createForgotPasswordToken,
    resetPasswordByToken,
    getUsersByWorkspaceId,
    buildAuthResponse,
    refreshSession,
    deleteUserById,
    inviteTeamMember,
    updateTeamMemberBySuperAdmin,
    resendMemberInvitation,
    acceptInvitationByToken,
    changeUserPassword,
};
