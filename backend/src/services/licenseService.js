const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const authService = require("./authService");

const STORE_PATH = path.join(__dirname, "../data/customers.json");
let memoryStore = null;

function getSecret() {
  return process.env.AUTH_SECRET || "smorx-advance-search-dev-secret";
}

function hashPassword(password) {
  return crypto
    .createHmac("sha256", getSecret())
    .update(String(password))
    .digest("hex");
}

function readStoreFile() {
  try {
    if (!fs.existsSync(STORE_PATH)) return { customers: [] };
    const raw = JSON.parse(fs.readFileSync(STORE_PATH, "utf8"));
    return { customers: Array.isArray(raw.customers) ? raw.customers : [] };
  } catch {
    return { customers: [] };
  }
}

function writeStoreFile(store) {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify({ customers: store.customers || [] }, null, 2));
}

function hydrateFromUsersIfEmpty(store) {
  if ((store.customers || []).length) return store;
  const engineers = (authService.getRawUsers ? authService.getRawUsers() : []).filter(
    (user) => user.kind === "engineer" && user.licenseKey
  );
  if (!engineers.length) return store;

  const byLicense = new Map();
  for (const user of engineers) {
    const licenseKey = String(user.licenseKey || "").trim();
    if (!licenseKey) continue;
    if (!byLicense.has(licenseKey)) {
      byLicense.set(licenseKey, {
        customerId: user.customerId || `c_${crypto.randomBytes(6).toString("hex")}`,
        companyName: user.companyName || licenseKey,
        licenseKey,
        installPasswordHash: user.installPasswordHash || "",
        deviceId: user.deviceId || "",
        hostName: user.hostName || "",
        requireDevice: user.requireDevice !== false,
        createdAt: user.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        engineers: [],
      });
    }
    const customer = byLicense.get(licenseKey);
    customer.engineers.push({
      engineerId: user.id,
      fullName: user.displayName || user.username,
      email: String(user.username || "").toLowerCase(),
      passwordHash: user.passwordHash,
      installPasswordHash: user.installPasswordHash || customer.installPasswordHash,
      deviceId: user.deviceId || "",
      hostName: user.hostName || "",
      role: user.role,
      grantFullAccess: true,
      mustChangePassword: Boolean(user.mustChangePassword),
      activated: Boolean(user.activated),
      createdAt: user.createdAt || new Date().toISOString(),
    });
  }

  const hydrated = { customers: [...byLicense.values()] };
  writeStoreFile(hydrated);
  return hydrated;
}

function loadStore() {
  if (!memoryStore) {
    memoryStore = hydrateFromUsersIfEmpty(readStoreFile());
  }
  return memoryStore;
}

function saveStore(store) {
  memoryStore = { customers: [...(store.customers || [])] };
  writeStoreFile(memoryStore);
}

