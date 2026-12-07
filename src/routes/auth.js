import { Router } from "express";
import bcrypt from "bcryptjs";
import crypto from "node:crypto";
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import { isMySql, q } from "../db.js";
import { requireAdminOrSupervisor, requireDevice, requireOwnerOrAdmin, requireUserSession, touchTerminalPresence, loadUserSession } from "../auth.js";
import { ensureEnvironmentSchema, getActiveEnvironmentMode, sameEnvironment } from "../environment.js";
import { signDeviceToken, verifyDeviceToken } from "../token.js";
import { generateCode, normalizeTarget, sendPasswordResetEmail, sendVerificationCode, validTarget } from "../verification.js";
import { branchPayloadIsEnabled } from "../branchOperations.js";
import { SUPERVISOR_VOID_RIGHTS_CONFIGURED } from "../../frontend/src/admin/supervisorVoidRights.js";

const router = Router();
const ROUNDS = parseInt(process.env.BCRYPT_ROUNDS || "12", 10);
const configuredSessionDays = Number.parseInt(process.env.AUTH_SESSION_DAYS || "14", 10);
const SESSION_DAYS = Number.isFinite(configuredSessionDays)
  ? Math.max(1, Math.min(90, configuredSessionDays))
  : 14;
const SINGLE_SESSION = process.env.AUTH_SINGLE_SESSION === "1";
let authSchemaReady = null;
const FINGERPRINT_ALGO = "aes-256-gcm";
const TERMINAL_CODE_TTL_HOURS = Math.max(1, Math.min(168, parseInt(process.env.TERMINAL_CODE_TTL_HOURS || "24", 10)));
const PASSWORD_RESET_TTL_MINUTES = 30;
const PASSWORD_RESET_RATE_WINDOW_MINUTES = 30;
const PASSWORD_RESET_RATE_MAX = Math.max(1, Math.min(10, parseInt(process.env.PASSWORD_RESET_RATE_MAX || "3", 10)));
const resetRequestBuckets = new Map();
const emailVerificationBuckets = new Map();
const adminLoginCodeBuckets = new Map();
const capeTownLoginIpBuckets = new Map();
const capeTownLoginAccountBuckets = new Map();
const EMAIL_VERIFICATION_RESEND_SECONDS = 60;
const EMAIL_VERIFICATION_RATE_WINDOW_MINUTES = 10;
const EMAIL_VERIFICATION_RATE_MAX = Math.max(1, Math.min(10, parseInt(process.env.EMAIL_VERIFICATION_RATE_MAX || "5", 10)));
const configuredAdminLoginCodeWindow = Number.parseInt(process.env.ADMIN_LOGIN_CODE_RATE_WINDOW_MINUTES || "10", 10);
const configuredAdminLoginCodeMax = Number.parseInt(process.env.ADMIN_LOGIN_CODE_RATE_MAX || "5", 10);
const ADMIN_LOGIN_CODE_RATE_WINDOW_MINUTES = Number.isFinite(configuredAdminLoginCodeWindow)
  ? Math.max(1, Math.min(60, configuredAdminLoginCodeWindow))
  : 10;
const ADMIN_LOGIN_CODE_RATE_MAX = Number.isFinite(configuredAdminLoginCodeMax)
  ? Math.max(1, Math.min(10, configuredAdminLoginCodeMax))
  : 5;
const checkoutOverrideBuckets = new Map();

