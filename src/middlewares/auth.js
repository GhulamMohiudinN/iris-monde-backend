const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const httpStatus = require('http-status');
const ApiError = require('../utils/ApiError');
const config = require('../config/config');
const { User, Workspace } = require('../models');

async function verifyJwtToken(payload) {
  try {
    return jwt.verify(payload, config.secrets.jwtSecretKey);
  } catch (err) {
    throw new ApiError(httpStatus.FORBIDDEN, 'Invalid signature');
  }
}

/**
 * True for an account that still points at a workspace which no longer
 * exists — left behind when a workspace is removed by any route other than
 * deleteWorkspaceAndData (which deletes its users too). Such an account must
 * not keep working: to the person who deleted the workspace it is gone.
 * Platform operators belong to no workspace and are never orphaned.
 */
const isOrphaned = (user, workspace) =>
  !!user?.workspaceId && user.userType !== 'owner' && !workspace;

const isSignedBeforePasswordChange = (user, decoded) =>
  !!user?.passwordChangedAt && Number(decoded?.iat) * 1000 < new Date(user.passwordChangedAt).getTime();

const auth = () => async (req, res, next) => {
  try {
    const bearer = req?.headers?.authorization;
    if (!bearer) {
      return next(new ApiError(httpStatus.UNAUTHORIZED, 'Authorization header is required'));
    }

    const token = bearer.split(' ')[1] || '';
    if (!token) {
      return next(new ApiError(httpStatus.BAD_REQUEST, 'Authorization token not found'));
    }

    const decodedUser = await verifyJwtToken(token);
    if (!decodedUser) {
      return next(new ApiError(httpStatus.BAD_REQUEST, 'Token not verified'));
    }
    // A refresh token only renews a session; it is not a key to the API.
    if (decodedUser.typ === 'refresh') {
      return next(new ApiError(httpStatus.UNAUTHORIZED, 'Token expired or invalid'));
    }

    // 401, not 400: the app signs people out only on 401. Answering a deleted
    // account with 400 left any browser or installed app that was already
    // signed in looking signed in, as if the deletion had not happened.
    const user = await User.findById(decodedUser.userId).select('-password');
    if (!user) {
      return next(new ApiError(httpStatus.UNAUTHORIZED, 'This account no longer exists'));
    }

    let workspace = null;
    if (user.workspaceId && mongoose.Types.ObjectId.isValid(user.workspaceId)) {
      workspace = await Workspace.findById(user.workspaceId);
    }

    // Changing or resetting the password signs out every other session, so a
    // leaked or shared login stops working the moment the password changes.
    if (isSignedBeforePasswordChange(user, decodedUser)) {
      return next(new ApiError(httpStatus.UNAUTHORIZED, 'Your password was changed. Please sign in again.'));
    }

    // An account whose workspace has been deleted is a leftover, not a user.
    if (isOrphaned(user, workspace)) {
      return next(new ApiError(httpStatus.UNAUTHORIZED, 'This workspace has been deleted'));
    }

    req.user = user;
    req.userId = new mongoose.Types.ObjectId(user._id);
    req.workspace = workspace;

    next();
  } catch (error) {
    return next(
      new ApiError(
        httpStatus.UNAUTHORIZED,
        error?.message === 'Invalid signature' ? 'Token expired or invalid' : 'Token invalid'
      )
    );
  }
};

/**
 * Who administers a workspace: its owner, or a team member invited with the
 * Admin role.
 *
 * This used to accept userType 'admin' only — the person who created the
 * workspace. But the invite screen offers Admin as a role, and the menu shows
 * Invoicing, Contracts and the rest to anyone with role 'admin'. So a teammate
 * invited as Admin saw every admin feature in the menu and was refused by every
 * one of them. Platform operators stay excluded: they hold no workspace.
 */
const isWorkspaceAdmin = (user) =>
  user?.userType === 'admin' ||
  (user?.userType === 'member' && user?.role === 'admin' && !!user?.workspaceId);

