const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const USERS_PATH = path.join(__dirname, "../data/users.json");
const OVERRIDES_PATH = path.join(__dirname, "../data/password-overrides.json");
const MIN_PASSWORD_LENGTH = 8;

function getSecret() {
  return process.env.AUTH_SECRET || "smorx-advance-search-dev-secret";
}

function hashPassword(password) {
  return crypto
    .createHmac("sha256", getSecret())
    .update(String(password))
    .digest("hex");
}

function normalizeRole(role, fallback = "user") {
  const normalized = String(role || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_");
  return /^[a-z0-9][a-z0-9_-]{0,31}$/.test(normalized) ? normalized : fallback;
}

function loadOverrides() {
  try {
    if (!fs.existsSync(OVERRIDES_PATH)) return {};
    const raw = JSON.parse(fs.readFileSync(OVERRIDES_PATH, "utf8"));
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

function saveOverrides(overrides) {
  const dir = path.dirname(OVERRIDES_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(OVERRIDES_PATH, JSON.stringify(overrides, null, 2));
}

function applyPasswordState(user) {
  const override = loadOverrides()[user.id];
  if (!override) return user;
  return {
    ...user,
    passwordHash: override.passwordHash || user.passwordHash,
    mustChangePassword:
      override.mustChangePassword !== undefined
        ? Boolean(override.mustChangePassword)
        : Boolean(user.mustChangePassword),
  };
}

function builtinUsers() {
  return [
    {
      id: "superadmin",
      username: process.env.SUPER_ADMIN_USERNAME || "superadmin",
      passwordHash: hashPassword(process.env.SUPER_ADMIN_PASSWORD || "SuperAdmin@123"),
      role: "superadmin",
      displayName: "Super Admin",
      builtIn: true,
    },
    {
      id: "admin",
      username: process.env.ADMIN_USERNAME || "admin",
      passwordHash: hashPassword(process.env.ADMIN_PASSWORD || "Admin@123"),
      role: "admin",
      displayName: "Administrator",
      builtIn: true,
    },
    {
      id: "user",
      username: process.env.USER_USERNAME || "user",
      passwordHash: hashPassword(process.env.USER_PASSWORD || "User@123"),
      role: "user",
      displayName: "Standard User",
      builtIn: true,
    },
  ].map(applyPasswordState);
}

function loadCustomUsers() {
  try {
    if (!fs.existsSync(USERS_PATH)) return [];
    const raw = JSON.parse(fs.readFileSync(USERS_PATH, "utf8"));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function saveCustomUsers(users) {
  const dir = path.dirname(USERS_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(USERS_PATH, JSON.stringify(users, null, 2));
}

function getUsers() {
  return [...builtinUsers(), ...loadCustomUsers().map(applyPasswordState)];
}

function persistPassword(user, passwordHash, mustChangePassword) {
  if (!user) return;
  if (user.builtIn) {
    const overrides = loadOverrides();
    overrides[user.id] = {
      passwordHash,
      mustChangePassword: Boolean(mustChangePassword),
    };
    saveOverrides(overrides);
    return;
  }
  const custom = loadCustomUsers();
  const idx = custom.findIndex((item) => String(item.id) === String(user.id));
  if (idx < 0) return;
  custom[idx] = {
    ...custom[idx],
    passwordHash,
    mustChangePassword: Boolean(mustChangePassword),
    updatedAt: new Date().toISOString(),
  };
  saveCustomUsers(custom);
}

function setUserPassword(userId, newPassword, mustChangePassword) {
  const password = String(newPassword || "");
  if (password.length < MIN_PASSWORD_LENGTH) {
    return { ok: false, error: `New password must be at least ${MIN_PASSWORD_LENGTH} characters` };
  }
  const user = getUsers().find((item) => String(item.id) === String(userId));
  if (!user) return { ok: false, error: "User not found" };
  persistPassword(user, hashPassword(password), mustChangePassword);
  return { ok: true, user: sanitizeUser({ ...user, mustChangePassword: Boolean(mustChangePassword) }) };
}

function changePassword(actor, currentPassword, newPassword) {
  if (!actor?.id) return { ok: false, error: "Authentication required" };
  const user = getUsers().find((item) => String(item.id) === String(actor.id));
  if (!user || user.passwordHash !== hashPassword(currentPassword)) {
    return { ok: false, error: "Current password is incorrect" };
  }
  const next = String(newPassword || "");
  if (next.length < MIN_PASSWORD_LENGTH) {
    return { ok: false, error: `New password must be at least ${MIN_PASSWORD_LENGTH} characters` };
  }
  persistPassword(user, hashPassword(next), false);
  if (user.kind === "engineer") {
    const licenseService = require("./licenseService");
    if (typeof licenseService.syncEngineerPassword === "function") {
      licenseService.syncEngineerPassword(user.username, hashPassword(next), false);
    }
  }
  return { ok: true, user: sanitizeUser({ ...user, passwordHash: hashPassword(next), mustChangePassword: false }) };
}

function resetManagedUserPassword(userId, temporaryPassword, actor) {
  const target = getUsers().find((item) => String(item.id) === String(userId));
  if (!canManageUser(actor, target)) {
    return { ok: false, error: "You do not have permission to reset this account" };
  }
  if (target.builtIn) {
    return { ok: false, error: "Built-in accounts change password after sign-in" };
  }
  const result = setUserPassword(target.id, temporaryPassword, true);
  if (!result.ok) return result;
  if (target.kind === "engineer") {
    const licenseService = require("./licenseService");
    if (typeof licenseService.syncEngineerPassword === "function") {
      licenseService.syncEngineerPassword(target.username, hashPassword(temporaryPassword), true);
    }
  }
  return {
    ok: true,
    username: target.username,
    temporaryPassword: String(temporaryPassword),
    mustChangePassword: true,
  };
}

function sanitizeUser(user) {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    displayName: user.displayName,
    builtIn: Boolean(user.builtIn),
    kind: user.kind || (user.builtIn ? "platform" : "user"),
    mustChangePassword: Boolean(user.mustChangePassword),
    requireDevice: Boolean(user.requireDevice),
    activated: user.activated !== undefined ? Boolean(user.activated) : true,
    licenseKey: user.licenseKey || "",
    customerId: user.customerId || "",
  };
}

function findRawUser(username) {
  const name = String(username || "").trim().toLowerCase();
  return getUsers().find((u) => String(u.username || "").toLowerCase() === name) || null;
}

function signToken(user) {
  const payload = {
    ...sanitizeUser(user),
    exp: Date.now() + SESSION_TTL_MS,
  };
  const data = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", getSecret()).update(data).digest("hex");
  return `${data}.${sig}`;
}

function login(username, password, opts = {}) {
  const user = findRawUser(username);
  if (!user || user.passwordHash !== hashPassword(password)) {
    return { ok: false, error: "Invalid username or password" };
  }

  if (user.kind === "engineer" || user.requireDevice) {
    // Lazy require avoids circular init issues with licenseService.
    const licenseService = require("./licenseService");
    const gate = licenseService.checkDeviceGate(
      user,
      opts.deviceId || opts.device_id,
      opts.hostName || opts.host_name || opts.hostname
    );
    if (!gate.ok) return gate;
  }

  return completeLogin(user.username);
}

function completeLogin(username) {
  const user = getUsers().find((u) => u.username === String(username || "").trim());
  if (!user) return { ok: false, error: "User not found" };

  const token = signToken(user);
  const sessionUser = sanitizeUser(user);
  return {
    ok: true,
    token,
    user: sessionUser,
    expiresAt: Date.now() + SESSION_TTL_MS,
  };
}

function verifyCredentials(username, password) {
  const user = getUsers().find((u) => u.username === String(username || "").trim());
  if (!user || user.passwordHash !== hashPassword(password)) {
    return { ok: false, error: "Invalid username or password" };
  }
  return { ok: true, user: sanitizeUser(user) };
}

function createUser({ username, displayName, role, password }, actor) {
  const name = String(username || "").trim().toLowerCase();
  const label = String(displayName || "").trim() || name;
  const userRole = normalizeRole(role);
  const tempPassword = String(password || "").trim();

  if (!isAdmin(actor)) {
    return { ok: false, error: "Admin access required to create accounts" };
  }
  if (userRole === "superadmin" || (userRole === "admin" && !isSuperAdmin(actor))) {
    return { ok: false, error: "Only a Super Admin can create Admin accounts" };
  }

  if (!name || name.length < 2) {
    return { ok: false, error: "Username must be at least 2 characters" };
  }
  if (!/^[a-z0-9._@+-]+$/i.test(name)) {
    return { ok: false, error: "Username may only contain letters, numbers, and . _ @ + -" };
  }
  if (tempPassword.length < 6) {
    return { ok: false, error: "Temporary password must be at least 6 characters" };
  }
  if (getUsers().some((u) => u.username.toLowerCase() === name)) {
    return { ok: false, error: "Username already exists" };
  }

  const custom = loadCustomUsers();
  const user = {
    id: `u_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`,
    username: name,
    displayName: label,
    role: userRole,
    passwordHash: hashPassword(tempPassword),
    builtIn: false,
    mustChangePassword: true,
    customerId: actor.customerId || "",
    createdAt: new Date().toISOString(),
  };
  custom.push(user);
  saveCustomUsers(custom);

  return {
    ok: true,
    user: sanitizeUser(user),
    temporaryPassword: tempPassword,
  };
}

function canManageUser(actor, target) {
  if (!isAdmin(actor) || !target) return false;
  if (isSuperAdmin(actor)) return true;
  if (target.builtIn || String(target.id) === String(actor.id)) return false;
  if (["admin", "superadmin"].includes(target.role)) return false;
  return String(target.customerId || "") === String(actor.customerId || "");
}

function getUsersForAdmin(actor) {
  const users = getUsers();
  if (isSuperAdmin(actor)) return users.map(sanitizeUser);
  if (!isAdmin(actor)) return [];
  return users
    .filter((user) =>
      String(user.customerId || "") === String(actor.customerId || "") &&
      !user.builtIn &&
      (!(["admin", "superadmin"].includes(user.role)) || String(user.id) === String(actor.id))
    )
    .map(sanitizeUser);
}

function deleteUser(userId, actor) {
  const id = String(userId || "");
  if (builtinUsers().some((u) => u.id === id)) {
    return { ok: false, error: "Built-in accounts cannot be deleted" };
  }
  const target = getUsers().find((user) => String(user.id) === id);
  if (!canManageUser(actor, target)) {
    return { ok: false, error: "You do not have permission to remove this account" };
  }
  const custom = loadCustomUsers();
  const next = custom.filter((u) => u.id !== id);
  if (next.length === custom.length) {
    return { ok: false, error: "User not found" };
  }
  saveCustomUsers(next);
  return { ok: true };
}

function upsertEngineerUser(fields = {}) {
  const username = String(fields.username || "").trim().toLowerCase();
  if (!username) return { ok: false, error: "Engineer email is required." };

  const custom = loadCustomUsers();
  const idx = custom.findIndex(
    (u) => u.id === fields.id || String(u.username || "").toLowerCase() === username
  );
  const next = {
    id: fields.id || `e_${crypto.randomBytes(6).toString("hex")}`,
    username,
    displayName: String(fields.displayName || username).trim(),
    role: normalizeRole(fields.role),
    passwordHash: fields.passwordHash,
    builtIn: false,
    kind: "engineer",
    customerId: fields.customerId || "",
    licenseKey: fields.licenseKey || "",
    deviceId: fields.deviceId || "",
    hostName: fields.hostName || "",
    requireDevice: Boolean(fields.requireDevice),
    activated: Boolean(fields.activated),
    mustChangePassword: fields.mustChangePassword !== false,
    installPasswordHash: fields.installPasswordHash || "",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  if (idx >= 0) {
    next.createdAt = custom[idx].createdAt || next.createdAt;
    if (!fields.passwordHash) next.passwordHash = custom[idx].passwordHash;
    custom[idx] = { ...custom[idx], ...next };
  } else {
    if (!next.passwordHash) {
      return { ok: false, error: "Password hash required for new engineer." };
    }
    custom.push(next);
  }
  saveCustomUsers(custom);
  return { ok: true, user: sanitizeUser(next) };
}

function logout(_token) {
  /* stateless tokens — client clears localStorage */
}

function validateToken(token) {
  if (!token || !token.includes(".")) return null;

  const dot = token.lastIndexOf(".");
  const data = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!data || !sig) return null;

  const expected = crypto.createHmac("sha256", getSecret()).update(data).digest("hex");
  if (sig !== expected) return null;

  try {
    const payload = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
    if (!payload.exp || Date.now() > payload.exp) return null;
    const currentUser = getUsers().find((user) =>
      payload.id
        ? String(user.id) === String(payload.id)
        : String(user.username || "").toLowerCase() === String(payload.username || "").toLowerCase()
    );
    return currentUser ? sanitizeUser(currentUser) : null;
  } catch {
    return null;
  }
}

function isSuperAdmin(user) {
  return user?.role === "superadmin";
}

function isAdmin(user) {
  return user?.role === "superadmin" || user?.role === "admin";
}

function canApprove(user) {
  return isAdmin(user);
}

function canDelete(user) {
  return isAdmin(user);
}

function canGovern(user) {
  return isAdmin(user);
}

function getRolePermissions(user) {
  const { ROLES } = require("../config/aiExamples");
  return ROLES[user?.role] || ROLES.user;
}

module.exports = {
  login,
  completeLogin,
  verifyCredentials,
  createUser,
  deleteUser,
  upsertEngineerUser,
  logout,
  validateToken,
  sanitizeUser,
  isSuperAdmin,
  isAdmin,
  canApprove,
  canDelete,
  canGovern,
  getRolePermissions,
  normalizeRole,
  getUsers: () => getUsers().map(sanitizeUser),
  getRawUsers: () => getUsers(),
  getUsersForAdmin,
  canManageUser,
  findRawUser,
  changePassword,
  setUserPassword,
  resetManagedUserPassword,
  hashPassword,
  MIN_PASSWORD_LENGTH,
};