function tokenHash(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

function terminalSecretHash(secret) {
  return crypto.createHash("sha256").update(String(secret || ""), "utf8").digest("hex");
}

function pinLookupHash(pin) {
  const pepper = process.env.PIN_LOOKUP_SECRET || process.env.JWT_SECRET || process.env.DEVICE_TOKEN_SECRET || "visionpos-pin-lookup";
  return crypto.createHmac("sha256", String(pepper)).update(String(pin || ""), "utf8").digest("hex");
}

function safeHashEqual(left, right) {
  const a = Buffer.from(String(left || ""), "hex");
  const b = Buffer.from(String(right || ""), "hex");
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

function activationCodeHash(code) {
  return crypto.createHash("sha256").update(normalizeActivationCode(code), "utf8").digest("hex");
}

function normalizeActivationCode(code) {
  return String(code || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function formatActivationCode(raw) {
  return raw.match(/.{1,4}/g).join("-");
}

function generateActivationCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let raw = "";
  const bytes = crypto.randomBytes(12);
  for (const byte of bytes) raw += alphabet[byte % alphabet.length];
  return formatActivationCode(raw);
}

function terminalStatus(value) {
  const status = String(value || "ACTIVE").toUpperCase();
  return ["ACTIVE", "DISABLED", "REVOKED"].includes(status) ? status : "ACTIVE";
}

function maskEmail(email) {
  const [name, domain] = String(email || "").trim().toLowerCase().split("@");
  if (!name || !domain) return "";
  return `${name.slice(0, 2)}${name.length > 2 ? "***" : "*"}@${domain}`;
}

function passwordPolicyIssue(password) {
  const pw = String(password || "");
  if (pw.length < 8) return "password_too_short";
  if (!/[A-Z]/.test(pw)) return "password_missing_uppercase";
  if (!/[a-z]/.test(pw)) return "password_missing_lowercase";
  if (!/[0-9]/.test(pw)) return "password_missing_number";
  if (!/[^A-Za-z0-9]/.test(pw)) return "password_missing_special";
  return null;
}

function publicAppBaseUrl(req) {
  const configured = String(process.env.PUBLIC_APP_URL || process.env.APP_URL || "").replace(/\/$/, "");
  if (configured) return configured;
  const proto = String(req.headers["x-forwarded-proto"] || req.protocol || "https").split(",")[0].trim();
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim();
  return `${proto || "https"}://${host}`;
}

function passwordResetRateLimited(target, ipAddress) {
  const key = `${target}|${ipAddress || ""}`;
  const cutoff = Date.now() - PASSWORD_RESET_RATE_WINDOW_MINUTES * 60 * 1000;
  const recent = (resetRequestBuckets.get(key) || []).filter((ts) => ts > cutoff);
  recent.push(Date.now());
  resetRequestBuckets.set(key, recent);
  return recent.length > PASSWORD_RESET_RATE_MAX;
}

function bucketRateLimited(map, key, windowMinutes, max) {
  const cutoff = Date.now() - windowMinutes * 60 * 1000;
  const recent = (map.get(key) || []).filter((ts) => ts > cutoff);
  recent.push(Date.now());
  map.set(key, recent);
  return recent.length > max;
}

function adminEmailCodeEnabled() {
  return process.env.ADMIN_EMAIL_CODE_REQUIRED !== "0";
}

function credentialRole(row) {
  let rights = row?.rights;
  if (typeof rights === "string") {
    try {
      rights = JSON.parse(rights);
    } catch {
      rights = {};
    }
  }
  if (!rights || typeof rights !== "object" || Array.isArray(rights)) rights = {};
  return String(rights.role || (row?.kind === "admin" ? "Admin" : "")).trim().toLowerCase();
}

function requiresManagementEmailAuth(row) {
  return row?.kind === "admin" || ["admin", "owner", "supervisor", "manager"].includes(credentialRole(row));
}

function requestMeta(req) {
  return {
    deviceName: String(req.body?.deviceName || req.headers["x-device-name"] || "Web POS").slice(0, 255),
    ipAddress: String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "").split(",")[0].trim().slice(0, 80),
  };
}

function fingerprintKey() {
  const configured = process.env.FINGERPRINT_ENCRYPTION_KEY || process.env.JWT_SECRET || process.env.DEVICE_TOKEN_SECRET || "visionpos-local-fingerprint-key";
  if (/^[a-f0-9]{64}$/i.test(configured)) return Buffer.from(configured, "hex");
  return crypto.createHash("sha256").update(String(configured)).digest();
}

function encryptFingerprintTemplate(template) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(FINGERPRINT_ALGO, fingerprintKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(String(template), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return "v1:" + [iv, tag, ciphertext].map((part) => part.toString("base64")).join(":");
}

function decryptFingerprintTemplate(value) {
  const raw = String(value || "");
  if (!raw.startsWith("v1:")) return raw;
  const [, iv64, tag64, data64] = raw.split(":");
  const decipher = crypto.createDecipheriv(FINGERPRINT_ALGO, fingerprintKey(), Buffer.from(iv64, "base64"));
  decipher.setAuthTag(Buffer.from(tag64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(data64, "base64")), decipher.final()]).toString("utf8");
}

function fingerprintTemplateHash(template) {
  return crypto.createHash("sha256").update(String(template || "")).digest("hex");
}

async function verifiedTerminalFromRequest(req, options = {}) {
  await ensureEnvironmentSchema();
  const activeEnvironment = await getActiveEnvironmentMode();
  const terminalUuid = String(req.get("x-terminal-uuid") || "").trim();
  const terminalSecret = String(req.get("x-terminal-secret") || "").trim();
  if (terminalUuid && terminalSecret) {
    const result = await q(
      "SELECT device_id, terminal_uuid, name, branch_id, terminal_secret_hash, revoked_at, status, environment FROM devices WHERE terminal_uuid = $1",
      [terminalUuid]
    );
    const terminal = result.rows[0];
    if (!terminal || terminal.revoked_at || terminalStatus(terminal.status) !== "ACTIVE") return { error: "terminal_not_authorized" };
    if (!sameEnvironment(terminal.environment, activeEnvironment)) return { error: "terminal_environment_mismatch" };
    if (!safeHashEqual(terminalSecretHash(terminalSecret), terminal.terminal_secret_hash ?? terminal.terminalSecretHash)) return { error: "terminal_not_authorized" };
    await touchTerminalPresence(req, terminal.device_id ?? terminal.deviceId);
    return {
      deviceId: terminal.device_id ?? terminal.deviceId,
      terminalUuid,
      name: terminal.name || "",
      branchId: terminal.branch_id ?? terminal.branchId ?? null,
    };
  }
  if (options.requireRegisteredTerminal) return { error: "registered_terminal_required" };

  const hdr = req.get("authorization") || "";
  const token = hdr.startsWith("Bearer ") ? hdr.slice(7) : null;
  const deviceId = verifyDeviceToken(token);
  if (!deviceId) return { error: "registered_terminal_required" };

  const result = await q(
    "SELECT device_id, name, branch_id, token_hash, revoked_at, status, environment FROM devices WHERE device_id = $1",
    [deviceId]
  );
  const device = result.rows[0];
  if (!device || device.revoked_at || terminalStatus(device.status) !== "ACTIVE" || !sameEnvironment(device.environment, activeEnvironment)) {
    return { error: "terminal_not_authorized" };
  }
  const tokenOk = await bcrypt.compare(token, device.token_hash);
  if (!tokenOk) return { error: "terminal_not_authorized" };
  await q(`UPDATE devices SET last_seen_at = ${isMySql ? "NOW()" : "now()"} WHERE device_id = $1`, [deviceId]);
  return {
    deviceId: device.device_id ?? device.deviceId,
    name: device.name || "",
    branchId: device.branch_id ?? device.branchId ?? null,
  };
}

function matchesCredentialIdentifier(row, identifier) {
  const raw = String(identifier || "").trim();
  const normalized = raw.toLowerCase();
  if (!normalized) return false;
  return [
    row.id,
    row.name,
    row.email,
    row.phone,
  ].some((value) => {
    const current = String(value || "").trim();
    return current && (current.toLowerCase() === normalized || current === raw);
  });
}

async function pinAlreadyAssigned(pin, excludeId = null) {
  const lookup = pinLookupHash(pin);
  const direct = await q(
    `SELECT id
       FROM credentials
      WHERE pin_lookup_hash = $1
        AND status <> 'deleted'
        ${excludeId ? "AND id <> $2" : ""}
      LIMIT 1`,
    excludeId ? [lookup, excludeId] : [lookup]
  );
  if (direct.rows[0]) return direct.rows[0].id;

  const legacy = await q(
    `SELECT id, pin_hash
       FROM credentials
      WHERE pin_hash IS NOT NULL
        AND status <> 'deleted'
        ${excludeId ? "AND id <> $1" : ""}`,
    excludeId ? [excludeId] : []
  );
  for (const row of legacy.rows) {
    if (await bcrypt.compare(String(pin), row.pin_hash)) return row.id;
  }
  return null;
}

async function activeTerminalForBranch(branchId) {
  const normalizedBranchId = String(branchId || "").trim();
  if (!normalizedBranchId) return null;
  const activeEnvironment = await getActiveEnvironmentMode();
  const result = await q(
    `SELECT device_id, terminal_uuid, name, branch_id, status, revoked_at, environment
       FROM devices
      WHERE branch_id = $1
        AND terminal_uuid IS NOT NULL
        AND revoked_at IS NULL`,
    [normalizedBranchId]
  );
  return result.rows.find((row) => (
    terminalStatus(row.status) === "ACTIVE"
    && sameEnvironment(row.environment, activeEnvironment)
  )) || null;
}

function uniqueViolation(error) {
  return ["23505", "ER_DUP_ENTRY"].includes(error?.code);
}

async function ensureAuthSchema() {
  if (authSchemaReady) return authSchemaReady;
  const initialization = (async () => {
    const pgMem = process.env.PG_MEM === "1";
    const statements = isMySql
      ? [
          "ALTER TABLE devices ADD COLUMN terminal_uuid varchar(191)",
          "ALTER TABLE devices ADD COLUMN terminal_secret_hash varchar(64)",
          "ALTER TABLE devices ADD COLUMN app_version varchar(80)",
          "ALTER TABLE devices ADD COLUMN status enum('ACTIVE','DISABLED','REVOKED') NOT NULL DEFAULT 'ACTIVE'",
          "ALTER TABLE devices ADD COLUMN environment varchar(32) NOT NULL DEFAULT 'live'",
          "CREATE INDEX devices_status_idx ON devices (status)",
          "CREATE UNIQUE INDEX devices_terminal_uuid_idx ON devices (terminal_uuid)",
          `CREATE TABLE IF NOT EXISTS terminal_activation_codes (
             id varchar(191) PRIMARY KEY,
             code_hash varchar(64) NOT NULL UNIQUE,
             branch_id varchar(191) NOT NULL,
             terminal_name varchar(255) NOT NULL,
             created_by varchar(191),
             created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
             expires_at datetime NOT NULL,
             used_at datetime,
             used_by_terminal_uuid varchar(191),
             revoked_at datetime,
             environment varchar(32) NOT NULL DEFAULT 'live'
           )`,
          "ALTER TABLE terminal_activation_codes ADD COLUMN environment varchar(32) NOT NULL DEFAULT 'live'",
          "CREATE INDEX terminal_activation_codes_active_idx ON terminal_activation_codes (expires_at, used_at, revoked_at)",
          "ALTER TABLE credentials ADD COLUMN status enum('active','inactive','deleted') NOT NULL DEFAULT 'active'",
          "ALTER TABLE credentials ADD COLUMN email_verified boolean NOT NULL DEFAULT false",
          "ALTER TABLE credentials ADD COLUMN last_login datetime",
          "ALTER TABLE credentials ADD COLUMN created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP",
          "ALTER TABLE credentials ADD COLUMN pin_lookup_hash varchar(64)",
          "CREATE INDEX credentials_status_idx ON credentials (status)",
          "CREATE UNIQUE INDEX credentials_pin_lookup_hash_unique_idx ON credentials (pin_lookup_hash)",
          `CREATE TABLE IF NOT EXISTS user_sessions (
             id varchar(191) PRIMARY KEY,
             user_id varchar(191) NOT NULL,
             token_hash varchar(255) NOT NULL UNIQUE,
             device_id varchar(191),
             terminal_uuid varchar(191),
             environment varchar(32) NOT NULL DEFAULT 'live',
             device_name varchar(255),
             ip_address varchar(80),
             login_time datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
             last_seen datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
             expires_at datetime NOT NULL,
             is_active boolean NOT NULL DEFAULT true
          )`,
          "ALTER TABLE user_sessions ADD COLUMN device_id varchar(191)",
          "ALTER TABLE user_sessions ADD COLUMN terminal_uuid varchar(191)",
          "ALTER TABLE user_sessions ADD COLUMN environment varchar(32) NOT NULL DEFAULT 'live'",
          "CREATE INDEX user_sessions_user_active_idx ON user_sessions (user_id, is_active)",
          "CREATE INDEX user_sessions_expires_idx ON user_sessions (expires_at)",
          "CREATE INDEX user_sessions_terminal_idx ON user_sessions (terminal_uuid, is_active)",
          "CREATE INDEX user_sessions_device_idx ON user_sessions (device_id, is_active)",
          `CREATE TABLE IF NOT EXISTS auth_audit_log (
             id bigint PRIMARY KEY AUTO_INCREMENT,
             user_id varchar(191),
             event varchar(80) NOT NULL,
             device_name varchar(255),
             ip_address varchar(80),
             detail json NOT NULL,
             created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
           )`,
          "CREATE INDEX auth_audit_log_user_idx ON auth_audit_log (user_id)",
          "CREATE INDEX auth_audit_log_created_idx ON auth_audit_log (created_at)",
          `CREATE TABLE IF NOT EXISTS password_reset_tokens (
             id varchar(191) PRIMARY KEY,
             user_id varchar(191),
             token_hash varchar(64) NOT NULL UNIQUE,
             requested_email varchar(255) NOT NULL,
             ip_address varchar(80),
             used_at datetime,
             expires_at datetime NOT NULL,
             created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
           )`,
          "CREATE INDEX password_reset_tokens_user_idx ON password_reset_tokens (user_id)",
          "CREATE INDEX password_reset_tokens_lookup_idx ON password_reset_tokens (token_hash, used_at, expires_at)",
          "CREATE INDEX password_reset_tokens_rate_idx ON password_reset_tokens (requested_email, ip_address, created_at)",
          `CREATE TABLE IF NOT EXISTS user_fingerprints (
             id varchar(191) PRIMARY KEY,
             user_id varchar(191) NOT NULL,
             finger_template longtext NOT NULL,
             finger_template_hash varchar(64) NOT NULL,
             device_serial varchar(191),
             created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
             updated_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
             CONSTRAINT user_fingerprints_user_fk FOREIGN KEY (user_id) REFERENCES credentials(id) ON DELETE CASCADE
           )`,
          "CREATE UNIQUE INDEX user_fingerprints_user_idx ON user_fingerprints (user_id)",
          "CREATE INDEX user_fingerprints_hash_idx ON user_fingerprints (finger_template_hash)",
        ]
      : [
          "ALTER TABLE devices ADD COLUMN IF NOT EXISTS terminal_uuid text",
          "ALTER TABLE devices ADD COLUMN IF NOT EXISTS terminal_secret_hash text",
          "ALTER TABLE devices ADD COLUMN IF NOT EXISTS app_version text",
          "ALTER TABLE devices ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active'",
          "ALTER TABLE devices ADD COLUMN IF NOT EXISTS environment text NOT NULL DEFAULT 'live'",
          "CREATE INDEX IF NOT EXISTS devices_status_idx ON devices (status)",
          "CREATE UNIQUE INDEX IF NOT EXISTS devices_terminal_uuid_idx ON devices (terminal_uuid)",
          pgMem
            ? `CREATE TABLE IF NOT EXISTS terminal_activation_codes (
               id text,
               code_hash text,
               branch_id text,
               terminal_name text,
               created_by text,
               created_at timestamptz,
               expires_at timestamptz,
               used_at timestamptz,
               used_by_terminal_uuid text,
               revoked_at timestamptz,
               environment text
             )`
            : `CREATE TABLE IF NOT EXISTS terminal_activation_codes (
               id text PRIMARY KEY,
               code_hash text NOT NULL UNIQUE,
               branch_id text NOT NULL,
               terminal_name text NOT NULL,
               created_by text,
               created_at timestamptz NOT NULL DEFAULT now(),
               expires_at timestamptz NOT NULL,
               used_at timestamptz,
               used_by_terminal_uuid text,
               revoked_at timestamptz,
               environment text NOT NULL DEFAULT 'live'
             )`,
          "ALTER TABLE terminal_activation_codes ADD COLUMN IF NOT EXISTS environment text NOT NULL DEFAULT 'live'",
          "CREATE INDEX IF NOT EXISTS terminal_activation_codes_active_idx ON terminal_activation_codes (expires_at, used_at, revoked_at)",
          "ALTER TABLE credentials ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active'",
          "ALTER TABLE credentials ADD COLUMN IF NOT EXISTS email_verified boolean NOT NULL DEFAULT false",
          "ALTER TABLE credentials ADD COLUMN IF NOT EXISTS last_login timestamptz",
          "ALTER TABLE credentials ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now()",
          "ALTER TABLE credentials ADD COLUMN IF NOT EXISTS pin_lookup_hash text",
          "CREATE INDEX IF NOT EXISTS credentials_status_idx ON credentials (status)",
          "CREATE UNIQUE INDEX IF NOT EXISTS credentials_pin_lookup_hash_unique_idx ON credentials (pin_lookup_hash) WHERE pin_lookup_hash IS NOT NULL AND status <> 'deleted'",
          pgMem
            ? `CREATE TABLE IF NOT EXISTS user_sessions (
               id text,
               user_id text,
               token_hash text,
               device_id text,
               terminal_uuid text,
               environment text,
               device_name text,
               ip_address text,
               login_time timestamptz,
               last_seen timestamptz,
               expires_at timestamptz,
               is_active boolean
             )`
            : `CREATE TABLE IF NOT EXISTS user_sessions (
               id text PRIMARY KEY,
               user_id text NOT NULL REFERENCES credentials(id) ON DELETE CASCADE,
               token_hash text NOT NULL,
               device_id text,
               terminal_uuid text,
               environment text NOT NULL DEFAULT 'live',
               device_name text,
               ip_address text,
               login_time timestamptz NOT NULL DEFAULT now(),
               last_seen timestamptz NOT NULL DEFAULT now(),
               expires_at timestamptz NOT NULL,
               is_active boolean NOT NULL DEFAULT true
          )`,
          "ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS device_id text",
          "ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS terminal_uuid text",
          "ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS environment text NOT NULL DEFAULT 'live'",
          "CREATE UNIQUE INDEX IF NOT EXISTS user_sessions_token_hash_idx ON user_sessions (token_hash)",
          "CREATE INDEX IF NOT EXISTS user_sessions_user_active_idx ON user_sessions (user_id, is_active)",
          "CREATE INDEX IF NOT EXISTS user_sessions_expires_idx ON user_sessions (expires_at)",
          "CREATE INDEX IF NOT EXISTS user_sessions_terminal_idx ON user_sessions (terminal_uuid, is_active)",
          "CREATE INDEX IF NOT EXISTS user_sessions_device_idx ON user_sessions (device_id, is_active)",
          pgMem
            ? `CREATE TABLE IF NOT EXISTS auth_audit_log (
               id text,
               user_id text,
               event text,
               device_name text,
               ip_address text,
               detail jsonb,
               created_at timestamptz
             )`
            : `CREATE TABLE IF NOT EXISTS auth_audit_log (
               id bigserial PRIMARY KEY,
               user_id text,
               event text NOT NULL,
               device_name text,
               ip_address text,
               detail jsonb NOT NULL DEFAULT '{}'::jsonb,
               created_at timestamptz NOT NULL DEFAULT now()
             )`,
          "CREATE INDEX IF NOT EXISTS auth_audit_log_user_idx ON auth_audit_log (user_id)",
          "CREATE INDEX IF NOT EXISTS auth_audit_log_created_idx ON auth_audit_log (created_at)",
          pgMem
            ? `CREATE TABLE IF NOT EXISTS password_reset_tokens (
               id text,
               user_id text,
               token_hash text,
               requested_email text,
               ip_address text,
               used_at timestamptz,
               expires_at timestamptz,
               created_at timestamptz
             )`
            : `CREATE TABLE IF NOT EXISTS password_reset_tokens (
               id text PRIMARY KEY,
               user_id text REFERENCES credentials(id) ON DELETE CASCADE,
               token_hash text NOT NULL UNIQUE,
               requested_email text NOT NULL,
               ip_address text,
               used_at timestamptz,
               expires_at timestamptz NOT NULL,
               created_at timestamptz NOT NULL DEFAULT now()
             )`,
          "CREATE INDEX IF NOT EXISTS password_reset_tokens_user_idx ON password_reset_tokens (user_id)",
          "CREATE INDEX IF NOT EXISTS password_reset_tokens_lookup_idx ON password_reset_tokens (token_hash, used_at, expires_at)",
          "CREATE INDEX IF NOT EXISTS password_reset_tokens_rate_idx ON password_reset_tokens (requested_email, ip_address, created_at)",
          pgMem
            ? `CREATE TABLE IF NOT EXISTS user_fingerprints (
               id text,
               user_id text,
               finger_template text,
               finger_template_hash text,
               device_serial text,
               created_at timestamptz,
               updated_at timestamptz
             )`
            : `CREATE TABLE IF NOT EXISTS user_fingerprints (
               id text PRIMARY KEY,
               user_id text NOT NULL REFERENCES credentials(id) ON DELETE CASCADE,
               finger_template text NOT NULL,
               finger_template_hash text NOT NULL,
               device_serial text,
               created_at timestamptz NOT NULL DEFAULT now(),
               updated_at timestamptz NOT NULL DEFAULT now()
             )`,
          "CREATE UNIQUE INDEX IF NOT EXISTS user_fingerprints_user_idx ON user_fingerprints (user_id)",
          "CREATE INDEX IF NOT EXISTS user_fingerprints_hash_idx ON user_fingerprints (finger_template_hash)",
        ];
    for (const sql of statements) {
      try {
        await q(sql, []);
      } catch (error) {
        if (!["42701", "42P07", "ER_DUP_FIELDNAME", "ER_DUP_KEYNAME"].includes(error?.code)) throw error;
      }
    }
  })();
  authSchemaReady = initialization;
  try {
    await initialization;
  } catch (error) {
    if (authSchemaReady === initialization) authSchemaReady = null;
    throw error;
  }
}

async function audit(event, req, userId = null, detail = {}) {
  await ensureAuthSchema();
  const { deviceName, ipAddress } = requestMeta(req);
  try {
    await q(
      `INSERT INTO auth_audit_log (user_id, event, device_name, ip_address, detail)
       VALUES ($1,$2,$3,$4,$5)`,
      [userId, event, deviceName, ipAddress, detail]
    );
  } catch (error) {
    console.error("auth audit failed:", error);
  }
}

async function issueSession(req, account, terminal = null, capeTownGrant = "") {
  await ensureAuthSchema();
  await ensureEnvironmentSchema();
  const environment = await getActiveEnvironmentMode();
  const { deviceName, ipAddress } = requestMeta(req);
  const id = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString("hex");
  const token = (capeTownGrant ? `vpc_${capeTownGrant}_` : "vps_") + crypto.randomBytes(32).toString("hex");
  const sessionDays = capeTownGrant ? 1 : SESSION_DAYS;
  if (SINGLE_SESSION && !capeTownGrant) {
    await q(
      `UPDATE user_sessions SET is_active = false WHERE user_id = $1 AND is_active = true`,
      [account.id]
    );
  }
  await q(
    isMySql
      ? `INSERT INTO user_sessions (id, user_id, token_hash, device_id, terminal_uuid, environment, device_name, ip_address, login_time, last_seen, expires_at, is_active)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW(),NOW(),DATE_ADD(NOW(), INTERVAL $9 DAY),true)`
      : `INSERT INTO user_sessions (id, user_id, token_hash, device_id, terminal_uuid, environment, device_name, ip_address, login_time, last_seen, expires_at, is_active)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now(),now(),now() + ($9 || ' days')::interval,true)`,
    [id, account.id, tokenHash(token), terminal?.deviceId || req.deviceId || null, terminal?.terminalUuid || req.terminalUuid || null, environment, deviceName, ipAddress, sessionDays]
  );
  await q(`UPDATE credentials SET last_login = ${isMySql ? "NOW()" : "now()"} WHERE id = $1`, [account.id]);
  await audit("login_success", req, account.id, { sessionId: id, deviceId: terminal?.deviceId || req.deviceId || null, terminalUuid: terminal?.terminalUuid || req.terminalUuid || null });
  return { id, token, expiresInDays: sessionDays };
}

async function accountForSessionToken(token, { allowCapeTownCashier = false } = {}) {
  if (!allowCapeTownCashier && String(token || "").startsWith("vpc_")) return null;
  await ensureAuthSchema();
  await ensureEnvironmentSchema();
  const activeEnvironment = await getActiveEnvironmentMode();
  const result = await q(
    `SELECT s.id AS session_id, s.expires_at, s.is_active, s.device_id, s.terminal_uuid, s.environment,
            c.id, c.kind, c.name, c.email, c.phone, c.branch_id, c.rights, c.status, c.email_verified
       FROM user_sessions s
       JOIN credentials c ON c.id = s.user_id
      WHERE s.token_hash = $1
        AND s.is_active = true
        AND s.expires_at > ${isMySql ? "NOW()" : "now()"}
        AND c.status = 'active'
      LIMIT 1`,
    [tokenHash(token)]
  );
  const row = result.rows[0];
  if (!row) return null;
  if (!sameEnvironment(row.environment, activeEnvironment)) {
    await q("UPDATE user_sessions SET is_active = false WHERE id = $1", [row.session_id ?? row.sessionId]);
    return null;
  }
  const sessionTerminalUuid = row.terminal_uuid ?? row.terminalUuid ?? null;
  const sessionDeviceId = row.device_id ?? row.deviceId ?? null;
  if (sessionTerminalUuid || sessionDeviceId) {
    const terminalResult = await q(
      `SELECT device_id, terminal_uuid, status, revoked_at, environment
         FROM devices
        WHERE ${sessionTerminalUuid ? "terminal_uuid = $1" : "device_id = $1"}
        LIMIT 1`,
      [sessionTerminalUuid || sessionDeviceId]
    );
    const terminal = terminalResult.rows[0];
    if (!terminal || terminal.revoked_at || terminalStatus(terminal.status) !== "ACTIVE" || !sameEnvironment(terminal.environment, activeEnvironment)) {
      await q("UPDATE user_sessions SET is_active = false WHERE id = $1", [row.session_id ?? row.sessionId]);
      return null;
    }
  }
  await q(
    isMySql
      ? "UPDATE user_sessions SET last_seen = NOW(), expires_at = DATE_ADD(NOW(), INTERVAL $2 DAY) WHERE id = $1"
      : "UPDATE user_sessions SET last_seen = now(), expires_at = now() + ($2 || ' days')::interval WHERE id = $1",
    [row.session_id ?? row.sessionId, SESSION_DAYS]
  );
  return { sessionId: row.session_id ?? row.sessionId, account: publicAccount(row) };
}

router.post("/device", async (req, res) => {
  await ensureEnvironmentSchema();
  const environment = await getActiveEnvironmentMode();
  const { deviceId, name, branchId = null, setupKey } = req.body || {};
  if (!deviceId || !name) return res.status(400).json({ error: "deviceId_and_name_required" });
  if (process.env.NODE_ENV === "production" && !process.env.DEVICE_SETUP_KEY) {
    console.error("DEVICE_SETUP_KEY is required in production before registering devices.");
    return res.status(503).json({ error: "device_registration_not_configured" });
  }
  if (process.env.DEVICE_SETUP_KEY && setupKey !== process.env.DEVICE_SETUP_KEY) {
    return res.status(401).json({ error: "invalid_setup_key" });
  }

  const token = signDeviceToken(deviceId);
  const tokenHash = await bcrypt.hash(token, ROUNDS);
  if (isMySql) {
    await q(
      `INSERT INTO devices (device_id, name, branch_id, token_hash, status, revoked_at, last_seen_at, environment)
       VALUES ($1,$2,$3,$4,'active',NULL,NOW(),$5)
       ON DUPLICATE KEY UPDATE
         name = VALUES(name),
         branch_id = VALUES(branch_id),
         token_hash = VALUES(token_hash),
         status = 'active',
         revoked_at = NULL,
         last_seen_at = NOW(),
         environment = VALUES(environment)`,
      [deviceId, name, branchId, tokenHash, environment]
    );
  } else {
    await q(
      `INSERT INTO devices (device_id, name, branch_id, token_hash, status, revoked_at, last_seen_at, environment)
       VALUES ($1,$2,$3,$4,'active',NULL, now(),$5)
       ON CONFLICT (device_id) DO UPDATE SET
         name = EXCLUDED.name,
         branch_id = EXCLUDED.branch_id,
         token_hash = EXCLUDED.token_hash,
         status = 'active',
         revoked_at = NULL,
         last_seen_at = now(),
         environment = EXCLUDED.environment`,
      [deviceId, name, branchId, tokenHash, environment]
    );
  }
  res.json({ deviceId, token, environment });
});

router.post("/terminal-activations", requireOwnerOrAdmin, async (req, res) => {
  await ensureAuthSchema();
  await ensureEnvironmentSchema();
  const environment = await getActiveEnvironmentMode();
  const sessionBranchId = String(req.account?.branchId || "").trim();
  const requestedBranchId = String(req.body?.branchId || "").trim();
  const branchId = sessionBranchId || requestedBranchId;
  const terminalName = String(req.body?.terminalName || req.body?.name || "").trim().slice(0, 255);
  const ttlHours = Math.max(1, Math.min(168, parseInt(req.body?.ttlHours || TERMINAL_CODE_TTL_HOURS, 10)));
  if (!branchId) return res.status(400).json({ error: "current_branch_required" });
  if (!terminalName) return res.status(400).json({ error: "terminal_name_required" });
  if (sessionBranchId && requestedBranchId && requestedBranchId !== sessionBranchId) {
    return res.status(403).json({ error: "branch_not_authorized" });
  }

  const code = generateActivationCode();
  const id = "tac_" + (crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString("hex"));
  await q(
    isMySql
      ? `INSERT INTO terminal_activation_codes (id, code_hash, branch_id, terminal_name, created_by, created_at, expires_at, environment)
         VALUES ($1,$2,$3,$4,$5,NOW(),DATE_ADD(NOW(), INTERVAL $6 HOUR),$7)`
      : `INSERT INTO terminal_activation_codes (id, code_hash, branch_id, terminal_name, created_by, created_at, expires_at, environment)
         VALUES ($1,$2,$3,$4,$5,now(),now() + ($6 || ' hours')::interval,$7)`,
    [id, activationCodeHash(code), branchId, terminalName, req.account?.id || null, ttlHours, environment]
  );
  await audit("terminal_activation_created", req, req.account?.id || null, { activationId: id, branchId, terminalName, expiresInHours: ttlHours, environment });
  res.json({ ok: true, id, code, branchId, terminalName, expiresInHours: ttlHours, environment });
});

router.post("/terminals/activate", async (req, res) => {
  await ensureAuthSchema();
  await ensureEnvironmentSchema();
  const activeEnvironment = await getActiveEnvironmentMode();
  const activationCode = normalizeActivationCode(req.body?.activationCode || req.body?.code);
  const appVersion = String(req.body?.appVersion || "").trim().slice(0, 80);
  const requestedName = String(req.body?.terminalName || req.body?.name || "").trim().slice(0, 255);
  if (!activationCode || activationCode.length < 8) return res.status(400).json({ error: "activation_code_required" });

  try {
    const codeHash = activationCodeHash(activationCode);
    const result = await q(
      `SELECT id, branch_id, terminal_name, expires_at, used_at, revoked_at, environment
         FROM terminal_activation_codes
        WHERE code_hash = $1
        LIMIT 1`,
      [codeHash]
    );
    const activation = result.rows[0];
    if (!activation || activation.used_at || activation.usedAt || activation.revoked_at || activation.revokedAt) {
      await audit("terminal_activation_failed", req, null, { reason: "invalid_or_used_code" });
      return res.status(401).json({ error: "invalid_activation_code" });
    }
    if (new Date(activation.expires_at ?? activation.expiresAt).getTime() <= Date.now()) {
      await audit("terminal_activation_failed", req, null, { activationId: activation.id, reason: "expired_code" });
      return res.status(401).json({ error: "activation_code_expired" });
    }
    if (!sameEnvironment(activation.environment, activeEnvironment)) {
      await audit("terminal_activation_failed", req, null, { activationId: activation.id, reason: "environment_mismatch", activationEnvironment: activation.environment, activeEnvironment });
      return res.status(403).json({ error: "terminal_environment_mismatch" });
    }

    const uuid = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString("hex");
    const id = "term_" + uuid;
    const secret = crypto.randomBytes(32).toString("hex");
    const token = signDeviceToken(id);
    const tokenHash = await bcrypt.hash(token, ROUNDS);
    const terminalName = requestedName || activation.terminal_name || activation.terminalName;
    const branchId = activation.branch_id ?? activation.branchId;
    if (isMySql) {
      await q(
        `INSERT INTO devices (device_id, terminal_uuid, name, branch_id, token_hash, terminal_secret_hash, app_version, status, revoked_at, last_seen_at, environment)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'ACTIVE',NULL,NOW(),$8)`,
        [id, uuid, terminalName, branchId, tokenHash, terminalSecretHash(secret), appVersion, activeEnvironment]
      );
      await q(
        `UPDATE terminal_activation_codes SET used_at = NOW(), used_by_terminal_uuid = $1 WHERE id = $2`,
        [uuid, activation.id]
      );
    } else {
      await q(
        `INSERT INTO devices (device_id, terminal_uuid, name, branch_id, token_hash, terminal_secret_hash, app_version, status, revoked_at, last_seen_at, environment)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'ACTIVE',NULL,now(),$8)`,
        [id, uuid, terminalName, branchId, tokenHash, terminalSecretHash(secret), appVersion, activeEnvironment]
      );
      await q(
        `UPDATE terminal_activation_codes SET used_at = now(), used_by_terminal_uuid = $1 WHERE id = $2`,
        [uuid, activation.id]
      );
    }
    await audit("terminal_activated", req, null, { terminalId: id, terminalUuid: uuid, branchId, terminalName, appVersion, environment: activeEnvironment });
    res.json({ ok: true, terminal: { id, uuid, branchId, terminalName, status: "ACTIVE", appVersion, environment: activeEnvironment }, terminalSecret: secret });
  } catch (error) {
    console.error("terminal activation failed:", error);
    res.status(500).json({ error: "terminal_activation_failed" });
  }
});

let deviceRepairSchema;
function ensureDeviceRepairSchema() {
  deviceRepairSchema ||= q(`CREATE TABLE IF NOT EXISTS device_repairs (
    id VARCHAR(64) PRIMARY KEY,
    target_key VARCHAR(255) NOT NULL,
    environment VARCHAR(16) NOT NULL,
    action VARCHAR(24) NOT NULL,
    requested_at BIGINT NOT NULL,
    completed_at BIGINT,
    outcome VARCHAR(16)
  )`).catch((error) => {
    deviceRepairSchema = null;
    throw error;
  });
  return deviceRepairSchema;
}

const DEVICE_REPAIR_TTL = 24 * 60 * 60 * 1000;
async function deviceRepairMailbox(req, res, next) {
  try {
    await ensureDeviceRepairSchema();
    const target = req.sessionId ? `browser:${req.sessionId}` : `terminal:${req.terminalUuid || ""}`;
    if (target === "terminal:") return res.status(403).json({ error: "registered_terminal_required" });
    const environment = await getActiveEnvironmentMode();
    const now = Date.now();
    const id = String(req.body?.id || "");
    if (id) {
      const outcome = req.body?.outcome;
      if (!["completed", "failed"].includes(outcome)) return res.status(400).json({ error: "invalid_repair_outcome" });
      await q(`UPDATE device_repairs SET completed_at = $1, outcome = $2
        WHERE id = $3 AND target_key = $4 AND environment = $5 AND completed_at IS NULL`, [now, outcome, id, target, environment]);
      return res.json({ ok: true });
    }
    const result = await q(`SELECT id, action FROM device_repairs
      WHERE target_key = $1 AND environment = $2 AND completed_at IS NULL AND requested_at > $3
      ORDER BY requested_at ASC, id ASC LIMIT 1`, [target, environment, now - DEVICE_REPAIR_TTL]);
    return res.json({ repair: result.rows[0] || null });
  } catch (error) {
    return next(error);
  }
}

router.post("/device-repairs/browser", requireUserSession, deviceRepairMailbox);
router.post("/device-repairs/terminal", requireDevice, deviceRepairMailbox);
router.post("/device-repairs", requireOwnerOrAdmin, async (req, res, next) => {
  try {
    await ensureDeviceRepairSchema();
    const { kind, targetId, action } = req.body || {};
    if (!["browser", "terminal"].includes(kind) || typeof targetId !== "string" || !targetId || targetId.length > 128
      || !["sync", "cache-sync"].includes(action)) return res.status(400).json({ error: "invalid_device_repair" });
    const environment = await getActiveEnvironmentMode();
    const targetQuery = kind === "browser"
      ? "SELECT id FROM user_sessions WHERE id = $1 AND environment = $2 AND terminal_uuid IS NULL AND is_active = true AND expires_at > now()"
      : "SELECT terminal_uuid FROM devices WHERE terminal_uuid = $1 AND environment = $2 AND revoked_at IS NULL AND LOWER(status) = 'active'";
    if (!(await q(targetQuery, [targetId, environment])).rows.length) return res.status(404).json({ error: "device_unavailable" });
    const now = Date.now();
    const target = `${kind}:${targetId}`;
    const existing = await q(`SELECT id FROM device_repairs WHERE target_key = $1 AND environment = $2
      AND action = $3 AND completed_at IS NULL AND requested_at > $4 LIMIT 1`, [target, environment, action, now - DEVICE_REPAIR_TTL]);
    if (existing.rows.length) return res.json({ id: existing.rows[0].id });
    const id = crypto.randomUUID();
    await q("INSERT INTO device_repairs (id, target_key, environment, action, requested_at) VALUES ($1, $2, $3, $4, $5)", [id, target, environment, action, now]);
    return res.json({ id });
  } catch (error) {
    return next(error);
  }
});

router.get("/terminals", requireOwnerOrAdmin, async (_req, res) => {
  await ensureAuthSchema();
  const result = await q(
    isMySql
      ? `SELECT device_id AS id, terminal_uuid AS uuid, branch_id AS branchId, name AS terminalName,
                status, last_seen_at AS lastSeen, app_version AS appVersion, created_at AS createdAt, revoked_at AS revokedAt
           FROM devices
          WHERE terminal_uuid IS NOT NULL
          ORDER BY created_at DESC`
      : `SELECT device_id AS "id", terminal_uuid AS "uuid", branch_id AS "branchId", name AS "terminalName",
                status, last_seen_at AS "lastSeen", app_version AS "appVersion", created_at AS "createdAt", revoked_at AS "revokedAt"
           FROM devices
          WHERE terminal_uuid IS NOT NULL
          ORDER BY created_at DESC`,
    []
  );
  const browserSessions = await q(
    `SELECT s.id, s.device_name AS ${isMySql ? "deviceName" : '"deviceName"'}, s.last_seen AS ${isMySql ? "lastSeen" : '"lastSeen"'},
            c.name AS ${isMySql ? "accountName" : '"accountName"'}, c.branch_id AS ${isMySql ? "branchId" : '"branchId"'}
       FROM user_sessions s JOIN credentials c ON c.id = s.user_id
      WHERE s.is_active = true AND s.expires_at > now()
        AND s.terminal_uuid IS NULL AND s.environment = $1
      ORDER BY s.last_seen DESC`,
    [await getActiveEnvironmentMode()]
  );
  await ensureDeviceRepairSchema();
  const repairs = await q(`SELECT target_key, outcome, action FROM device_repairs WHERE environment = $1 AND requested_at > $2
    ORDER BY requested_at DESC, id DESC`, [await getActiveEnvironmentMode(), Date.now() - DEVICE_REPAIR_TTL]);
  const latestRepairs = {};
  for (const repair of repairs.rows) {
    latestRepairs[repair.target_key] ??= { action: repair.action, status: repair.outcome || "queued" };
  }
  res.json({
    latestRepairs,
    terminals: result.rows.map((row) => ({ ...row, status: terminalStatus(row.status) })),
    browserSessions: browserSessions.rows,
  });
});

router.post("/terminals/:uuid", requireOwnerOrAdmin, async (req, res) => {
  await ensureAuthSchema();
  const uuid = String(req.params.uuid || "").trim();
  const action = String(req.body?.action || "update").toLowerCase();
  const terminalName = req.body?.terminalName == null ? null : String(req.body.terminalName).trim().slice(0, 255);
  if (!uuid) return res.status(400).json({ error: "terminal_uuid_required" });

  let status = null;
  if (action === "disable") status = "DISABLED";
  if (action === "revoke") status = "REVOKED";
  if (action === "activate") status = "ACTIVE";

  const fields = [];
  const values = [];
  const add = (sql, value) => { values.push(value); fields.push(sql.replace("?", "$" + values.length)); };
  if (terminalName) add("name = ?", terminalName);
  if (status) add("status = ?", status);
  if (status === "REVOKED") fields.push(`revoked_at = ${isMySql ? "NOW()" : "now()"}`);
  if (status === "ACTIVE") fields.push("revoked_at = NULL");
  if (!fields.length) return res.status(400).json({ error: "no_terminal_changes" });
  values.push(uuid);
  const before = await q("SELECT device_id, branch_id, status FROM devices WHERE terminal_uuid = $1 LIMIT 1", [uuid]);
  const terminal = before.rows[0];
  if (!terminal) return res.status(404).json({ error: "terminal_not_found" });
  await q(`UPDATE devices SET ${fields.join(", ")} WHERE terminal_uuid = $${values.length}`, values);
  if (status === "DISABLED" || status === "REVOKED") {
    await q(
      `UPDATE user_sessions
          SET is_active = false
        WHERE is_active = true
          AND (terminal_uuid = $1 OR device_id = $2)`,
      [uuid, terminal.device_id ?? terminal.deviceId]
    );
  }
  await audit("terminal_updated", req, req.account?.id || null, { terminalUuid: uuid, action, status, terminalName, branchId: terminal.branch_id ?? terminal.branchId ?? null });
  res.json({ ok: true });
});

const ownerRegistrationDisabled = (_req, res) => {
  res.status(403).json({ error: "owner_registration_disabled" });
};

router.post("/send-code", ownerRegistrationDisabled);
router.post("/verify-code", ownerRegistrationDisabled);

router.post("/request-password-reset", async (req, res) => {
  await ensureAuthSchema();
  const target = normalizeTarget("email", req.body?.email || req.body?.identifier);
  if (!validTarget("email", target)) return res.status(400).json({ error: "invalid_email" });
  const { ipAddress } = requestMeta(req);
  const generic = { ok: true, message: "If that admin email exists, a reset link has been sent." };

  try {
    if (passwordResetRateLimited(target, ipAddress)) {
      await audit("password_reset_rate_limited", req, null, { target: maskEmail(target), ipAddress });
      return res.json(generic);
    }
    const result = await q(
      `SELECT id, kind, status, password_hash
         FROM credentials
        WHERE LOWER(email) = $1
          AND password_hash IS NOT NULL
          AND status = 'active'
        LIMIT 1`,
      [target]
    );
    const account = result.rows[0];
    if (!account || account.kind !== "admin") {
      await audit("password_reset_requested", req, null, { target: maskEmail(target), accepted: false });
      return res.json(generic);
    }

    const rateResult = await q(
      `SELECT ${isMySql ? "COUNT(*)" : "COUNT(*)::int"} AS n
         FROM password_reset_tokens
        WHERE requested_email = $1
          AND COALESCE(ip_address, '') = COALESCE($2, '')
          AND created_at > ${isMySql ? "DATE_SUB(NOW(), INTERVAL " + PASSWORD_RESET_RATE_WINDOW_MINUTES + " MINUTE)" : "now() - ($3::int * interval '1 minute')"}`,
      isMySql ? [target, ipAddress] : [target, ipAddress, PASSWORD_RESET_RATE_WINDOW_MINUTES]
    );
    const recentRequests = Number(rateResult.rows[0]?.n || 0);
    if (recentRequests >= PASSWORD_RESET_RATE_MAX) {
      await audit("password_reset_rate_limited", req, account.id, { target: maskEmail(target), ipAddress });
      return res.json(generic);
    }

    await q("UPDATE password_reset_tokens SET used_at = " + (isMySql ? "NOW()" : "now()") + " WHERE user_id = $1 AND used_at IS NULL", [account.id]);
    const token = crypto.randomBytes(32).toString("base64url");
    const id = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString("hex");
    const hashedToken = tokenHash(token);
    await q(
      `INSERT INTO password_reset_tokens (id, user_id, token_hash, requested_email, ip_address, expires_at)
       VALUES ($1,$2,$3,$4,$5,${isMySql ? "DATE_ADD(NOW(), INTERVAL " + PASSWORD_RESET_TTL_MINUTES + " MINUTE)" : "now() + ($6::int * interval '1 minute')"})`,
      isMySql ? [id, account.id, hashedToken, target, ipAddress] : [id, account.id, hashedToken, target, ipAddress, PASSWORD_RESET_TTL_MINUTES]
    );
    const resetUrl = `${publicAppBaseUrl(req)}/?resetToken=${encodeURIComponent(token)}`;
    await sendPasswordResetEmail({ target, resetUrl, expiresInMinutes: PASSWORD_RESET_TTL_MINUTES });
    await audit("password_reset_link_sent", req, account.id, { target: maskEmail(target), expiresInMinutes: PASSWORD_RESET_TTL_MINUTES });
    res.json(generic);
  } catch (error) {
    console.error("request-password-reset failed:", error);
    res.status(error.statusCode || 500).json({ error: error.message || "password_reset_request_failed" });
  }
});

router.post("/validate-password-reset", async (req, res) => {
  await ensureAuthSchema();
  const token = String(req.body?.token || "").trim();
  if (!token) return res.status(400).json({ error: "reset_token_required" });
  try {
    const result = await q(
      `SELECT prt.id, prt.expires_at, prt.used_at, c.email, c.status
         FROM password_reset_tokens prt
         JOIN credentials c ON c.id = prt.user_id
        WHERE prt.token_hash = $1
        LIMIT 1`,
      [tokenHash(token)]
    );
    const row = result.rows[0];
    if (!row || row.used_at || new Date(row.expires_at).getTime() <= Date.now() || row.status !== "active") {
      return res.status(400).json({ error: "reset_token_invalid_or_expired" });
    }
    res.json({ ok: true, target: maskEmail(row.email) });
  } catch (error) {
    console.error("validate-password-reset failed:", error);
    res.status(500).json({ error: "password_reset_validate_failed" });
  }
});

router.post("/reset-password", async (req, res) => {
  await ensureAuthSchema();
  const token = String(req.body?.token || "").trim();
  const password = String(req.body?.password || "");
  const confirmPassword = String(req.body?.confirmPassword || req.body?.passwordConfirm || password);
  if (!token) return res.status(400).json({ error: "reset_token_required" });
  if (password !== confirmPassword) return res.status(400).json({ error: "passwords_do_not_match" });
  const policyIssue = passwordPolicyIssue(password);
  if (policyIssue) return res.status(400).json({ error: policyIssue });

  try {
    const result = await q(
      `SELECT prt.id AS reset_id, prt.expires_at, prt.used_at, prt.requested_email, c.id, c.kind, c.status, c.password_hash
         FROM password_reset_tokens prt
         JOIN credentials c ON c.id = prt.user_id
        WHERE prt.token_hash = $1
        LIMIT 1`,
      [tokenHash(token)]
    );
    const account = result.rows[0];
    if (!account || account.kind !== "admin" || account.status !== "active" || account.used_at || new Date(account.expires_at).getTime() <= Date.now()) {
      return res.status(400).json({ error: "reset_token_invalid_or_expired" });
    }
    const samePassword = await bcrypt.compare(password, account.password_hash);
    if (samePassword) return res.status(400).json({ error: "password_reused" });

    const passwordHash = await bcrypt.hash(password, ROUNDS);
    await q(`UPDATE credentials SET password_hash = $1, updated_at = ${isMySql ? "NOW()" : "now()"} WHERE id = $2`, [passwordHash, account.id]);
    await q(`UPDATE password_reset_tokens SET used_at = ${isMySql ? "NOW()" : "now()"} WHERE id = $1`, [account.reset_id]);
    await q("UPDATE user_sessions SET is_active = false WHERE user_id = $1", [account.id]);
    await audit("password_reset_completed", req, account.id, { target: maskEmail(account.requested_email), resetId: account.reset_id });
    res.json({ ok: true });
  } catch (error) {
    console.error("reset-password failed:", error);
    const status = error.statusCode || 500;
    res.status(status).json({ error: status >= 500 ? "password_reset_failed" : error.message });
  }
});

router.post("/resend-email-verification", async (req, res) => {
  await ensureAuthSchema();
  const target = normalizeTarget("email", req.body?.email || req.body?.identifier);
  if (!validTarget("email", target)) return res.status(400).json({ error: "invalid_email" });
  const { ipAddress } = requestMeta(req);
  try {
    const result = await q(
      `SELECT id, kind, status, email_verified, rights
         FROM credentials
        WHERE LOWER(email) = $1
          AND password_hash IS NOT NULL
          AND status = 'active'
        LIMIT 1`,
      [target]
    );
    const account = result.rows[0];
    if (!account || !requiresManagementEmailAuth(account)) {
      await audit("email_verification_resend_requested", req, null, { target: maskEmail(target), accepted: false });
      return res.json({ ok: true, target: maskEmail(target), resendAfterSeconds: EMAIL_VERIFICATION_RESEND_SECONDS });
    }
    if (account.email_verified ?? account.emailVerified) {
      await audit("email_verification_resend_skipped", req, account.id, { target: maskEmail(target), reason: "already_verified" });
      return res.json({ ok: true, alreadyVerified: true, target: maskEmail(target) });
    }
    if (bucketRateLimited(emailVerificationBuckets, `${target}|${ipAddress || ""}`, EMAIL_VERIFICATION_RATE_WINDOW_MINUTES, EMAIL_VERIFICATION_RATE_MAX)) {
      await audit("email_verification_resend_rate_limited", req, account.id, { target: maskEmail(target), ipAddress });
      return res.status(429).json({ error: "too_many_attempts", resendAfterSeconds: EMAIL_VERIFICATION_RESEND_SECONDS });
    }
    const expiresInMinutes = await sendAndStoreCode({ channel: "email", target, purpose: "email_verification" });
    await audit("email_verification_code_sent", req, account.id, { target: maskEmail(target), expiresInMinutes });
    res.json({ ok: true, target: maskEmail(target), expiresInMinutes, resendAfterSeconds: EMAIL_VERIFICATION_RESEND_SECONDS });
  } catch (error) {
    console.error("resend email verification failed:", error);
    await audit("email_verification_resend_failed", req, null, { target: maskEmail(target), reason: error.message });
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "email_verification_send_failed" });
  }
});