const isSuperAdmin = () => async (req, res, next) => {
  const checkPermission = () => {
    if (isWorkspaceAdmin(req.user)) {
      return next();
    }

    return res.status(httpStatus.FORBIDDEN).send({
      isSuccess: false,
      message: 'you have not permission to do this action',
    });
  };

  if (!req.user) {
    return auth()(req, res, (err) => {
      if (err) {
        return next(err);
      }
      return checkPermission();
    });
  }

  return checkPermission();
};

/**
 * Platform operator guard — the role that creates client companies.
 *
 * Deliberately separate from isSuperAdmin rather than an extension of it. A
 * platform owner belongs to no workspace, so every workspace-scoped route
 * (which all rely on req.user.workspaceId) must keep rejecting them; and a
 * workspace admin must never reach the routes that create or list other
 * companies. Neither role inherits the other.
 */
const isPlatformOwner = () => async (req, res, next) => {
  const checkPermission = () => {
    if (req.user?.userType === 'owner') {
      return next();
    }

    return res.status(httpStatus.FORBIDDEN).send({
      isSuccess: false,
      message: 'you have not permission to do this action',
    });
  };

  if (!req.user) {
    return auth()(req, res, (err) => {
      if (err) {
        return next(err);
      }
      return checkPermission();
    });
  }

  return checkPermission();
};

/**
 * The person who owns the workspace, as opposed to an admin they invited.
 * Reserved for actions an invited admin must not be able to take against the
 * owner — creating a workspace, and deleting one with everyone in it.
 */
const isWorkspaceOwner = () => async (req, res, next) => {
  const checkPermission = () => {
    if (req.user?.userType === 'admin') {
      return next();
    }

    return res.status(httpStatus.FORBIDDEN).send({
      isSuccess: false,
      message: 'Only the owner of this workspace can do that',
    });
  };

  if (!req.user) {
    return auth()(req, res, (err) => {
      if (err) {
        return next(err);
      }
      return checkPermission();
    });
  }

  return checkPermission();
};

/**
 * A user's permission level inside their workspace: 'admin', 'editor',
 * 'viewer', or null for anyone who has no workspace (platform operators,
 * accounts that never finished setup).
 *
 * The workspace owner and any member invited as Admin are both 'admin'.
 */
const effectiveRole = (user) => {
  if (!user?.workspaceId) return null;
  if (isWorkspaceAdmin(user)) return 'admin';
  if (user.userType === 'member' && ['editor', 'viewer'].includes(user.role)) return user.role;
  return null;
};

/**
 * Allows only the listed workspace roles.
 *
 * The roles are described to users on the invite screen — Editor "can create
 * & edit processes but not manage users", Viewer "read-only access to all
 * processes" — and these guards are what make those descriptions true. Before
 * this, every process and template change was admin-only, so an Editor could
 * not do the one thing their role promised, and a Viewer could see only the
 * processes they happened to be assigned to.
 */
const requireRole = (...roles) => async (req, res, next) => {
  const checkPermission = () => {
    if (roles.includes(effectiveRole(req.user))) {
      return next();
    }

    return res.status(httpStatus.FORBIDDEN).send({
      isSuccess: false,
      message: 'Your role does not allow this action',
    });
  };

  if (!req.user) {
    return auth()(req, res, (err) => {
      if (err) {
        return next(err);
      }
      return checkPermission();
    });
  }

  return checkPermission();
};

module.exports = auth;
module.exports.isSignedBeforePasswordChange = isSignedBeforePasswordChange;
module.exports.isSuperAdmin = isSuperAdmin;
module.exports.effectiveRole = effectiveRole;
module.exports.requireRole = requireRole;
module.exports.isWorkspaceAdmin = isWorkspaceAdmin;
module.exports.isOrphaned = isOrphaned;
module.exports.isWorkspaceOwner = isWorkspaceOwner;
module.exports.isPlatformOwner = isPlatformOwner;