function generateLicenseKey(existingKeys) {
  const year = new Date().getUTCFullYear();
  const keys = new Set(existingKeys || []);
  for (let i = 0; i < 40; i += 1) {
    const key = `AB-${year}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
    if (!keys.has(key)) return key;
  }
  return `AB-${year}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
}

function serializeCustomer(customer) {
  return {
    customerId: customer.customerId,
    companyName: customer.companyName,
    licenseKey: customer.licenseKey,
    deviceId: customer.deviceId || "",
    hostName: customer.hostName || "",
    requireDevice: Boolean(customer.requireDevice),
    createdAt: customer.createdAt,
    engineers: (customer.engineers || []).map((e) => ({
      engineerId: e.engineerId,
      fullName: e.fullName,
      email: e.email,
      role: e.role,
      deviceId: e.deviceId || "",
      hostName: e.hostName || "",
      activated: Boolean(e.activated),
      mustChangePassword: Boolean(e.mustChangePassword),
      grantFullAccess: Boolean(e.grantFullAccess),
      createdAt: e.createdAt,
    })),
  };
}

function createCustomer(payload = {}) {
  const companyName = String(payload.companyName || payload.company_name || "").trim();
  if (companyName.length < 2) {
    return { ok: false, error: "Company / organization name is required." };
  }

  const store = loadStore();
  const existingKeys = store.customers.map((c) => c.licenseKey);
  let licenseKey = String(payload.licenseKey || payload.license_key || "").trim();
  if (!licenseKey) licenseKey = generateLicenseKey(existingKeys);
  if (store.customers.some((c) => c.licenseKey === licenseKey)) {
    return { ok: false, error: "License key already exists." };
  }

  const installPassword =
    String(payload.installPassword || payload.install_password || "").trim() ||
    crypto.randomBytes(7).toString("base64url");
  const deviceId = String(payload.deviceId || payload.device_id || "").trim();
  const hostName = String(payload.hostName || payload.host_name || payload.hostname || "").trim();
  const requireDevice =
    payload.requireDevice !== undefined
      ? Boolean(payload.requireDevice)
      : payload.require_device !== undefined
        ? Boolean(payload.require_device)
        : true;

  const engineerName = String(
    payload.engineerName || payload.engineer_full_name || payload.fullName || ""
  ).trim();
  const engineerEmail = String(
    payload.engineerEmail || payload.engineer_email || payload.email || ""
  )
    .trim()
    .toLowerCase();
  const temporaryPassword = String(
    payload.temporaryPassword || payload.temporary_password || payload.password || ""
  ).trim();
  const grantFullAccess =
    payload.grantFullAccess !== undefined
      ? Boolean(payload.grantFullAccess)
      : payload.grant_full_access !== undefined
        ? Boolean(payload.grant_full_access)
        : true;
  const role = authService.normalizeRole(
    payload.role,
    grantFullAccess ? "admin" : "user"
  );

  if (!engineerName || !engineerEmail || temporaryPassword.length < 6) {
    return {
      ok: false,
      error: "Engineer full name, email, and temporary password (min 6) are required.",
    };
  }

  const allUsers = authService.getUsers();
  if (allUsers.some((u) => String(u.username || "").toLowerCase() === engineerEmail)) {
    return { ok: false, error: "An account with this email already exists." };
  }

  const customerId = `c_${crypto.randomBytes(6).toString("hex")}`;
  const engineerId = `e_${crypto.randomBytes(6).toString("hex")}`;
  const now = new Date().toISOString();
  const installHash = hashPassword(installPassword);
  const passwordHash = hashPassword(temporaryPassword);

  const engineer = {
    engineerId,
    fullName: engineerName,
    email: engineerEmail,
    passwordHash,
    installPasswordHash: installHash,
    deviceId,
    hostName,
    role,
    grantFullAccess,
    mustChangePassword: true,
    activated: false,
    createdAt: now,
  };

  const customer = {
    customerId,
    companyName,
    licenseKey,
    installPasswordHash: installHash,
    deviceId,
    hostName,
    requireDevice,
    createdAt: now,
    updatedAt: now,
    engineers: [engineer],
  };

  store.customers.unshift(customer);
  saveStore(store);

  const mirror = authService.upsertEngineerUser({
    id: engineerId,
    username: engineerEmail,
    displayName: engineerName,
    role,
    passwordHash,
    customerId,
    licenseKey,
    deviceId,
    hostName,
    requireDevice,
    activated: false,
    mustChangePassword: true,
    installPasswordHash: installHash,
  });
  if (!mirror.ok) {
    store.customers = store.customers.filter((c) => c.customerId !== customerId);
    saveStore(store);
    return mirror;
  }

  return {
    ok: true,
    customer: serializeCustomer(customer),
    credentials: {
      licenseKey,
      installPassword,
      email: engineerEmail,
      temporaryPassword,
    },
  };
}

function listCustomers() {
  return { items: loadStore().customers.map(serializeCustomer) };
}

function findCustomerByLicense(licenseKey) {
  const key = String(licenseKey || "").trim();
  return loadStore().customers.find((c) => c.licenseKey === key) || null;
}

function deviceStatus(payload = {}) {
  const incomingDevice = String(payload.deviceId || payload.device_id || "").trim();
  const incomingHost = String(
    payload.hostName || payload.host_name || payload.hostname || ""
  ).trim();
  if (!incomingDevice) {
    return { activated: false };
  }

  for (const customer of loadStore().customers) {
    for (const engineer of customer.engineers || []) {
      if (!engineer.activated) continue;
      const approvedDevice = String(engineer.deviceId || customer.deviceId || "").trim();
      const approvedHost = String(engineer.hostName || customer.hostName || "").trim();
      if (!approvedDevice || approvedDevice !== incomingDevice) continue;
      if (
        approvedHost &&
        incomingHost &&
        approvedHost.toLowerCase() !== incomingHost.toLowerCase()
      ) {
        continue;
      }
      return {
        activated: true,
        licenseKey: customer.licenseKey,
        email: engineer.email,
        companyName: customer.companyName,
        deviceId: approvedDevice,
        hostName: approvedHost,
      };
    }
  }

  return { activated: false };
}

function deleteCustomer(customerId, actor) {
  const id = String(customerId || "").trim();
  const store = loadStore();
  const customer = store.customers.find((item) => item.customerId === id);
  if (!customer) return { ok: false, error: "Customer not found." };

  store.customers = store.customers.filter((item) => item.customerId !== id);
  saveStore(store);

  for (const engineer of customer.engineers || []) {
    authService.deleteUser(engineer.engineerId, actor);
  }
  return { ok: true, customerId: id, licenseKey: customer.licenseKey };
}

function syncEngineerPassword(email, passwordHash, mustChangePassword) {
  const name = String(email || "").trim().toLowerCase();
  if (!name || !passwordHash) return;
  const store = loadStore();
  let changed = false;
  for (const customer of store.customers || []) {
    const engineer = (customer.engineers || []).find((item) => item.email === name);
    if (!engineer) continue;
    engineer.passwordHash = passwordHash;
    engineer.mustChangePassword = Boolean(mustChangePassword);
    customer.updatedAt = new Date().toISOString();
    changed = true;
  }
  if (changed) saveStore(store);
}

function forgotPassword(payload = {}) {
  const email = String(payload.email || payload.username || "")
    .trim()
    .toLowerCase();
  const newPassword = String(payload.newPassword || payload.new_password || payload.password || "");
  const licenseKey = String(payload.licenseKey || payload.license_key || "").trim();
  const installPassword = String(payload.installPassword || payload.install_password || "");
  const deviceId = String(payload.deviceId || payload.device_id || "").trim();
  const hostName = String(payload.hostName || payload.host_name || payload.hostname || "").trim();
  const desktopReset = Boolean(deviceId);

  if (!email) return { ok: false, error: "Email or username is required." };
  if (newPassword.length < 8) {
    return { ok: false, error: "New password must be at least 8 characters." };
  }

  const rawUser = authService.findRawUser(email);
  if (!rawUser) return { ok: false, error: "Could not reset password. Check the email or username." };
  if (rawUser.builtIn || rawUser.role === "superadmin") {
    return { ok: false, error: "This account changes password after sign-in." };
  }

  const store = loadStore();
  let customer = null;
  let engineer = null;
  for (const item of store.customers || []) {
    const match = (item.engineers || []).find((entry) => entry.email === email);
    if (match) {
      customer = item;
      engineer = match;
      break;
    }
  }

  if (customer && engineer) {
    if (desktopReset) {
      if (!hostName) return { ok: false, error: "Host name is required to reset password on this PC." };
      const gate = checkDeviceGate(
        {
          builtIn: false,
          kind: "engineer",
          requireDevice: customer.requireDevice,
          activated: Boolean(engineer.activated),
          deviceId: engineer.deviceId || customer.deviceId,
          hostName: engineer.hostName || customer.hostName,
        },
        deviceId,
        hostName
      );
      if (!gate.ok) return gate;
    } else {
      if (!licenseKey || !installPassword) {
        return { ok: false, error: "License key and install password are required." };
      }
      if (customer.licenseKey !== licenseKey) {
        return { ok: false, error: "License key does not match this account." };
      }
      const installOk = engineer.installPasswordHash
        ? engineer.installPasswordHash === hashPassword(installPassword)
        : customer.installPasswordHash === hashPassword(installPassword);
      if (!installOk) return { ok: false, error: "Invalid license key or install password." };
    }
  } else if (!rawUser.customerId) {
    return {
      ok: false,
      error: "Ask your Admin to reset this account password, then sign in and change it.",
    };
  } else {
    return { ok: false, error: "Could not reset password. Check the license details." };
  }

  const passwordHash = hashPassword(newPassword);
  if (engineer) {
    engineer.passwordHash = passwordHash;
    engineer.mustChangePassword = false;
    customer.updatedAt = new Date().toISOString();
    saveStore(store);
  }
  const saved = authService.setUserPassword(rawUser.id, newPassword, false);
  if (!saved.ok) return saved;
  return { ok: true, username: rawUser.username };
}

function resetEngineerPassword(payload = {}, actor) {
  const customerId = String(payload.customerId || payload.customer_id || "").trim();
  const engineerId = String(payload.engineerId || payload.engineer_id || "").trim();
  const email = String(payload.email || payload.username || "")
    .trim()
    .toLowerCase();
  const temporaryPassword = String(
    payload.temporaryPassword || payload.temporary_password || payload.password || ""
  ).trim();

  if (temporaryPassword.length < 6) {
    return { ok: false, error: "Temporary password must be at least 6 characters." };
  }

  const store = loadStore();
  const customer = store.customers.find((item) => item.customerId === customerId);
  if (!customer) return { ok: false, error: "Customer not found." };

  const engineer = (customer.engineers || []).find(
    (item) => item.engineerId === engineerId || item.email === email
  );
  if (!engineer) return { ok: false, error: "Engineer account not found." };

  engineer.passwordHash = hashPassword(temporaryPassword);
  engineer.mustChangePassword = true;
  customer.updatedAt = new Date().toISOString();
  saveStore(store);

  authService.upsertEngineerUser({
    id: engineer.engineerId,
    username: engineer.email,
    displayName: engineer.fullName,
    role: engineer.role,
    passwordHash: engineer.passwordHash,
    customerId: customer.customerId,
    licenseKey: customer.licenseKey,
    deviceId: engineer.deviceId,
    hostName: engineer.hostName,
    requireDevice: customer.requireDevice,
    activated: Boolean(engineer.activated),
    mustChangePassword: true,
    installPasswordHash: engineer.installPasswordHash || customer.installPasswordHash,
  });

  return {
    ok: true,
    email: engineer.email,
    temporaryPassword,
    activated: Boolean(engineer.activated),
  };
}

function activateLicense(payload = {}) {
  const licenseKey = String(payload.licenseKey || payload.license_key || "").trim();
  const installPassword = String(payload.installPassword || payload.install_password || "");
  const email = String(payload.email || payload.username || "")
    .trim()
    .toLowerCase();
  const temporaryPassword = String(
    payload.temporaryPassword || payload.temporary_password || payload.password || ""
  );
  const deviceId = String(payload.deviceId || payload.device_id || "").trim();
  const hostName = String(
    payload.hostName || payload.host_name || payload.hostname || ""
  ).trim();

  if (!licenseKey || !installPassword || !email || !temporaryPassword) {
    return {
      ok: false,
      error: "License key, install password, email, and temporary password are required.",
    };
  }

  const store = loadStore();
  const customer = store.customers.find((c) => c.licenseKey === licenseKey);
  if (!customer) {
    return { ok: false, error: "Invalid license key or install password." };
  }

  const engineer = (customer.engineers || []).find((e) => e.email === email);
  if (!engineer || engineer.passwordHash !== hashPassword(temporaryPassword)) {
    return { ok: false, error: "Invalid engineer email or temporary password." };
  }

  const installOk = engineer.installPasswordHash
    ? engineer.installPasswordHash === hashPassword(installPassword)
    : customer.installPasswordHash === hashPassword(installPassword);
  if (!installOk) {
    return { ok: false, error: "Invalid license key or install password." };
  }

  if (customer.requireDevice) {
    const approvedDevice = (engineer.deviceId || customer.deviceId || "").trim();
    const approvedHost = (engineer.hostName || customer.hostName || "").trim();
    if (approvedDevice && deviceId && approvedDevice !== deviceId) {
      return { ok: false, error: "This license is locked to a different Device ID." };
    }
    if (approvedHost && hostName && approvedHost.toLowerCase() !== hostName.toLowerCase()) {
      return { ok: false, error: "This license is locked to a different host name." };
    }
  }

  engineer.activated = true;
  if (deviceId) engineer.deviceId = deviceId;
  if (hostName) engineer.hostName = hostName;
  if (deviceId && !customer.deviceId) customer.deviceId = deviceId;
  if (hostName && !customer.hostName) customer.hostName = hostName;
  customer.updatedAt = new Date().toISOString();
  saveStore(store);

  authService.upsertEngineerUser({
    id: engineer.engineerId,
    username: engineer.email,
    displayName: engineer.fullName,
    role: engineer.role,
    passwordHash: engineer.passwordHash,
    customerId: customer.customerId,
    licenseKey: customer.licenseKey,
    deviceId: engineer.deviceId,
    hostName: engineer.hostName,
    requireDevice: customer.requireDevice,
    activated: true,
    mustChangePassword: Boolean(engineer.mustChangePassword),
    installPasswordHash: engineer.installPasswordHash || customer.installPasswordHash,
  });

  return {
    ok: true,
    status: "activated",
    companyName: customer.companyName,
    licenseKey: customer.licenseKey,
    engineer: {
      email: engineer.email,
      fullName: engineer.fullName,
      deviceId: engineer.deviceId,
      hostName: engineer.hostName,
      activated: true,
    },
  };
}

function checkDeviceGate(userRecord, deviceId, hostName) {
  if (!userRecord || userRecord.builtIn || userRecord.kind !== "engineer") {
    return { ok: true };
  }
  if (!userRecord.requireDevice) return { ok: true };

  const approvedDevice = String(userRecord.deviceId || "").trim();
  const approvedHost = String(userRecord.hostName || "").trim();
  const incomingDevice = String(deviceId || "").trim();
  const incomingHost = String(hostName || "").trim();

  if (!userRecord.activated) {
    return { ok: false, error: "License is not activated on this device yet." };
  }
  if (!incomingDevice && !incomingHost) {
    return {
      ok: false,
      error: "Login blocked: Device ID and host name are required on this license.",
    };
  }
  if (!approvedDevice && !approvedHost) {
    return {
      ok: false,
      error: "Login blocked: This license has no approved PC yet. Activate first.",
    };
  }
  if (approvedDevice && (!incomingDevice || approvedDevice !== incomingDevice)) {
    return { ok: false, error: "Login blocked: Device ID does not match the licensed PC." };
  }
  if (
    approvedHost &&
    (!incomingHost || approvedHost.toLowerCase() !== incomingHost.toLowerCase())
  ) {
    return { ok: false, error: "Login blocked: Host name does not match the licensed PC." };
  }
  return { ok: true };
}

module.exports = {
  createCustomer,
  listCustomers,
  activateLicense,
  findCustomerByLicense,
  checkDeviceGate,
  deviceStatus,
  deleteCustomer,
  resetEngineerPassword,
  forgotPassword,
  syncEngineerPassword,
  hashPassword,
};