router.post("/verify-email", async (req, res) => {
  await ensureAuthSchema();
  const target = normalizeTarget("email", req.body?.email || req.body?.identifier);
  const code = String(req.body?.code || "").trim();
  if (!validTarget("email", target) || !/^\d{6}$/.test(code)) return res.status(400).json({ error: "invalid_code_request" });
  try {
    const result = await q(
      `SELECT id, kind, status, email_verified, rights
         FROM credentials
        WHERE LOWER(email) = $1
          AND password_hash IS NOT NULL
          AND status = 'active'
        LIMIT 1`,
      [target]
    );
    const account = result.rows[0];
    if (!account || !requiresManagementEmailAuth(account)) {
      await audit("email_verification_failed", req, null, { target: maskEmail(target), reason: "account_not_found" });
      return res.status(401).json({ error: "invalid_code" });
    }
    if (account.email_verified ?? account.emailVerified) {
      await audit("email_verification_already_verified", req, account.id, { target: maskEmail(target) });
      return res.json({ ok: true, alreadyVerified: true });
    }
    await verifyAuthCode({ channel: "email", target, code, purpose: "email_verification", consume: true });
    await q(`UPDATE credentials SET email_verified = ${isMySql ? "true" : "true"}, updated_at = ${isMySql ? "NOW()" : "now()"} WHERE id = $1`, [account.id]);
    await audit("email_verification_completed", req, account.id, { target: maskEmail(target) });
    res.json({ ok: true });
  } catch (error) {
    console.error("verify email failed:", error);
    await audit("email_verification_failed", req, null, { target: maskEmail(target), reason: error.message });
    const status = error.statusCode || 500;
    res.status(status).json({ error: status >= 500 ? "email_verification_failed" : error.message });
  }
});

router.post("/register-owner", ownerRegistrationDisabled);

function credentialToUserRecord(row, { deleted = false } = {}) {
  const account = publicAccount(row);
  const rights = Array.isArray(account.rights)
    ? account.rights
    : Array.isArray(account.rights?.rights)
      ? account.rights.rights
      : [];
  const fingerprintEnrolled = row.fingerprint_enrolled ?? row.fingerprintEnrolled;
  return {
    id: account.id,
    name: account.name,
    role: account.role,
    email: row.email || "",
    phone: row.phone || "",
    branchId: account.branchId || null,
    rights,
    status: deleted ? "deleted" : (account.status || "active"),
    synced: true,
    updatedAt: Date.now(),
    ...(fingerprintEnrolled == null ? {} : { fingerprintEnrolled: Boolean(fingerprintEnrolled) }),
  };
}

async function persistUserRecord(row, { deleted = false } = {}) {
  if (!row || row.kind === "admin") return null;
  const timestamp = Date.now();
  const payload = { ...credentialToUserRecord(row, { deleted }), updatedAt: timestamp };
  const params = [row.id, row.branch_id ?? row.branchId ?? null, timestamp, deleted, JSON.stringify(payload)];
  if (isMySql) {
    await q(
      `INSERT INTO records (id, type, branch_id, device_id, updated_at, server_ts, deleted, payload)
       VALUES ($1, 'user', $2, NULL, $3, $3, $4, $5)
       ON DUPLICATE KEY UPDATE
         branch_id = VALUES(branch_id),
         device_id = NULL,
         updated_at = VALUES(updated_at),
         server_ts = VALUES(server_ts),
         deleted = VALUES(deleted),
         payload = VALUES(payload)`,
      params
    );
  } else {
    await q(
      `INSERT INTO records (id, type, branch_id, device_id, updated_at, server_ts, deleted, payload)
       VALUES ($1, 'user', $2, NULL, $3, $3, $4, $5)
       ON CONFLICT (type, id) DO UPDATE SET
         branch_id = EXCLUDED.branch_id,
         device_id = NULL,
         updated_at = EXCLUDED.updated_at,
         server_ts = EXCLUDED.server_ts,
         deleted = EXCLUDED.deleted,
         payload = EXCLUDED.payload`,
      params
    );
  }
  return payload;
}

router.get("/users", requireAdminOrSupervisor, async (_req, res) => {
  await ensureAuthSchema();
  try {
    const result = await q(
      `SELECT id, kind, name, email, phone, branch_id, rights, status, email_verified, updated_at
         FROM credentials
        WHERE status <> 'deleted'
          AND kind <> 'admin'
        ORDER BY name ASC`,
      []
    );
    const fingerprintResult = await q("SELECT user_id FROM user_fingerprints", []);
    const fingerprintUserIds = new Set(fingerprintResult.rows.map((row) => String(row.user_id ?? row.userId)));
    for (const row of result.rows) row.fingerprint_enrolled = fingerprintUserIds.has(String(row.id));
    const existing = await q("SELECT id FROM records WHERE type = 'user' AND deleted = false", []);
    const recordedIds = new Set(existing.rows.map((row) => String(row.id)));
    for (const row of result.rows) {
      if (!recordedIds.has(String(row.id))) await persistUserRecord(row);
    }
    res.json({ users: result.rows.map((row) => credentialToUserRecord(row)) });
  } catch (error) {
    console.error("list users failed:", error);
    res.status(500).json({ error: "list_users_failed" });
  }
});

router.post("/users/:id/supervisor-rights", requireOwnerOrAdmin, async (req, res) => {
  const allowed = new Set(["supervisor_invoices", "supervisor_audit", "supervisor_stock", "supervisor_externalLoans", "supervisor_mpesa", "supervisor_close", "supervisor_voids"]);
  const selected = req.body?.rights;
  if (!Array.isArray(selected) || selected.some((right) => !allowed.has(right))) {
    return res.status(400).json({ error: "invalid_supervisor_rights" });
  }
  try {
    await ensureAuthSchema();
    const existing = await q("SELECT id, kind, rights FROM credentials WHERE id = $1", [req.params.id]);
    const row = existing.rows[0];
    if (!row || row.kind !== "user" || String(publicAccount(row).role).trim().toLowerCase() !== "supervisor") {
      return res.status(404).json({ error: "supervisor_account_required" });
    }
    const account = publicAccount(row);
    const prior = Array.isArray(account.rights) ? account.rights : [];
    const rights = { ...row.rights, role: account.role, rights: [...new Set([
      ...prior.filter((right) => right !== "supervisor_app_rights" && !allowed.has(right)),
      "supervisor_app_rights",
      SUPERVISOR_VOID_RIGHTS_CONFIGURED,
      ...selected,
    ])] };
    await q("UPDATE credentials SET rights = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2", [rights, row.id]);
    const result = await q("SELECT id, kind, name, email, phone, branch_id, rights, status FROM credentials WHERE id = $1", [row.id]);
    const user = await persistUserRecord(result.rows[0]);
    return res.json({ ok: true, user });
  } catch (error) {
    console.error("Supervisor rights update failed:", error);
    return res.status(500).json({ error: "supervisor_rights_update_failed" });
  }
});

router.post("/users", requireAdminOrSupervisor, async (req, res) => {
  await ensureAuthSchema();
  const { id, name, role, email, phone, password, pin, branchId, rights = [] } = req.body || {};
  if (!id || !name || !role) return res.status(400).json({ error: "id_name_role_required" });
  const allowedRoles = new Set(["Cashier", "Supervisor", "Manager", "Admin"]);
  if (!allowedRoles.has(role)) return res.status(400).json({ error: "invalid_role" });
  const isAdmin = role === "Admin" || id === "admin";
  if (isAdmin && !["owner", "admin"].includes(credentialRole(req.account))) {
    return res.status(403).json({ error: "admin_account_management_requires_owner_or_admin" });
  }
  const isCashier = role === "Cashier" && !isAdmin;
  const hasEmergencyPin = !isCashier && String(pin || "").length > 0;
  if (isCashier && !/^\d{4}$/.test(String(pin || ""))) return res.status(400).json({ error: "cashier_pin_required" });
  if (hasEmergencyPin && !/^\d{4}$/.test(String(pin))) return res.status(400).json({ error: "emergency_pin_invalid" });
  if (!isCashier && (!email || !password)) return res.status(400).json({ error: "email_password_required" });

  try {
    const credentialId = isAdmin ? "admin" : id;
    const kind = isAdmin ? "admin" : isCashier ? "cashier" : "user";
    let credentialBranchId = isAdmin ? null : (String(branchId || "").trim() || null);
    if (isCashier) {
      if (!credentialBranchId) return res.status(400).json({ error: "branch_required" });
      const terminal = await activeTerminalForBranch(credentialBranchId);
      if (!terminal) return res.status(409).json({ error: "branch_terminal_required" });
    }
    if (isCashier || hasEmergencyPin) {
      const duplicatePinOwner = await pinAlreadyAssigned(pin, credentialId);
      if (duplicatePinOwner) return res.status(409).json({ error: "duplicate_pin", ownerId: duplicatePinOwner });
    }
    const pinHash = isCashier || hasEmergencyPin ? await bcrypt.hash(String(pin), ROUNDS) : null;
    const pinLookup = isCashier || hasEmergencyPin ? pinLookupHash(pin) : null;
    const passwordHash = !isCashier ? await bcrypt.hash(String(password), ROUNDS) : null;
    const normalizedEmail = !isCashier ? String(email).trim().toLowerCase() : null;
    const normalizedPhone = !isCashier && phone ? String(phone).trim() : null;
    const rightsPayload = isAdmin ? { admin: true, role: "Admin" } : Array.isArray(rights) ? { role, rights } : { ...(rights || {}), role };
    if (!isAdmin) {
      delete rightsPayload.cape_town_takeaway;
      const requestedRights = Array.isArray(rightsPayload.rights) ? rightsPayload.rights : [];
      rightsPayload.rights = requestedRights.filter((right) => right !== "cape_town_takeaway");
      if (isCashier && credentialBranchId === "b_cpt") {
        const prior = await q("SELECT rights FROM credentials WHERE id = $1 LIMIT 1", [credentialId]);
        if (prior.rows[0]?.rights?.rights?.includes("cape_town_takeaway")
            || (["owner", "admin"].includes(credentialRole(req.account)) && requestedRights.includes("cape_town_takeaway"))) {
          rightsPayload.rights.push("cape_town_takeaway");
        }
      }
    }

    if (isMySql) {
      await q(
        `INSERT INTO credentials (id, kind, name, email, phone, pin_hash, pin_lookup_hash, password_hash, branch_id, rights)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON DUPLICATE KEY UPDATE
           kind = VALUES(kind),
           name = VALUES(name),
           email = VALUES(email),
           phone = VALUES(phone),
           pin_hash = COALESCE(VALUES(pin_hash), pin_hash),
           pin_lookup_hash = COALESCE(VALUES(pin_lookup_hash), pin_lookup_hash),
           password_hash = VALUES(password_hash),
           branch_id = VALUES(branch_id),
           rights = VALUES(rights),
           updated_at = NOW()`,
        [credentialId, kind, String(name).trim(), normalizedEmail, normalizedPhone, pinHash, pinLookup, passwordHash, credentialBranchId, rightsPayload]
      );
    } else {
      await q(
        `INSERT INTO credentials (id, kind, name, email, phone, pin_hash, pin_lookup_hash, password_hash, branch_id, rights)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (id) DO UPDATE SET
           kind = EXCLUDED.kind,
           name = EXCLUDED.name,
           email = EXCLUDED.email,
           phone = EXCLUDED.phone,
           pin_hash = COALESCE(EXCLUDED.pin_hash, credentials.pin_hash),
           pin_lookup_hash = COALESCE(EXCLUDED.pin_lookup_hash, credentials.pin_lookup_hash),
           password_hash = EXCLUDED.password_hash,
           branch_id = EXCLUDED.branch_id,
           rights = EXCLUDED.rights,
           updated_at = now()`,
        [credentialId, kind, String(name).trim(), normalizedEmail, normalizedPhone, pinHash, pinLookup, passwordHash, credentialBranchId, rightsPayload]
      );
    }
    await q("UPDATE user_sessions SET is_active = false WHERE user_id = $1", [credentialId]);
    const result = await q("SELECT id, kind, name, email, phone, branch_id, rights, status FROM credentials WHERE id = $1", [credentialId]);
    const user = await persistUserRecord(result.rows[0]);
    res.json({ ok: true, account: publicAccount(result.rows[0]), user });
  } catch (error) {
    if (uniqueViolation(error)) return res.status(409).json({ error: "duplicate_pin" });
    console.error("upsert user credential failed:", error);
    res.status(error.statusCode || 500).json({ error: error.message || "upsert_user_failed" });
  }
});

router.post("/users/:id/emergency-pin", requireOwnerOrAdmin, async (req, res) => {
  await ensureAuthSchema();
  const id = String(req.params.id || "").trim();
  const pin = String(req.body?.pin || "").trim();
  if (!id || !/^\d{4}$/.test(pin)) return res.status(400).json({ error: "emergency_pin_invalid" });
  try {
    const result = await q(
      "SELECT id, kind, name, branch_id, rights, status FROM credentials WHERE id = $1 LIMIT 1",
      [id]
    );
    const row = result.rows[0];
    if (!row || row.status !== "active" || !["supervisor", "manager", "admin", "owner"].includes(credentialRole(row))) {
      return res.status(403).json({ error: "supervisor_account_required" });
    }
    const duplicatePinOwner = await pinAlreadyAssigned(pin, id);
    if (duplicatePinOwner) return res.status(409).json({ error: "duplicate_pin", ownerId: duplicatePinOwner });
    await q(
      `UPDATE credentials
          SET pin_hash = $1,
              pin_lookup_hash = $2,
              updated_at = ${isMySql ? "NOW()" : "now()"}
        WHERE id = $3`,
      [await bcrypt.hash(pin, ROUNDS), pinLookupHash(pin), id]
    );
    await audit("emergency_checkout_pin_changed", req, id, { byUser: req.account?.id || null });
    res.json({ ok: true });
  } catch (error) {
    if (uniqueViolation(error)) return res.status(409).json({ error: "duplicate_pin" });
    console.error("emergency checkout PIN update failed:", error);
    res.status(500).json({ error: "emergency_pin_update_failed" });
  }
});

router.post("/users/:id/takeaway-right", requireOwnerOrAdmin, async (req, res) => {
  await ensureAuthSchema();
  const id = String(req.params.id || "").trim();
  const enabled = req.body?.enabled;
  if (!id || typeof enabled !== "boolean") return res.status(400).json({ error: "invalid_takeaway_right" });
  try {
    const { rows: [account] } = await q(
      "SELECT id, kind, name, email, phone, branch_id, rights, status FROM credentials WHERE id = $1 LIMIT 1", [id]);
    if (!account || account.kind !== "cashier" || account.branch_id !== "b_cpt" || account.status === "deleted") {
      return res.status(404).json({ error: "cape_town_cashier_required" });
    }
    const rights = { ...account.rights };
    rights.rights = (Array.isArray(rights.rights) ? rights.rights : []).filter((right) => right !== "cape_town_takeaway");
    if (enabled) rights.rights.push("cape_town_takeaway");
    await q(`UPDATE credentials SET rights = $1, updated_at = ${isMySql ? "NOW()" : "now()"} WHERE id = $2`, [rights, id]);
    const user = await persistUserRecord({ ...account, rights });
    await audit("cashier_takeaway_right_changed", req, id, { enabled });
    return res.json({ ok: true, user });
  } catch (error) {
    console.error("update cashier takeaway right failed:", error);
    return res.status(500).json({ error: "takeaway_right_update_failed" });
  }
});

router.post("/users/:id/status", requireAdminOrSupervisor, async (req, res) => {
  await ensureAuthSchema();
  const id = String(req.params.id || "").trim();
  const status = String(req.body?.status || "").trim().toLowerCase();
  if (!id || id === "admin") return res.status(400).json({ error: "invalid_user_id" });
  if (!["active", "inactive"].includes(status)) return res.status(400).json({ error: "invalid_user_status" });
  try {
    const existing = await q(
      "SELECT id, kind, name, email, phone, branch_id, rights, status FROM credentials WHERE id = $1 LIMIT 1",
      [id]
    );
    const account = existing.rows[0];
    if (!account) return res.status(404).json({ error: "user_not_found" });
    if (account.status === "deleted") return res.status(409).json({ error: "deleted_user_cannot_be_enabled" });

    await q(
      `UPDATE credentials
          SET status = $1,
              updated_at = ${isMySql ? "NOW()" : "now()"}
        WHERE id = $2`,
      [status, id]
    );
    if (status === "inactive") {
      await q("UPDATE user_sessions SET is_active = false WHERE user_id = $1", [id]);
    }
    const updated = { ...account, status };
    const user = await persistUserRecord(updated);
    await audit(status === "active" ? "user_enabled" : "user_disabled", req, id, { byUser: req.account?.id || null });
    res.json({ ok: true, account: publicAccount(updated), user });
  } catch (error) {
    console.error("update user status failed:", error);
    res.status(500).json({ error: "user_status_update_failed" });
  }
});

router.post("/users/:id/delete", requireAdminOrSupervisor, async (req, res) => {
  await ensureAuthSchema();
  const id = String(req.params.id || "").trim();
  if (!id || id === "admin") return res.status(400).json({ error: "invalid_user_id" });
  try {
    const existing = await q("SELECT id, kind, name, email, phone, branch_id, rights, status FROM credentials WHERE id = $1", [id]);
    await q(
      `UPDATE credentials
          SET status = 'deleted',
              updated_at = ${isMySql ? "NOW()" : "now()"}
        WHERE id = $1`,
      [id]
    );
    await q("UPDATE user_sessions SET is_active = false WHERE user_id = $1", [id]);
    if (existing.rows[0]) await persistUserRecord({ ...existing.rows[0], status: "deleted" }, { deleted: true });
    await audit("user_deleted", req, id, { byUser: req.account?.id || null });
    res.json({ ok: true });
  } catch (error) {
    console.error("delete user failed:", error);
    res.status(500).json({ error: "delete_user_failed" });
  }
});

router.post("/fingerprints/enroll", requireAdminOrSupervisor, async (req, res) => {
  await ensureAuthSchema();
  const userId = String(req.body?.userId || "").trim();
  const template = String(req.body?.template || "").trim();
  const deviceSerial = String(req.body?.deviceSerial || "").trim().slice(0, 191) || null;
  if (!userId || !template) return res.status(400).json({ error: "user_and_template_required" });

  try {
    const user = await q("SELECT id, status FROM credentials WHERE id = $1 AND status = 'active'", [userId]);
    if (!user.rows[0]) return res.status(404).json({ error: "active_user_not_found" });
    const id = "fp_" + (crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString("hex"));
    const encrypted = encryptFingerprintTemplate(template);
    const hash = fingerprintTemplateHash(template);
    if (isMySql) {
      await q(
        `INSERT INTO user_fingerprints (id, user_id, finger_template, finger_template_hash, device_serial, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,NOW(),NOW())
         ON DUPLICATE KEY UPDATE
           finger_template = VALUES(finger_template),
           finger_template_hash = VALUES(finger_template_hash),
           device_serial = VALUES(device_serial),
           updated_at = NOW()`,
        [id, userId, encrypted, hash, deviceSerial]
      );
    } else if (process.env.PG_MEM === "1") {
      await q("DELETE FROM user_fingerprints WHERE user_id = $1", [userId]);
      await q(
        `INSERT INTO user_fingerprints (id, user_id, finger_template, finger_template_hash, device_serial, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,now(),now())`,
        [id, userId, encrypted, hash, deviceSerial]
      );
    } else {
      await q(
        `INSERT INTO user_fingerprints (id, user_id, finger_template, finger_template_hash, device_serial, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,now(),now())
         ON CONFLICT (user_id) DO UPDATE SET
           finger_template = EXCLUDED.finger_template,
           finger_template_hash = EXCLUDED.finger_template_hash,
           device_serial = EXCLUDED.device_serial,
           updated_at = now()`,
        [id, userId, encrypted, hash, deviceSerial]
      );
    }
    await audit("fingerprint_enrollment", req, userId, { deviceSerial });
    res.json({ ok: true, userId, deviceSerial, fingerprintEnrolled: true });
  } catch (error) {
    console.error("fingerprint enroll failed:", error);
    res.status(500).json({ error: "fingerprint_enroll_failed" });
  }
});

router.post("/fingerprints/remove", requireAdminOrSupervisor, async (req, res) => {
  await ensureAuthSchema();
  const userId = String(req.body?.userId || "").trim();
  if (!userId) return res.status(400).json({ error: "user_required" });
  try {
    await q("DELETE FROM user_fingerprints WHERE user_id = $1", [userId]);
    await audit("fingerprint_removed", req, userId, { byUser: req.account?.id || null });
    res.json({ ok: true, userId, fingerprintEnrolled: false });
  } catch (error) {
    console.error("fingerprint remove failed:", error);
    res.status(500).json({ error: "fingerprint_remove_failed" });
  }
});

router.post("/fingerprints/templates", async (req, res) => {
  await ensureAuthSchema();
  const requestedUserId = String(req.body?.userId || "").trim();
  try {
    const terminal = await verifiedTerminalFromRequest(req, { requireRegisteredTerminal: true });
    if (terminal.error) return res.status(401).json({ error: terminal.error });
    if (!terminal.branchId) return res.status(403).json({ error: "terminal_branch_required" });
    const userFilter = requestedUserId ? " AND f.user_id = $1" : "";
    const result = await q(
      isMySql
        ? `SELECT f.user_id AS userId, f.finger_template AS fingerTemplate, f.device_serial AS deviceSerial,
                  c.kind, c.name, c.email, c.phone, c.branch_id AS branchId, c.rights, c.status
            FROM user_fingerprints f
             JOIN credentials c ON c.id = f.user_id
            WHERE c.status = 'active'
              ${userFilter}`
        : `SELECT f.user_id AS "userId", f.finger_template AS "fingerTemplate", f.device_serial AS "deviceSerial",
                  c.kind, c.name, c.email, c.phone, c.branch_id AS "branchId", c.rights, c.status
             FROM user_fingerprints f
             JOIN credentials c ON c.id = f.user_id
            WHERE c.status = 'active'
              ${userFilter}`,
      requestedUserId ? [requestedUserId] : []
    );
    const visibleRows = result.rows.filter((row) => (row.branchId || row.branch_id || null) === terminal.branchId);
    const templates = visibleRows.flatMap((row) => {
      try {
        return [{
          userId: row.userId,
          template: decryptFingerprintTemplate(row.fingerTemplate),
          deviceSerial: row.deviceSerial || "",
          account: publicAccount({ ...row, id: row.userId, branch_id: row.branchId }),
        }];
      } catch (error) {
        console.warn("skipping unreadable fingerprint template:", {
          userId: row.userId,
          message: error instanceof Error ? error.message : String(error),
        });
        return [];
      }
    });
    res.json({ ok: true, templates });
  } catch (error) {
    console.error("fingerprint template list failed:", error);
    res.status(500).json({ error: "fingerprint_templates_failed" });
  }
});

router.post("/fingerprints/login", (_req, res) => {
  // A fingerprint match currently happens in the client and cannot be verified
  // by this API. Treating a claimed user ID as a biometric assertion allowed
  // direct session minting, so fingerprint sign-in remains unavailable until a
  // trusted, server-verifiable terminal assertion is introduced.
  res.status(503).json({ error: "fingerprint_sign_in_unavailable" });
});

router.post("/fingerprints/checkout", async (req, res) => {
  await ensureAuthSchema();
  const token = req.body?.sessionToken || req.headers.authorization?.replace(/^Bearer\s+/i, "");
  const userId = String(req.body?.userId || "").trim();
  const branchId = req.body?.branchId || null;
  const deviceSerial = String(req.body?.deviceSerial || "").trim().slice(0, 191) || null;
  if (!token || !userId) return res.status(401).json({ error: "session_and_user_required" });
  try {
    const active = await accountForSessionToken(token);
    if (!active || active.account.id !== userId || active.account.status !== "active") {
      await audit("fingerprint_failed", req, userId || null, { reason: "invalid_session", deviceSerial, branchId });
      return res.status(401).json({ error: "invalid_session" });
    }
    const fp = await q("SELECT user_id FROM user_fingerprints WHERE user_id = $1", [userId]);
    if (!fp.rows[0]) {
      await audit("fingerprint_failed", req, userId, { reason: "template_missing", deviceSerial, branchId });
      return res.status(403).json({ error: "fingerprint_template_missing" });
    }
    await audit("fingerprint_checkout", req, userId, { deviceSerial, branchId });
    res.json({ ok: true });
  } catch (error) {
    console.error("fingerprint checkout failed:", error);
    res.status(500).json({ error: "fingerprint_checkout_failed" });
  }
});

router.post("/fingerprints/failed", async (req, res) => {
  await ensureAuthSchema();
  const userId = String(req.body?.userId || "").trim() || null;
  const reason = String(req.body?.reason || "not_recognized").slice(0, 120);
  const branchId = req.body?.branchId || null;
  const deviceSerial = String(req.body?.deviceSerial || "").trim().slice(0, 191) || null;
  await audit("fingerprint_failed", req, userId, { reason, branchId, deviceSerial });
  res.json({ ok: true });
});


const capeTownPasskeyOrigin = new URL(process.env.CAPE_TOWN_PASSKEY_ORIGIN || "https://visionarypos.cloud");
const capeTownPasskeyChallenges = new Map();
const capeTownPinEnrollments = new Map();
const capeTownPasskeyAttempts = new Map();
const capeTownPasskeyChallengeMs = 2 * 60_000;
const capeTownPasskeyEnrollmentMs = 5 * 60_000;
let capeTownPasskeySchema;

function ensureCapeTownPasskeySchema() {
  capeTownPasskeySchema ||= q(`CREATE TABLE IF NOT EXISTS cape_town_cashier_passkeys (
    credential_hash VARCHAR(64) PRIMARY KEY,
    credential_id TEXT NOT NULL,
    user_id VARCHAR(191) NOT NULL,
    public_key TEXT NOT NULL,
    sign_count BIGINT NOT NULL DEFAULT 0
  )`).catch((error) => {
    capeTownPasskeySchema = null;
    throw error;
  });
  return capeTownPasskeySchema;
}

async function capeTownPasskeyBranch() {
  const { rows: [row] } = await q("SELECT payload FROM records WHERE type = 'branch' AND id = 'b_cpt' AND deleted = false");
  const branch = typeof row?.payload === "string" ? JSON.parse(row.payload) : row?.payload;
  return branch && branchPayloadIsEnabled(branch) && Number(branch.emergencyCashierUntil) > Date.now()
    && /^[a-f0-9-]{36}$/i.test(branch.emergencyCashierGrant || "") && Array.isArray(branch.emergencyCashierIds) ? branch : null;
}

function capeTownPasskeyRequest(req, res, next) {
  if (req.get("origin") !== capeTownPasskeyOrigin.origin) return res.status(403).json({ error: "passkey_origin_not_allowed" });
  const now = Date.now();
  for (const [key, times] of capeTownPasskeyAttempts) {
    if (times.at(-1) <= now - 60_000) capeTownPasskeyAttempts.delete(key);
  }
  if (bucketRateLimited(capeTownPasskeyAttempts, req.socket?.remoteAddress || "unknown", 1, 120)) {
    return res.status(429).json({ error: "cape_town_login_rate_limited" });
  }
  return next();
}

function retainCapeTownPasskeyState(map, key, value) {
  for (const [id, entry] of map) if (entry.expiresAt <= Date.now()) map.delete(id);
  if (map.size >= 2000) map.delete(map.keys().next().value);
  map.set(key, value);
}

function newCapeTownChallenge(options, fields) {
  const challengeId = crypto.randomUUID();
  retainCapeTownPasskeyState(capeTownPasskeyChallenges, challengeId, {
    ...fields, challenge: options.challenge, expiresAt: Date.now() + capeTownPasskeyChallengeMs
  });
  return { challengeId, options };
}

function consumeCapeTownChallenge(challengeId, operation) {
  const state = capeTownPasskeyChallenges.get(challengeId);
  capeTownPasskeyChallenges.delete(challengeId);
  return state?.operation === operation && state.expiresAt > Date.now() ? state : null;
}

function capeTownCredentialHash(id) {
  return crypto.createHash("sha256").update(id).digest("hex");
}

async function capeTownPasskeyEnrollment(req) {
  const token = String(req.get("x-session-token") || "").trim();
  const session = await loadUserSession(token, { capeTownCashier: true });
  if (!session || session.account.kind !== "cashier" || session.account.branchId !== "b_cpt") return null;
  const proof = capeTownPinEnrollments.get(session.sessionId);
  const branch = await capeTownPasskeyBranch();
  if (!proof || proof.expiresAt <= Date.now() || !branch || branch.emergencyCashierGrant !== token.split("_")[1]
    || !branch.emergencyCashierIds.includes(session.account.id)) return null;
  return session;
}

router.post("/cape-town-cashier/passkey/register-options", capeTownPasskeyRequest, async (req, res, next) => {
  try {
    const session = await capeTownPasskeyEnrollment(req);
    if (!session) return res.status(403).json({ error: "passkey_pin_sign_in_required" });
    await ensureCapeTownPasskeySchema();
    const { rows } = await q("SELECT credential_id FROM cape_town_cashier_passkeys WHERE user_id = $1", [session.account.id]);
    const options = await generateRegistrationOptions({
      rpName: "Cape Town Cashier",
      rpID: capeTownPasskeyOrigin.hostname,
      userID: crypto.createHash("sha256").update(session.account.id).digest(),
      userName: session.account.id,
      userDisplayName: session.account.name || session.account.id,
      attestationType: "none",
      excludeCredentials: rows.map((row) => ({ id: row.credential_id })),
      authenticatorSelection: { authenticatorAttachment: "platform", residentKey: "required", userVerification: "required" },
    });
    res.json(newCapeTownChallenge(options, { operation: "register", sessionId: session.sessionId }));
  } catch (error) { next(error); }
});

router.post("/cape-town-cashier/passkey/register", capeTownPasskeyRequest, async (req, res, next) => {
  try {
    const session = await capeTownPasskeyEnrollment(req);
    if (!session) return res.status(403).json({ error: "passkey_pin_sign_in_required" });
    const state = consumeCapeTownChallenge(req.body?.challengeId, "register");
    if (!state || state.sessionId !== session.sessionId) return res.status(400).json({ error: "passkey_challenge_expired" });
    const verification = await verifyRegistrationResponse({
      response: req.body?.credential, expectedChallenge: state.challenge, expectedOrigin: capeTownPasskeyOrigin.origin,
      expectedRPID: capeTownPasskeyOrigin.hostname, requireUserVerification: true,
    }).catch(() => null);
    if (!verification?.verified) return res.status(400).json({ error: "passkey_verification_failed" });
    const { credential } = verification.registrationInfo;
    const hash = capeTownCredentialHash(credential.id);
    await q(isMySql
      ? "INSERT INTO cape_town_cashier_passkeys (credential_hash, credential_id, user_id, public_key, sign_count) VALUES ($1,$2,$3,$4,$5) ON DUPLICATE KEY UPDATE credential_hash = credential_hash"
      : "INSERT INTO cape_town_cashier_passkeys (credential_hash, credential_id, user_id, public_key, sign_count) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (credential_hash) DO NOTHING",
    [hash, credential.id, session.account.id, Buffer.from(credential.publicKey).toString("base64url"), credential.counter]);
    const { rows: [saved] } = await q("SELECT user_id FROM cape_town_cashier_passkeys WHERE credential_hash = $1", [hash]);
    if (saved?.user_id !== session.account.id) return res.status(409).json({ error: "passkey_verification_failed" });
    capeTownPinEnrollments.delete(session.sessionId);
    await audit("cashier_passkey_registered", req, session.account.id, {});
    res.json({ ok: true });
  } catch (error) { next(error); }
});

router.post("/cape-town-cashier/passkey/sign-in-options", capeTownPasskeyRequest, async (req, res, next) => {
  try {
    const branch = await capeTownPasskeyBranch();
    if (!branch) return res.status(403).json({ error: "emergency_access_unavailable" });
    const options = await generateAuthenticationOptions({ rpID: capeTownPasskeyOrigin.hostname, userVerification: "required" });
    res.json(newCapeTownChallenge(options, { operation: "sign-in", grant: branch.emergencyCashierGrant }));
  } catch (error) { next(error); }
});

router.post("/cape-town-cashier/passkey/sign-in", capeTownPasskeyRequest, async (req, res, next) => {
  const state = consumeCapeTownChallenge(req.body?.challengeId, "sign-in");
  if (!state) return res.status(400).json({ error: "passkey_challenge_expired" });
  const credential = req.body?.credential;
  if (typeof credential?.id !== "string" || !/^[A-Za-z0-9_-]{1,1400}$/.test(credential.id)) {
    return res.status(401).json({ error: "passkey_verification_failed" });
  }
  try {
    await ensureCapeTownPasskeySchema();
    const hash = capeTownCredentialHash(credential.id);
    const { rows: [saved] } = await q("SELECT * FROM cape_town_cashier_passkeys WHERE credential_hash = $1", [hash]);
    if (!saved) return res.status(401).json({ error: "passkey_verification_failed" });
    const userHandle = crypto.createHash("sha256").update(saved.user_id).digest("base64url");
    if (credential.response?.userHandle !== userHandle) return res.status(401).json({ error: "passkey_verification_failed" });
    const verification = await verifyAuthenticationResponse({
      response: credential, expectedChallenge: state.challenge, expectedOrigin: capeTownPasskeyOrigin.origin,
      expectedRPID: capeTownPasskeyOrigin.hostname, requireUserVerification: true,
      credential: { id: saved.credential_id, publicKey: Buffer.from(saved.public_key, "base64url"), counter: Number(saved.sign_count) }
    }).catch(() => null);
    if (!verification?.verified) return res.status(401).json({ error: "passkey_verification_failed" });
    const branch = await capeTownPasskeyBranch();
    if (!branch || branch.emergencyCashierGrant !== state.grant || !branch.emergencyCashierIds.includes(saved.user_id)) {
      return res.status(403).json({ error: "emergency_access_unavailable" });
    }
    const { rows: [row] } = await q(`SELECT id, kind, name, email, phone, branch_id, rights, status FROM credentials
      WHERE id = $1 AND branch_id = 'b_cpt' AND kind = 'cashier' AND status = 'active' AND pin_hash IS NOT NULL`, [saved.user_id]);
    if (!row) return res.status(403).json({ error: "emergency_access_unavailable" });
    const updated = await q("UPDATE cape_town_cashier_passkeys SET sign_count = $1 WHERE credential_hash = $2 AND sign_count = $3",
      [verification.authenticationInfo.newCounter, hash, saved.sign_count]);
    if (updated.rowCount !== 1) return res.status(401).json({ error: "passkey_verification_failed" });
    const account = publicAccount(row);
    const session = await issueSession(req, account, null, state.grant);
    res.json({ account, sessionToken: session.token });
  } catch (error) { next(error); }
});

router.post("/cape-town-cashier/login", async (req, res, next) => {
  const { identifier, pin } = req.body || {};
  if (typeof identifier !== "string" || !identifier.trim() || identifier.length > 120 || typeof pin !== "string" || !/^\d{4}$/.test(pin)) {
    return res.status(400).json({ error: "employee_number_and_pin_required" });
  }
  const cutoff = Date.now() - 15 * 60_000;
  for (const [key, attempts] of capeTownLoginIpBuckets) {
    if (attempts.at(-1) <= cutoff) capeTownLoginIpBuckets.delete(key);
  }
  if (bucketRateLimited(capeTownLoginIpBuckets, req.socket?.remoteAddress || "unknown", 15, 60)) {
    return res.status(429).json({ error: "cape_town_login_rate_limited" });
  }
  try {
    await ensureAuthSchema();
    const branch = await capeTownPasskeyBranch();
    if (!branch) return res.status(403).json({ error: "emergency_access_unavailable" });
    const { rows } = await q(`SELECT id, kind, name, email, phone, branch_id, rights, status, pin_hash
      FROM credentials WHERE branch_id = 'b_cpt' AND kind = 'cashier' AND status = 'active' AND pin_hash IS NOT NULL`);
    const matches = rows.filter((row) => matchesCredentialIdentifier(row, identifier) && branch.emergencyCashierIds.includes(row.id));
    const row = matches.length === 1 ? matches[0] : null;
    if (row && bucketRateLimited(capeTownLoginAccountBuckets, row.id, 15, 5)) {
      return res.status(429).json({ error: "cape_town_login_rate_limited" });
    }
    if (!row || !await bcrypt.compare(pin, row.pin_hash)) {
      return res.status(401).json({ error: "invalid_credentials" });
    }
    capeTownLoginAccountBuckets.delete(row.id);
    const account = publicAccount(row);
    const session = await issueSession(req, account, null, branch.emergencyCashierGrant);
    retainCapeTownPasskeyState(capeTownPinEnrollments, session.id, { expiresAt: Date.now() + capeTownPasskeyEnrollmentMs });
    return res.json({ account, sessionToken: session.token });
  } catch (error) { next(error); }
});

router.post("/login", async (req, res) => {
  const { identifier, password, pin, branchId } = req.body || {};
  const adminWorkspace = req.body?.workspace === "admin" || req.body?.deviceName === "VISIONPOS Admin";
  const loginCode = String(req.body?.code || req.body?.otpCode || "").trim();
  try {
    await ensureAuthSchema();
    if (pin) {
      const terminal = await verifiedTerminalFromRequest(req, { requireRegisteredTerminal: true });
      if (terminal.error) {
        await audit("login_failed", req, null, { mode: "pin", reason: terminal.error, branchId: branchId || null });
        return res.status(401).json({ error: terminal.error });
      }
      const effectiveBranchId = terminal.branchId || null;
      if (!effectiveBranchId) {
        await audit("login_failed", req, null, { mode: "pin", reason: "terminal_branch_required", terminalId: terminal.deviceId });
        return res.status(403).json({ error: "terminal_branch_required" });
      }
      if (branchId && terminal.branchId !== branchId) {
        await audit("login_failed", req, null, { mode: "pin", reason: "terminal_branch_mismatch", branchId, terminalId: terminal.deviceId });
        return res.status(403).json({ error: "terminal_branch_mismatch" });
      }
      if (!String(identifier || "").trim()) {
        await audit("login_failed", req, null, { mode: "pin", reason: "employee_identifier_required", branchId: effectiveBranchId, terminalId: terminal.deviceId });
        return res.status(400).json({ error: "employee_identifier_required" });
      }
      const result = await q(
        `SELECT id, kind, name, email, phone, branch_id, rights, status, email_verified, pin_hash
           FROM credentials
          WHERE pin_hash IS NOT NULL
            AND status = 'active'`,
        []
      );
      for (const row of result.rows) {
        const rowBranchId = row.branch_id ?? row.branchId ?? null;
        if (row.kind === "admin") continue;
        if (rowBranchId !== effectiveBranchId) continue;
        if (!matchesCredentialIdentifier(row, identifier)) continue;
        if (await bcrypt.compare(pin, row.pin_hash)) {
          const account = publicAccount(row);
          const session = await issueSession(req, account, terminal);
          return res.json({ ok: true, account, sessionToken: session.token, sessionId: session.id, expiresInDays: session.expiresInDays });
        }
      }
      await audit("login_failed", req, null, { mode: "pin", branchId: effectiveBranchId, terminalId: terminal.deviceId, identifier: String(identifier).trim().toLowerCase() });
      return res.status(401).json({ error: "invalid_credentials" });
    }

    if (!identifier || !password) {
      return res.status(400).json({ error: "identifier_password_or_pin_required" });
    }

    const hasTerminalCredentials = Boolean(String(req.get("x-terminal-uuid") || "").trim() || String(req.get("x-terminal-secret") || "").trim());
    let managementTerminal = null;
    if (hasTerminalCredentials) {
      managementTerminal = await verifiedTerminalFromRequest(req, { requireRegisteredTerminal: true });
      if (managementTerminal.error) {
        await audit("login_failed", req, null, { mode: "password", reason: managementTerminal.error });
        return res.status(401).json({ error: managementTerminal.error });
      }
    }

    const normalized = String(identifier).trim().toLowerCase();
    const result = await q(
      `SELECT id, kind, name, email, phone, branch_id, rights, status, email_verified, password_hash
         FROM credentials
        WHERE password_hash IS NOT NULL
          AND status = 'active'`,
      []
    );
    for (const row of result.rows) {
      const rowEmail = String(row.email || "").trim().toLowerCase();
      const rowPhone = String(row.phone || "").trim();
      if (rowEmail !== normalized && rowPhone !== String(identifier).trim()) continue;
      if (await bcrypt.compare(password, row.password_hash)) {
        const account = publicAccount(row);
        if (adminWorkspace && String(account.role).trim().toLowerCase() === "supervisor") {
          return res.status(403).json({ error: "supervisor_workspace_required" });
        }
        const rowBranchId = row.branch_id ?? row.branchId ?? null;
        if (managementTerminal && rowBranchId && rowBranchId !== managementTerminal.branchId) {
          await audit("login_failed", req, row.id, { mode: "password", reason: "terminal_branch_mismatch", terminalId: managementTerminal.deviceId, branchId: managementTerminal.branchId });
          return res.status(403).json({ error: "terminal_branch_mismatch" });
        }
        const emailVerified = Boolean(row.email_verified ?? row.emailVerified);
        const managementEmailAuthRequired = requiresManagementEmailAuth(row);
        if (managementEmailAuthRequired && adminEmailCodeEnabled() && rowEmail && validTarget("email", rowEmail) && !emailVerified) {
          try {
            const expiresInMinutes = await sendAndStoreCode({ channel: "email", target: rowEmail, purpose: "email_verification" });
            await audit("email_verification_required", req, row.id, { target: maskEmail(rowEmail), expiresInMinutes });
            return res.json({
              ok: true,
              emailVerificationRequired: true,
              channel: "email",
              target: rowEmail,
              maskedTarget: maskEmail(rowEmail),
              expiresInMinutes,
              resendAfterSeconds: EMAIL_VERIFICATION_RESEND_SECONDS,
            });
          } catch (error) {
            console.error("email verification send during login failed:", error);
            await audit("email_verification_send_failed", req, row.id, { target: maskEmail(rowEmail), reason: error.message });
            return res.status(error.statusCode || 503).json({ error: "email_verification_send_failed" });
          }
        }
        if (managementEmailAuthRequired && adminEmailCodeEnabled()) {
          const target = normalizeTarget("email", rowEmail);
          if (!validTarget("email", target)) {
            await audit("login_failed", req, row.id, { mode: "password", reason: "admin_email_required" });
            return res.status(400).json({ error: "admin_email_required" });
          }
          const maskedTarget = maskEmail(target);
          if (!loginCode) {
            const { ipAddress } = requestMeta(req);
            if (bucketRateLimited(
              adminLoginCodeBuckets,
              `${row.id}|email|${ipAddress || ""}`,
              ADMIN_LOGIN_CODE_RATE_WINDOW_MINUTES,
              ADMIN_LOGIN_CODE_RATE_MAX
            )) {
              await audit("admin_login_code_rate_limited", req, row.id, { channel: "email", target: maskedTarget });
              return res.status(429).json({ error: "too_many_code_requests" });
            }
            try {
              await expireAdminLoginCodesForAccount(row);
              const expiresInMinutes = await sendAndStoreCode({ channel: "email", target, purpose: "admin_login" });
              await audit("admin_login_code_sent", req, row.id, { channel: "email", target: maskedTarget, expiresInMinutes });
              return res.json({
                ok: true,
                verificationRequired: true,
                channel: "email",
                target: maskedTarget,
                expiresInMinutes
              });
            } catch (error) {
              console.error("admin login code send failed:", { channel: "email", message: error.message, statusCode: error.statusCode || null });
              await audit("admin_login_code_send_failed", req, row.id, { channel: "email", target: maskedTarget, reason: error.message });
              return res.status(error.statusCode || 503).json({ error: "admin_login_code_send_failed" });
            }
          }
          await verifyAuthCode({ channel: "email", target, code: loginCode, purpose: "admin_login", consume: true });
        }
        const session = await issueSession(req, account, managementTerminal);
        return res.json({ ok: true, account, sessionToken: session.token, sessionId: session.id, expiresInDays: session.expiresInDays });
      }
    }
    await audit("login_failed", req, null, { mode: "password", identifier: normalized });
    return res.status(401).json({ error: "invalid_credentials" });
  } catch (error) {
    console.error("login failed:", error);
    const status = error.statusCode || 500;
    return res.status(status).json({ error: status >= 500 ? "login_failed" : error.message });
  }
});

router.post("/verify-pin", async (req, res) => {
  await ensureAuthSchema();
  const accountId = String(req.body?.accountId || "").trim();
  const pin = String(req.body?.pin || "").trim();
  try {
    const terminal = await verifiedTerminalFromRequest(req, { requireRegisteredTerminal: true });
    if (terminal.error) {
      await audit("checkout_pin_failed", req, accountId || null, { reason: terminal.error });
      return res.status(401).json({ error: terminal.error });
    }
    if (!accountId || !pin) {
      await audit("checkout_pin_failed", req, accountId || null, { reason: "missing_account_or_pin", terminalId: terminal.deviceId });
      return res.status(400).json({ error: "account_and_pin_required" });
    }
    const result = await q(
      `SELECT id, kind, name, branch_id, status, pin_hash
         FROM credentials
        WHERE id = $1
          AND pin_hash IS NOT NULL
        LIMIT 1`,
      [accountId]
    );
    const row = result.rows[0];
    const rowBranchId = row?.branch_id ?? row?.branchId ?? null;
    if (!row || row.status !== "active" || row.kind === "admin" || rowBranchId !== terminal.branchId) {
      await audit("checkout_pin_failed", req, accountId, { reason: "cashier_not_authorized", terminalId: terminal.deviceId, branchId: terminal.branchId });
      return res.status(403).json({ error: "cashier_not_authorized" });
    }
    const ok = await bcrypt.compare(pin, row.pin_hash);
    if (!ok) {
      await audit("checkout_pin_failed", req, accountId, { reason: "invalid_pin", terminalId: terminal.deviceId, branchId: terminal.branchId });
      return res.status(401).json({ error: "invalid_pin" });
    }
    await audit("checkout_pin_verified", req, accountId, { terminalId: terminal.deviceId, branchId: terminal.branchId });
    return res.json({ ok: true });
  } catch (error) {
    console.error("checkout pin verification failed:", error);
    return res.status(500).json({ error: "pin_verification_failed" });
  }
});

router.post("/verify-supervisor-pin", async (req, res) => {
  await ensureAuthSchema();
  const sessionToken = String(req.body?.sessionToken || "").trim();
  const cashierAccountId = String(req.body?.cashierAccountId || "").trim();
  const pin = String(req.body?.pin || "").trim();
  let terminal = null;
  try {
    terminal = await verifiedTerminalFromRequest(req, { requireRegisteredTerminal: true });
    if (terminal.error) {
      await audit("supervisor_checkout_override_failed", req, cashierAccountId || null, { reason: terminal.error });
      return res.status(401).json({ error: terminal.error });
    }
    const rateKey = `${terminal.terminalUuid}|${requestMeta(req).ipAddress}`;
    if (bucketRateLimited(checkoutOverrideBuckets, rateKey, 10, 6)) {
      await audit("supervisor_checkout_override_failed", req, cashierAccountId || null, { reason: "rate_limited", terminalId: terminal.deviceId });
      return res.status(429).json({ error: "too_many_override_attempts" });
    }
    if (!sessionToken || !cashierAccountId || !/^\d{4}$/.test(pin)) {
      await audit("supervisor_checkout_override_failed", req, cashierAccountId || null, { reason: "invalid_request", terminalId: terminal.deviceId });
      return res.status(400).json({ error: "session_cashier_and_pin_required" });
    }
    const active = await accountForSessionToken(sessionToken);
    const activeRole = String(active?.account?.role || credentialRole(active?.account) || active?.account?.kind || "").trim().toLowerCase();
    const activeBranchId = active?.account?.branchId ?? null;
    const activeCanAuthorize = ["cashier", "supervisor", "manager", "admin", "owner"].includes(activeRole);
    if (!active || active.account.id !== cashierAccountId || !activeCanAuthorize || (activeBranchId && activeBranchId !== terminal.branchId)) {
      await audit("supervisor_checkout_override_failed", req, cashierAccountId, { reason: "invalid_cashier_session", terminalId: terminal.deviceId, branchId: terminal.branchId });
      return res.status(401).json({ error: "invalid_cashier_session" });
    }
    const sessionResult = await q(
      "SELECT terminal_uuid, device_id FROM user_sessions WHERE id = $1 LIMIT 1",
      [active.sessionId]
    );
    const sessionRow = sessionResult.rows[0];
    if (!sessionRow || (sessionRow.terminal_uuid ?? sessionRow.terminalUuid) !== terminal.terminalUuid) {
      await audit("supervisor_checkout_override_failed", req, cashierAccountId, { reason: "terminal_session_mismatch", terminalId: terminal.deviceId, branchId: terminal.branchId });
      return res.status(401).json({ error: "terminal_session_mismatch" });
    }
    const result = await q(
      `SELECT id, kind, name, branch_id, rights, status, pin_hash
         FROM credentials
        WHERE pin_lookup_hash = $1
          AND pin_hash IS NOT NULL
          AND status = 'active'
        LIMIT 1`,
      [pinLookupHash(pin)]
    );
    const supervisor = result.rows[0];
    const role = credentialRole(supervisor);
    const supervisorBranchId = supervisor?.branch_id ?? supervisor?.branchId ?? null;
    const privileged = ["supervisor", "manager", "admin", "owner"].includes(role);
    const branchAuthorized = supervisorBranchId == null || supervisorBranchId === terminal.branchId;
    if (!supervisor || !privileged || !branchAuthorized || !(await bcrypt.compare(pin, supervisor.pin_hash))) {
      await audit("supervisor_checkout_override_failed", req, cashierAccountId, { reason: "invalid_supervisor_pin", terminalId: terminal.deviceId, branchId: terminal.branchId });
      return res.status(401).json({ error: "invalid_supervisor_pin" });
    }
    await audit("supervisor_checkout_override", req, cashierAccountId, {
      supervisorId: supervisor.id,
      supervisorRole: role,
      terminalId: terminal.deviceId,
      branchId: terminal.branchId,
    });
    return res.json({ ok: true, supervisor: { id: supervisor.id, name: supervisor.name, role } });
  } catch (error) {
    console.error("supervisor checkout override failed:", error);
    await audit("supervisor_checkout_override_failed", req, cashierAccountId || null, { reason: "server_error", terminalId: terminal?.deviceId || null });
    return res.status(500).json({ error: "supervisor_override_failed" });
  }
});

router.post("/session", async (req, res) => {
  const token = req.body?.sessionToken || req.headers.authorization?.replace(/^Bearer\s+/i, "");
  if (!token) return res.status(401).json({ error: "session_required" });
  try {
    const session = await accountForSessionToken(token);
    if (!session) return res.status(401).json({ error: "invalid_session" });
    res.json({ ok: true, ...session });
  } catch (error) {
    console.error("session check failed:", error);
    res.status(500).json({ error: "session_check_failed" });
  }
});

router.post("/logout", async (req, res) => {
  const token = req.body?.sessionToken || req.headers.authorization?.replace(/^Bearer\s+/i, "");
  if (!token) return res.json({ ok: true });
  try {
    await ensureAuthSchema();
    const active = await accountForSessionToken(token, { allowCapeTownCashier: true });
    await q("UPDATE user_sessions SET is_active = false WHERE token_hash = $1", [tokenHash(token)]);
    await audit("logout", req, active?.account?.id || null, { sessionId: active?.sessionId || null });
    res.json({ ok: true });
  } catch (error) {
    console.error("logout failed:", error);
    res.status(500).json({ error: "logout_failed" });
  }
});

router.get("/sessions", requireAdminOrSupervisor, async (_req, res) => {
  await ensureAuthSchema();
  const result = await q(
    isMySql
      ? `SELECT s.id, s.user_id AS userId, c.name, c.kind, c.branch_id AS branchId, s.device_name AS deviceName,
                s.ip_address AS ipAddress, s.login_time AS loginTime, s.last_seen AS lastSeen,
                s.expires_at AS expiresAt, s.is_active AS isActive
           FROM user_sessions s JOIN credentials c ON c.id = s.user_id
          ORDER BY s.last_seen DESC`
      : `SELECT s.id, s.user_id AS "userId", c.name, c.kind, c.branch_id AS "branchId", s.device_name AS "deviceName",
                s.ip_address AS "ipAddress", s.login_time AS "loginTime", s.last_seen AS "lastSeen",
                s.expires_at AS "expiresAt", s.is_active AS "isActive"
           FROM user_sessions s JOIN credentials c ON c.id = s.user_id
          ORDER BY s.last_seen DESC`,
    []
  );
  res.json({ sessions: result.rows });
});

router.post("/sessions/:id/revoke", requireAdminOrSupervisor, async (req, res) => {
  await ensureAuthSchema();
  const id = req.params.id;
  await q("UPDATE user_sessions SET is_active = false WHERE id = $1", [id]);
  await audit("session_revoked", req, req.account?.id || null, { sessionId: id });
  res.json({ ok: true });
});

function publicAccount(row) {
  const rightsPayload = row.rights && typeof row.rights === "object" ? row.rights : {};
  const rights = rightsPayload.rights || rightsPayload || {};
  const storedRole = rightsPayload.role || rightsPayload.name || rightsPayload.accountRole;
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    role: storedRole || (row.kind === "admin" ? "Admin" : row.kind === "cashier" ? "Cashier" : "Supervisor"),
    branchId: row.branch_id ?? row.branchId ?? null,
    rights,
    status: row.status || "active",
    emailVerified: Boolean(row.email_verified ?? row.emailVerified)
  };
}

async function sendAndStoreCode({ channel, target, purpose }) {
  const code = generateCode();
  const codeHash = await bcrypt.hash(code, ROUNDS);
  const ttl = Math.max(1, Math.min(30, parseInt(process.env.OTP_TTL_MINUTES || "10", 10)));
  await q(
    `UPDATE auth_verification_codes
        SET consumed_at = ${isMySql ? "NOW()" : "now()"}
      WHERE channel = $1
        AND target = $2
        AND purpose = $3
        AND consumed_at IS NULL`,
    [channel, target, purpose]
  );
  await q(
    isMySql
      ? `INSERT INTO auth_verification_codes (channel, target, code_hash, purpose, expires_at)
         VALUES ($1, $2, $3, $4, DATE_ADD(NOW(), INTERVAL $5 MINUTE))`
      : `INSERT INTO auth_verification_codes (channel, target, code_hash, purpose, expires_at)
         VALUES ($1, $2, $3, $4, now() + ($5 || ' minutes')::interval)`,
    [channel, target, codeHash, purpose, ttl]
  );
  try {
    await sendVerificationCode({ channel, target, code });
  } catch (error) {
    await q(
      `UPDATE auth_verification_codes
          SET consumed_at = ${isMySql ? "NOW()" : "now()"}
        WHERE channel = $1
          AND target = $2
          AND purpose = $3
          AND consumed_at IS NULL`,
      [channel, target, purpose]
    );
    throw error;
  }
  return ttl;
}

async function expireAdminLoginCodesForAccount(row) {
  const target = normalizeTarget("email", row?.email);
  if (!validTarget("email", target)) return;
  await q(
    `UPDATE auth_verification_codes
        SET consumed_at = ${isMySql ? "NOW()" : "now()"}
      WHERE channel = 'email'
        AND target = $1
        AND purpose = 'admin_login'
        AND consumed_at IS NULL`,
    [target]
  );
}

async function verifyAuthCode({ channel, target, code, purpose, consume = false }) {
  const result = await q(
    `SELECT id, code_hash, attempts
       FROM auth_verification_codes
      WHERE channel = $1
        AND target = $2
        AND purpose = $3
        AND consumed_at IS NULL
        AND expires_at > ${isMySql ? "NOW()" : "now()"}
      ORDER BY created_at DESC
      LIMIT 1`,
    [channel, target, purpose]
  );
  const row = result.rows[0];
  if (!row) throw Object.assign(new Error("code_not_found_or_expired"), { statusCode: 401 });
  if (row.attempts >= 5) throw Object.assign(new Error("too_many_attempts"), { statusCode: 429 });

  const ok = await bcrypt.compare(code, row.code_hash);
  if (!ok) {
    await q("UPDATE auth_verification_codes SET attempts = attempts + 1 WHERE id = $1", [row.id]);
    throw Object.assign(new Error("invalid_code"), { statusCode: 401 });
  }
  if (consume) await q(`UPDATE auth_verification_codes SET consumed_at = ${isMySql ? "NOW()" : "now()"} WHERE id = $1`, [row.id]);
  return true;
}

export default router;
