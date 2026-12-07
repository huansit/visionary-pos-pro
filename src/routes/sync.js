import { branchBusinessDays } from "../services/branchBusinessDays.js";
import { branchPayloadIsEnabled, branchOperationsEnabled } from "../branchOperations.js";
import { applyApprovedInvoiceLineVoids } from "../../frontend/src/admin/invoiceLineVoidReconciliation.js";
import { businessDateValue } from "../../frontend/src/admin/businessTime.js";
import { canSupervisorApproveVoids } from "../../frontend/src/admin/supervisorVoidRights.js";
import { Router } from "express";
import { createHash, randomUUID } from "node:crypto";
import { isMySql, isPgMem, pool, q, serverNow } from "../db.js";
import { loadUserSession, requireDevice, requireOwnerOrAdmin } from "../auth.js";
import { checkPesapalSandboxCheckout, createPesapalSandboxCheckout, pesapalSandboxEnabled, registerPesapalSandboxIpn } from "../services/pesapal.js";
import { addRealtimeClient, getLatestRealtimeChange, getRealtimeVersion, publishSyncChange } from "../realtime.js";

const router = Router();

const MANAGEMENT_SYNC_ROLES = new Set(["owner", "admin", "manager", "supervisor"]);
const REALTIME_SYNC_ROLES = new Set([...MANAGEMENT_SYNC_ROLES, "cashier"]);

async function operationalResetEpoch(client = null) {
  const run = client?.query ? client.query.bind(client) : q;
  const result = await run(
    `SELECT payload
       FROM records
      WHERE type = 'systemReset'
        AND id = 'operational-reset'
        AND deleted = false
      LIMIT 1`
  );
  return String(result.rows[0]?.payload?.resetEpoch || "");
}

function sessionTokenFromSyncRequest(req) {
  return String(req.get("x-session-token") || req.query?.sessionToken || req.body?.sessionToken || "").trim();
}

function syncRole(account = {}) {
  return String(account.role || account.kind || account.rights?.role || "").toLowerCase();
}

function requireVoidDecisionAccess(account, branchId) {
  const role = syncRole(account);
  if (!MANAGEMENT_SYNC_ROLES.has(role)) throw syncEventError("supervisor_authorization_required");
  if (role !== "supervisor") return;
  const rights = Array.isArray(account.rights) ? account.rights : account.rights?.rights;
  if (branchId !== "b_cpt" || (account.branchId && account.branchId !== branchId)
    || !canSupervisorApproveVoids(rights)) {
    throw syncEventError("supervisor_void_permission_required");
  }
}

function syncActorId(req) {
  return req.deviceId || (req.account?.id ? `session:${req.account.id}` : "unknown");
}

function syncRecordDeviceId(req) {
  return req.deviceId || null;
}

async function trySessionSync(req, res, allowedRoles = MANAGEMENT_SYNC_ROLES) {
  const token = sessionTokenFromSyncRequest(req);
  if (!token) return "none";
  const session = await loadUserSession(token);
  if (!session) {
    res.status(401).json({ error: "invalid_or_missing_user_session" });
    return "handled";
  }
  if (!allowedRoles.has(syncRole(session.account))) {
    res.status(403).json({ error: "insufficient_role" });
    return "handled";
  }
  req.sessionId = session.sessionId;
  req.account = session.account;
  req.syncActor = "session";
  // Owners and organisation-wide administrators are intentionally global.
  // A manager/supervisor assigned to one branch must receive and modify only
  // that branch's operational data through the generic sync endpoint.
  const accountBranchId = String(session.account.branchId || "").trim();
  if (accountBranchId && !["owner", "admin"].includes(syncRole(session.account))) {
    req.syncBranchId = accountBranchId;
  }
  return "ok";
}

async function requireRealtimeStream(req, res, next) {
  try {
    const sessionResult = await trySessionSync(req, res, REALTIME_SYNC_ROLES);
    if (sessionResult === "handled") return;
    if (sessionResult === "ok") return next();
    return requireDevice(req, res, next);
  } catch (err) {
    return next(err);
  }
}

async function requireSyncRead(req, res, next) {
  try {
    const sessionResult = await trySessionSync(req, res);
    if (sessionResult === "handled") return;
    if (sessionResult === "ok") return next();
    return requireDevice(req, res, next);
  } catch (err) {
    return next(err);
  }
}

async function requireSyncWrite(req, res, next) {
  try {
    const sessionResult = await trySessionSync(req, res);
    if (sessionResult === "handled") return;
    if (sessionResult === "ok") return next();
    return requireDevice(req, res, next);
  } catch (err) {
    return next(err);
  }
}
router.use((req, res, next) => {
  const started = process.hrtime.bigint();
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.set("Pragma", "no-cache");
  res.set("Expires", "0");
  res.on("finish", () => {
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    // Healthy version probes are an internal keep-alive. Logging every one
    // creates avoidable PM2 disk and stdout work as terminal count grows.
    // Keep visibility for failed and slow requests, including a slow probe.
    const quietVersionProbe = req.path === "/version" && res.statusCode < 400 && elapsedMs < 250;
    if (quietVersionProbe) return;
    console.log(`[sync] ${req.method} ${req.path} ${res.statusCode} ${elapsedMs.toFixed(1)}ms actor=${req.deviceId || req.account?.id || "-"} branch=${req.deviceBranchId || req.account?.branchId || "-"}`);
  });
  next();
});

router.get("/stream", requireRealtimeStream, (req, res) => {
  addRealtimeClient(req, res);
});

router.get("/version", requireSyncRead, (_req, res) => {
  const change = getLatestRealtimeChange();
  res.json({ version: getRealtimeVersion(), ts: Date.now(), change });
});

function numberFromPayload(payload = {}, fields = [], fallback = 0) {
  for (const field of fields) {
    const raw = payload?.[field];
    if (raw === undefined || raw === null || raw === "") continue;
    const value = Number(raw);
    if (Number.isFinite(value)) return value;
  }
  return fallback;
}

function centsFromPayload(payload = {}, centFields = [], moneyFields = [], fallback = 0) {
  for (const field of centFields) {
    const raw = payload?.[field];
    if (raw === undefined || raw === null || raw === "") continue;
    const value = Number(raw);
    if (Number.isFinite(value)) return Math.round(value);
  }
  for (const field of moneyFields) {
    const raw = payload?.[field];
    if (raw === undefined || raw === null || raw === "") continue;
    const value = Number(raw);
    if (Number.isFinite(value)) return Math.round(value * 100);
  }
  return fallback;
}

function normalizeCode(value) {
  return String(value || "").trim().replace(/\s+/g, "").toLowerCase();
}

function productDisplayName(payload = {}) {
  for (const value of [payload.name, payload.productName, payload.product_name, payload.title]) {
    const name = String(value || "").trim();
    if (name) return name;
  }
  return "";
}

function productPayloadIsEnabled(payload = {}) {
  if (payload.enabled === false || payload.active === false) return false;
  return !["disabled", "inactive", "deleted"].includes(String(payload.status || "active").trim().toLowerCase());
}

function recordPayload(value) {
  if (!value) return {};
  if (typeof value === "object") return value;
  try { return JSON.parse(value); } catch { return {}; }
}

function productCatalogKey(row) {
  const payload = row.payload || {};
  const sku = normalizeCode(payload.sku);
  if (sku) return `sku:${sku}`;
  const catalogId = normalizeCode(payload.barcodeCatalogId || payload.barcode_catalog_id);
  if (catalogId) return `catalog:${catalogId}`;
  const barcode = normalizeCode(payload.barcode || (Array.isArray(payload.barcodes) ? payload.barcodes[0] : ""));
  if (barcode) return `barcode:${barcode}`;
  return `name:${normalizeCode(productDisplayName(payload))}:${normalizeCode(payload.size || payload.unit)}`;
}

const PRODUCT_PRICE_CENT_FIELDS = ["priceCents", "sellingPriceCents", "selling_price_cents", "sellPriceCents"];
const PRODUCT_PRICE_MONEY_FIELDS = ["sellingPrice", "selling_price", "sellPrice", "sell_price", "price", "retailPrice"];
const PRODUCT_COST_CENT_FIELDS = [
  "costCents",
  "costPriceCents",
  "cost_price_cents",
  "buyingPriceCents",
  "movingAverageCostCents",
  "averageCostCents",
];
const PRODUCT_COST_MONEY_FIELDS = ["costPrice", "cost_price", "buyingPrice", "buying_price", "cost"];
const PRODUCT_STOCK_FIELDS = ["stockQty", "stock_qty", "stock", "_stock", "qty", "quantity", "onHand", "currentStock", "current_stock"];
const PRODUCT_PRICE_MAP_FIELDS = ["branchPrices", "priceByBranch", "sellingPrices", "sellingPriceByBranch", "branchSellingPrices"];
const PRODUCT_COST_MAP_FIELDS = ["branchCosts", "costByBranch", "movingAverageCostByBranch", "averageCostByBranch", "branchMovingAverageCosts"];
const PRODUCT_STOCK_MAP_FIELDS = ["branchStock", "stockByBranch", "stockQtyByBranch", "branchInventory"];
const BRANCH_SCOPED_PRODUCT_MAP_FIELDS = [...new Set([
  ...PRODUCT_PRICE_MAP_FIELDS,
  ...PRODUCT_COST_MAP_FIELDS,
  ...PRODUCT_STOCK_MAP_FIELDS,
])];

function preciseCentValue(value, fractionDigits = 6) {
  const factor = 10 ** fractionDigits;
  return Math.round(Math.max(0, Number(value) || 0) * factor) / factor;
}

function fieldCentsFromPayload(payload = {}, centFields = [], moneyFields = [], preserveFraction = false) {
  for (const field of centFields) {
    const raw = payload[field];
    if (raw === undefined || raw === null || raw === "") continue;
    const value = Number(raw);
    if (Number.isFinite(value)) return preserveFraction ? preciseCentValue(value) : Math.round(value);
  }
  for (const field of moneyFields) {
    const raw = payload[field];
    if (raw === undefined || raw === null || raw === "") continue;
    const value = Number(raw);
    if (Number.isFinite(value)) return preserveFraction ? preciseCentValue(value * 100) : Math.round(value * 100);
  }
  return null;
}

function mapValueForBranch(map, branchId) {
  if (!map || typeof map !== "object" || Array.isArray(map) || !branchId) return undefined;
  if (Object.prototype.hasOwnProperty.call(map, branchId)) return map[branchId];
  const wanted = String(branchId).trim().toLowerCase();
  const match = Object.entries(map).find(([key]) => String(key).trim().toLowerCase() === wanted);
  return match ? match[1] : undefined;
}

function hasBranchMap(payload = {}, mapNames = []) {
  return mapNames.some((name) => payload[name] && typeof payload[name] === "object" && !Array.isArray(payload[name]));
}

function branchValueFromMap(payload = {}, mapNames = [], branchId = "") {
  for (const name of mapNames) {
    const value = mapValueForBranch(payload[name], branchId);
    if (value !== undefined) return value;
  }
  return undefined;
}

function centsFromBranchValue(
  value,
  centFields = PRODUCT_PRICE_CENT_FIELDS,
  moneyFields = PRODUCT_PRICE_MONEY_FIELDS,
  preserveFraction = false,
) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "object") {
    return fieldCentsFromPayload(value, centFields, moneyFields, preserveFraction);
  }
  const number = Number(value);
  return Number.isFinite(number) ? (preserveFraction ? preciseCentValue(number) : Math.round(number)) : null;
}

function stockFromBranchValue(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "object") return numberFromPayload(value, PRODUCT_STOCK_FIELDS, null);
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function productOverlayFromPayload(payload = {}, branchId = "") {
  const overlay = {};
  const hasPriceMap = hasBranchMap(payload, PRODUCT_PRICE_MAP_FIELDS);
  const hasCostMap = hasBranchMap(payload, PRODUCT_COST_MAP_FIELDS);
  const hasStockMap = hasBranchMap(payload, PRODUCT_STOCK_MAP_FIELDS);
  const priceFromMap = centsFromBranchValue(branchValueFromMap(payload, PRODUCT_PRICE_MAP_FIELDS, branchId));
  const costFromMap = centsFromBranchValue(
    branchValueFromMap(payload, PRODUCT_COST_MAP_FIELDS, branchId),
    PRODUCT_COST_CENT_FIELDS,
    PRODUCT_COST_MONEY_FIELDS,
    true,
  );
  const stockFromMap = stockFromBranchValue(branchValueFromMap(payload, PRODUCT_STOCK_MAP_FIELDS, branchId));
  const directPrice = fieldCentsFromPayload(payload, PRODUCT_PRICE_CENT_FIELDS, PRODUCT_PRICE_MONEY_FIELDS);
  const directCost = fieldCentsFromPayload(payload, PRODUCT_COST_CENT_FIELDS, PRODUCT_COST_MONEY_FIELDS, true);
  const directStock = numberFromPayload(payload, PRODUCT_STOCK_FIELDS, null);

  if (hasPriceMap) overlay.priceCents = priceFromMap ?? 0;
  else if (directPrice !== null) overlay.priceCents = directPrice;
  if (hasCostMap) overlay.costCents = costFromMap ?? 0;
  else if (directCost !== null) overlay.costCents = directCost;
  if (hasStockMap) overlay.stockQty = stockFromMap !== null && Number.isFinite(stockFromMap) ? stockFromMap : 0;
  else if (directStock !== null && Number.isFinite(directStock)) overlay.stockQty = directStock;
  for (const key of ["reorderLevel", "shelfLocation", "availability"]) {
    if (payload[key] !== undefined && payload[key] !== null && payload[key] !== "") overlay[key] = payload[key];
  }
  return overlay;
}

function mergeOverlay(base = {}, next = {}) {
  const out = { ...base };
  for (const [key, value] of Object.entries(next || {})) {
    if (value !== undefined && value !== null && value !== "") out[key] = value;
  }
  return out;
}

function addProductIndexes(indexes, row, canonicalId) {
  const payload = row.payload || {};
  const id = String(canonicalId || row.id || "");
  if (!id) return;
  indexes.byId.set(String(row.id), id);
  for (const value of [payload.sku, payload.SKU]) {
    const code = normalizeCode(value);
    if (code) indexes.bySku.set(code, id);
  }
  for (const value of [payload.barcode, payload.barcodeValue, payload.barcode_value]) {
    const code = normalizeCode(value);
    if (code) indexes.byBarcode.set(code, id);
  }
  if (Array.isArray(payload.barcodes)) {
    for (const value of payload.barcodes) {
      const code = normalizeCode(typeof value === "object" ? value?.barcode || value?.value : value);
      if (code) indexes.byBarcode.set(code, id);
    }
  }
  for (const value of [payload.barcodeCatalogId, payload.barcode_catalog_id, payload.catalogBarcodeId]) {
    const code = normalizeCode(value);
    if (code) indexes.byCatalog.set(code, id);
  }
}

function buildCanonicalProductIndexes(allRows, canonicalRows, aliasById) {
  const indexes = { byId: new Map(), bySku: new Map(), byBarcode: new Map(), byCatalog: new Map() };
  for (const row of canonicalRows) addProductIndexes(indexes, row, String(row.id));
  for (const row of allRows) {
    const canonicalId = canonicalProductId(row.id, aliasById);
    if (canonicalId && indexes.byId.has(String(canonicalId))) addProductIndexes(indexes, row, String(canonicalId));
  }
  return indexes;
}

function overlayProductId(payload = {}, indexes, aliasById) {
  const direct = canonicalProductId(payload.productId || payload.product_id || payload.productID || payload.productRecordId, aliasById);
  if (direct && indexes.byId.has(String(direct))) return String(direct);
  for (const value of [payload.productSku, payload.product_sku, payload.sku, payload.SKU]) {
    const code = normalizeCode(value);
    if (code && indexes.bySku.has(code)) return indexes.bySku.get(code);
  }
  for (const value of [payload.barcode, payload.productBarcode, payload.product_barcode]) {
    const code = normalizeCode(value);
    if (code && indexes.byBarcode.has(code)) return indexes.byBarcode.get(code);
  }
  for (const value of [payload.barcodeCatalogId, payload.barcode_catalog_id, payload.catalogBarcodeId]) {
    const code = normalizeCode(value);
    if (code && indexes.byCatalog.has(code)) return indexes.byCatalog.get(code);
  }
  return "";
}

function quantityFromPayload(payload = {}) {
  for (const value of [payload.qty, payload.quantity, payload.receivedQty, payload.received_qty, payload.units, payload.count]) {
    const qty = Number(value);
    if (Number.isFinite(qty)) return qty;
  }
  return 0;
}

function addCatalogStock(stockByProduct, productId, qty, stockBaseQty = null) {
  if (!productId) return;
  const quantity = Number(qty);
  const baseQty = Number(stockBaseQty);
  if (!Number.isFinite(quantity) && !Number.isFinite(baseQty)) return;
  const current = stockByProduct.get(productId) || { qty: 0, stockBaseQty: null };
  // A count/correction is stored as an auditable delta. If it is the first
  // movement for a legacy product, retain the legacy opening quantity so the
  // first adjustment does not make the catalogue jump to the delta alone.
  if (current.stockBaseQty === null && Number.isFinite(baseQty) && baseQty >= 0) {
    current.stockBaseQty = baseQty;
  }
  if (Number.isFinite(quantity)) current.qty += quantity;
  stockByProduct.set(productId, current);
}

function productCompletenessScore(row) {
  const payload = row.payload || {};
  return (
    (centsFromPayload(payload, ["priceCents", "sellingPriceCents", "selling_price_cents", "sellPriceCents"], ["sellingPrice", "selling_price", "sellPrice", "sell_price", "price", "retailPrice"]) > 0 ? 16 : 0) +
    (centsFromPayload(payload, ["costCents", "costPriceCents", "cost_price_cents", "buyingPriceCents"], ["costPrice", "cost_price", "buyingPrice", "buying_price", "cost"]) > 0 ? 8 : 0) +
    (payload.image || payload.imageUrl || payload.image_url || payload.photo ? 4 : 0) +
    (payload.barcode || (Array.isArray(payload.barcodes) && payload.barcodes.length) ? 2 : 0) +
    (productDisplayName(payload) ? 1 : 0)
  );
}

export function preferCatalogRecord(current, candidate) {
  if (!current) return candidate;
  const currentTs = Number(current.serverTs || current.updatedAt || 0);
  const candidateTs = Number(candidate.serverTs || candidate.updatedAt || 0);
  if (candidateTs !== currentTs) return candidateTs > currentTs ? candidate : current;
  const currentScore = productCompletenessScore(current);
  const candidateScore = productCompletenessScore(candidate);
  if (candidateScore !== currentScore) return candidateScore > currentScore ? candidate : current;
  return String(candidate.id || "").localeCompare(String(current.id || "")) >= 0 ? candidate : current;
}

function hydrateCatalogRecord(preferred, siblingRows = []) {
  if (!preferred) return preferred;
  const preferredName = productDisplayName(preferred.payload || {});
  if (preferredName) {
    if (preferred.payload?.name === preferredName) return preferred;
    return { ...preferred, payload: { ...(preferred.payload || {}), name: preferredName } };
  }

  let nameSource = null;
  for (const row of siblingRows) {
    if (!productDisplayName(row.payload || {})) continue;
    if (!nameSource) {
      nameSource = row;
      continue;
    }
    const rowScore = productCompletenessScore(row);
    const sourceScore = productCompletenessScore(nameSource);
    const rowTs = Number(row.serverTs || row.updatedAt || 0);
    const sourceTs = Number(nameSource.serverTs || nameSource.updatedAt || 0);
    if (
      rowScore > sourceScore ||
      (rowScore === sourceScore && rowTs > sourceTs) ||
      (rowScore === sourceScore && rowTs === sourceTs && String(row.id || "").localeCompare(String(nameSource.id || "")) > 0)
    ) {
      nameSource = row;
    }
  }

  const fallbackName = productDisplayName(nameSource?.payload || {});
  if (!fallbackName) return preferred;
  return { ...preferred, payload: { ...(preferred.payload || {}), name: fallbackName } };
}

function buildProductAliasMap(rows = []) {
  const rowsByKey = new Map();
  const canonicalByKey = new Map();

  for (const row of rows) {
    const key = productCatalogKey(row);
    if (!key || key === "name::") continue;
    if (!rowsByKey.has(key)) rowsByKey.set(key, []);
    rowsByKey.get(key).push(row);
    if (!row.deleted) canonicalByKey.set(key, preferCatalogRecord(canonicalByKey.get(key), row));
  }

  const aliasById = new Map();
  for (const [key, keyedRows] of rowsByKey.entries()) {
    const canonical = canonicalByKey.get(key);
    if (!canonical) continue;
    for (const row of keyedRows) aliasById.set(String(row.id), String(canonical.id));
  }
  return aliasById;
}

function canonicalProductId(productId, aliasById) {
  const id = String(productId || "");
  if (!id) return "";
  return aliasById.get(id) || id;
}

function remapProductReferencesInPayload(payload, aliasById) {
  if (!payload || typeof payload !== "object") return payload;
  let changed = false;
  const next = { ...payload };

  for (const key of ["productId", "product_id"]) {
    if (!next[key]) continue;
    const mapped = canonicalProductId(next[key], aliasById);
    if (mapped && mapped !== String(next[key])) {
      next[key] = mapped;
      changed = true;
    }
  }

  for (const key of ["items", "lines", "products"]) {
    if (!Array.isArray(next[key])) continue;
    const mappedItems = next[key].map((item) => {
      if (!item || typeof item !== "object") return item;
      let itemChanged = false;
      const mappedItem = { ...item };
      for (const productKey of ["productId", "product_id"]) {
        if (!mappedItem[productKey]) continue;
        const mapped = canonicalProductId(mappedItem[productKey], aliasById);
        if (mapped && mapped !== String(mappedItem[productKey])) {
          mappedItem[productKey] = mapped;
          itemChanged = true;
        }
      }
      if (itemChanged) changed = true;
      return itemChanged ? mappedItem : item;
    });
    if (mappedItems !== next[key]) next[key] = mappedItems;
  }

  return changed ? next : payload;
}

function remapEventProductReferences(event, aliasById) {
  const payload = remapProductReferencesInPayload(event.payload || {}, aliasById);
  return payload === event.payload ? event : { ...event, payload };
}

function normalizeProduct(row, branchId, stockQty, overlay = {}) {
  const payload = row.payload || {};
  const sku = String(payload.sku || "").trim();
  const barcode = String(payload.barcode || "").trim();
  return {
    id: String(row.id),
    branchId,
    name: productDisplayName(payload) || "Unnamed product",
    sku,
    size: payload.size || payload.unit || "",
    barcode,
    barcodes: Array.isArray(payload.barcodes) ? payload.barcodes : [],
    barcodeCatalogId: payload.barcodeCatalogId || payload.barcode_catalog_id || null,
    category: payload.category || payload.categoryId || "Uncategorised",
    categoryId: payload.categoryId || payload.category || "",
    status: productPayloadIsEnabled(payload) ? "active" : "disabled",
    image: payload.image || payload.imageUrl || payload.image_url || payload.photo || "",
    priceCents: overlay.priceCents ?? centsFromPayload(payload, PRODUCT_PRICE_CENT_FIELDS, PRODUCT_PRICE_MONEY_FIELDS),
    costCents: overlay.costCents ?? fieldCentsFromPayload(payload, PRODUCT_COST_CENT_FIELDS, PRODUCT_COST_MONEY_FIELDS, true) ?? 0,
    stockQty: Number.isFinite(Number(stockQty)) ? Number(stockQty) : 0,
    serverTs: Number(row.serverTs || row.updatedAt || 0),
  };
}

router.get("/catalog", requireDevice, (req, res) => terminalCatalog(req, res));
router.get("/takeaway-price-audit", requireOwnerOrAdmin, (req, res) => terminalCatalog(req, res, true));

async function emergencyBranch(query = q) {
  const { rows: [row] } = await query("SELECT payload FROM records WHERE type = 'branch' AND id = $1 AND deleted = false", ["b_cpt"]);
  return row ? recordPayload(row.payload) : null;
}

async function requireEmergencyCashier(req, res, next) {
  try {
    const token = String(req.get("x-session-token") || "").trim();
    const session = await loadUserSession(token, { capeTownCashier: true });
    if (!session) return res.status(401).json({ error: "invalid_or_missing_user_session" });
    if (session.account.kind !== "cashier" || session.account.branchId !== "b_cpt") {
      return res.status(403).json({ error: "emergency_access_unavailable" });
    }
    req.account = session.account;
    req.capeTownGrant = token.split("_")[1];
    return next();
  } catch (error) {
    next(error);
  }
}

function emergencyAccess(branch, account, grant) {
  return branch && branchPayloadIsEnabled(branch)
    && Boolean(grant) && branch.emergencyCashierGrant === grant
    && Number(branch.emergencyCashierUntil) > Date.now()
    && Array.isArray(branch.emergencyCashierIds) && branch.emergencyCashierIds.includes(account.id);
}

export function requireCapeTownCashierAccess(req, res, next) {
  return requireEmergencyCashier(req, res, async () => {
    try {
      if (!emergencyAccess(await emergencyBranch(), req.account, req.capeTownGrant)) {
        return res.status(403).json({ error: "emergency_access_unavailable" });
      }
      return next();
    } catch (error) { next(error); }
  });
}

async function requireCapeTownTerminalCashier(req, res, next) {
  if (!req.terminalUuid || req.deviceBranchId !== "b_cpt") return res.status(403).json({ error: "branch_not_authorized" });
  try {
    const session = await loadUserSession(String(req.get("x-session-token") || "").trim());
    if (!session || session.terminalUuid !== req.terminalUuid) return res.status(401).json({ error: "invalid_or_missing_user_session" });
    if (session.account.kind !== "cashier" || session.account.branchId !== req.deviceBranchId) {
      return res.status(403).json({ error: "branch_not_authorized" });
    }
    if (!branchPayloadIsEnabled(await emergencyBranch())) return res.status(403).json({ error: "emergency_access_unavailable" });
    req.account = session.account;
    req.capeTownTerminalCashier = true;
    return next();
  } catch (error) { next(error); }
}

function capeTownCheckoutAccess(branch, req) {
  return req.capeTownTerminalCashier ? Boolean(branch && branchPayloadIsEnabled(branch))
    : emergencyAccess(branch, req.account, req.capeTownGrant);
}

async function capeTownInvoiceBalance(invoiceId, invoice, ledger, paymentLedger) {
  const [adjusted] = applyApprovedInvoiceLineVoids({
    invoiceLineVoidRequests: ledger.filter(({ type }) => type === "invoiceLineVoidRequest").map((event) => ({ ...event.payload, id: event.id })),
    invoiceLineVoidDecisions: ledger.filter(({ type }) => type === "invoiceLineVoidDecision").map((event) => event.payload),
  }, [{ ...invoice, id: invoiceId, totalCents: centsFromPayload(invoice, ["totalCents"], ["total"], 0) }]);
  const totalCents = adjusted.totalCents;
  const settlements = ledger.filter(({ type }) => type === "invoiceSettlement");
  const lastSettlement = settlements.at(-1)?.payload;
  const payments = await invoicePaymentTotal(null, invoiceId, paymentLedger);
  const recordedPaid = centsFromPayload(lastSettlement || invoice, ["paidCents"], ["paid"], 0);
  const paidCents = Math.min(totalCents, Math.max(recordedPaid, payments));
  return { totalCents, paidCents };
}

function requirePesapalSandbox(_req, res, next) {
  if (!pesapalSandboxEnabled()) return res.sendStatus(404);
  next();
}

router.use("/pesapal-sandbox", requirePesapalSandbox);

router.post("/pesapal-sandbox/register-ipn", requireOwnerOrAdmin, async (_req, res) => {
  try {
    const result = await registerPesapalSandboxIpn();
    return res.json({ notificationId: result.ipn_id });
  } catch {
    return res.status(502).json({ error: "pesapal_sandbox_registration_failed" });
  }
});

router.post("/pesapal-sandbox/checkout", requireOwnerOrAdmin, async (req, res) => {
  const invoiceId = String(req.body?.invoiceId || "").trim();
  const email = String(req.body?.email || "").trim();
  const testCheckout = req.body?.testCheckout === true && !invoiceId;
  if ((!invoiceId && !testCheckout) || email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return res.status(400).json({ error: "invoice_id_and_test_email_required" });
  }
  try {
    if (testCheckout) {
      const amountCents = 10000;
      return res.json({ ...await createPesapalSandboxCheckout({ amountCents, email }), amountCents });
    }
    const invoiceResult = await q("SELECT payload FROM events WHERE id = $1 AND type = 'invoice' AND branch_id = 'b_cpt'", [invoiceId]);
    if (!invoiceResult.rows[0]) return res.status(404).json({ error: "cape_town_invoice_not_found" });
    const invoice = recordPayload(invoiceResult.rows[0].payload);
    const related = (await q(
      `SELECT id, type, payload FROM events WHERE branch_id = 'b_cpt'
        AND type IN ('payment', 'paymentRelease', 'invoiceSettlement', 'invoiceWriteOff',
          'invoiceVoidRequest', 'invoiceVoidDecision', 'invoiceLineVoidRequest', 'invoiceLineVoidDecision')
        ORDER BY server_ts, id`
    )).rows.map((row) => ({ ...row, payload: recordPayload(row.payload) }));
    const ledger = related.filter(({ payload }) => (payload.invoiceId || payload.orderId) === invoiceId);
    const voidState = await invoiceVoidState(null, invoiceId, ledger);
    if (invoice.archived || voidState.approved || ["void", "voided", "cancelled", "canceled"].includes(String(invoice.status).toLowerCase())
      || ledger.some(({ type }) => type === "invoiceWriteOff")) {
      return res.status(409).json({ error: "invoice_unavailable_for_checkout" });
    }
    const { paidCents, totalCents } = await capeTownInvoiceBalance(invoiceId, invoice, ledger, {
      byInvoice: new Map([[invoiceId, ledger]]),
      releasedPaymentIds: releasedInvoicePaymentIds(related),
    });
    const amountCents = totalCents - paidCents;
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
      return res.status(409).json({ error: "invoice_has_no_balance" });
    }
    return res.json({ ...await createPesapalSandboxCheckout({ amountCents, email }), amountCents });
  } catch (error) {
    return res.status(502).json({ error: error.message === "pesapal_sandbox_not_configured" ? error.message : "pesapal_sandbox_checkout_failed" });
  }
});

router.get("/pesapal-sandbox/status/:trackingId", requireOwnerOrAdmin, async (req, res) => {
  if (!/^[a-z0-9-]{1,100}$/i.test(req.params.trackingId)) return res.sendStatus(400);
  try {
    const result = await checkPesapalSandboxCheckout(req.params.trackingId);
    return res.json({ reference: result.merchant_reference, status: result.payment_status_description, amount: result.amount, currency: result.currency });
  } catch {
    return res.status(502).json({ error: "pesapal_sandbox_status_failed" });
  }
});

router.post("/pesapal-sandbox/ipn", (req, res) => {
  const { OrderTrackingId, OrderMerchantReference, OrderNotificationType } = req.body || {};
  if (!OrderTrackingId || !OrderMerchantReference || !OrderNotificationType) return res.sendStatus(400);
  return res.json({ orderNotificationType: OrderNotificationType, orderTrackingId: OrderTrackingId, orderMerchantReference: OrderMerchantReference, status: 200 });
});

router.get("/pesapal-sandbox/return", (_req, res) => {
  res.type("text").send("Pesapal sandbox checkout returned. Go back to VisionPOS and check the transaction status.");
});

router.get("/emergency-cashier/sales", requireCapeTownCashierAccess, async (req, res, next) => {
  try {
    const cashierExpression = isMySql ? "JSON_UNQUOTE(JSON_EXTRACT(payload, '$.cashierId'))" : "payload->>'cashierId'";
    const { rows } = await q(
      `SELECT id, client_ts, server_ts, payload FROM events
        WHERE type = 'invoice' AND branch_id = 'b_cpt' AND ${cashierExpression} = $1
        ORDER BY server_ts DESC, id DESC`, [req.account.id]
    );
    const byInvoice = new Map(rows.map(({ id }) => [id, []]));
    const related = rows.length ? (await q(
      `SELECT id, type, payload FROM events WHERE branch_id = 'b_cpt'
        AND type IN ('payment', 'paymentRelease', 'invoiceSettlement', 'invoiceWriteOff',
          'invoiceVoidRequest', 'invoiceVoidDecision', 'invoiceLineVoidRequest', 'invoiceLineVoidDecision')
        ORDER BY server_ts, id`
    )).rows.map((row) => ({ ...row, payload: recordPayload(row.payload) })) : [];
    for (const event of related) {
      byInvoice.get(event.payload.invoiceId || event.payload.orderId)?.push(event);
    }
    const paymentLedger = { byInvoice, releasedPaymentIds: releasedInvoicePaymentIds(related) };
    const { businessDays, dayClosedAt: lastClose } = await branchBusinessDays("b_cpt");
    const day = String(req.query.businessDay || "all");
    const paymentStatus = String(req.query.paymentStatus || "all");
    if (!["all", "paid", "unpaid", "partial"].includes(paymentStatus)) {
      return res.status(400).json({ error: "invalid_invoice_payment_status" });
    }
    const period = businessDays.find(({ id }) => id === day);
    if (!["all", "current"].includes(day) && !period) return res.status(400).json({ error: "invalid_business_day" });
    const totals = { count: 0, salesCents: 0, paidCents: 0, outstandingCents: 0, dineInCents: 0, takeawayCents: 0, debtCents: 0, debtCount: 0 };
    const today = businessDateValue(Date.now());
    const inCurrentBusinessDay = (ts) => ts > 0 && (lastClose ? ts > lastClose : businessDateValue(ts) === today);
    const pageSize = 50;
    const offset = Math.min(Number.MAX_SAFE_INTEGER - pageSize, Math.max(0, Number.parseInt(req.query.offset, 10) || 0));
    let invoiceCount = 0;
    const invoices = [];
    const debts = [];
    for (const row of rows) {
      const invoice = recordPayload(row.payload);
      if (invoice.archived) continue;
      const ledger = byInvoice.get(row.id);
      const voidState = await invoiceVoidState(null, row.id, ledger);
      const voided = Boolean(voidState.approved) || ["void", "voided", "cancelled", "canceled"].includes(String(invoice.status).toLowerCase());
      const { totalCents, paidCents } = await capeTownInvoiceBalance(row.id, invoice, ledger, paymentLedger);
      const writtenOff = ledger.some(({ type }) => type === "invoiceWriteOff");
      const outstandingCents = voided || writtenOff ? 0 : totalCents - paidCents;
      const ts = Number(invoice.ts || row.client_ts || row.server_ts);
      const isDebt = outstandingCents > 0 && (invoice.carriedOver === true || Boolean(invoice.closedDayId)
        || Number(invoice.carriedOverAt) > 0 || String(invoice.status).toLowerCase() === "debt" || (ts > 0 && ts <= lastClose));
      if (!voided && inCurrentBusinessDay(ts)) {
        totals.count += 1;
        totals.salesCents += totalCents;
        totals.paidCents += paidCents;
        totals.outstandingCents += outstandingCents;
        if (invoice.serviceType === "takeaway") totals.takeawayCents += totalCents;
        else if (invoice.serviceType === "dine_in") totals.dineInCents += totalCents;
      }
      const verifiedName = ledger.findLast(({ type, payload }) => type === "invoiceSettlement" && payload.verifiedPayerName)?.payload.verifiedPayerName;
      const entry = {
        id: row.id, number: invoice.number || invoice.receiptNo || row.id, customerName: verifiedName || invoice.customerName || "Walk-in",
        ts, serviceType: invoice.serviceType, totalCents, paidCents, outstandingCents,
        voidRequestPending: Boolean(voidState.pending),
        status: voided ? "Voided" : writtenOff ? "Write off" : outstandingCents === 0 ? "Paid" : isDebt ? "Debt" : paidCents > 0 ? "Partly paid" : "Unpaid",
      };
      const inPeriod = day === "all" || (day === "current" ? inCurrentBusinessDay(ts) : ts > period.startedAt && ts <= period.endedAt);
      const invoicePaymentStatus = outstandingCents === 0 ? "paid" : paidCents > 0 ? "partial" : "unpaid";
      const matchesPayment = paymentStatus === "all" || (!voided && !writtenOff && invoicePaymentStatus === paymentStatus);
      if (inPeriod && matchesPayment && invoiceCount++ >= offset && invoices.length < pageSize) invoices.push(entry);
      if (isDebt) {
        totals.debtCents += outstandingCents;
        if (totals.debtCount++ >= offset && debts.length < pageSize) debts.push(entry);
      }
    }
    res.json({ totals, invoices, debts, invoiceCount, pageSize });
  } catch (error) { next(error); }
});

function emergencyTakeawayAllowed(account) {
  return Array.isArray(account.rights) && account.rights.includes("cape_town_takeaway");
}

router.post("/emergency-cashier/access", requireOwnerOrAdmin, async (req, res, next) => {
  const { cashierIds, minutes } = req.body || {};
  if (!Array.isArray(cashierIds) || cashierIds.some((id) => typeof id !== "string") || cashierIds.length > 100
    || !Number.isInteger(minutes) || minutes < 0 || minutes > 480 || (minutes > 0 && !cashierIds.length)) {
    return res.status(400).json({ error: "emergency_access_invalid" });
  }
  const branchId = "b_cpt";
  let client;
  try {
    client = await pool.connect();
    const payload = await checkoutTransaction(client, branchId, async () => {
      const query = client.query.bind(client);
      const branch = await emergencyBranch(query);
      if (!branch || (minutes && !branchPayloadIsEnabled(branch))) throw syncEventError("branch_disabled");
      const selected = minutes ? [...new Set(cashierIds)] : [];
      if (selected.length) {
        const { rows } = await query("SELECT id FROM credentials WHERE branch_id = $1 AND kind = 'cashier' AND status = 'active' AND pin_hash IS NOT NULL", [branchId]);
        const available = new Set(rows.map((row) => row.id));
        if (selected.some((id) => !available.has(id))) throw syncEventError("cape_town_cashier_pin_required");
      }
      const ts = serverNow();
      const value = { ...branch, id: branchId, emergencyCashierIds: selected,
        emergencyCashierGrant: minutes ? randomUUID() : "",
        emergencyCashierUntil: minutes ? Date.now() + minutes * 60_000 : 0, updatedAt: ts };
      await upsertMutableRecord(client, { id: branchId, branchId, updatedAt: ts, payload: value }, "branch", null, ts);
      return value;
    });
    publishSyncChange({ branchId, branchIds: [branchId], cursor: payload.updatedAt, accepted: 1, types: ["branch"] });
    res.json({ branch: payload });
  } catch (error) {
    if (["branch_disabled", "cape_town_cashier_pin_required", "inventory_write_busy_retry"].includes(error.code)) {
      return res.status(409).json({ error: error.code });
    }
    next(error);
  } finally { client?.release(); }
});

async function checkoutTransaction(client, branchId, operation) {
  const key = `checkout:${branchId}`;
  const execute = async () => {
    await client.query("BEGIN");
    try {
      if (!isMySql && !isPgMem) await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [key]);
      const result = await operation();
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  };
  return isMySql ? withInventoryWriteLock(client, key, execute) : execute();
}

router.get("/emergency-cashier/catalog", requireEmergencyCashier, async (req, res, next) => {
  try {
    const branch = await emergencyBranch();
    if (!emergencyAccess(branch, req.account, req.capeTownGrant)) return res.status(403).json({ error: "emergency_access_unavailable" });
    const takeaway = emergencyTakeawayAllowed(req.account);
    const [products, periods] = await Promise.all([saleCatalogProducts("b_cpt", takeaway ? "b_sip" : null), branchBusinessDays("b_cpt")]);
    return res.json({
      branchName: branch.name || "Cape Town", expiresAt: Number(branch.emergencyCashierUntil), takeaway, ...periods,
      products: products.map(({ id, name, sku, barcode, barcodes, stockQty, priceCents, takeawayPriceCents }) =>
        ({ id, name, sku, barcode, barcodes, stockQty, priceCents, takeawayPriceCents })),
    });
  } catch (error) { next(error); }
});

async function capeTownSaleLines(query, branchId, serviceType, items) {
  const products = new Map((await saleCatalogProducts(branchId, serviceType === "takeaway" ? "b_sip" : null, query))
    .map((product) => [product.id, product]));
  const lines = items.map((item) => {
    const product = products.get(item.productId);
    if (!product || product.stockQty < item.qty) throw syncEventError("emergency_stock_changed");
    const priceCents = serviceType === "takeaway" ? product.takeawayPriceCents : product.priceCents;
    if (priceCents !== item.priceCents || priceCents < product.costCents) throw syncEventError("emergency_price_changed");
    return { productId: product.id, name: product.name, sku: product.sku, qty: item.qty, priceCents, unitCostCents: product.costCents };
  });
  const totalCents = lines.reduce((total, line) => total + line.qty * line.priceCents, 0);
  if (!Number.isSafeInteger(totalCents)) throw syncEventError("emergency_sale_invalid");
  return { lines, totalCents };
}

function validCapeTownCart({ requestId, items, serviceType, customerName }) {
  return typeof requestId === "string" && /^[a-f0-9-]{36}$/i.test(requestId)
    && ["dine_in", "takeaway"].includes(serviceType)
    && typeof customerName === "string" && Boolean(customerName.trim()) && customerName.length <= 120
    && Array.isArray(items) && items.length > 0 && items.length <= 100
    && items.every((item) => typeof item?.productId === "string" && Number.isSafeInteger(item.qty) && item.qty > 0
      && Number.isSafeInteger(item.priceCents) && item.priceCents > 0)
    && new Set(items.map((item) => item.productId)).size === items.length;
}

function capeTownPromptKey(account, requestId) {
  return "cape-pos:" + createHash("sha256").update(account.id + ":" + requestId).digest("hex");
}

const capeTownPromptFailures = {
  kopokopo_prompt_setup: "emergency_mpesa_prompt_setup",
  kopokopo_prompt_funds: "emergency_mpesa_prompt_funds",
  kopokopo_prompt_cancelled: "emergency_mpesa_prompt_cancelled",
  kopokopo_prompt_timeout: "emergency_mpesa_prompt_timeout",
  kopokopo_prompt_phone: "emergency_mpesa_prompt_phone",
};

router.post("/emergency-cashier/mpesa-prompt", requireCapeTownCashierAccess, (_req, res) => {
  res.status(410).json({ error: "emergency_mpesa_unavailable" });
});

async function capeTownMpesaTransaction(client, account, requestId, method, reference, totalCents, allocate = true, approvedPaymentCents) {
  let transactionId;
  if (method === "mpesa_prompt") {
    const { rows: [prompt] } = await client.query(
      "SELECT status, amount_cents, provider_transaction_id, last_error FROM kopokopo_incoming_payment_requests WHERE idempotency_key = $1 AND branch_id = 'b_cpt' AND created_by = $2",
      [capeTownPromptKey(account, requestId), account.id]
    );
    if (["failed", "cancelled", "canceled", "expired"].includes(prompt?.status)) {
      const reason = capeTownPromptFailures[prompt.last_error]
        || (prompt.status === "expired" ? "emergency_mpesa_prompt_timeout" : "emergency_mpesa_prompt_failed");
      throw syncEventError(reason);
    }
    if (!prompt || prompt.status !== "completed" || !prompt.provider_transaction_id) throw syncEventError("emergency_mpesa_pending");
    if (Number(prompt.amount_cents) !== totalCents) throw syncEventError("emergency_mpesa_mismatch");
    transactionId = prompt.provider_transaction_id;
  }
  const isSuffix = method === "mpesa_receipt" && reference.length === 4;
  const condition = transactionId ? "id = $1" : isSuffix
    ? `reference_last4 = $1 AND (
        COALESCE(origination_time, created_at) >= $2 OR
        (updated_at >= $2 AND id IN (SELECT transaction_id FROM kopokopo_allocations WHERE status = 'released'))
      )`
    : "UPPER(reference) = $1";
  const params = isSuffix ? [reference, new Date(Date.now() - 24 * 60 * 60_000)] : [transactionId || reference];
  const { rows } = await client.query(
    `SELECT id, webhook_event_id, amount_cents, allocated_cents, currency, status, reversed_at, purpose, payer_name
       FROM kopokopo_transactions WHERE branch_id = 'b_cpt' AND ${condition}${allocate ? " FOR UPDATE" : ""}`,
    params
  );
  if (!rows.length) throw syncEventError("emergency_mpesa_pending");
  const eligible = rows.filter((row) => !row.reversed_at && row.purpose !== "stock_funding" && row.currency === "KES"
    && ["received", "complete", "completed", "success"].includes(String(row.status).toLowerCase()));
  const availableCents = (row) => Number(row.amount_cents) - Number(row.allocated_cents);
  const matchingAmount = eligible.filter((row) => availableCents(row) === totalCents && totalCents > 0);
  if (matchingAmount.length > 1) throw syncEventError("emergency_mpesa_ambiguous");
  const [candidate] = eligible;
  const transaction = matchingAmount[0] || (method === "mpesa_receipt" && totalCents > 0
    && eligible.length === 1 && (isSuffix || availableCents(candidate) >= totalCents) ? candidate : null);
  if (!transaction || availableCents(transaction) <= 0) {
    if (eligible.length && eligible.every((row) => availableCents(row) <= 0)) {
      throw syncEventError("emergency_mpesa_used");
    }
    if (isSuffix && totalCents > 0 && eligible.length > 1) throw syncEventError("emergency_mpesa_ambiguous");
    throw syncEventError(totalCents === 0 ? "emergency_mpesa_pending" : "emergency_mpesa_mismatch");
  }
  const { rows: [webhook] } = await client.query("SELECT topic FROM kopokopo_webhook_events WHERE event_id = $1", [transaction.webhook_event_id]);
  if (webhook?.topic && !["buygoods_transaction_received", "b2b_transaction_received"].includes(String(webhook.topic).toLowerCase())) {
    throw syncEventError("emergency_mpesa_mismatch");
  }
  const paymentCents = Math.min(totalCents, availableCents(transaction));
  if (!allocate) return { ...transaction, paymentCents };
  if ((paymentCents < totalCents || approvedPaymentCents !== undefined) && approvedPaymentCents !== paymentCents) {
    throw syncEventError("emergency_mpesa_amount_changed");
  }
  const saved = await client.query(
    `UPDATE kopokopo_transactions
        SET allocated_cents = allocated_cents + $2, updated_at = ${isMySql ? "NOW()" : "now()"}
      WHERE id = $1 AND allocated_cents = $3 AND amount_cents - allocated_cents >= $2
        AND reversed_at IS NULL`, [transaction.id, paymentCents, Number(transaction.allocated_cents)]);
  if (saved.rowCount !== 1) throw syncEventError("emergency_mpesa_mismatch");
  return { ...transaction, paymentCents };
}

router.post("/emergency-cashier/receipt-preview", requireCapeTownCashierAccess, handleCapeTownReceiptPreview);
router.post("/terminal-cashier/receipt-preview", requireDevice, requireCapeTownTerminalCashier, handleCapeTownReceiptPreview);

async function handleCapeTownReceiptPreview(req, res, next) {
  const { reference, totalCents } = req.body || {};
  if (typeof reference !== "string" || !/^[A-Z0-9]{4}$/.test(reference)
    || !Number.isSafeInteger(totalCents) || totalCents < 0) {
    return res.status(400).json({ error: "emergency_sale_invalid" });
  }
  try {
    const receipt = await capeTownMpesaTransaction({ query: q }, req.account, null, "mpesa_receipt", reference, totalCents, false);
    res.json({ customerName: receipt.payer_name?.trim().slice(0, 120) || "", paymentCents: receipt.paymentCents });
  } catch (error) {
    if (/^emergency_mpesa_/.test(error.code || "")) return res.status(409).json({ error: error.code });
    next(error);
  }
}

router.post("/emergency-cashier/void-request", requireCapeTownCashierAccess, handleCapeTownVoidRequest);
router.post("/terminal-cashier/void-request", requireDevice, requireCapeTownTerminalCashier, handleCapeTownVoidRequest);

async function handleCapeTownVoidRequest(req, res, next) {
  const { invoiceId, reason } = req.body || {};
  if (typeof invoiceId !== "string" || !invoiceId || invoiceId.length > 180
    || typeof reason !== "string" || reason.trim().length < 3 || reason.length > 240) {
    return res.status(400).json({ error: "void_reason_required" });
  }
  let client;
  try {
    client = await pool.connect();
    const result = await checkoutTransaction(client, "b_cpt", async () => {
      if (!capeTownCheckoutAccess(await emergencyBranch(client.query.bind(client)), req)) {
        throw syncEventError("emergency_access_unavailable");
      }
      const invoice = await existingEvent(client, invoiceId);
      const payload = recordPayload(invoice?.payload);
      if (invoice?.type !== "invoice" || invoice.branch_id !== "b_cpt" || payload?.cashierId !== req.account.id) {
        throw syncEventError("invoice_not_found");
      }
      if (payload.archived || ["void", "voided", "cancelled", "canceled"].includes(String(payload.status).toLowerCase())) {
        throw syncEventError("invoice_already_voided");
      }
      const id = "void-request-" + randomUUID();
      return processInvoiceVoidEvent(client, { id, branchId: "b_cpt", clientTs: Date.now(),
        payload: { id, invoiceId, reason } }, "invoiceVoidRequest", req, null, serverNow());
    });
    publishSyncChange({ sourceDeviceId: syncActorId(req), branchId: "b_cpt", branchIds: ["b_cpt"],
      cursor: result.ts, accepted: 1, types: ["invoiceVoidRequest"] });
    res.status(201).json({ id: result.id });
  } catch (error) {
    if (error.code === "invoice_not_found") return res.status(404).json({ error: error.code });
    if (error.code === "emergency_access_unavailable") return res.status(403).json({ error: error.code });
    if (["invoice_already_voided", "void_request_already_pending", "paid_invoice_requires_refund"].includes(error.code)) {
      return res.status(409).json({ error: error.code });
    }
    next(error);
  } finally { client?.release(); }
}

async function recordCapeTownPayment(client, { invoiceId, branchId, paymentId, transactionId, paidCents, account, batchKey, ts }) {
  const allocationId = transactionId ? `kpa_${randomUUID()}` : null;
  if (allocationId) {
    await client.query(
      `INSERT INTO kopokopo_allocations
        (id, transaction_id, invoice_id, branch_id, amount_cents, allocated_by, allocated_by_name, batch_idempotency_key, local_payment_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [allocationId, transactionId, invoiceId, branchId, paidCents, account.id, account.name, batchKey, paymentId]
    );
  }
  return insertAppendOnlyEvent(client, { id: paymentId, branchId, clientTs: ts,
    payload: { id: paymentId, branchId, invoiceId, amountCents: paidCents, method: transactionId ? "m-pesa" : "cash", status: "captured", date: businessDateValue(ts),
      ...(allocationId ? { kopokopoTransactionId: transactionId, kopokopoAllocationId: allocationId } : {}),
      cashierId: account.id, cashier: account.name, ts },
  }, "payment", null, serverNow());
}

router.post("/emergency-cashier/invoice-payment", requireCapeTownCashierAccess, handleCapeTownInvoicePayment);
router.post("/terminal-cashier/invoice-payment", requireDevice, requireCapeTownTerminalCashier, handleCapeTownInvoicePayment);

async function handleCapeTownInvoicePayment(req, res, next) {
  const { invoiceId, reference, requestId, expectedBalanceCents, approvedPaymentCents } = req.body || {};
  if (typeof invoiceId !== "string" || !invoiceId || invoiceId.length > 180
    || typeof reference !== "string" || !/^[A-Z0-9]{4}$/.test(reference)
    || typeof requestId !== "string" || !/^[a-f0-9-]{36}$/i.test(requestId)
    || !Number.isSafeInteger(expectedBalanceCents) || expectedBalanceCents <= 0
    || !Number.isSafeInteger(approvedPaymentCents) || approvedPaymentCents <= 0) {
    return res.status(400).json({ error: "emergency_sale_invalid" });
  }
  const branchId = "b_cpt";
  const paymentId = "cape-invoice-payment-" + requestId;
  const batchKey = "cape-invoice-batch-" + requestId;
  const fingerprint = createHash("sha256").update(JSON.stringify([invoiceId, reference, expectedBalanceCents, approvedPaymentCents])).digest("hex");
  let client;
  try {
    client = await pool.connect();
    const result = await checkoutTransaction(client, branchId, async () => {
      if (!capeTownCheckoutAccess(await emergencyBranch(client.query.bind(client)), req)) {
        throw syncEventError("emergency_access_unavailable");
      }
      if (!isMySql && !isPgMem) await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["invoice:" + invoiceId]);
      const { rows: [stored] } = await client.query("SELECT branch_id, payload FROM events WHERE id = $1 AND type = 'invoice' FOR UPDATE", [invoiceId]);
      const invoice = recordPayload(stored?.payload);
      if (stored?.branch_id !== branchId || invoice?.cashierId !== req.account.id) throw syncEventError("invoice_not_found");
      const prior = await existingEvent(client, paymentId + "-result");
      if (prior) {
        const saved = recordPayload(prior.payload);
        if (prior.branch_id !== branchId || saved.cashierId !== req.account.id || saved.fingerprint !== fingerprint) {
          throw syncEventError("emergency_request_conflict");
        }
        return saved.result;
      }
      const { rows } = await client.query(
        `SELECT id, type, payload FROM events
          WHERE branch_id = $1 AND type IN ('payment', 'paymentRelease', 'invoiceSettlement', 'invoiceWriteOff',
            'invoiceVoidRequest', 'invoiceVoidDecision', 'invoiceLineVoidRequest', 'invoiceLineVoidDecision')
          ORDER BY server_ts, id`, [branchId]);
      const history = rows.map((row) => ({ ...row, payload: recordPayload(row.payload) }));
      const ledger = history.filter(({ payload }) => (payload.invoiceId || payload.orderId) === invoiceId);
      const voidState = await invoiceVoidState(null, invoiceId, ledger);
      if (invoice.archived || voidState.pending || voidState.approved
        || ["void", "voided", "cancelled", "canceled"].includes(String(invoice.status).toLowerCase())
        || ledger.some(({ type }) => type === "invoiceWriteOff")) throw syncEventError("emergency_invoice_payment_unavailable");
      const paymentLedger = { byInvoice: new Map([[invoiceId, ledger]]), releasedPaymentIds: releasedInvoicePaymentIds(history) };
      const { totalCents, paidCents } = await capeTownInvoiceBalance(invoiceId, invoice, ledger, paymentLedger);
      const balance = totalCents - paidCents;
      if (balance !== expectedBalanceCents) throw syncEventError("emergency_invoice_balance_changed");
      const transaction = await capeTownMpesaTransaction(client, req.account, requestId, "mpesa_receipt", reference, balance, true, approvedPaymentCents);
      const amount = transaction.paymentCents;
      const ts = serverNow();
      await recordCapeTownPayment(client, { invoiceId, branchId, paymentId, batchKey, ts,
        transactionId: transaction.id, paidCents: amount, account: req.account });
      const verifiedPayerName = transaction.payer_name?.trim().slice(0, 120);
      const receipt = { number: invoice.number || invoice.receiptNo || invoiceId, totalCents, paidCents: paidCents + amount, transactionId: transaction.id,
        ...(verifiedPayerName ? { customerName: verifiedPayerName } : {}) };
      const resultId = paymentId + "-result";
      const cursor = await insertAppendOnlyEvent(client, { id: resultId, branchId, clientTs: ts,
        payload: { id: resultId, invoiceId, branchId, paidCents: receipt.paidCents,
          ...(verifiedPayerName ? { verifiedPayerName } : {}),
          cashierId: req.account.id, fingerprint, result: receipt, ts },
      }, "invoiceSettlement", null, serverNow());
      return { ...receipt, cursor };
    });
    const { cursor, ...receipt } = result;
    if (cursor) publishSyncChange({ sourceDeviceId: syncActorId(req), branchId, branchIds: [branchId],
      cursor, accepted: 2, types: ["payment", "invoiceSettlement"] });
    res.json(receipt);
  } catch (error) {
    if (error.code === "invoice_not_found") return res.status(404).json({ error: error.code });
    if (/^emergency_/.test(error.code || "")) {
      return res.status(error.code === "emergency_access_unavailable" ? 403 : 409).json({ error: error.code });
    }
    next(error);
  } finally { client?.release(); }
}

router.post("/emergency-cashier/checkout", requireEmergencyCashier, handleCapeTownCheckout);
router.post("/terminal-cashier/checkout", requireDevice, requireCapeTownTerminalCashier, handleCapeTownCheckout);

async function handleCapeTownCheckout(req, res, next) {
  const branchId = "b_cpt";
  const body = req.body || {};
  const { requestId, items, serviceType, paymentMethod, customerName, approvedPaymentCents } = body;
  const reference = typeof body.reference === "string" ? body.reference.trim().toUpperCase() : "";
  if (!validCapeTownCart(body) || (req.capeTownTerminalCashier && paymentMethod !== "mpesa_receipt")
    || !["cash", "invoice", "mpesa_prompt", "mpesa_receipt"].includes(paymentMethod)
    || (paymentMethod === "mpesa_receipt" && (!/^(?:[A-Z0-9]{4}|[A-Z0-9]{8,20})$/.test(reference)
      || (approvedPaymentCents !== undefined && (!Number.isSafeInteger(approvedPaymentCents) || approvedPaymentCents <= 0))))) {
    return res.status(400).json({ error: "emergency_sale_invalid" });
  }
  const id = "inv-emergency-" + requestId;
  const fingerprintParts = [items, serviceType, paymentMethod, customerName.trim()];
  if (paymentMethod === "mpesa_receipt") {
    fingerprintParts.push(reference);
    if (approvedPaymentCents !== undefined) fingerprintParts.push(approvedPaymentCents);
  }
  const fingerprint = createHash("sha256").update(JSON.stringify(fingerprintParts)).digest("hex");
  let client;
  try {
    client = await pool.connect();
    const receipt = await checkoutTransaction(client, branchId, async () => {
      const existing = await existingEvent(client, id);
      if (existing) {
        const saved = recordPayload(existing.payload);
        if (existing.type !== "invoice" || saved.cashierId !== req.account.id || saved.emergencyRequestHash !== fingerprint) {
          throw syncEventError("emergency_request_conflict");
        }
        return { number: saved.number, customerName: saved.customerName, totalCents: saved.totalCents, paidCents: saved.paidCents, transactionId: saved.kopokopoTransactionId };
      }
      const query = client.query.bind(client);
      if (!capeTownCheckoutAccess(await emergencyBranch(query), req)) throw syncEventError("emergency_access_unavailable");
      if (serviceType === "takeaway" && !emergencyTakeawayAllowed(req.account)) {
        throw syncEventError("takeaway_cashier_not_enabled");
      }
      const { lines, totalCents } = await capeTownSaleLines(query, branchId, serviceType, items);
      const mpesa = paymentMethod.startsWith("mpesa_");
      const transaction = mpesa ? await capeTownMpesaTransaction(client, req.account, requestId, paymentMethod, reference, totalCents, true, approvedPaymentCents) : null;
      const transactionId = transaction?.id;
      const invoiceCustomerName = transaction?.payer_name?.trim().slice(0, 120) || customerName.trim();
      const ts = serverNow();
      const paidCents = paymentMethod === "invoice" ? 0 : transaction ? transaction.paymentCents : totalCents;
      const { event, number } = await assignInvoiceNumber(client, {
        id, branchId, clientTs: ts, payload: { id, branchId, ts, date: businessDateValue(ts), serviceType, customerName: invoiceCustomerName,
          cashierId: req.account.id, cashier: req.account.name, items: lines, totalCents, paidCents,
          method: mpesa ? "M-Pesa" : paymentMethod === "cash" ? "Cash" : "Invoice",
          ...(transactionId ? { kopokopoTransactionId: transactionId } : {}), source: req.capeTownTerminalCashier ? "cashier_terminal" : "emergency_browser", emergencyRequestHash: fingerprint },
      });
      await insertAppendOnlyEvent(client, event, "invoice", null, ts);
      let cursor = ts;
      for (const [index, line] of lines.entries()) {
        const movementId = `${id}-stock-${index}`;
        const snapshot = await currentStockSnapshot(client, branchId, line.productId);
        await insertAppendOnlyEvent(client, { id: movementId, branchId, clientTs: ts,
          payload: { id: movementId, branchId, ts, invoiceId: id, productId: line.productId, qty: -line.qty,
            unitCostCents: line.unitCostCents, reason: "Sale " + number,
            ...(snapshot.hasMovements || snapshot.quantity === 0 ? {} : { stockBaseQty: snapshot.quantity }) },
        }, "stockMovement", null, cursor = serverNow());
      }
      if (paidCents) {
        const paymentId = `${id}-${mpesa ? "mpesa" : "cash"}`;
        cursor = await recordCapeTownPayment(client, { invoiceId: id, branchId, paymentId, transactionId, paidCents,
          account: req.account, batchKey: id, ts });
      }
      return { number, customerName: invoiceCustomerName, totalCents, paidCents, transactionId, cursor };
    });
    const { cursor, ...result } = receipt;
    if (cursor) publishSyncChange({ sourceDeviceId: syncActorId(req), branchId, branchIds: [branchId], cursor,
      accepted: items.length + (result.paidCents ? 2 : 1), types: result.paidCents ? ["invoice", "stockMovement", "payment"] : ["invoice", "stockMovement"] });
    res.json(result);
  } catch (error) {
    if (/^(emergency_|takeaway_cashier_not_enabled$|inventory_write_busy_retry$)/.test(error.code || "")) {
      return res.status(error.code === "emergency_access_unavailable" ? 403 : 409).json({ error: error.code });
    }
    next(error);
  } finally { client?.release(); }
}

async function saleCatalogProducts(branchId, takeawaySource, query = q) {
  const records = await query(
    isMySql
      ? `SELECT id, branch_id AS branchId, updated_at AS updatedAt, server_ts AS serverTs, deleted, payload
           FROM records
          WHERE type = 'product'
          ORDER BY server_ts DESC, id ASC`
      : `SELECT id, branch_id AS "branchId", updated_at AS "updatedAt", server_ts AS "serverTs", deleted, payload
           FROM records
          WHERE type = 'product'
          ORDER BY server_ts DESC, id ASC`
  );
  const productAliases = buildProductAliasMap(records.rows);

  const overlayRows = await query(
    `SELECT id, branch_id AS "branchId", updated_at AS "updatedAt", server_ts AS "serverTs", deleted, type, payload
     FROM records
     WHERE type IN ('branchProduct', 'branchProducts', 'branch_product', 'branch_products',
                    'branchInventory', 'branchInventories', 'branch_inventory', 'branch_inventories')
     ORDER BY server_ts ASC, id ASC`
  );

  const stockEvents = await query(
    isMySql
      ? `SELECT id, type, branch_id AS branchId, payload
           FROM events
          WHERE type = 'stockMovement'
            AND (branch_id = $1 OR JSON_UNQUOTE(JSON_EXTRACT(payload, '$.branchId')) = $1 OR JSON_UNQUOTE(JSON_EXTRACT(payload, '$.branch_id')) = $1)`
      : `SELECT id, type, branch_id AS "branchId", payload
           FROM events
          WHERE type = 'stockMovement'
            AND (branch_id = $1 OR payload->>'branchId' = $1 OR payload->>'branch_id' = $1)`,
    [branchId]
  );

  const byKey = new Map();
  const rowsByKey = new Map();
  for (const row of records.rows) {
    // Keep historical duplicates available as metadata sources. Product
    // cleanup tombstones superseded rows, and an older row can be the only
    // one that still carries the display name. Deleted rows never enter
    // byKey, so this cannot resurrect a deleted catalogue item.
    const key = productCatalogKey(row);
    if (!rowsByKey.has(key)) rowsByKey.set(key, []);
    rowsByKey.get(key).push(row);
    if (row.deleted) continue;
    // Product records are the shared catalogue. Legacy imports may still
    // carry branch_id, but branch scoping belongs to branchProduct overlays
    // and stock movement events below. Filtering here hides valid catalogue
    // rows from terminals in the other branch.
    byKey.set(key, preferCatalogRecord(byKey.get(key), row));
  }

  const canonicalRows = [...byKey.entries()]
    .map(([key, row]) => hydrateCatalogRecord(row, rowsByKey.get(key)))
    .filter((row) => productPayloadIsEnabled(row?.payload || {}));
  const productIndexes = buildCanonicalProductIndexes(records.rows, canonicalRows, productAliases);
  const overlaysByProduct = new Map();
  const takeawayOverlays = new Map();
  for (const row of overlayRows.rows || []) {
    if (row.deleted) continue;
    const payload = row.payload || {};
    const recordBranchId = String(row.branchId || payload.branchId || payload.branch_id || "");
    if (recordBranchId && recordBranchId !== branchId && recordBranchId !== takeawaySource) continue;
    const productId = overlayProductId(payload, productIndexes, productAliases);
    if (!productId) continue;
    if (!recordBranchId || recordBranchId === branchId) {
      overlaysByProduct.set(productId, mergeOverlay(overlaysByProduct.get(productId), productOverlayFromPayload(payload, branchId)));
    }
    if (takeawaySource && (!recordBranchId || recordBranchId === takeawaySource)) {
      const mappedPrice = centsFromBranchValue(branchValueFromMap(payload, PRODUCT_PRICE_MAP_FIELDS, takeawaySource));
      const price = mappedPrice ?? (recordBranchId === takeawaySource
        ? fieldCentsFromPayload(payload, PRODUCT_PRICE_CENT_FIELDS, PRODUCT_PRICE_MONEY_FIELDS)
        : null);
      if (price !== null) takeawayOverlays.set(productId, price);
    }
  }

  const canonicalIds = new Set(canonicalRows.map((row) => String(row.id)));
  const stockByProduct = new Map();
  for (const row of stockEvents.rows) {
    const payload = row.payload || {};
    const status = String(payload.status || "").toLowerCase();
    if (["cancelled", "canceled", "void", "rejected"].includes(status)) continue;
    let productId = canonicalProductId(payload.productId || payload.product_id, productAliases);
    if (!productId || !canonicalIds.has(productId)) productId = overlayProductId(payload, productIndexes, productAliases);
    if (!productId || !canonicalIds.has(productId)) continue;
    addCatalogStock(stockByProduct, productId, quantityFromPayload(payload), payload.stockBaseQty);
  }

  const products = canonicalRows
    .map((row) => {
      const productId = String(row.id);
      const overlay = mergeOverlay(productOverlayFromPayload(row.payload || {}, branchId), overlaysByProduct.get(productId));
      const baseStock = overlay.stockQty ?? numberFromPayload(row.payload || {}, PRODUCT_STOCK_FIELDS, 0);
      // Stock movements are the same authoritative ledger used by the admin
      // workspace. Purchase events are business documents and already emit a
      // stock movement when received; adding both inflated cashier stock.
      // Legacy branch stock remains a fallback only until a movement exists.
      const movementStock = stockByProduct.get(productId);
      const stockQty = movementStock
        ? movementStock.qty + (movementStock.stockBaseQty ?? 0)
        : baseStock;
      const product = normalizeProduct(row, branchId, stockQty, overlay);
      if (!takeawaySource) return product;
      let sourcePrice = null;
      for (const entry of rowsByKey.get(productCatalogKey(row)) || []) {
        if (entry.deleted) continue;
        const payload = entry.payload || {};
        const ownerBranch = entry.branchId || payload.branchId || payload.branch_id;
        const mappedPrice = centsFromBranchValue(branchValueFromMap(payload, PRODUCT_PRICE_MAP_FIELDS, takeawaySource));
        const directPrice = ownerBranch === takeawaySource && !hasBranchMap(payload, PRODUCT_PRICE_MAP_FIELDS)
          ? fieldCentsFromPayload(payload, PRODUCT_PRICE_CENT_FIELDS, PRODUCT_PRICE_MONEY_FIELDS) : null;
        sourcePrice = mappedPrice ?? directPrice;
        if (sourcePrice !== null) break;
      }
      const payload = row.payload || {};
      const sharedPrice = !(row.branchId || payload.branchId || payload.branch_id) && !hasBranchMap(payload, PRODUCT_PRICE_MAP_FIELDS)
        ? fieldCentsFromPayload(payload, PRODUCT_PRICE_CENT_FIELDS, PRODUCT_PRICE_MONEY_FIELDS) : null;
      const takeawayPriceCents = takeawayOverlays.get(productId) ?? sourcePrice ?? sharedPrice ?? 0;
      return { ...product, takeawayPriceCents };

    })
    .sort((a, b) => a.name.localeCompare(b.name) || String(a.sku || "").localeCompare(String(b.sku || "")));

  return products;
}

async function terminalCatalog(req, res, auditTakeaway = false) {
  const branchId = auditTakeaway ? "b_cpt" : req.deviceBranchId;
  const takeawaySource = branchId === "b_cpt" ? "b_sip" : null;
  if (!branchId) return res.status(403).json({ error: "terminal_branch_required" });
  const catalogVersion = getRealtimeVersion();
  if (!auditTakeaway && String(req.query.version || "") === String(catalogVersion)) {
    return res.json({ unchanged: true, version: catalogVersion, resetEpoch: await operationalResetEpoch() });
  }

  try {
    // Terminals need a minimal, organisation-wide directory to create a
    // transfer request. The generic sync pull is branch-scoped, so relying on
    // it leaves cashiers with no destination branches. Deliberately expose
    // only active branch IDs, names, and locations here.
    const branchRows = await q(
      `SELECT id, payload
         FROM records
        WHERE type = 'branch'
          AND deleted = false
        ORDER BY server_ts ASC, id ASC`
    );
    const branches = (branchRows.rows || [])
      .map((row) => {
        const payload = recordPayload(row.payload);
        return {
          id: String(row.id || "").trim(),
          name: String(payload.name || payload.branchName || row.id || "").trim(),
          location: String(payload.location || "").trim(),
          enabled: branchPayloadIsEnabled(payload),
          ...(Array.isArray(payload.fridgeProductIds) ? {
            fridgeProductIds: payload.fridgeProductIds.filter((id) => typeof id === "string" && id),
          } : {}),
        };
      })
      .filter((branch) => branch.id && branch.name && branch.enabled)
      .map(({ enabled: _enabled, ...branch }) => branch);

    const products = await saleCatalogProducts(branchId, takeawaySource);

    if (auditTakeaway) {
      const missing = products.filter((product) => !(product.takeawayPriceCents > 0));
      return res.json({
        checked: products.length,
        missing: missing.map(({ id, sku, name, stockQty }) => ({ id, sku, name, stockQty })),
      });
    }

    // Include the branch's latest business-day boundary in the compact catalog
    // response. Terminals use this as an authoritative fallback when an older
    // client cursor or a delayed realtime message omits the endOfDay event.
    const { businessDays, dayClosedAt } = await branchBusinessDays(branchId);

    // Give terminals an explicit list of invoices that belong to an already
    // closed business period. This is more reliable than asking every client
    // to infer carry-over state from timestamps alone, while preserving the
    // timestamp fallback for older close events.
    let carriedOverInvoiceIds = [];
    if (dayClosedAt) {
      const closedInvoiceRows = await q(
        isMySql
          ? `SELECT id, client_ts AS clientTs, payload
               FROM events
              WHERE type = 'invoice'
                AND (branch_id = $1 OR JSON_UNQUOTE(JSON_EXTRACT(payload, '$.branchId')) = $1)`
          : `SELECT id, client_ts AS "clientTs", payload
               FROM events
              WHERE type = 'invoice'
                AND (branch_id = $1 OR payload->>'branchId' = $1)`,
        [branchId]
      );
      carriedOverInvoiceIds = (closedInvoiceRows.rows || [])
        .filter((row) => {
          const payload = recordPayload(row.payload);
          const invoiceTs = Number(payload.ts || row.clientTs || 0);
          return Number.isFinite(invoiceTs) && invoiceTs > 0 && invoiceTs <= dayClosedAt;
        })
        .map((row) => String(row.id));
    }

    res.json({
      branchId,
      branches,
      products,
      total: products.length,
      version: catalogVersion,
      dayClosedAt,
      businessDays,
      carriedOverInvoiceIds,
      resetEpoch: await operationalResetEpoch(),
    });
  } catch (error) {
    console.error("catalog failed:", error);
    res.status(500).json({ error: "catalog_failed" });
  }
}

const EVENT_TYPES = new Set([
  "invoice",
  "invoiceSettlement",
  "invoiceWriteOff",
  "payment",
  "paymentRelease",
  "invoiceNote",
  "invoiceVoidRequest",
  "invoiceVoidDecision",
  "invoiceLineVoidRequest",
  "invoiceLineVoidDecision",
  "stockTransferRequest",
  "stockTransferDecision",
  "stockMovement",
  "borrowing",
  "externalStockLoan",
  "externalStockLoanReturn",
  "endOfDay",
  "cashMovement",
  "order",
  "countLog",
  "purchaseReversal",
  "stockCountCorrection",
  "cashierJointDebt",
  "cashierJointDebtReview",
  "cashierJointDebtPayment",
]);

const RECORD_TYPE_ALIASES = new Map([
  ["barcodeCatalog", "barcodeCatalog"],
  ["barcode_catalog", "barcodeCatalog"],
  ["barcodes", "barcodeCatalog"],
  ["expense", "expense"],
  ["expenses", "expense"],
  ["expenseCategory", "expenseCategory"],
  ["expenseCategories", "expenseCategory"],
  ["expense_category", "expenseCategory"],
  ["expense_categories", "expenseCategory"],
  ["product", "product"],
  ["products", "product"],
  ["branchProduct", "branchProduct"],
  ["branchProducts", "branchProduct"],
  ["branch_product", "branchProduct"],
  ["branch_products", "branchProduct"],
  ["branchInventory", "branchProduct"],
  ["branchInventories", "branchProduct"],
  ["branch_inventory", "branchProduct"],
  ["branch_inventories", "branchProduct"],
  ["customer", "customer"],
  ["customers", "customer"],
  ["user", "user"],
  ["users", "user"],
  ["branch", "branch"],
  ["branches", "branch"],
  ["setting", "setting"],
  ["settings", "setting"],
  ["supplier", "supplier"],
  ["suppliers", "supplier"],
  ["supplierPrice", "supplierPrice"],
  ["supplierPrices", "supplierPrice"],
  ["purchase", "purchase"],
  ["purchases", "purchase"],
  ["stockCountSession", "stockCountSession"],
  ["stockCountSessions", "stockCountSession"],
  ["stock_count_session", "stockCountSession"],
  ["stock_count_sessions", "stockCountSession"],
]);

const TERMINAL_FORBIDDEN_RECORD_TYPES = new Set(["branch", "setting", "user", "expenseCategory", "stockCountSession", "branchProduct"]);
const TERMINAL_FORBIDDEN_EVENT_TYPES = new Set([
  "borrowing",
  "externalStockLoan",
  "externalStockLoanReturn",
  "cashMovement",
  "endOfDay",
  "payment",
  "paymentRelease",
  "invoiceSettlement",
  "invoiceWriteOff",
  "purchase",
  "purchaseReversal",
  "invoiceVoidDecision",
  "invoiceLineVoidDecision",
  "stockTransferDecision",
  "stockCountCorrection",
  "cashierJointDebt",
  "cashierJointDebtReview",
  "cashierJointDebtPayment",
]);

const EVENT_TYPE_ALIASES = new Map([
  ["endOfDay", "endOfDay"],
  ["day_closed", "endOfDay"],
  ["end_of_day", "endOfDay"],
  ["endofday", "endOfDay"],
]);
const AUTH_SYNC_RECORD_TYPES = new Set(["user", "users", "credential", "credentials", "staffLogin", "staff_login"]);

function normalizeType(type) {
  return EVENT_TYPE_ALIASES.get(type) || RECORD_TYPE_ALIASES.get(type) || type;
}

function isAuthSyncRecordType(type) {
  return AUTH_SYNC_RECORD_TYPES.has(String(type || ""));
}

function hasPlainCredential(ev) {
  if (normalizeType(ev.type) !== "user") return false;
  const payload = ev.payload || {};
  return "password" in payload || "pin" in payload || "plainPassword" in payload || "plainPin" in payload;
}

function eventBranchId(ev) {
  return ev?.branchId ?? ev?.payload?.branchId ?? null;
}

const BRANCH_OPERATION_TYPES = new Set([
  "invoice", "invoiceSettlement", "payment", "paymentRelease", "invoiceNote",
  "invoiceVoidRequest", "invoiceVoidDecision", "invoiceLineVoidRequest", "invoiceLineVoidDecision",
  "stockTransferRequest", "stockTransferDecision", "stockMovement", "borrowing",
  "externalStockLoan", "externalStockLoanReturn", "endOfDay", "cashMovement", "expense",
  "purchase", "purchaseReversal", "branchProduct", "stockCountSession", "stockCountCorrection",
  "countLog", "cashierJointDebt", "cashierJointDebtReview", "cashierJointDebtPayment",
]);

async function enforceBranchOperations(client, event, type, req) {
  if (!BRANCH_OPERATION_TYPES.has(type)) return;
  // A terminal can safely acknowledge a retry of an already recorded event.
  if (EVENT_TYPES.has(type) && (await existingEvent(client, event.id))?.type === type) return;
  const payload = event.payload || {};
  const branches = new Set([eventBranchId(event), payload.branchId, payload.branch_id,
    payload.fromBranchId, payload.toBranchId, req.deviceBranchId, req.syncBranchId]);
  if (payload.invoiceId || payload.orderId) {
    const invoice = await existingEvent(client, payload.invoiceId || payload.orderId);
    if (invoice?.type === "invoice") branches.add(invoice.branch_id || invoice.branchId);
  }
  if (type === "stockTransferDecision" && (payload.requestId || payload.transferRequestId)) {
    const transfer = await existingEvent(client, payload.requestId || payload.transferRequestId);
    if (transfer?.type === "stockTransferRequest") {
      branches.add(transfer.payload?.fromBranchId);
      branches.add(transfer.payload?.toBranchId);
    }
  }
  for (const branch of [...branches].filter(Boolean).sort()) {
    if (!await branchOperationsEnabled(client, branch)) throw syncEventError("branch_disabled");
  }
}

function enforceTerminalBranch(req, ev, type) {
  const authorizedBranchId = req.deviceBranchId || req.syncBranchId || null;
  if (!authorizedBranchId) return { ok: true, event: ev };
  // Products are organization-wide records. A branch-bound manager may edit
  // only branch-scoped records, never a product shared by other branches.
  if (type === "product") {
    if (req.syncBranchId) return { ok: false, reason: "branch_scoped_product_write_not_allowed" };
    return { ok: true, event: { ...ev, branchId: null } };
  }
  const submittedBranchId = eventBranchId(ev);
  if (submittedBranchId && submittedBranchId !== authorizedBranchId) {
    return { ok: false, reason: "terminal_branch_mismatch" };
  }
  const payload = { ...(ev.payload || {}) };
  if (EVENT_TYPES.has(type) || payload.branchId) payload.branchId = authorizedBranchId;
  return {
    ok: true,
    event: {
      ...ev,
      branchId: authorizedBranchId,
      payload,
    },
  };
}

function enforceTerminalWritePolicy(req, type) {
  // Device credentials (registered terminal headers and legacy bearer tokens)
  // are deliberately low-privilege. Management sessions are the only way to
  // submit cash, payment, approval, debt, and end-of-day state.
  if (req.syncActor === "session") return { ok: true };
  if (TERMINAL_FORBIDDEN_RECORD_TYPES.has(type) || TERMINAL_FORBIDDEN_EVENT_TYPES.has(type)) {
    return { ok: false, reason: "terminal_write_not_allowed" };
  }
  return { ok: true };
}

const PAYROLL_CASHIER_DEBT_MINIMUM_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function recordEventTimestamp(row) {
  const payload = recordPayload(row?.payload);
  for (const value of [payload.ts, payload.issuedAt, payload.createdAt, payload.date, row?.server_ts, row?.serverTs]) {
    const timestamp = Number(value);
    if (Number.isFinite(timestamp) && timestamp > 0) return timestamp;
    if (typeof value === "string") {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return 0;
}

async function validatePayrollCashierDebtSettlement(client, event, req) {
  const payload = event.payload || {};
  if (String(payload.method || "").trim().toLowerCase() !== "payroll") return;
  // A retry of a committed payment remains safe and idempotent.
  if (await existingEvent(client, event.id)) return;
  if (!req.account || !["owner", "admin"].includes(syncRole(req.account))) {
    throw syncEventError("admin_payroll_settlement_required");
  }
  const debtId = String(payload.debtId || "").trim();
  if (!debtId) throw syncEventError("payroll_debt_required");
  const target = await client.query(
    "SELECT branch_id, server_ts, payload FROM events WHERE id = $1 AND type = 'cashierJointDebt' LIMIT 1",
    [debtId]
  );
  const row = target.rows[0];
  if (!row) throw syncEventError("payroll_debt_not_found");
  const targetBranchId = String(row.branch_id || row.branchId || recordPayload(row.payload).branchId || "").trim();
  const eventBranchIdValue = String(eventBranchId(event) || "").trim();
  if (eventBranchIdValue && targetBranchId && eventBranchIdValue !== targetBranchId) {
    throw syncEventError("payroll_settlement_branch_mismatch");
  }
  const createdAt = recordEventTimestamp(row);
  if (!createdAt || Date.now() - createdAt < PAYROLL_CASHIER_DEBT_MINIMUM_AGE_MS) {
    throw syncEventError("payroll_debt_minimum_age_not_met");
  }
}

async function validatePayrollInvoiceSettlement(client, event, req) {
  const payload = event.payload || {};
  if (String(payload.method || "").trim().toLowerCase() !== "payroll") return;
  // A retry of a committed payroll record remains safe and idempotent.
  if (await existingEvent(client, event.id)) return;
  if (!req.account || !["owner", "admin"].includes(syncRole(req.account))) {
    throw syncEventError("admin_payroll_settlement_required");
  }
  const invoiceId = String(payload.invoiceId || payload.orderId || "").trim();
  if (!invoiceId) throw syncEventError("payroll_invoice_required");
  const target = await client.query(
    "SELECT branch_id, server_ts, payload FROM events WHERE id = $1 AND type = 'invoice' LIMIT 1",
    [invoiceId]
  );
  const row = target.rows[0];
  if (!row) throw syncEventError("payroll_invoice_not_found");
  const targetBranchId = String(row.branch_id || row.branchId || recordPayload(row.payload).branchId || "").trim();
  const eventBranchIdValue = String(eventBranchId(event) || "").trim();
  if (eventBranchIdValue && targetBranchId && eventBranchIdValue !== targetBranchId) {
    throw syncEventError("payroll_settlement_branch_mismatch");
  }
  const createdAt = recordEventTimestamp(row);
  if (!createdAt || Date.now() - createdAt < PAYROLL_CASHIER_DEBT_MINIMUM_AGE_MS) {
    throw syncEventError("payroll_invoice_minimum_age_not_met");
  }
}

async function validateStockCountSessionWrite(client, ev) {
  const payload = ev.payload || {};
  const branchId = ev.branchId || payload.branchId;
  const status = String(payload.status || "").toLowerCase();
  if (!branchId) return { ok: false, reason: "stock_count_branch_required" };
  if (!["draft", "open", "paused", "committed", "corrected", "cancelled"].includes(status)) {
    return { ok: false, reason: "stock_count_status_invalid" };
  }
  const items = Array.isArray(payload.items) ? payload.items : [];
  const itemIds = new Set();
  for (const item of items) {
    const productId = String(item?.productId || "").trim();
    const countedQty = item?.countedQty;
    const expectedQty = Number(item?.expectedQty);
    // Quick-count drafts and cancelled drafts deliberately carry only the
    // products the operator touched. A cancelled draft must always be able to
    // release the branch lock even though it has no frozen expected snapshot.
    if (!productId || itemIds.has(productId)
      || (["open", "paused", "committed"].includes(status) && (!Number.isInteger(expectedQty) || expectedQty < 0))) {
      return { ok: false, reason: "stock_count_items_invalid" };
    }
    if (countedQty !== null && countedQty !== undefined && countedQty !== "" && (!Number.isInteger(Number(countedQty)) || Number(countedQty) < 0)) {
      return { ok: false, reason: "stock_count_quantity_invalid" };
    }
    itemIds.add(productId);
  }
  if (["open", "paused", "committed"].includes(status) && !items.length) {
    return { ok: false, reason: "stock_count_items_required" };
  }
  const current = await client.query(
    "SELECT branch_id, payload FROM records WHERE type = 'stockCountSession' AND id = $1 AND deleted = false LIMIT 1",
    [ev.id]
  );
  const existing = current.rows[0];
  if (existing) {
    const previous = recordPayload(existing.payload);
    const previousStatus = String(previous.status || "").toLowerCase();
    const previousBranchId = String(existing.branch_id || previous.branchId || "").trim();
    if (previousBranchId && previousBranchId !== String(branchId)) return { ok: false, reason: "stock_count_branch_immutable" };
    if (["committed", "corrected", "cancelled"].includes(previousStatus)) {
      return { ok: false, reason: "stock_count_session_closed" };
    }
    const previousItems = Array.isArray(previous.items) ? previous.items : [];
    if (previousItems.length && status !== "draft" && previousStatus !== "draft") {
      const previousExpected = new Map(previousItems.map((item) => [String(item?.productId || ""), Number(item?.expectedQty)]));
      if (previousExpected.size !== itemIds.size || [...previousExpected].some(([productId, expectedQty]) => !itemIds.has(productId) || expectedQty !== Number(items.find((item) => String(item?.productId || "") === productId)?.expectedQty))) {
        return { ok: false, reason: "stock_count_snapshot_immutable" };
      }
    }
  } else if (["committed", "corrected", "cancelled"].includes(status)) {
    return { ok: false, reason: "stock_count_session_not_started" };
  }
  // A branch has one count ledger at a time. This includes an in-progress
  // quick-count draft: allowing a second device to start a full count while a
  // draft is active would snapshot the same stock twice and make the final
  // adjustments non-deterministic.
  if (["draft", "open", "paused"].includes(status) && !ev.deleted) {
    const existing = await client.query(
      `SELECT id, payload
         FROM records
        WHERE type = 'stockCountSession'
          AND deleted = false
          AND id <> $1
          AND COALESCE(branch_id, payload->>'branchId') = $2
          AND payload->>'status' IN ('draft', 'open', 'paused')
        LIMIT 1`,
      [ev.id, branchId]
    );
    if (existing.rows.length) {
      return { ok: false, reason: "stock_count_session_locked", sessionId: existing.rows[0].id };
    }
  }
  return { ok: true };
}

async function validateStockCountMovement(client, event) {
  const payload = event.payload || {};
  if (String(payload.mode || "").trim().toLowerCase() !== "count") return;
  const sessionId = String(payload.stockCountSessionId || "").trim();
  const branchId = stockMovementBranchId(event);
  const productId = stockMovementProductId(event);
  // Historical count movements did not have a session identifier. Preserve
  // their ledger compatibility; every new count flow supplies one and is
  // therefore subject to the stronger session checks below.
  if (!sessionId) return;
  if (!branchId || !productId) throw syncEventError("stock_count_session_required");
  const sessionResult = await client.query(
    "SELECT branch_id, payload FROM records WHERE type = 'stockCountSession' AND id = $1 AND deleted = false LIMIT 1",
    [sessionId]
  );
  const session = sessionResult.rows[0];
  const sessionPayload = recordPayload(session?.payload);
  if (!session || String(session.branch_id || sessionPayload.branchId || "") !== branchId) throw syncEventError("stock_count_session_not_found");
  if (!["open", "paused"].includes(String(sessionPayload.status || "").toLowerCase())) throw syncEventError("stock_count_session_closed");
  const line = (Array.isArray(sessionPayload.items) ? sessionPayload.items : []).find((item) => String(item?.productId || "") === productId);
  if (!line) throw syncEventError("stock_count_product_not_in_session");
  const previousQty = Number(payload.previousQty);
  const correctedQty = Number(payload.correctedQty);
  const quantity = stockMovementQuantity(event);
  if (!Number.isInteger(previousQty) || previousQty < 0 || !Number.isInteger(correctedQty) || correctedQty < 0 || correctedQty !== previousQty + quantity) {
    throw syncEventError("stock_count_movement_invalid");
  }
  const priorMovements = await client.query("SELECT id, payload FROM events WHERE type = 'stockMovement'");
  if (priorMovements.rows.some((row) => String(row.payload?.stockCountSessionId || "") === sessionId && String(row.payload?.productId || row.payload?.product_id || "") === productId && String(row.payload?.mode || "").toLowerCase() === "count")) {
    throw syncEventError("stock_count_product_already_committed");
  }
}

async function createAutomaticStockCountDebt(client, sessionEvent, req, deviceId, ts) {
  const session = recordPayload(sessionEvent?.payload);
  const sessionId = String(sessionEvent?.id || session.id || "").trim();
  const branchId = String(sessionEvent?.branchId || session.branchId || "").trim();
  if (!sessionId || !branchId || String(session.status || "").toLowerCase() !== "committed") return null;

  const existingDebt = await client.query("SELECT id, payload FROM events WHERE type = 'cashierJointDebt'");
  if (existingDebt.rows.some((row) => String(recordPayload(row.payload).stockCountSessionId || "") === sessionId)) return null;

  const movementResult = await client.query("SELECT payload FROM events WHERE type = 'stockMovement'");
  const shortagesByProduct = new Map();
  for (const row of movementResult.rows) {
    const movement = recordPayload(row.payload);
    if (String(movement.stockCountSessionId || "") !== sessionId || String(movement.mode || "").toLowerCase() !== "count") continue;
    const quantity = Number(movement.qty);
    const productId = String(movement.productId || "").trim();
    if (!productId || !Number.isFinite(quantity) || quantity >= 0) continue;
    shortagesByProduct.set(productId, (shortagesByProduct.get(productId) || 0) + Math.abs(quantity));
  }
  if (!shortagesByProduct.size) return null;

  const productResult = await client.query("SELECT id, payload FROM records WHERE type = 'product' AND deleted = false");
  const products = new Map(productResult.rows.map((row) => [String(row.id), recordPayload(row.payload)]));
  const sessionItems = new Map((Array.isArray(session.items) ? session.items : []).map((item) => [String(item?.productId || ""), item]));
  const items = Array.from(shortagesByProduct, ([productId, missingQty]) => {
    const product = products.get(productId) || {};
    const item = sessionItems.get(productId) || {};
    const unitCostCents = Math.max(0, Math.round(Number(productOverlayFromPayload(product, branchId).costCents || 0)));
    return {
      productId,
      productName: String(productDisplayName(product) || item.productName || "Product"),
      sku: String(product.sku || item.sku || ""),
      missingQty,
      unitCostCents,
      amountCents: missingQty * unitCostCents,
    };
  }).filter((item) => item.amountCents > 0);
  const totalCents = items.reduce((sum, item) => sum + item.amountCents, 0);
  if (!items.length || totalCents <= 0) return null;

  const cashierResult = await client.query(
    "SELECT id, name, kind, rights FROM credentials WHERE branch_id = $1 AND status = 'active'",
    [branchId]
  );
  const cashiers = cashierResult.rows
    .filter((row) => syncRole({ kind: row.kind, rights: recordPayload(row.rights) }) === "cashier")
    .map((row) => ({ id: String(row.id), name: String(row.name || "Cashier") }))
    .sort((left, right) => left.id.localeCompare(right.id));
  if (!cashiers.length) return null;

  const baseShare = Math.floor(totalCents / cashiers.length);
  const remainder = totalCents % cashiers.length;
  const debtId = `cjd-${sessionId}`;
  const now = Date.now();
  const debtEvent = {
    id: debtId,
    type: "cashierJointDebt",
    branchId,
    clientTs: now,
    payload: {
      id: debtId,
      branchId,
      stockCountSessionId: sessionId,
      stockCountCode: String(session.code || sessionId),
      source: String(session.kind || "").toLowerCase() === "quick" ? "quick_inventory" : "stock_count",
      // A stock-count shortage is never an immediate staff charge. It first
      // enters the manager review queue; only an explicit approval makes it
      // chargeable to the listed cashier accounts.
      status: "pending_review",
      autoReversible: true,
      shortageUnits: items.reduce((sum, item) => sum + item.missingQty, 0),
      totalCents,
      cashierCount: cashiers.length,
      items,
      shares: cashiers.map((cashier, index) => ({
        cashierId: cashier.id,
        cashierName: cashier.name,
        amountCents: baseShare + (index < remainder ? 1 : 0),
        paidCents: 0,
      })),
      createdBy: req.account?.name || req.account?.email || "Supervisor",
      createdAt: now,
      ts: now,
    },
  };
  const serverTs = await insertAppendOnlyEvent(client, debtEvent, "cashierJointDebt", deviceId, ts);
  return { id: debtId, serverTs };
}

async function processStockCountCorrection(client, ev, req, deviceId, ts) {
  if (!req.account || !MANAGEMENT_SYNC_ROLES.has(syncRole(req.account))) throw syncEventError("supervisor_authorization_required");
  const duplicate = await existingEvent(client, ev.id);
  if (duplicate) return { id: duplicate.id, ts: duplicate.server_ts };
  const sessionId = String(ev.payload?.stockCountSessionId || "").trim();
  const reason = String(ev.payload?.reason || "").trim();
  if (!sessionId || !reason) throw syncEventError("stock_count_correction_details_required");
  const sessionResult = await client.query("SELECT id, branch_id, payload FROM records WHERE type = 'stockCountSession' AND id = $1 AND deleted = false LIMIT 1", [sessionId]);
  const session = sessionResult.rows[0];
  const sessionPayload = recordPayload(session?.payload);
  const branchId = String(session?.branch_id || sessionPayload.branchId || "").trim();
  if (!session || !branchId) throw syncEventError("stock_count_session_not_found");
  if (eventBranchId(ev) && String(eventBranchId(ev)) !== branchId) throw syncEventError("stock_count_correction_branch_mismatch");
  if (String(sessionPayload.status || "").toLowerCase() !== "committed") throw syncEventError("stock_count_not_correctable");

  return withInventoryWriteLock(client, `stock-count-correction:${branchId}:${sessionId}`, async () => {
    const previousCorrections = await client.query("SELECT id, payload FROM events WHERE type = 'stockCountCorrection'");
    if (previousCorrections.rows.some((row) => String(row.payload?.stockCountSessionId || "") === sessionId)) throw syncEventError("stock_count_already_corrected");

    const movementResult = await client.query("SELECT id, payload FROM events WHERE type = 'stockMovement'");
    const movements = movementResult.rows.filter((row) => String(row.payload?.stockCountSessionId || "") === sessionId && String(row.payload?.mode || "").toLowerCase() === "count");
    const debtResult = await client.query("SELECT id, branch_id, payload FROM events WHERE type = 'cashierJointDebt'");
    const debts = debtResult.rows.filter((row) => String(row.payload?.stockCountSessionId || "") === sessionId);
    const paymentResult = await client.query("SELECT payload FROM events WHERE type = 'cashierJointDebtPayment'");
    const debtIds = new Set(debts.map((debt) => String(debt.id)));
    if (paymentResult.rows.some((row) => debtIds.has(String(row.payload?.debtId || "")) && String(row.payload?.status || "captured").toLowerCase() === "captured" && Number(row.payload?.amountCents || 0) > 0)) {
      throw syncEventError("stock_count_debt_has_payment");
    }

    const correctionEvent = {
      ...ev,
      branchId,
      payload: { ...(ev.payload || {}), stockCountSessionId: sessionId, branchId, reason, correctedBy: req.account.name || req.account.email || "Supervisor", correctedAt: Date.now() },
    };
    const acceptedTs = await insertAppendOnlyEvent(client, correctionEvent, "stockCountCorrection", deviceId, ts);
    for (const movement of movements) {
      const original = recordPayload(movement.payload);
      const delta = stockMovementQuantity({ payload: original });
      if (!delta) continue;
      await insertAppendOnlyEvent(client, {
        id: `stock-count-reversal:${ev.id}:${movement.id}`,
        type: "stockMovement",
        branchId,
        clientTs: Date.now(),
        payload: {
          productId: stockMovementProductId({ payload: original }), branchId, qty: -delta,
          mode: "count_reversal", reason: `Stock count correction ${sessionPayload.code || sessionId}`,
          stockCountSessionId: sessionId, correctionId: ev.id, reversalOf: movement.id,
          source: "stock_count_correction", ts: Date.now(),
        },
      }, "stockMovement", deviceId, ts + 1);
    }
    for (const debt of debts) {
      await insertAppendOnlyEvent(client, {
        id: `stock-count-debt-reversal:${ev.id}:${debt.id}`,
        type: "cashierJointDebtReview",
        branchId,
        clientTs: Date.now(),
        payload: { debtId: debt.id, branchId, decision: "reversed", reviewedBy: req.account.name || req.account.email || "Supervisor", reviewedAt: Date.now(), correctionId: ev.id },
      }, "cashierJointDebtReview", deviceId, ts + 2);
    }
    await upsertMutableRecord(client, {
      id: session.id,
      type: "stockCountSession",
      branchId,
      updatedAt: Date.now(),
      payload: { ...sessionPayload, status: "corrected", correctedBy: req.account.name || req.account.email || "Supervisor", correctedAt: Date.now(), correctionId: ev.id, correctionReason: reason },
    }, "stockCountSession", deviceId, ts + 3);
    return { id: correctionEvent.id, ts: acceptedTs };
  });
}

function syncEventError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function stockMovementBranchId(event = {}) {
  const payload = event.payload || {};
  return String(event.branchId || payload.branchId || payload.branch_id || "").trim();
}

function stockMovementProductId(event = {}) {
  const payload = event.payload || {};
  return String(payload.productId || payload.product_id || "").trim();
}

function stockMovementQuantity(event = {}) {
  const quantity = Number(event.payload?.qty ?? event.payload?.quantity);
  return Number.isFinite(quantity) ? quantity : 0;
}

function isStockAdjustment(event = {}) {
  const mode = String(event.payload?.mode || "").trim().toLowerCase();
  return mode === "correction" || mode === "count";
}

async function withInventoryWriteLock(client, key, operation) {
  // A PostgreSQL advisory transaction lock serializes a receipt, correction,
  // or count for the same business object across every browser and terminal.
  // The in-memory test database does not implement advisory locks.
  if (isPgMem) return operation();
  if (isMySql) {
    const result = await client.query("SELECT GET_LOCK($1, 5) AS acquired", [key]);
    if (Number(result.rows[0]?.acquired || 0) !== 1) throw syncEventError("inventory_write_busy_retry");
    try {
      return await operation();
    } finally {
      await client.query("SELECT RELEASE_LOCK($1)", [key]).catch(() => {});
    }
  }
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [key]);
  return operation();
}

async function legacyStockQuantity(client, branchId, productId) {
  const productResult = await client.query(
    "SELECT payload FROM records WHERE type = 'product' AND id = $1 AND deleted = false LIMIT 1",
    [productId]
  );
  const productPayload = recordPayload(productResult.rows[0]?.payload);
  let stockQty = productOverlayFromPayload(productPayload, branchId).stockQty
    ?? numberFromPayload(productPayload, PRODUCT_STOCK_FIELDS, 0);

  const overlayResult = await client.query(
    isMySql
      ? `SELECT branch_id AS branchId, payload FROM records
           WHERE type IN ('branchProduct', 'branchProducts', 'branch_product', 'branch_products',
                          'branchInventory', 'branchInventories', 'branch_inventory', 'branch_inventories')
             AND deleted = false
             AND (branch_id = $1 OR JSON_UNQUOTE(JSON_EXTRACT(payload, '$.branchId')) = $1 OR JSON_UNQUOTE(JSON_EXTRACT(payload, '$.branch_id')) = $1)`
      : `SELECT branch_id AS "branchId", payload FROM records
           WHERE type IN ('branchProduct', 'branchProducts', 'branch_product', 'branch_products',
                          'branchInventory', 'branchInventories', 'branch_inventory', 'branch_inventories')
             AND deleted = false
             AND (branch_id = $1 OR payload->>'branchId' = $1 OR payload->>'branch_id' = $1)`,
    [branchId]
  );
  for (const row of overlayResult.rows || []) {
    const payload = recordPayload(row.payload);
    const overlayProductId = String(payload.productId || payload.product_id || payload.catalogProductId || "").trim();
    if (overlayProductId !== productId) continue;
    const overlayQty = productOverlayFromPayload(payload, branchId).stockQty;
    if (Number.isFinite(Number(overlayQty))) stockQty = Number(overlayQty);
  }
  return Math.max(0, Number(stockQty) || 0);
}

async function currentStockSnapshot(client, branchId, productId) {
  const result = await client.query(
    isMySql
      ? `SELECT payload FROM events
           WHERE type = 'stockMovement'
             AND (branch_id = $1 OR JSON_UNQUOTE(JSON_EXTRACT(payload, '$.branchId')) = $1 OR JSON_UNQUOTE(JSON_EXTRACT(payload, '$.branch_id')) = $1)
             AND (JSON_UNQUOTE(JSON_EXTRACT(payload, '$.productId')) = $2 OR JSON_UNQUOTE(JSON_EXTRACT(payload, '$.product_id')) = $2)`
      : `SELECT payload FROM events
           WHERE type = 'stockMovement'
             AND (branch_id = $1 OR payload->>'branchId' = $1 OR payload->>'branch_id' = $1)
             AND (payload->>'productId' = $2 OR payload->>'product_id' = $2)`,
    [branchId, productId]
  );
  const rows = result.rows || [];
  if (!rows.length) {
    return { quantity: await legacyStockQuantity(client, branchId, productId), hasMovements: false };
  }
  let stockBaseQty = null;
  const movementQty = rows.reduce((sum, row) => {
    const payload = recordPayload(row.payload);
    const candidateBase = Number(payload.stockBaseQty);
    if (stockBaseQty === null && Number.isFinite(candidateBase) && candidateBase >= 0) stockBaseQty = candidateBase;
    return sum + stockMovementQuantity({ payload });
  }, 0);
  return { quantity: movementQty + (stockBaseQty ?? 0), hasMovements: true };
}

async function hasPurchaseReceiptMovement(client, purchaseId) {
  const result = await client.query(
    isMySql
      ? "SELECT id FROM events WHERE type = 'stockMovement' AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.purchaseId')) = $1 LIMIT 1"
      : "SELECT id FROM events WHERE type = 'stockMovement' AND payload->>'purchaseId' = $1 LIMIT 1",
    [purchaseId]
  );
  return result.rows[0]?.id || null;
}

async function insertGuardedStockMovement(client, event, type, deviceId, ts) {
  const payload = event.payload || {};
  const purchaseId = String(payload.purchaseId || "").trim();
  const branchId = stockMovementBranchId(event);
  const productId = stockMovementProductId(event);
  const needsSnapshotGuard = isStockAdjustment(event);
  if (!purchaseId && !needsSnapshotGuard) return insertAppendOnlyEvent(client, event, type, deviceId, ts);

  const lockKey = purchaseId
    ? `purchase-receipt:${purchaseId}`
    : `stock-adjustment:${branchId}:${productId}`;
  return withInventoryWriteLock(client, lockKey, async () => {
    // Idempotent retries always keep their original accepted movement.
    if (await existingEvent(client, event.id)) return insertAppendOnlyEvent(client, event, type, deviceId, ts);

    if (purchaseId) {
      const existingReceiptId = await hasPurchaseReceiptMovement(client, purchaseId);
      if (existingReceiptId) throw syncEventError("purchase_already_received");
    }

    if (needsSnapshotGuard) {
      const previousQty = Number(payload.previousQty);
      const correctedQty = Number(payload.correctedQty);
      const quantity = stockMovementQuantity(event);
      if (!branchId || !productId || !Number.isInteger(previousQty) || previousQty < 0) {
        throw syncEventError("stock_adjustment_snapshot_required");
      }
      if (Number.isFinite(correctedQty) && correctedQty !== previousQty + quantity) {
        throw syncEventError("stock_adjustment_inconsistent");
      }
      const snapshot = await currentStockSnapshot(client, branchId, productId);
      if (snapshot.quantity !== previousQty) throw syncEventError("stock_quantity_changed_refresh_and_retry");
      if (!snapshot.hasMovements) {
        event = {
          ...event,
          payload: {
            ...payload,
            // Preserve the pre-ledger baseline for this first adjustment.
            // Later catalogue and report reads use this with the movement
            // delta, keeping every device on the same on-hand quantity.
            stockBaseQty: previousQty,
          },
        };
      }
    }

    return insertAppendOnlyEvent(client, event, type, deviceId, ts);
  });
}

async function existingEvent(client, id) {
  const result = await client.query("SELECT id, server_ts, type, branch_id, payload FROM events WHERE id = $1 LIMIT 1", [id]);
  return result.rows[0] || null;
}

async function invoiceVoidState(client, invoiceId, rows) {
  rows ??= (await client.query(
    `SELECT id, type, branch_id, server_ts, payload
       FROM events
      WHERE type IN ('invoiceVoidRequest', 'invoiceVoidDecision')
      ORDER BY server_ts ASC, id ASC`
  )).rows;
  const requests = rows.filter((row) => row.type === "invoiceVoidRequest" && row.payload?.invoiceId === invoiceId);
  const decisions = rows.filter((row) => row.type === "invoiceVoidDecision" && row.payload?.invoiceId === invoiceId);
  const decidedRequestIds = new Set(decisions.map((row) => row.payload?.requestId).filter(Boolean));
  return {
    requests,
    decisions,
    pending: requests.find((row) => !decidedRequestIds.has(row.id)) || null,
    approved: decisions.find((row) => String(row.payload?.decision || "").toLowerCase() === "approved") || null,
  };
}

async function invoiceWriteOffEligible(client, invoice, branchId, referenceTs) {
  const payload = recordPayload(invoice.payload);
  const value = payload.ts ?? payload.issuedAt ?? payload.createdAt ?? payload.date;
  const numeric = Number(value);
  const issuedAt = numeric > 0 && Number.isFinite(numeric) ? numeric : Date.parse(value);
  const carriedOver = payload.carriedOver === true || Number(payload.carriedOverAt) > 0
    || Boolean(payload.closedDayId) || String(payload.status || "").toLowerCase() === "debt";
  if (!carriedOver) {
    if (!Number.isFinite(issuedAt)) return false;
    const closes = await client.query(
      `SELECT payload, client_ts, server_ts FROM events
        WHERE type IN ('endOfDay', 'day_closed', 'end_of_day', 'endofday') AND branch_id = $1`,
      [branchId]
    );
    const wasClosed = closes.rows.some((row) => {
      const close = recordPayload(row.payload);
      return Number(close.periodEndedAt || close.closedAt || close.ts || row.client_ts || row.server_ts) >= issuedAt;
    });
    if (!wasClosed) {
      const settings = await client.query("SELECT payload FROM records WHERE type IN ('setting', 'settings') AND deleted = false");
      if (!settings.rows.some((row) => Number(recordPayload(row.payload).lastEndDayByBranch?.[branchId]) >= issuedAt)) return false;
    }
  }
  if (issuedAt > 0 && referenceTs - issuedAt > 90 * 864e5) return true;
  const cashierId = String(payload.cashierId || "").trim();
  const cashierName = String(payload.cashier || payload.cashierName || payload.soldBy || "").trim().toLowerCase();
  if (!cashierId && !cashierName) return false;
  const { rows } = cashierId
    ? await client.query("SELECT status FROM credentials WHERE kind = 'cashier' AND branch_id = $1 AND id = $2", [branchId, cashierId])
    : await client.query("SELECT status FROM credentials WHERE kind = 'cashier' AND branch_id = $1 AND LOWER(TRIM(name)) = $2", [branchId, cashierName]);
  return rows.length === 1 && ["inactive", "disabled"].includes(rows[0].status);
}

async function processInvoiceWriteOff(client, event, req, deviceId, ts, batchLedger) {
  if (!req.account || !["owner", "admin"].includes(syncRole(req.account))) {
    throw syncEventError("admin_authorization_required");
  }
  const { invoiceId, amountCents, reason } = event.payload || {};
  if (typeof invoiceId !== "string" || event.id !== `invoiceWriteOff:${encodeURIComponent(invoiceId)}`
      || !Number.isSafeInteger(amountCents) || amountCents <= 0
      || typeof reason !== "string" || !reason.trim() || reason.trim().length > 500) {
    throw syncEventError("invoice_write_off_invalid");
  }
  const writeOff = async () => {
    const invoice = await existingEvent(client, invoiceId);
    const branchId = invoice?.branch_id || invoice?.branchId;
    if (invoice?.type !== "invoice" || !branchId || branchId !== eventBranchId(event)) {
      throw syncEventError("invoice_not_found");
    }
    const existing = await existingEvent(client, event.id);
    if (existing) {
      if (existing.payload?.amountCents !== amountCents || existing.payload?.reason !== reason.trim()) {
        throw syncEventError("invoice_already_written_off");
      }
      return { id: event.id, branchId, ts: existing.server_ts };
    }
    const voidState = await invoiceVoidState(client, invoiceId, batchLedger?.byInvoice.get(invoiceId) ?? (batchLedger ? [] : undefined));
    if (voidState.approved || voidState.pending || invoice.payload?.archived === true) {
      throw syncEventError("invoice_write_off_unavailable");
    }
    if (!await invoiceWriteOffEligible(client, invoice, branchId, ts)) {
      throw syncEventError("invoice_write_off_ineligible");
    }
    const settlements = batchLedger ? (batchLedger.byInvoice.get(invoiceId) || [])
      .filter(({ type }) => type === "invoiceSettlement")
      : (await client.query("SELECT payload FROM events WHERE type = 'invoiceSettlement'")).rows;
    const paymentTotal = await invoicePaymentTotal(client, invoiceId, batchLedger);
    const paid = settlements.reduce((current, { payload }) => payload?.invoiceId === invoiceId
      ? Math.max(current, Number(payload.paidCents) || 0) : current, Math.max(
      centsFromPayload(invoice.payload, ["paidCents"], ["paid"], 0), paymentTotal));
    const lineVoidRows = batchLedger ? batchLedger.byInvoice.get(invoiceId) || []
      : (await client.query("SELECT id, type, payload FROM events WHERE type IN ('invoiceLineVoidRequest', 'invoiceLineVoidDecision')")).rows;
    const originalInvoice = { ...invoice.payload, id: invoiceId,
      totalCents: centsFromPayload(invoice.payload, ["totalCents"], ["total"], 0) };
    const lineVoidHistory = {
      invoiceLineVoidRequests: lineVoidRows.filter(({ type }) => type === "invoiceLineVoidRequest")
        .map(({ id, payload }) => ({ ...payload, id })),
      invoiceLineVoidDecisions: lineVoidRows.filter(({ type }) => type === "invoiceLineVoidDecision")
        .map(({ payload }) => payload),
    };
    const [adjustedInvoice] = applyApprovedInvoiceLineVoids(lineVoidHistory, [originalInvoice]);
    if (adjustedInvoice.totalCents - paid !== amountCents) throw syncEventError("invoice_write_off_balance_changed");
    const savedTs = await insertAppendOnlyEvent(client, {
      ...event, branchId,
      payload: { invoiceId, amountCents, branchId, reason: reason.trim(), ts,
        recordedBy: req.account.name || req.account.email || "Admin" },
    }, "invoiceWriteOff", deviceId, ts);
    return { id: event.id, branchId, ts: savedTs };
  };
  return batchLedger ? writeOff() : withInventoryWriteLock(client, `invoice:${invoiceId}`, writeOff);
}

function releasedInvoicePaymentIds(rows) {
  return new Set(rows.filter(({ type }) => type === "paymentRelease")
    .map(({ payload }) => String(payload?.paymentId || "").trim()).filter(Boolean));
}

async function loadInvoiceWriteOffLedger(client, events) {
  const invoiceIds = new Set(events.map((event) => event.payload?.invoiceId).filter((id) => typeof id === "string" && id));
  for (const id of [...invoiceIds].sort()) {
    if (!isPgMem) await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`invoice:${id}`]);
  }
  const { rows } = await client.query(`
    SELECT id, type, payload FROM events
    WHERE type IN ('payment', 'paymentRelease', 'invoiceSettlement', 'invoiceVoidRequest', 'invoiceVoidDecision',
      'invoiceLineVoidRequest', 'invoiceLineVoidDecision')
    ORDER BY server_ts ASC, id ASC
  `);
  const byInvoice = new Map();
  for (const row of rows) {
    const ids = new Set([row.payload?.invoiceId, row.type === "payment" ? row.payload?.orderId : null]);
    for (const id of ids) {
      if (!invoiceIds.has(id)) continue;
      if (!byInvoice.has(id)) byInvoice.set(id, []);
      byInvoice.get(id).push(row);
    }
  }
  return { byInvoice, releasedPaymentIds: releasedInvoicePaymentIds(rows) };
}

async function invoicePaymentTotal(client, invoiceId, batchLedger) {
  const rows = batchLedger ? batchLedger.byInvoice.get(invoiceId) || []
    : (await client.query("SELECT id, type, payload FROM events WHERE type IN ('payment', 'paymentRelease')")).rows;
  const releasedPaymentIds = batchLedger?.releasedPaymentIds || releasedInvoicePaymentIds(rows);
  return rows.reduce((total, row) => {
    if (row.type !== "payment") return total;
    if (row.payload?.invoiceId !== invoiceId && row.payload?.orderId !== invoiceId) return total;
    const paymentId = String(row.payload?.id || row.id || "").trim();
    if (paymentId && releasedPaymentIds.has(paymentId)) return total;
    if (String(row.payload?.status || "captured").toLowerCase() !== "captured") return total;
    return total + centsFromPayload(row.payload, ["amountCents", "paidCents"], ["amount", "paid"], 0);
  }, 0);
}

function isProviderMpesaPayment(payload = {}) {
  const method = String(payload.method || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  return method === "mpesa" && Boolean(payload.providerVerified || payload.kopokopoTransactionId || payload.kopokopoAllocationId);
}

async function releasableKopokopoInvoicePayments(client, invoiceId, { lock = false } = {}) {
  const paymentRows = await client.query("SELECT id, payload FROM events WHERE type = 'payment'");
  const releaseRows = await client.query("SELECT payload FROM events WHERE type = 'paymentRelease'");
  const releasedPaymentIds = new Set(releaseRows.rows
    .map((row) => String(row.payload?.paymentId || "").trim())
    .filter(Boolean));
  const payments = paymentRows.rows
    .map((row) => ({ id: String(row.payload?.id || row.id || "").trim(), payload: row.payload || {} }))
    .filter((payment) => (payment.payload.invoiceId === invoiceId || payment.payload.orderId === invoiceId)
      && String(payment.payload.status || "captured").toLowerCase() === "captured"
      && !releasedPaymentIds.has(payment.id));
  if (!payments.length || payments.some((payment) => !isProviderMpesaPayment(payment.payload))) {
    return { releasable: false, payments: [], allocations: [] };
  }

  const allocationsResult = await client.query(
    `SELECT id, transaction_id, invoice_id, branch_id, amount_cents, local_payment_id
       FROM kopokopo_allocations
      WHERE invoice_id = $1 AND lower(status) = 'active'${lock ? " FOR UPDATE" : ""}`,
    [invoiceId]
  );
  const allocations = allocationsResult.rows;
  const allocationsByPaymentId = new Map();
  for (const allocation of allocations) {
    const paymentId = String(allocation.local_payment_id || "").trim();
    const list = allocationsByPaymentId.get(paymentId) || [];
    list.push(allocation);
    allocationsByPaymentId.set(paymentId, list);
  }
  const valid = payments.every((payment) => {
    const linked = allocationsByPaymentId.get(payment.id) || [];
    const allocated = linked.reduce((total, allocation) => total + Number(allocation.amount_cents || 0), 0);
    return linked.length > 0 && allocated === centsFromPayload(payment.payload, ["amountCents"], ["amount"], 0);
  });
  return valid ? { releasable: true, payments, allocations } : { releasable: false, payments, allocations };
}

async function releaseKopokopoInvoicePayments(client, { invoiceId, branchId, account, deviceId, ts, reason }) {
  const release = await releasableKopokopoInvoicePayments(client, invoiceId, { lock: true });
  if (!release.releasable) throw syncEventError("paid_invoice_requires_refund");
  const paymentById = new Map(release.payments.map((payment) => [payment.id, payment]));
  const allocationsByTransactionId = new Map();
  for (const allocation of release.allocations) {
    const list = allocationsByTransactionId.get(allocation.transaction_id) || [];
    list.push(allocation);
    allocationsByTransactionId.set(allocation.transaction_id, list);
  }
  let releaseTs = Math.max(Date.now(), Number(ts || 0));
  for (const allocations of allocationsByTransactionId.values()) {
    const transactionId = allocations[0].transaction_id;
    const amountCents = allocations.reduce((total, allocation) => total + Number(allocation.amount_cents || 0), 0);
    await client.query("SELECT id FROM kopokopo_transactions WHERE id = $1 FOR UPDATE", [transactionId]);
    await client.query(
      `UPDATE kopokopo_transactions
          SET allocated_cents = GREATEST(0, allocated_cents - $2), updated_at = ${isMySql ? "NOW()" : "now()"}
        WHERE id = $1`,
      [transactionId, amountCents]
    );
  }
  for (const allocation of release.allocations) {
    releaseTs += 1;
    await client.query(
      "UPDATE kopokopo_allocations SET status = 'released' WHERE id = $1 AND lower(status) = 'active'",
      [allocation.id]
    );
    const payment = paymentById.get(String(allocation.local_payment_id || ""));
    await insertAppendOnlyEvent(client, {
      id: `payment-release:${allocation.id}`,
      branchId,
      clientTs: releaseTs,
      payload: {
        paymentId: payment?.id || String(allocation.local_payment_id || ""),
        invoiceId,
        branchId,
        transactionId: allocation.transaction_id,
        allocationId: allocation.id,
        amountCents: Number(allocation.amount_cents || 0),
        reason,
        releasedBy: account?.id || "system",
        releasedByName: account?.name || account?.email || "Supervisor",
        releasedAt: releaseTs,
      },
    }, "paymentRelease", deviceId, releaseTs);
  }
  return release;
}

async function processInvoiceVoidEvent(client, ev, type, req, deviceId, ts) {
  const duplicate = await existingEvent(client, ev.id);
  if (duplicate) {
    if (duplicate.type !== type) throw syncEventError("event_id_conflict");
    return { id: duplicate.id, ts: duplicate.server_ts };
  }

  const payload = { ...(ev.payload || {}) };
  const invoiceId = String(payload.invoiceId || "").trim();
  if (!invoiceId) throw syncEventError("invoice_id_required");
  const invoiceResult = await client.query(
    "SELECT id, branch_id, payload FROM events WHERE id = $1 AND type = 'invoice' LIMIT 1",
    [invoiceId]
  );
  const invoice = invoiceResult.rows[0];
  if (!invoice) throw syncEventError("invoice_not_found");
  const invoiceBranchId = invoice.branch_id || invoice.payload?.branchId || null;
  const submittedBranchId = ev.branchId || payload.branchId || null;
  if (submittedBranchId && invoiceBranchId && submittedBranchId !== invoiceBranchId) {
    throw syncEventError("invoice_branch_mismatch");
  }

  const state = await invoiceVoidState(client, invoiceId);
  if (state.approved) throw syncEventError("invoice_already_voided");

  if (type === "invoiceVoidRequest") {
    const reason = String(payload.reason || "").trim();
    if (reason.length < 3) throw syncEventError("void_reason_required");
    if (state.pending) throw syncEventError("void_request_already_pending");
    const paidCents = Math.max(
      centsFromPayload(invoice.payload, ["paidCents"], ["paid"], 0),
      await invoicePaymentTotal(client, invoiceId)
    );
    // A verified M-Pesa receipt on a wrongly entered invoice can be released
    // only when every captured payment has a matching active provider
    // allocation. Cash, payroll and manual payments still require a refund.
    const paymentRelease = paidCents > 0
      ? await releasableKopokopoInvoicePayments(client, invoiceId)
      : { releasable: false };
    if (paidCents > 0 && !paymentRelease.releasable) throw syncEventError("paid_invoice_requires_refund");
    const requestEvent = {
      ...ev,
      branchId: invoiceBranchId,
      payload: {
        ...payload,
        invoiceId,
        branchId: invoiceBranchId,
        reason,
        status: "pending",
        requestedBy: req.account?.id || req.deviceId || "unknown",
        requestedByName: req.account?.name || payload.requestedByName || payload.cashierName || "Cashier",
        requestedByRole: syncRole(req.account) || (req.terminalUuid ? "cashier" : "unknown"),
        requestedAt: Date.now(),
        requiresMpesaPaymentRelease: Boolean(paymentRelease.releasable),
      },
    };
    const acceptedTs = await insertAppendOnlyEvent(client, requestEvent, type, deviceId, ts);
    return { id: requestEvent.id, ts: acceptedTs };
  }

  const requestId = String(payload.requestId || "").trim();
  const decision = String(payload.decision || "").trim().toLowerCase();
  if (!requestId) throw syncEventError("void_request_id_required");
  requireVoidDecisionAccess(req.account || {}, invoiceBranchId);
  if (!["approved", "rejected"].includes(decision)) throw syncEventError("void_decision_invalid");
  const request = state.requests.find((row) => row.id === requestId);
  if (!request) throw syncEventError("void_request_not_found");
  if (!state.pending || state.pending.id !== requestId) throw syncEventError("void_request_already_decided");

  const decisionEvent = {
    ...ev,
    branchId: invoiceBranchId,
    payload: {
      ...payload,
      invoiceId,
      requestId,
      branchId: invoiceBranchId,
      decision,
      decidedBy: req.account.id,
      decidedByName: req.account.name || req.account.email || "Supervisor",
      decidedByRole: syncRole(req.account),
      decidedAt: Date.now(),
    },
  };
  const acceptedTs = await insertAppendOnlyEvent(client, decisionEvent, type, deviceId, ts);

  if (decision === "approved") {
    const paidCents = Math.max(
      centsFromPayload(invoice.payload, ["paidCents"], ["paid"], 0),
      await invoicePaymentTotal(client, invoiceId)
    );
    if (request.payload?.requiresMpesaPaymentRelease || paidCents > 0) {
      await releaseKopokopoInvoicePayments(client, {
        invoiceId,
        branchId: invoiceBranchId,
        account: req.account,
        deviceId,
        ts: acceptedTs,
        reason: `Wrong invoice entry; void approved for ${invoice.payload?.number || invoiceId}`,
      });
    }
    const items = Array.isArray(invoice.payload?.items) ? invoice.payload.items : [];
    for (const [index, item] of items.entries()) {
      const productId = String(item?.productId || "").trim();
      const qty = Number(item?.qty || 0);
      if (!productId || !Number.isFinite(qty) || qty <= 0) continue;
      await insertAppendOnlyEvent(
        client,
        {
          id: `void-stock:${invoiceId}:${index}`,
          branchId: invoiceBranchId,
          clientTs: Date.now(),
          payload: {
            productId,
            branchId: invoiceBranchId,
            qty,
            reason: `Void ${invoice.payload?.number || invoiceId}`,
            invoiceId,
            voidRequestId: requestId,
            source: "invoice_void",
            ts: Date.now(),
          },
        },
        "stockMovement",
        deviceId,
        ts + index + 1
      );
    }
  }
  return { id: decisionEvent.id, ts: acceptedTs };
}

async function processStockTransferApprovalEvent(client, ev, type, req, deviceId, ts) {
  const duplicate = await existingEvent(client, ev.id);
  if (duplicate) {
    if (duplicate.type !== type) throw syncEventError("event_id_conflict");
    return { id: duplicate.id, ts: duplicate.server_ts };
  }

  const payload = { ...(ev.payload || {}) };
  if (type === "stockTransferRequest") {
    const fromBranchId = String(ev.branchId || payload.fromBranchId || payload.branchId || "").trim();
    const toBranchId = String(payload.toBranchId || "").trim();
    const items = (Array.isArray(payload.items) ? payload.items : []).map((item) => ({
      productId: String(item?.productId || "").trim(),
      productName: String(item?.productName || item?.name || "Product").trim() || "Product",
      sku: String(item?.sku || "").trim(),
      qty: Math.floor(Number(item?.qty || 0)),
    })).filter((item) => item.productId && item.qty > 0);
    if (!fromBranchId) throw syncEventError("transfer_source_branch_required");
    if (!toBranchId) throw syncEventError("transfer_destination_branch_required");
    if (fromBranchId === toBranchId) throw syncEventError("transfer_branches_must_differ");
    if (!items.length) throw syncEventError("transfer_items_required");
    const requestEvent = {
      ...ev,
      branchId: fromBranchId,
      payload: {
        ...payload,
        fromBranchId,
        branchId: fromBranchId,
        toBranchId,
        items,
        status: "pending",
        cashierId: String(payload.cashierId || req.account?.id || "").trim(),
        cashierName: String(payload.cashierName || req.account?.name || "Cashier").trim() || "Cashier",
        requestedBy: req.account?.id || payload.cashierId || req.deviceId || "unknown",
        requestedByRole: syncRole(req.account) || (req.terminalUuid ? "cashier" : "unknown"),
        requestedAt: Date.now(),
      },
    };
    const acceptedTs = await insertAppendOnlyEvent(client, requestEvent, type, deviceId, ts);
    return { id: requestEvent.id, ts: acceptedTs, branchId: fromBranchId };
  }

  if (!req.account || !MANAGEMENT_SYNC_ROLES.has(syncRole(req.account))) {
    throw syncEventError("supervisor_authorization_required");
  }
  const requestId = String(payload.requestId || "").trim();
  const decision = String(payload.decision || "").trim().toLowerCase();
  if (!requestId) throw syncEventError("transfer_request_id_required");
  if (!["approved", "rejected"].includes(decision)) throw syncEventError("transfer_decision_invalid");
  const requestResult = await client.query(
    `SELECT id, branch_id, payload
       FROM events
      WHERE id = $1
        AND type = 'stockTransferRequest'
      LIMIT 1${isPgMem ? "" : " FOR UPDATE"}`,
    [requestId]
  );
  const request = requestResult.rows[0];
  if (!request) throw syncEventError("transfer_request_not_found");
  const decisionsResult = await client.query("SELECT id, payload FROM events WHERE type = 'stockTransferDecision'");
  if (decisionsResult.rows.some((row) => row.payload?.requestId === requestId)) {
    throw syncEventError("transfer_request_already_decided");
  }
  const fromBranchId = String(request.branch_id || request.payload?.fromBranchId || request.payload?.branchId || "").trim();
  const decisionEvent = {
    ...ev,
    branchId: fromBranchId,
    payload: {
      ...payload,
      requestId,
      fromBranchId,
      branchId: fromBranchId,
      toBranchId: request.payload?.toBranchId,
      decision,
      decidedBy: req.account.id,
      decidedByName: req.account.name || req.account.email || "Supervisor",
      decidedByRole: syncRole(req.account),
      decidedAt: Date.now(),
    },
  };
  const acceptedTs = await insertAppendOnlyEvent(client, decisionEvent, type, deviceId, ts);
  return { id: decisionEvent.id, ts: acceptedTs, branchId: fromBranchId };
}

function withBranchProductCostPayload(payload = {}, branchId, costCents) {
  const branchCosts = payload.branchCosts && typeof payload.branchCosts === "object" && !Array.isArray(payload.branchCosts)
    ? payload.branchCosts
    : {};
  const existingBranchCost = branchCosts[branchId] && typeof branchCosts[branchId] === "object" && !Array.isArray(branchCosts[branchId])
    ? branchCosts[branchId]
    : {};
  return {
    ...payload,
    branchCosts: {
      ...branchCosts,
      [branchId]: { ...existingBranchCost, costCents: preciseCentValue(costCents) },
    },
  };
}

async function purchaseReversalRows(client, purchaseIds = []) {
  const ids = new Set(purchaseIds.map((id) => String(id || "").trim()).filter(Boolean));
  if (!ids.size) return [];
  const result = await client.query("SELECT id, branch_id, payload, server_ts FROM records WHERE type = 'purchase' AND deleted = false");
  return (result.rows || []).filter((row) => ids.has(String(row.id)));
}

async function processPurchaseReversalEvent(client, event, req, deviceId, ts) {
  const role = syncRole(req.account);
  if (!req.account || !["owner", "admin"].includes(role)) throw syncEventError("owner_or_admin_authorization_required");

  const payload = event.payload || {};
  const reason = String(payload.reason || "").trim();
  const purchaseIds = [...new Set((Array.isArray(payload.purchaseIds) ? payload.purchaseIds : []).map((id) => String(id || "").trim()).filter(Boolean))];
  const requestedBatchId = String(payload.purchaseBatchId || "").trim();
  const manualPreviousCosts = payload.manualPreviousCosts && typeof payload.manualPreviousCosts === "object" && !Array.isArray(payload.manualPreviousCosts)
    ? payload.manualPreviousCosts
    : {};
  if (reason.length < 5) throw syncEventError("purchase_reversal_reason_required");
  if (!purchaseIds.length || !requestedBatchId) throw syncEventError("purchase_reversal_purchase_required");

  const existing = await existingEvent(client, event.id);
  if (existing) return { id: existing.id, ts: existing.server_ts };

  return withInventoryWriteLock(client, `purchase-reversal:${requestedBatchId}`, async () => {
    const rows = await purchaseReversalRows(client, purchaseIds);
    if (rows.length !== purchaseIds.length) throw syncEventError("purchase_reversal_purchase_not_found");
    const purchases = rows.map((row) => ({ ...row, payload: recordPayload(row.payload) }));
    const branchIds = new Set(purchases.map((row) => String(row.branch_id || row.payload.branchId || "").trim()));
    if (branchIds.size !== 1 || !branchIds.has(String(event.branchId || payload.branchId || "").trim())) {
      throw syncEventError("purchase_reversal_branch_mismatch");
    }
    const branchId = [...branchIds][0];
    if (purchases.some((row) => String(row.payload.batchId || row.id) !== requestedBatchId)) {
      throw syncEventError("purchase_reversal_batch_mismatch");
    }
    if (purchases.some((row) => String(row.payload.status || "").toLowerCase() !== "received")) {
      throw syncEventError("purchase_reversal_requires_received_purchase");
    }

    const priorReversals = await client.query("SELECT id, payload FROM events WHERE type = 'purchaseReversal'");
    if ((priorReversals.rows || []).some((row) => String(recordPayload(row.payload).purchaseBatchId || "") === requestedBatchId)) {
      throw syncEventError("purchase_already_reversed");
    }

    const purchaseIdSet = new Set(purchases.map((row) => String(row.id)));
    const movementsResult = await client.query("SELECT id, branch_id, server_ts, payload FROM events WHERE type = 'stockMovement' ORDER BY server_ts ASC, id ASC");
    const allMovements = (movementsResult.rows || []).map((row) => ({ ...row, payload: recordPayload(row.payload) }));
    const receipts = allMovements.filter((row) => purchaseIdSet.has(String(row.payload.purchaseId || "")) && stockMovementQuantity({ payload: row.payload }) > 0);
    if (receipts.length !== purchases.length) throw syncEventError("purchase_reversal_receipt_missing");
    const receiptIds = new Set(receipts.map((row) => row.id));

    // Reversal is deliberately strict: it is safe only while the received
    // stock has not been sold, transferred, counted or otherwise touched.
    // This prevents a negative ledger correction from hiding a real sale.
    for (const receipt of receipts) {
      const receiptBranchId = String(receipt.branch_id || receipt.payload.branchId || "").trim();
      const productId = String(receipt.payload.productId || "").trim();
      const laterMovement = allMovements.find((candidate) => {
        if (receiptIds.has(candidate.id)) return false;
        if (Number(candidate.server_ts || 0) <= Number(receipt.server_ts || 0)) return false;
        return String(candidate.branch_id || candidate.payload.branchId || "").trim() === receiptBranchId
          && String(candidate.payload.productId || "").trim() === productId
          && stockMovementQuantity({ payload: candidate.payload }) !== 0;
      });
      if (laterMovement) throw syncEventError("purchase_stock_already_used_create_stock_correction");
    }

    const receiptsByProduct = new Map();
    for (const receipt of receipts) {
      const productId = String(receipt.payload.productId || "").trim();
      if (!productId) throw syncEventError("purchase_reversal_product_missing");
      const list = receiptsByProduct.get(productId) || [];
      list.push(receipt);
      receiptsByProduct.set(productId, list);
    }

    const restoredCosts = new Map();
    for (const [productId, productReceipts] of receiptsByProduct) {
      const totalReceived = productReceipts.reduce((sum, receipt) => sum + stockMovementQuantity({ payload: receipt.payload }), 0);
      const snapshot = await currentStockSnapshot(client, branchId, productId);
      if (snapshot.quantity < totalReceived) throw syncEventError("purchase_stock_insufficient_for_reversal");
      const productResult = await client.query("SELECT id, payload FROM records WHERE type = 'product' AND id = $1 AND deleted = false LIMIT 1", [productId]);
      const productRow = productResult.rows[0];
      if (!productRow) throw syncEventError("purchase_reversal_product_not_found");
      const productPayload = recordPayload(productRow.payload);
      const earliestReceipt = [...productReceipts].sort((a, b) => Number(a.server_ts || 0) - Number(b.server_ts || 0))[0];
      let restoredCost = Number(earliestReceipt.payload.previousCostCents);
      if (!Number.isFinite(restoredCost) || restoredCost < 0) {
        // Legacy receipts did not store a pre-receipt cost. We can recover it
        // only for one untouched receipt using the WAC equation; otherwise we
        // stop rather than guessing a cost price.
        const manualPreviousCost = Number(manualPreviousCosts[productId]);
        if (Number.isFinite(manualPreviousCost) && manualPreviousCost >= 0) {
          restoredCost = preciseCentValue(manualPreviousCost);
        } else {
          if (productReceipts.length !== 1) throw syncEventError("purchase_reversal_cost_baseline_missing");
          const oldQty = Number(snapshot.quantity) - totalReceived;
          const currentCost = Number(productOverlayFromPayload(productPayload, branchId).costCents || 0);
          const incomingCost = Number(earliestReceipt.payload.costCents || 0);
          if (!(oldQty > 0) || !Number.isFinite(currentCost) || !Number.isFinite(incomingCost)) {
            throw syncEventError("purchase_reversal_cost_baseline_missing");
          }
          restoredCost = preciseCentValue(((Number(snapshot.quantity) * currentCost) - (totalReceived * incomingCost)) / oldQty);
          if (!Number.isFinite(restoredCost) || restoredCost < 0) throw syncEventError("purchase_reversal_cost_baseline_missing");
        }
      }
      restoredCosts.set(productId, preciseCentValue(restoredCost));
    }

    const reversalEvent = {
      ...event,
      branchId,
      payload: {
        ...payload,
        purchaseIds,
        purchaseBatchId: requestedBatchId,
        branchId,
        reason,
        reversedBy: req.account.name || req.account.email || "Administrator",
        reversedAt: ts,
        restoredCosts: Object.fromEntries(restoredCosts),
        manualPreviousCosts: Object.keys(manualPreviousCosts).length
          ? Object.fromEntries(Object.entries(manualPreviousCosts).map(([productId, cost]) => [productId, preciseCentValue(Number(cost))]))
          : undefined,
      },
    };
    const reversalTs = await insertAppendOnlyEvent(client, reversalEvent, "purchaseReversal", deviceId, ts);

    for (const receipt of receipts) {
      const receiptPayload = receipt.payload;
      const quantity = stockMovementQuantity({ payload: receiptPayload });
      const reverseMovement = {
        id: `purchase-reversal-stock:${event.id}:${receipt.id}`,
        type: "stockMovement",
        branchId,
        clientTs: ts,
        payload: {
          productId: receiptPayload.productId,
          branchId,
          qty: -quantity,
          costCents: receiptPayload.costCents,
          valueCents: -Math.abs(Number(receiptPayload.valueCents || quantity * Number(receiptPayload.costCents || 0))),
          mode: "purchase_reversal",
          source: "purchase_reversal",
          reason: `Purchase reversal ${payload.purchaseBatchNo || requestedBatchId}: ${reason}`,
          purchaseId: receiptPayload.purchaseId,
          purchaseBatchId: requestedBatchId,
          purchaseBatchNo: payload.purchaseBatchNo || receiptPayload.purchaseBatchNo || "",
          purchaseReversalId: event.id,
          reversalOfMovementId: receipt.id,
          ts,
        },
      };
      await insertAppendOnlyEvent(client, reverseMovement, "stockMovement", deviceId, ts);
    }

    for (const purchase of purchases) {
      await upsertMutableRecord(client, {
        id: purchase.id,
        branchId,
        updatedAt: ts,
        payload: {
          ...purchase.payload,
          status: "reversed",
          purchaseReversalId: event.id,
          reversalReason: reason,
          reversedAt: ts,
          reversedBy: req.account.name || req.account.email || "Administrator",
        },
      }, "purchase", deviceId, ts);
    }

    for (const [productId, restoredCost] of restoredCosts) {
      const productResult = await client.query("SELECT payload, updated_at AS \"updatedAt\", server_ts AS \"serverTs\" FROM records WHERE type = 'product' AND id = $1 AND deleted = false LIMIT 1", [productId]);
      const currentProduct = productResult.rows[0];
      const currentPayload = recordPayload(currentProduct?.payload);
      // A receipt reversal is an authoritative, locked inventory operation.
      // It must not lose its branch cost restoration to an old device whose
      // clock wrote a product record with a later client timestamp.
      const productUpdatedAt = Math.max(Number(ts), Number(currentProduct?.updatedAt || 0) + 1);
      await upsertMutableRecord(client, {
        id: productId,
        branchId: null,
        updatedAt: productUpdatedAt,
        baseServerTs: Number(currentProduct?.serverTs || 0),
        payload: withBranchProductCostPayload(currentPayload, branchId, restoredCost),
      }, "product", deviceId, ts);
    }
    return { id: reversalEvent.id, ts: reversalTs };
  });
}

async function processInvoiceLineVoidEvent(client, ev, type, req, deviceId, ts) {
  const duplicate = await existingEvent(client, ev.id);
  if (duplicate) {
    if (duplicate.type !== type) throw syncEventError("event_id_conflict");
    return { id: duplicate.id, ts: duplicate.server_ts };
  }
  const payload = { ...(ev.payload || {}) };
  const invoiceId = String(payload.invoiceId || "").trim();
  const lineIndex = Number(payload.lineIndex);
  const qty = Number(payload.qty);
  if (!invoiceId || !Number.isInteger(lineIndex) || lineIndex < 0 || !Number.isFinite(qty) || qty <= 0) {
    throw syncEventError("invalid_invoice_line_void");
  }
  const invoiceResult = await client.query("SELECT id, branch_id, payload FROM events WHERE id = $1 AND type = 'invoice' LIMIT 1", [invoiceId]);
  const invoice = invoiceResult.rows[0];
  if (!invoice) throw syncEventError("invoice_not_found");
  const invoiceBranchId = invoice.branch_id || invoice.payload?.branchId || null;
  const line = Array.isArray(invoice.payload?.items) ? invoice.payload.items[lineIndex] : null;
  const lineQty = Number(line?.qty ?? line?.quantity ?? 0);
  const productId = String(line?.productId || "").trim();
  if (!line || !productId || !Number.isFinite(lineQty) || lineQty <= 0 || qty > lineQty) throw syncEventError("invalid_invoice_line_void");
  const existing = await client.query(
    `SELECT id, type, payload FROM events
      WHERE type IN ('invoiceLineVoidRequest', 'invoiceLineVoidDecision')
      ORDER BY server_ts, id`
  );
  const requests = existing.rows.filter((row) => row.type === "invoiceLineVoidRequest" && row.payload?.invoiceId === invoiceId && Number(row.payload?.lineIndex) === lineIndex);
  const decisions = existing.rows.filter((row) => row.type === "invoiceLineVoidDecision" && row.payload?.invoiceId === invoiceId && Number(row.payload?.lineIndex) === lineIndex);
  const decidedRequestIds = new Set(decisions.map((row) => row.payload?.requestId).filter(Boolean));
  const alreadyVoided = decisions
    .filter((row) => String(row.payload?.decision || "").toLowerCase() === "approved")
    .reduce((sum, row) => sum + Number(row.payload?.qty || 0), 0);
  if (alreadyVoided + qty > lineQty) throw syncEventError("invoice_line_already_voided");
  if (type === "invoiceLineVoidRequest") {
    const reason = String(payload.reason || "").trim();
    if (reason.length < 3) throw syncEventError("void_reason_required");
    if (requests.some((row) => !decidedRequestIds.has(row.id))) throw syncEventError("invoice_line_void_already_pending");
    const unitPrice = Number(line?.priceCents ?? line?.unitPriceCents ?? 0);
    const lineValue = Math.max(0, Math.round(unitPrice * qty));
    const totalCents = centsFromPayload(invoice.payload, ["totalCents"], ["total"], 0);
    const paidCents = Math.max(centsFromPayload(invoice.payload, ["paidCents"], ["paid"], 0), await invoicePaymentTotal(client, invoiceId));
    if (paidCents > Math.max(0, totalCents - lineValue)) throw syncEventError("invoice_line_void_requires_refund");
    const requestEvent = {
      ...ev,
      branchId: invoiceBranchId,
      payload: {
        ...payload, invoiceId, lineIndex, qty, branchId: invoiceBranchId, reason, status: "pending",
        requestedBy: req.account?.id || req.deviceId || "unknown",
        requestedByName: req.account?.name || payload.requestedByName || "Cashier",
        requestedByRole: syncRole(req.account) || (req.terminalUuid ? "cashier" : "unknown"),
        requestedAt: Date.now(),
      },
    };
    const acceptedTs = await insertAppendOnlyEvent(client, requestEvent, type, deviceId, ts);
    return { id: requestEvent.id, ts: acceptedTs, branchId: invoiceBranchId };
  }
  const requestId = String(payload.requestId || "").trim();
  const decision = String(payload.decision || "").trim().toLowerCase();
  if (!requestId || !["approved", "rejected"].includes(decision)) throw syncEventError("void_decision_invalid");
  requireVoidDecisionAccess(req.account || {}, invoiceBranchId);
  const request = requests.find((row) => row.id === requestId);
  if (!request || decidedRequestIds.has(requestId)) throw syncEventError("invoice_line_void_already_decided");
  const requestQty = Number(request.payload?.qty || 0);
  const decisionEvent = {
    ...ev,
    branchId: invoiceBranchId,
    payload: {
      ...payload, invoiceId, requestId, lineIndex, qty: requestQty, branchId: invoiceBranchId, decision,
      decidedBy: req.account.id, decidedByName: req.account.name || req.account.email || "Supervisor",
      decidedByRole: syncRole(req.account), decidedAt: Date.now(),
    },
  };
  const acceptedTs = await insertAppendOnlyEvent(client, decisionEvent, type, deviceId, ts);
  if (decision === "approved") {
    const unitCostCents = Math.max(0, Number(line?.unitCostCents ?? line?.costCents ?? 0) || 0);
    await insertAppendOnlyEvent(client, {
      id: `void-line-stock:${invoiceId}:${lineIndex}:${requestId}`,
      branchId: invoiceBranchId,
      clientTs: Date.now(),
      payload: { productId, branchId: invoiceBranchId, qty: requestQty, unitCostCents, reason: `Line void ${invoice.payload?.number || invoiceId}`,
        invoiceId, voidRequestId: requestId, source: "invoice_line_void", ts: Date.now() },
    }, "stockMovement", deviceId, ts + 1);
  }
  return { id: decisionEvent.id, ts: acceptedTs, branchId: invoiceBranchId };
}

async function validateApprovedStockTransferEvent(client, ev, type) {
  const payload = ev.payload || {};
  const requestId = String(payload.cashierRequestId || payload.transferRequestId || "").trim();
  if (!requestId) return;

  const decisionsResult = await client.query(
    "SELECT id, payload FROM events WHERE type = 'stockTransferDecision' ORDER BY server_ts, id"
  );
  const decision = decisionsResult.rows.find((row) => row.payload?.requestId === requestId);
  if (!decision || String(decision.payload?.decision || "").toLowerCase() !== "approved") {
    throw syncEventError("transfer_request_not_approved");
  }

  const approvedTransferId = String(decision.payload?.transferId || "").trim();
  const eventTransferId = String(type === "borrowing" ? ev.id : payload.transferId || "").trim();
  if (!approvedTransferId || !eventTransferId || approvedTransferId !== eventTransferId) {
    throw syncEventError("transfer_request_transfer_conflict");
  }
}

function normalizedExternalLoanLines(payload = {}) {
  const byProduct = new Map();
  for (const line of Array.isArray(payload.items) ? payload.items : []) {
    const productId = String(line?.productId || "").trim();
    const qty = Number(line?.qty);
    if (!productId || !Number.isInteger(qty) || qty <= 0) continue;
    byProduct.set(productId, (byProduct.get(productId) || 0) + qty);
  }
  return [...byProduct.entries()].map(([productId, qty]) => ({ productId, qty }));
}

async function processExternalStockLoanEvent(client, ev, type, req, deviceId, ts) {
  if (!req.account || !MANAGEMENT_SYNC_ROLES.has(syncRole(req.account))) {
    throw syncEventError("supervisor_authorization_required");
  }
  const duplicate = await existingEvent(client, ev.id);
  if (duplicate) return { id: duplicate.id, ts: duplicate.server_ts, branchId: duplicate.branch_id };

  const payload = ev.payload || {};
  const branchId = String(eventBranchId(ev) || "").trim();
  const actor = req.account.name || req.account.email || "Management";
  if (!branchId) throw syncEventError("external_stock_loan_branch_required");

  if (type === "externalStockLoan") {
    const borrowerName = String(payload.borrowerName || "").trim();
    const lines = normalizedExternalLoanLines(payload);
    if (!borrowerName) throw syncEventError("external_stock_loan_borrower_required");
    if (!lines.length) throw syncEventError("external_stock_loan_items_required");

    return withInventoryWriteLock(client, `external-stock-loan:${branchId}`, async () => {
      const products = new Map();
      for (const line of lines) {
        const result = await client.query("SELECT id, payload FROM records WHERE type = 'product' AND id = $1 AND deleted = false LIMIT 1", [line.productId]);
        const product = result.rows[0] ? recordPayload(result.rows[0].payload) : null;
        if (!product) throw syncEventError("external_stock_loan_product_not_found");
        const snapshot = await currentStockSnapshot(client, branchId, line.productId);
        if (snapshot.quantity < line.qty) throw syncEventError("external_stock_loan_insufficient_stock");
        products.set(line.productId, { product, snapshot });
      }

      const issuedAt = Date.now();
      const loanEvent = {
        ...ev,
        branchId,
        payload: {
          ...payload,
          branchId,
          borrowerName,
          borrowerPhone: String(payload.borrowerPhone || "").trim(),
          dueAt: Number(payload.dueAt || 0) || null,
          notes: String(payload.notes || "").trim(),
          issuedBy: actor,
          issuedAt,
          ts: Number(payload.ts || issuedAt),
          items: lines.map((line) => {
            const { product } = products.get(line.productId);
            const costCents = Math.max(0, Math.round(Number(productOverlayFromPayload(product, branchId).costCents || 0)));
            return { productId: line.productId, productName: productDisplayName(product), sku: String(product.sku || ""), qty: line.qty, unitCostCents: costCents };
          }),
        },
      };
      const acceptedTs = await insertAppendOnlyEvent(client, loanEvent, type, deviceId, ts);
      for (const line of loanEvent.payload.items) {
        const snapshot = products.get(line.productId)?.snapshot;
        await insertAppendOnlyEvent(client, {
          id: `external-loan-issue:${loanEvent.id}:${line.productId}`,
          type: "stockMovement",
          branchId,
          clientTs: issuedAt,
          payload: {
            productId: line.productId,
            branchId,
            qty: -line.qty,
            unitCostCents: line.unitCostCents,
            externalStockLoanId: loanEvent.id,
            borrowerName,
            mode: "external_loan_issue",
            reason: `External loan to ${borrowerName}`,
            // Older branches can have a catalogue/branch-product quantity but
            // no historical movement rows. Preserve that opening quantity on
            // the first ledger movement so an issue of 3 from 10 becomes 7,
            // not -3, in the authoritative stock calculation.
            ...(!snapshot?.hasMovements ? { stockBaseQty: Math.max(0, Number(snapshot?.quantity) || 0) } : {}),
            ts: issuedAt,
          },
        }, "stockMovement", deviceId, ts + 1);
      }
      return { id: loanEvent.id, ts: acceptedTs, branchId };
    });
  }

  const loanId = String(payload.externalStockLoanId || payload.loanId || "").trim();
  const returnLines = normalizedExternalLoanLines(payload);
  if (!loanId || !returnLines.length) throw syncEventError("external_stock_loan_return_details_required");
  const loanResult = await client.query("SELECT id, branch_id, payload FROM events WHERE id = $1 AND type = 'externalStockLoan' LIMIT 1", [loanId]);
  const loan = loanResult.rows[0];
  if (!loan || String(loan.branch_id || "") !== branchId) throw syncEventError("external_stock_loan_not_found");
  const loanPayload = recordPayload(loan.payload);
  const originalLines = new Map(normalizedExternalLoanLines(loanPayload).map((line) => [line.productId, line.qty]));
  return withInventoryWriteLock(client, `external-stock-loan:${branchId}`, async () => {
    const returnsResult = await client.query("SELECT payload FROM events WHERE type = 'externalStockLoanReturn'");
    const returnedByProduct = new Map();
    for (const row of returnsResult.rows) {
      const prior = recordPayload(row.payload);
      if (String(prior.externalStockLoanId || prior.loanId || "") !== loanId) continue;
      for (const line of normalizedExternalLoanLines(prior)) returnedByProduct.set(line.productId, (returnedByProduct.get(line.productId) || 0) + line.qty);
    }
    for (const line of returnLines) {
      const lent = originalLines.get(line.productId) || 0;
      const alreadyReturned = returnedByProduct.get(line.productId) || 0;
      if (!lent || alreadyReturned + line.qty > lent) throw syncEventError("external_stock_loan_return_exceeds_open_quantity");
    }
    const returnedAt = Date.now();
    const returnEvent = {
      ...ev,
      branchId,
      payload: {
        ...payload,
        branchId,
        externalStockLoanId: loanId,
        returnedBy: actor,
        returnedAt,
        notes: String(payload.notes || "").trim(),
        ts: Number(payload.ts || returnedAt),
        items: returnLines.map((line) => {
          const source = (Array.isArray(loanPayload.items) ? loanPayload.items : []).find((item) => String(item?.productId || "") === line.productId) || {};
          return { productId: line.productId, productName: String(source.productName || "Product"), sku: String(source.sku || ""), qty: line.qty, unitCostCents: Math.max(0, Number(source.unitCostCents || 0)) };
        }),
      },
    };
    const acceptedTs = await insertAppendOnlyEvent(client, returnEvent, type, deviceId, ts);
    for (const line of returnEvent.payload.items) {
      await insertAppendOnlyEvent(client, {
        id: `external-loan-return:${returnEvent.id}:${line.productId}`,
        type: "stockMovement",
        branchId,
        clientTs: returnedAt,
        payload: {
          productId: line.productId,
          branchId,
          qty: line.qty,
          unitCostCents: line.unitCostCents,
          externalStockLoanId: loanId,
          externalStockLoanReturnId: returnEvent.id,
          borrowerName: String(loanPayload.borrowerName || "External shop"),
          mode: "external_loan_return",
          reason: `External loan return from ${loanPayload.borrowerName || "shop"}`,
          ts: returnedAt,
        },
      }, "stockMovement", deviceId, ts + 1);
    }
    return { id: returnEvent.id, ts: acceptedTs, branchId };
  });
}

router.post("/push", requireSyncWrite, async (req, res) => {
  let events = Array.isArray(req.body?.events) ? req.body.events : null;
  if (!events) return res.status(400).json({ error: "events_array_required" });
  const atomicWriteOff = req.body?.atomicWriteOff === true;
  const atomicCheckout = req.body?.atomicCheckout === true;
  if (atomicCheckout) {
    const [invoice, ...movements] = events;
    if (!req.deviceId || atomicWriteOff || invoice?.type !== "invoice" || !invoice.id || !movements.length
      || eventBranchId(invoice) !== req.deviceBranchId
      || !movements.every((event) => event?.type === "stockMovement" && event.id
        && event.payload?.invoiceId === invoice.id && eventBranchId(event) === req.deviceBranchId)
      || new Set(events.map(({ id }) => id)).size !== events.length) {
      return res.status(400).json({ error: "checkout_batch_invalid" });
    }
  }
  if (atomicWriteOff) {
    const branchId = eventBranchId(events[0]);
    if (!branchId || !events.every((event) => event?.type === "invoiceWriteOff"
      && typeof event.id === "string" && eventBranchId(event) === branchId)
      || new Set(events.map(({ id }) => id)).size !== events.length) {
      return res.status(400).json({ error: "invoice_write_off_batch_invalid" });
    }
    events = [...events].sort((a, b) => a.id.localeCompare(b.id));
  }

  const resetEpoch = await operationalResetEpoch();
  if (resetEpoch && String(req.body?.resetEpoch || "") !== resetEpoch) {
    return res.status(409).json({ error: "operational_reset_required", resetEpoch });
  }

  const accepted = [];
  const serverTs = {};
  const rejected = [];
  const acceptedBranchIds = new Set();
  const automaticCashierDebtIds = [];
  const invoiceNumbers = {};
  const transferNumbers = {};
  const client = await pool.connect();
  let lastIssuedTs = serverNow();
  const actorId = syncActorId(req);
  const recordDeviceId = syncRecordDeviceId(req);
  let productAliases = null;
  let checkoutLock = "";

  async function getProductAliases() {
    if (productAliases) return productAliases;
    const records = await client.query(
      isMySql
        ? `SELECT id, branch_id AS branchId, updated_at AS updatedAt, server_ts AS serverTs, deleted, payload
             FROM records
            WHERE type = 'product'`
        : `SELECT id, branch_id AS "branchId", updated_at AS "updatedAt", server_ts AS "serverTs", deleted, payload
             FROM records
            WHERE type = 'product'`
    );
    productAliases = buildProductAliasMap(records.rows);
    return productAliases;
  }

  try {
    if (atomicCheckout && isMySql && req.deviceBranchId === "b_cpt") {
      const key = "checkout:b_cpt";
      const result = await client.query("SELECT GET_LOCK($1, 5) AS acquired", [key]);
      if (Number(result.rows[0]?.acquired) !== 1) return res.status(409).json({ error: "inventory_write_busy_retry" });
      checkoutLock = key;
    }
    await client.query("BEGIN");
    if (atomicCheckout && !isMySql && !isPgMem && req.deviceBranchId === "b_cpt") {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["checkout:b_cpt"]);
    }
    if (atomicCheckout && req.deviceBranchId === "b_cpt" && !await existingEvent(client, events[0].id)) {
      const query = client.query.bind(client);
      const branch = await emergencyBranch(query);
      if (Number(branch?.emergencyCashierUntil) > Date.now()) {
        const products = await saleCatalogProducts("b_cpt", null, query);
        const stock = new Map(products.map((product) => [product.id, product.stockQty]));
        const aliases = await getProductAliases();
        for (const movement of events.slice(1)) {
          const productId = canonicalProductId(stockMovementProductId(movement), aliases);
          const remaining = (stock.get(productId) || 0) + stockMovementQuantity(movement);
          if (remaining < 0) {
            await client.query("ROLLBACK");
            return res.status(409).json({ error: "checkout_batch_rejected", rejected: [{
              id: movement.id, type: "stockMovement", reason: "emergency_stock_changed",
            }] });
          }
          stock.set(productId, remaining);
        }
      }
    }
    const writeOffLedger = atomicWriteOff && !isMySql
      && ["owner", "admin"].includes(syncRole(req.account || {}))
      ? await loadInvoiceWriteOffLedger(client, events) : undefined;
    for (const [eventIndex, ev] of events.entries()) {
      if (!ev || !ev.id || !ev.type) {
        rejected.push({ id: ev?.id, reason: "missing_id_or_type" });
        continue;
      }

      const type = normalizeType(ev.type);
      const writePolicy = enforceTerminalWritePolicy(req, type);
      if (!writePolicy.ok) {
        rejected.push({ id: ev.id, type, reason: writePolicy.reason });
        continue;
      }
      const branchGuard = enforceTerminalBranch(req, ev, type);
      if (!branchGuard.ok) {
        rejected.push({ id: ev.id, type, reason: branchGuard.reason });
        continue;
      }
      const guardedEvent = branchGuard.event;
      if (isAuthSyncRecordType(ev.type) || isAuthSyncRecordType(type)) {
        rejected.push({ id: ev.id, type: ev.type, reason: "auth_records_do_not_sync" });
        continue;
      }
      if (hasPlainCredential(ev)) {
        rejected.push({ id: ev.id, type, reason: "plain_password_or_pin_not_allowed" });
        continue;
      }

      const isAppendOnlyEvent = EVENT_TYPES.has(type);
      const isMutableRecord = RECORD_TYPE_ALIASES.has(ev.type);
      if (!isAppendOnlyEvent && !isMutableRecord) {
        rejected.push({ id: ev.id, type: ev.type, reason: "unknown_type" });
        continue;
      }

      const savepoint = `sync_event_${eventIndex}`;
      if (!isPgMem) await client.query(`SAVEPOINT ${savepoint}`);
      try {
        await enforceBranchOperations(client, guardedEvent, type, req);
        if (type === "invoice" && guardedEvent.payload?.serviceType === "takeaway"
            && !(await existingEvent(client, guardedEvent.id))) {
          const cashierId = String(guardedEvent.payload.cashierId || "");
          const { rows: [cashier] } = await client.query(
            "SELECT kind, branch_id, rights, status FROM credentials WHERE id = $1", [cashierId]);
          const cashierRights = recordPayload(cashier?.rights).rights;
          if (eventBranchId(guardedEvent) !== "b_cpt" || cashier?.kind !== "cashier"
              || cashier.branch_id !== "b_cpt" || cashier.status !== "active"
              || !Array.isArray(cashierRights) || !cashierRights.includes("cape_town_takeaway")
              || (req.account && req.account.id !== cashierId)) {
            throw syncEventError("takeaway_cashier_not_enabled");
          }
        }
        if (type === "stockMovement" && guardedEvent.payload?.invoiceId
            && rejected.some((entry) => entry.id === guardedEvent.payload.invoiceId && entry.type === "invoice")) {
          throw syncEventError("sale_invoice_rejected");
        }
        let acceptedId = null;
        let acceptedTs = null;
        let acceptedBranchId = eventBranchId(guardedEvent);

        if (type === "invoiceVoidRequest" || type === "invoiceVoidDecision") {
          const result = await processInvoiceVoidEvent(
            client,
            guardedEvent,
            type,
            req,
            recordDeviceId,
            nextServerTs()
          );
          acceptedTs = result.ts;
          acceptedId = result.id;
          acceptedBranchId = result.branchId || acceptedBranchId;
        } else if (type === "invoiceWriteOff") {
          const result = await processInvoiceWriteOff(client, guardedEvent, req, recordDeviceId, nextServerTs(), writeOffLedger);
          acceptedTs = result.ts;
          acceptedId = result.id;
          acceptedBranchId = result.branchId;
        } else if (type === "invoiceLineVoidRequest" || type === "invoiceLineVoidDecision") {
          const result = await processInvoiceLineVoidEvent(client, guardedEvent, type, req, recordDeviceId, nextServerTs());
          acceptedTs = result.ts;
          acceptedId = result.id;
          acceptedBranchId = result.branchId || acceptedBranchId;
        } else if (type === "stockTransferRequest" || type === "stockTransferDecision") {
          const transferApprovalEvent = type === "stockTransferRequest"
            ? remapEventProductReferences(guardedEvent, await getProductAliases())
            : guardedEvent;
          const result = await processStockTransferApprovalEvent(
            client,
            transferApprovalEvent,
            type,
            req,
            recordDeviceId,
            nextServerTs()
          );
          acceptedTs = result.ts;
          acceptedId = result.id;
          acceptedBranchId = result.branchId || acceptedBranchId;
        } else if (type === "externalStockLoan" || type === "externalStockLoanReturn") {
          const loanEvent = remapEventProductReferences(guardedEvent, await getProductAliases());
          const result = await processExternalStockLoanEvent(client, loanEvent, type, req, recordDeviceId, nextServerTs());
          acceptedTs = result.ts;
          acceptedId = result.id;
          acceptedBranchId = result.branchId || acceptedBranchId;
        } else if (type === "stockCountCorrection") {
          const result = await processStockCountCorrection(client, guardedEvent, req, recordDeviceId, nextServerTs());
          acceptedTs = result.ts;
          acceptedId = result.id;
        } else if (type === "purchaseReversal") {
          const result = await processPurchaseReversalEvent(client, guardedEvent, req, recordDeviceId, nextServerTs());
          acceptedTs = result.ts;
          acceptedId = result.id;
        } else if (type === "cashierJointDebtReview") {
          if (!req.account || !MANAGEMENT_SYNC_ROLES.has(syncRole(req.account))) {
            throw syncEventError("supervisor_authorization_required");
          }
          const debtId = String(guardedEvent.payload?.debtId || "").trim();
          const decision = String(guardedEvent.payload?.decision || "").trim().toLowerCase();
          if (!debtId || !["approved", "written_off", "reversed"].includes(decision)) {
            throw syncEventError("cashier_debt_review_invalid");
          }
          const debtResult = await client.query(
            "SELECT branch_id, payload FROM events WHERE id = $1 AND type = 'cashierJointDebt' LIMIT 1",
            [debtId]
          );
          const debtBranchId = String(debtResult.rows[0]?.branch_id || "").trim();
          if (!debtBranchId) throw syncEventError("cashier_debt_not_found");
          const debtPayload = recordPayload(debtResult.rows[0]?.payload);
          if (!["stock_count", "quick_inventory"].includes(String(debtPayload.source || "").trim().toLowerCase())) {
            throw syncEventError("cashier_debt_review_not_supported");
          }
          const existingReview = await client.query(
            "SELECT id FROM events WHERE type = 'cashierJointDebtReview' AND payload->>'debtId' = $1 LIMIT 1",
            [debtId]
          );
          if (existingReview.rows.length) throw syncEventError("cashier_debt_already_reviewed");
          if (eventBranchId(guardedEvent) && String(eventBranchId(guardedEvent)) !== debtBranchId) {
            throw syncEventError("cashier_debt_branch_mismatch");
          }
          const reviewEvent = {
            ...guardedEvent,
            branchId: debtBranchId,
            payload: {
              ...(guardedEvent.payload || {}),
              debtId,
              decision,
              branchId: debtBranchId,
              reviewedBy: guardedEvent.payload?.reviewedBy || req.account.name || req.account.email || "Supervisor",
            },
          };
          acceptedTs = await insertAppendOnlyEvent(client, reviewEvent, type, recordDeviceId, nextServerTs());
          acceptedId = reviewEvent.id;
          acceptedBranchId = debtBranchId;
        } else if (isAppendOnlyEvent) {
          let eventToStore = ["stockMovement", "invoice", "purchase", "borrowing", "countLog"].includes(type)
            ? remapEventProductReferences(guardedEvent, await getProductAliases())
            : guardedEvent;
          if (type === "cashierJointDebt") {
            if (!req.account || !MANAGEMENT_SYNC_ROLES.has(syncRole(req.account))) {
              throw syncEventError("supervisor_authorization_required");
            }
            const source = String(eventToStore.payload?.source || "").trim().toLowerCase();
            const status = String(eventToStore.payload?.status || "").trim().toLowerCase();
            if (["stock_count", "quick_inventory"].includes(source)) {
              const sessionId = String(eventToStore.payload?.stockCountSessionId || "").trim();
              if (!sessionId || !["open", "pending_review"].includes(status)) {
                throw syncEventError("cashier_debt_requires_reversible_stock_count");
              }
              if (status === "open" && eventToStore.payload?.autoReversible !== true) {
                throw syncEventError("cashier_debt_requires_reversible_stock_count");
              }
              const countSession = await client.query(
                "SELECT branch_id, payload FROM records WHERE type = 'stockCountSession' AND id = $1 AND deleted = false LIMIT 1",
                [sessionId]
              );
              const countBranchId = String(countSession.rows[0]?.branch_id || countSession.rows[0]?.payload?.branchId || "").trim();
              if (!countBranchId || countBranchId !== String(eventToStore.branchId || eventToStore.payload?.branchId || "")) {
                throw syncEventError("cashier_debt_stock_count_mismatch");
              }
              const existingCountDebt = await client.query("SELECT id, payload FROM events WHERE type = 'cashierJointDebt'");
              if (existingCountDebt.rows.some((row) => row.id !== eventToStore.id && String(row.payload?.stockCountSessionId || "") === sessionId)) {
                throw syncEventError("cashier_debt_stock_count_exists");
              }
            }
          }
          if (type === "cashierJointDebtPayment") {
            await validatePayrollCashierDebtSettlement(client, eventToStore, req);
          }
          if (type === "payment") {
            await validatePayrollInvoiceSettlement(client, eventToStore, req);
          }
          if (type === "borrowing" || type === "stockMovement") {
            await validateApprovedStockTransferEvent(client, eventToStore, type);
          }
          if (type === "stockMovement") {
            await validateStockCountMovement(client, eventToStore);
          }
          if (type === "invoice") {
            const numberedInvoice = await assignInvoiceNumber(client, eventToStore);
            eventToStore = numberedInvoice.event;
            invoiceNumbers[eventToStore.id] = numberedInvoice.number;
          } else if (type === "invoiceSettlement") {
            if (!req.account || !MANAGEMENT_SYNC_ROLES.has(syncRole(req.account))) {
              throw syncEventError("supervisor_authorization_required");
            }
            const invoiceId = String(eventToStore.payload?.invoiceId || "").trim();
            const invoice = invoiceId
              ? await client.query("SELECT branch_id, payload FROM events WHERE id = $1 AND type = 'invoice' LIMIT 1", [invoiceId])
              : { rows: [] };
            const storedInvoice = invoice.rows[0];
            if (!storedInvoice) throw syncEventError("invoice_not_found");
            const invoiceBranchId = storedInvoice.branch_id || storedInvoice.branchId || "";
            const paidCents = Math.max(0, Number(eventToStore.payload?.paidCents || 0));
            const totalCents = Math.max(0, Number(storedInvoice.payload?.totalCents || 0));
            if (!Number.isFinite(paidCents) || paidCents > totalCents) throw syncEventError("invoice_settlement_amount_invalid");
            eventToStore = {
              ...eventToStore,
              branchId: invoiceBranchId,
              payload: {
                ...(eventToStore.payload || {}),
                invoiceId,
                branchId: invoiceBranchId,
                paidCents,
                recordedBy: req.account.name || req.account.email || "Supervisor",
              },
            };
          } else if (type === "borrowing") {
            const numberedTransfer = await assignTransferNumber(client, eventToStore);
            eventToStore = numberedTransfer.event;
            transferNumbers[eventToStore.id] = numberedTransfer.number;
          } else if (type === "stockMovement") {
            eventToStore = attachCanonicalInvoiceNumber(eventToStore, invoiceNumbers);
            eventToStore = attachCanonicalTransferNumber(eventToStore, transferNumbers);
          }
          const paymentInvoiceId = type === "payment" || type === "invoiceSettlement"
            ? String(eventToStore.payload?.invoiceId || eventToStore.payload?.orderId || "").trim()
            : "";
          const ts = nextServerTs();
          if (paymentInvoiceId) {
            acceptedTs = await withInventoryWriteLock(client, `invoice:${paymentInvoiceId}`, async () => {
              const writeOff = await existingEvent(client, `invoiceWriteOff:${encodeURIComponent(paymentInvoiceId)}`);
              if (writeOff && !await existingEvent(client, eventToStore.id)) {
                throw syncEventError("invoice_already_written_off");
              }
              return insertAppendOnlyEvent(client, eventToStore, type, recordDeviceId, ts);
            });
          } else {
            acceptedTs = type === "stockMovement"
              ? await insertGuardedStockMovement(client, eventToStore, type, recordDeviceId, ts)
              : await insertAppendOnlyEvent(client, eventToStore, type, recordDeviceId, ts);
          }
          acceptedId = eventToStore.id;
          acceptedBranchId = eventBranchId(eventToStore) || acceptedBranchId;
        } else {
          if (type === "stockCountSession") {
            const stockCountValidation = await validateStockCountSessionWrite(client, guardedEvent);
            if (!stockCountValidation.ok) {
            if (!isPgMem) await client.query(`RELEASE SAVEPOINT ${savepoint}`);
              rejected.push({ id: ev.id, type, reason: stockCountValidation.reason, sessionId: stockCountValidation.sessionId });
              continue;
            }
          }
          if (type === "branch" && guardedEvent.id === "b_cpt") {
            const currentBranch = await emergencyBranch(client.query.bind(client));
            const { emergencyCashierIds: _ids, emergencyCashierUntil: _until, emergencyCashierGrant: _grant, ...payload } = guardedEvent.payload || {};
            guardedEvent.payload = { ...payload, emergencyCashierIds: currentBranch?.emergencyCashierIds || [],
              emergencyCashierGrant: branchPayloadIsEnabled(payload) ? currentBranch?.emergencyCashierGrant || "" : "",
              emergencyCashierUntil: branchPayloadIsEnabled(payload) ? currentBranch?.emergencyCashierUntil || 0 : 0 };
          }
          const recordToStore = type === "expense"
            ? await canonicalizeExpenseCategory(client, guardedEvent)
            : type === "purchase"
              ? remapEventProductReferences(guardedEvent, await getProductAliases())
              : guardedEvent;
          acceptedTs = await upsertMutableRecord(client, recordToStore, type, recordDeviceId, nextServerTs());
          if (type === "stockCountSession" && String(recordToStore.payload?.status || "").toLowerCase() === "committed") {
            const automaticDebt = await createAutomaticStockCountDebt(client, recordToStore, req, recordDeviceId, nextServerTs());
            if (automaticDebt) {
              automaticCashierDebtIds.push(automaticDebt.id);
              serverTs[automaticDebt.id] = automaticDebt.serverTs;
            }
          }
          if (type === "expense" || type === "purchase") {
            // Older builds stored these status-changing records as append-only
            // events. The mutable record is now their canonical copy.
            await client.query("DELETE FROM events WHERE id = $1 AND type = $2", [guardedEvent.id, type]);
          }
          if (type === "product") {
            await propagateProductGlobalFields(client, guardedEvent, recordDeviceId, acceptedTs);
            await mirrorProductStatus(client, guardedEvent);
            productAliases = null;
          }
          acceptedId = guardedEvent.id;
          acceptedBranchId = eventBranchId(recordToStore) || acceptedBranchId;
        }

        if (!isPgMem) await client.query(`RELEASE SAVEPOINT ${savepoint}`);
        accepted.push(acceptedId);
        serverTs[acceptedId] = acceptedTs;
        if (acceptedBranchId) acceptedBranchIds.add(String(acceptedBranchId));
      } catch (eventError) {
        if (!isPgMem) {
          try {
            await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
            await client.query(`RELEASE SAVEPOINT ${savepoint}`);
          } catch (savepointError) {
            console.error("sync savepoint recovery failed:", {
              id: ev.id,
              type,
              reason: savepointError?.message || "savepoint_recovery_failed",
            });
            throw savepointError;
          }
        }
        console.error("sync event rejected:", {
          id: ev.id,
          type,
          reason: eventError?.message || "event_failed",
        });
        rejected.push({ id: ev.id, type, reason: eventError?.code || eventError?.message || "event_failed" });
      }
    }

    if ((atomicWriteOff || atomicCheckout) && rejected.length) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: atomicCheckout ? "checkout_batch_rejected" : "invoice_write_off_batch_rejected", rejected });
    }
    if (atomicCheckout) {
      const invoiceId = events[0].id;
      const stored = await client.query(
        "SELECT payload FROM events WHERE id = $1 AND type = 'invoice' AND branch_id = $2 AND device_id = $3"
          + (isMySql ? " FOR UPDATE" : ""),
        [invoiceId, req.deviceBranchId, req.deviceId]
      );
      const number = String(stored.rows[0]?.payload?.number || "");
      if (!number) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "checkout_receipt_unavailable" });
      }
      invoiceNumbers[invoiceId] = number;
    }
    if (req.deviceId) {
      await client.query(`UPDATE devices SET last_seen_at = ${isMySql ? "NOW()" : "now()"} WHERE device_id = $1`, [req.deviceId]);
    }
    await client.query("COMMIT");
    const cursor = Object.values(serverTs).reduce((max, ts) => Math.max(max, ts), Number(req.body?.cursor || 0));
    if (accepted.length) {
      const changedTypes = [...new Set([
        ...events.filter((ev) => accepted.includes(ev.id)).map((ev) => normalizeType(ev.type)),
        ...(automaticCashierDebtIds.length ? ["cashierJointDebt"] : []),
      ])];
      publishSyncChange({
        sourceDeviceId: actorId,
        branchId: acceptedBranchIds.size === 1 ? [...acceptedBranchIds][0] : null,
        branchIds: [...acceptedBranchIds],
        cursor,
        accepted: accepted.length,
        types: changedTypes,
      });
    }
    return res.json({ accepted, serverTs, rejected, cursor, resetEpoch, invoiceNumbers, transferNumbers, automaticCashierDebtIds });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("push failed:", error);
    return res.status(500).json({ error: "push_failed" });
  } finally {
    if (checkoutLock) await client.query("SELECT RELEASE_LOCK($1)", [checkoutLock]).catch(() => {});
    client.release();
  }

  function nextServerTs() {
    lastIssuedTs = Math.max(serverNow(), lastIssuedTs + 1);
    return lastIssuedTs;
  }
});

function receiptBranchCode(branchId) {
  const normalized = String(branchId || "")
    .trim()
    .replace(/^b[_-]?/i, "")
    .replace(/[^a-z0-9]/gi, "")
    .toUpperCase();
  return normalized.slice(0, 8) || "BRANCH";
}

async function nextInvoiceSequence(client, branchId) {
  if (isMySql) {
    await client.query(
      `INSERT IGNORE INTO invoice_sequences (branch_id, last_number, updated_at)
       VALUES ($1, 0, NOW())`,
      [branchId]
    );
    await client.query(
      `UPDATE invoice_sequences
          SET last_number = last_number + 1,
              updated_at = NOW()
        WHERE branch_id = $1`,
      [branchId]
    );
    const result = await client.query(
      "SELECT last_number AS lastNumber FROM invoice_sequences WHERE branch_id = $1",
      [branchId]
    );
    return Number(result.rows[0]?.lastNumber || result.rows[0]?.last_number || 0);
  }

  // The insert establishes the branch row. The update takes a row lock, making
  // concurrent tills consume distinct numbers within this transaction.
  await client.query(
    `INSERT INTO invoice_sequences (branch_id, last_number, updated_at)
     VALUES ($1, 0, now())
     ON CONFLICT (branch_id) DO NOTHING`,
    [branchId]
  );
  const result = await client.query(
    `UPDATE invoice_sequences
        SET last_number = last_number + 1,
            updated_at = now()
      WHERE branch_id = $1
      RETURNING last_number AS "lastNumber"`,
    [branchId]
  );
  return Number(result.rows[0]?.lastNumber || 0);
}

async function assignInvoiceNumber(client, event) {
  if (event.clientTs != null && !Number.isFinite(Number(event.clientTs))) {
    throw new Error("invalid_invoice_client_ts");
  }

  const existing = await client.query(
    "SELECT branch_id, payload FROM events WHERE id = $1 AND type = 'invoice' LIMIT 1",
    [event.id]
  );
  if (existing.rows[0]) {
    const payload = existing.rows[0].payload || {};
    const number = String(payload.number || event.payload?.number || event.id);
    return {
      number,
      event: {
        ...event,
        branchId: existing.rows[0].branch_id || existing.rows[0].branchId || event.branchId,
        payload: { ...payload, number },
      },
    };
  }

  const branchId = String(event.branchId || event.payload?.branchId || "").trim();
  if (!branchId) throw new Error("invoice_branch_required");
  const sequence = await nextInvoiceSequence(client, branchId);
  if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error("invoice_sequence_failed");
  const number = `RCP-${receiptBranchCode(branchId)}-${String(sequence).padStart(6, "0")}`;
  const clientNumber = String(event.payload?.number || "").trim();
  return {
    number,
    event: {
      ...event,
      branchId,
      payload: {
        ...(event.payload || {}),
        ...(clientNumber && clientNumber !== number ? { clientNumber } : {}),
        number,
        invoiceSequence: sequence,
      },
    },
  };
}

function transferSequenceFromPayload(payload = {}) {
  const explicit = Number(payload.transferSequence || 0);
  if (Number.isSafeInteger(explicit) && explicit > 0) return explicit;
  const match = /^TRF-(\d{6,9})$/.exec(String(payload.number || "").trim());
  return match ? Number(match[1]) : 0;
}

async function maxStoredTransferSequence(client) {
  const result = await client.query("SELECT payload FROM events WHERE type = 'borrowing'");
  return result.rows.reduce((max, row) => Math.max(max, transferSequenceFromPayload(row.payload || {})), 0);
}

async function nextTransferSequence(client) {
  const sequenceKey = "global";
  const current = await client.query(
    "SELECT last_number AS lastNumber FROM transfer_sequences WHERE sequence_key = $1",
    [sequenceKey]
  );
  const seed = current.rows[0] ? 0 : await maxStoredTransferSequence(client);
  if (isMySql) {
    await client.query(
      `INSERT IGNORE INTO transfer_sequences (sequence_key, last_number, updated_at)
       VALUES ($1, $2, NOW())`,
      [sequenceKey, seed]
    );
    await client.query(
      `UPDATE transfer_sequences
          SET last_number = last_number + 1,
              updated_at = NOW()
        WHERE sequence_key = $1`,
      [sequenceKey]
    );
    const result = await client.query(
      "SELECT last_number AS lastNumber FROM transfer_sequences WHERE sequence_key = $1",
      [sequenceKey]
    );
    return Number(result.rows[0]?.lastNumber || result.rows[0]?.last_number || 0);
  }

  await client.query(
    `INSERT INTO transfer_sequences (sequence_key, last_number, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (sequence_key) DO NOTHING`,
    [sequenceKey, seed]
  );
  const result = await client.query(
    `UPDATE transfer_sequences
        SET last_number = last_number + 1,
            updated_at = now()
      WHERE sequence_key = $1
      RETURNING last_number AS "lastNumber"`,
    [sequenceKey]
  );
  return Number(result.rows[0]?.lastNumber || 0);
}

async function assignTransferNumber(client, event) {
  const existing = await client.query(
    "SELECT branch_id, payload FROM events WHERE id = $1 AND type = 'borrowing' LIMIT 1",
    [event.id]
  );
  if (existing.rows[0]) {
    const payload = existing.rows[0].payload || {};
    const number = String(payload.number || event.payload?.number || event.id);
    return {
      number,
      event: {
        ...event,
        branchId: existing.rows[0].branch_id || existing.rows[0].branchId || event.branchId,
        payload: { ...payload, number },
      },
    };
  }

  const sequence = await nextTransferSequence(client);
  if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error("transfer_sequence_failed");
  const number = `TRF-${String(sequence).padStart(6, "0")}`;
  const clientNumber = String(event.payload?.number || "").trim();
  return {
    number,
    event: {
      ...event,
      payload: {
        ...(event.payload || {}),
        ...(clientNumber && clientNumber !== number ? { clientNumber } : {}),
        number,
        transferSequence: sequence,
      },
    },
  };
}

function attachCanonicalInvoiceNumber(event, invoiceNumbers) {
  const invoiceId = String(event.payload?.invoiceId || "").trim();
  const number = invoiceId ? invoiceNumbers[invoiceId] : "";
  if (!number) return event;
  return {
    ...event,
    payload: {
      ...(event.payload || {}),
      invoiceNumber: number,
      reason: `Sale ${number}`,
    },
  };
}

function attachCanonicalTransferNumber(event, transferNumbers) {
  const transferId = String(event.payload?.transferId || "").trim();
  const number = transferId ? transferNumbers[transferId] : "";
  if (!number) return event;
  const reason = String(event.payload?.reason || "").replace(/\s*\(TRF-[^)]+\)\s*$/, ` (${number})`);
  return {
    ...event,
    payload: {
      ...(event.payload || {}),
      transferNumber: number,
      ...(reason ? { reason } : {}),
    },
  };
}

function visibleSyncRows(req, rows = []) {
  const branchScopeId = req.deviceBranchId || req.syncBranchId || null;
  const branchScopedSharedRecordTypes = new Set(["product", "expenseCategory"]);
  return rows
    .filter((event) => !["cashierJointDebt", "cashierJointDebtReview", "cashierJointDebtPayment"].includes(event.type)
      || !req.deviceBranchId
      || event.branchId === req.deviceBranchId)
    .filter((event) => {
      if (!branchScopeId) return true;
      // A branch record describes its own ID. Older management clients stored
      // the selected branch in branch_id even when editing another branch.
      if (event.type === "branch" && req.syncBranchId) return event.id === branchScopeId;
      return event.branchId === branchScopeId
        || (!event.branchId && branchScopedSharedRecordTypes.has(event.type));
    })
    // Older supervisor clients stored their close as `day_closed`. The
    // admin UI consumes the canonical `endOfDay` stream type, so normalize
    // historical rows on read instead of leaving them invisible forever.
    .map((event) => ({ ...event, type: normalizeType(event.type) }));
}

async function readSyncRows({ since = 0, through = null, limit = null } = {}) {
  const predicate = through == null ? "server_ts > $1" : "server_ts > $1 AND server_ts <= $2";
  const values = through == null ? [since] : [since, through];
  const limitSql = limit == null ? "" : ` LIMIT $${values.length + 1}`;
  if (limit != null) values.push(limit);
  const [evs, recs] = await Promise.all([
    q(
      isMySql
        ? `SELECT e.id, e.type, e.branch_id AS branchId, e.device_id AS deviceId,
                  e.client_ts AS clientTs, e.server_ts AS serverTs, e.payload
             FROM events e
            WHERE ${predicate}
            ORDER BY e.server_ts ASC, e.id ASC${limitSql}`
        : `SELECT e.id, e.type, e.branch_id AS "branchId", e.device_id AS "deviceId",
                  e.client_ts AS "clientTs", e.server_ts AS "serverTs", e.payload
             FROM events e
            WHERE ${predicate}
            ORDER BY e.server_ts ASC, e.id ASC${limitSql}`,
      values
    ),
    q(
      isMySql
        ? `SELECT id, type, branch_id AS branchId, device_id AS deviceId,
                  updated_at AS updatedAt, server_ts AS serverTs, deleted, payload
             FROM records
            WHERE ${predicate}
            ORDER BY server_ts ASC, type ASC, id ASC${limitSql}`
        : `SELECT id, type, branch_id AS "branchId", device_id AS "deviceId",
                  updated_at AS "updatedAt", server_ts AS "serverTs", deleted, payload
             FROM records
            WHERE ${predicate}
            ORDER BY "serverTs" ASC, type ASC, id ASC${limitSql}`,
      values
    ),
  ]);
  return { evs: evs.rows, recs: recs.rows };
}

router.get("/snapshot", requireSyncRead, async (req, res) => {
  try {
    // `serverNow` is a process-wide monotonic cursor. Capturing it before
    // reading means every later write has a higher cursor and will be picked
    // up by normal incremental sync, so this response is one coherent cloud
    // baseline rather than a partially replayed device cache.
    const cursor = serverNow();
    const { evs, recs } = await readSyncRows({ through: cursor });
    const rows = [...evs, ...recs].sort((a, b) => a.serverTs - b.serverTs || String(a.id).localeCompare(String(b.id)));
    res.json({ events: visibleSyncRows(req, rows), cursor, resetEpoch: await operationalResetEpoch() });
  } catch (error) {
    console.error("snapshot failed:", error);
    res.status(500).json({ error: "snapshot_failed" });
  }
});

router.get("/pull", requireSyncRead, async (req, res) => {
  const since = Number(req.query.since || 0);
  const limit = Math.min(Number(req.query.limit || 500), 2000);
  if (!Number.isFinite(since) || since < 0) return res.status(400).json({ error: "invalid_since_cursor" });
  if (!Number.isFinite(limit) || limit < 1) return res.status(400).json({ error: "invalid_limit" });

  try {
    const { evs, recs } = await readSyncRows({ since, limit });
    const all = [...evs, ...recs].sort((a, b) => a.serverTs - b.serverTs || String(a.id).localeCompare(String(b.id)));
    const rawPage = all.slice(0, limit);
    const page = visibleSyncRows(req, rawPage);
    const cursor = rawPage.length ? rawPage[rawPage.length - 1].serverTs : since;
    const hasMore = all.length > limit || evs.length === limit || recs.length === limit;
    res.json({ events: page, cursor, hasMore, resetEpoch: await operationalResetEpoch() });
  } catch (error) {
    console.error("pull failed:", error);
    res.status(500).json({ error: "pull_failed" });
  }
});

async function insertAppendOnlyEvent(client, ev, type, deviceId, ts) {
  if (isMySql) {
    await client.query(
      `INSERT IGNORE INTO events (id, type, branch_id, device_id, client_ts, server_ts, payload)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [ev.id, type, ev.branchId ?? null, deviceId, ev.clientTs ?? null, ts, ev.payload ?? {}]
    );
  } else {
    await client.query(
      `INSERT INTO events (id, type, branch_id, device_id, client_ts, server_ts, payload)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (id) DO NOTHING`,
      [ev.id, type, ev.branchId ?? null, deviceId, ev.clientTs ?? null, ts, ev.payload ?? {}]
    );
  }

  const existing = await client.query("SELECT server_ts FROM events WHERE id = $1", [ev.id]);
  return existing.rows[0].server_ts;
}

function productSkuKey(payload = {}) {
  return String(payload.sku || "").trim().toLowerCase();
}

function sanitizeSharedProductPayload(payload = {}) {
  const next = { ...payload };
  delete next.branchId;
  delete next.branch_id;
  delete next.branch;
  for (const key of ["stockQty", "stock_qty", "stock", "_stock", "qty", "quantity", "onHand"]) {
    if (Object.prototype.hasOwnProperty.call(next, key)) next[key] = 0;
  }
  return next;
}

function mergeSharedProductPayload(existingPayload = {}, incomingPayload = {}) {
  const existing = existingPayload && typeof existingPayload === "object" ? existingPayload : {};
  const incoming = incomingPayload && typeof incomingPayload === "object" ? incomingPayload : {};
  const merged = { ...existing, ...incoming };
  for (const field of BRANCH_SCOPED_PRODUCT_MAP_FIELDS) {
    const previousMap = existing[field] && typeof existing[field] === "object" && !Array.isArray(existing[field]) ? existing[field] : null;
    const incomingMap = incoming[field] && typeof incoming[field] === "object" && !Array.isArray(incoming[field]) ? incoming[field] : null;
    if (previousMap || incomingMap) merged[field] = { ...(previousMap || {}), ...(incomingMap || {}) };
  }
  return sanitizeSharedProductPayload(merged);
}

async function upsertProductRecordBySku(client, ev, deviceId, ts) {
  const updatedAt = Number(ev.updatedAt ?? ev.clientTs ?? ts);
  const payload = sanitizeSharedProductPayload(ev.payload ?? {});
  const skuKey = productSkuKey(payload);

  if (!skuKey || ev.deleted) {
    await client.query(
      `INSERT INTO records (id, type, branch_id, device_id, updated_at, server_ts, deleted, payload)
       VALUES ($1,'product',NULL,$2,$3,$4,$5,$6)
       ON CONFLICT (type, id) DO UPDATE SET
         branch_id = NULL,
         device_id = EXCLUDED.device_id,
         updated_at = EXCLUDED.updated_at,
         deleted = EXCLUDED.deleted,
         payload = EXCLUDED.payload,
         server_ts = EXCLUDED.server_ts
       WHERE EXCLUDED.updated_at >= records.updated_at`,
      [ev.id, deviceId, updatedAt, ts, !!ev.deleted, payload]
    );
    const existing = await client.query("SELECT server_ts FROM records WHERE type = 'product' AND id = $1", [ev.id]);
    return existing.rows[0].server_ts;
  }

  const existing = await client.query(
    `SELECT id, payload, updated_at AS "updatedAt", server_ts AS "serverTs"
     FROM records
     WHERE type = 'product'
       AND deleted = false
       AND lower(payload->>'sku') = $1
     ORDER BY updated_at DESC, server_ts DESC, id ASC
     LIMIT 1`,
    [skuKey]
  );
  const existingProduct = existing.rows[0];

  if (existingProduct && existingProduct.id === ev.id) {
    const baseServerTs = Number(ev.baseServerTs || 0);
    const isCurrentServerRevision = baseServerTs > 0
      && baseServerTs === Number(existingProduct.serverTs || 0);
    if (Number(existingProduct.updatedAt || 0) <= updatedAt || isCurrentServerRevision) {
      const merged = mergeSharedProductPayload(existingProduct.payload, payload);
      await client.query(
        `UPDATE records
         SET branch_id = NULL,
             device_id = $2,
             updated_at = $3,
             deleted = false,
             payload = $4,
             server_ts = $5
         WHERE type = 'product' AND id = $1`,
        [ev.id, deviceId, updatedAt, merged, ts]
      );
    }
    const updated = await client.query("SELECT server_ts FROM records WHERE type = 'product' AND id = $1", [ev.id]);
    return updated.rows[0].server_ts;
  }

  if (existingProduct && existingProduct.id !== ev.id) {
    const merged = mergeSharedProductPayload(existingProduct.payload, payload);
    await client.query(
      `UPDATE records
       SET branch_id = NULL,
           device_id = $2,
           updated_at = GREATEST(updated_at, $3),
           deleted = false,
           payload = $4,
           server_ts = $5
       WHERE type = 'product' AND id = $1`,
      [existingProduct.id, deviceId, updatedAt, merged, ts]
    );
    await client.query(
      `INSERT INTO records (id, type, branch_id, device_id, updated_at, server_ts, deleted, payload)
       VALUES ($1,'product',NULL,$2,$3,$4,true,$5)
       ON CONFLICT (type, id) DO UPDATE SET
         branch_id = NULL,
         device_id = EXCLUDED.device_id,
         updated_at = EXCLUDED.updated_at,
         deleted = true,
         payload = EXCLUDED.payload,
         server_ts = EXCLUDED.server_ts
       WHERE EXCLUDED.updated_at >= records.updated_at`,
      [ev.id, deviceId, updatedAt, ts, { ...payload, dedupedInto: existingProduct.id }]
    );
    const updated = await client.query("SELECT server_ts FROM records WHERE type = 'product' AND id = $1", [existingProduct.id]);
    return updated.rows[0].server_ts;
  }

  await client.query(
    `INSERT INTO records (id, type, branch_id, device_id, updated_at, server_ts, deleted, payload)
     VALUES ($1,'product',NULL,$2,$3,$4,false,$5)
     ON CONFLICT (type, id) DO UPDATE SET
       branch_id = NULL,
       device_id = EXCLUDED.device_id,
       updated_at = EXCLUDED.updated_at,
       deleted = false,
       payload = EXCLUDED.payload,
       server_ts = EXCLUDED.server_ts
     WHERE EXCLUDED.updated_at >= records.updated_at`,
    [ev.id, deviceId, updatedAt, ts, payload]
  );
  const inserted = await client.query("SELECT server_ts FROM records WHERE type = 'product' AND id = $1", [ev.id]);
  return inserted.rows[0].server_ts;
}

async function upsertMutableRecord(client, ev, type, deviceId, ts) {
  const updatedAt = Number(ev.updatedAt ?? ev.clientTs ?? ts);
  if (!isMySql && type === "product") return upsertProductRecordBySku(client, ev, deviceId, ts);
  if (isMySql) {
    await client.query(
      `INSERT INTO records (id, type, branch_id, device_id, updated_at, server_ts, deleted, payload)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON DUPLICATE KEY UPDATE
         branch_id = IF(VALUES(updated_at) >= updated_at, VALUES(branch_id), branch_id),
         device_id = IF(VALUES(updated_at) >= updated_at, VALUES(device_id), device_id),
         updated_at = IF(VALUES(updated_at) >= updated_at, VALUES(updated_at), updated_at),
         deleted = IF(VALUES(updated_at) >= updated_at, VALUES(deleted), deleted),
         payload = IF(VALUES(updated_at) >= updated_at, VALUES(payload), payload),
         server_ts = IF(VALUES(updated_at) >= updated_at, VALUES(server_ts), server_ts)`,
      [ev.id, type, ev.branchId ?? null, deviceId, updatedAt, ts, !!ev.deleted, ev.payload ?? {}]
    );
  } else {
    await client.query(
      `INSERT INTO records (id, type, branch_id, device_id, updated_at, server_ts, deleted, payload)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (type, id) DO UPDATE SET
         branch_id = EXCLUDED.branch_id,
         device_id = EXCLUDED.device_id,
         updated_at = EXCLUDED.updated_at,
         deleted = EXCLUDED.deleted,
         payload = EXCLUDED.payload,
         server_ts = EXCLUDED.server_ts
       WHERE EXCLUDED.updated_at >= records.updated_at`,
      [ev.id, type, ev.branchId ?? null, deviceId, updatedAt, ts, !!ev.deleted, ev.payload ?? {}]
    );
  }

  const existing = await client.query(
    "SELECT server_ts FROM records WHERE type = $1 AND id = $2",
    [type, ev.id]
  );
  return existing.rows[0].server_ts;
}

async function canonicalizeExpenseCategory(client, ev) {
  const payload = ev.payload || {};
  const categoryId = String(payload.categoryId || "").trim();
  if (!categoryId) return ev;

  const result = await client.query(
    `SELECT payload
       FROM records
      WHERE type = 'expenseCategory'
        AND id = $1
        AND deleted = false
      LIMIT 1`,
    [categoryId]
  );
  const categoryName = String(result.rows[0]?.payload?.name || "").trim();
  if (!categoryName) return ev;

  return {
    ...ev,
    payload: {
      ...payload,
      categoryId,
      category: categoryName,
    },
  };
}

const PRODUCT_GLOBAL_FIELDS = [
  "name",
  "sku",
  "barcode",
  "barcodes",
  "barcodeCatalogId",
  "barcodeCatalogIds",
  "category",
  "categoryId",
  "brand",
  "unit",
  "size",
  "image",
  "imageUrl",
  "description",
  "status",
  "enabled",
  "active",
  "costCents",
  "costPrice",
  "costPriceCents",
  "cost_price",
  "cost_price_cents",
];

function productGlobalKey(payload = {}) {
  const catalogId = String(payload.barcodeCatalogId || payload.barcode_catalog_id || "").trim().toLowerCase();
  if (catalogId) return `catalog:${catalogId}`;
  const code = String(payload.barcode || payload.sku || "").trim().replace(/\s+/g, "").toLowerCase();
  return code ? `code:${code}` : "";
}

function productGlobalPatch(payload = {}) {
  const patch = {};
  for (const field of PRODUCT_GLOBAL_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(payload, field) && payload[field] !== undefined) {
      patch[field] = payload[field];
    }
  }
  return patch;
}

async function propagateProductGlobalFields(client, ev, deviceId, ts) {
  const incomingPayload = ev.payload || {};
  const key = productGlobalKey(incomingPayload);
  if (!key) return;
  const patch = productGlobalPatch(incomingPayload);
  if (!Object.keys(patch).length) return;
  const updatedAt = Number(ev.updatedAt ?? ev.clientTs ?? ts);

  const existing = await client.query(
    "SELECT id, payload FROM records WHERE type = $1 AND deleted = $2",
    ["product", false]
  );
  for (const row of existing.rows) {
    const payload = row.payload || {};
    if (row.id === ev.id) continue;
    if (productGlobalKey(payload) !== key) continue;
    await client.query(
      `UPDATE records
       SET payload = $3,
           device_id = $4,
           updated_at = $5,
           server_ts = $6
       WHERE type = $1 AND id = $2`,
      ["product", row.id, { ...payload, ...patch }, deviceId, updatedAt, ts]
    );
  }
}

function productStatusPatch(payload = {}) {
  if (Object.prototype.hasOwnProperty.call(payload, "status")) {
    const status = String(payload.status || "").trim().toLowerCase();
    if (["active", "enabled"].includes(status)) return "active";
    if (["disabled", "inactive", "deleted"].includes(status)) return "disabled";
  }
  if (Object.prototype.hasOwnProperty.call(payload, "enabled")) return payload.enabled === false ? "disabled" : "active";
  if (Object.prototype.hasOwnProperty.call(payload, "active")) return payload.active === false ? "disabled" : "active";
  return null;
}

async function mirrorProductStatus(client, ev) {
  const payload = ev.payload || {};
  const status = productStatusPatch(payload);
  if (!status) return;

  const values = [status, String(ev.id || "")];
  const conditions = ["id = $2"];
  const catalogId = String(payload.barcodeCatalogId || payload.barcode_catalog_id || "").trim();
  const sku = String(payload.sku || "").trim();
  if (catalogId) {
    values.push(catalogId);
    conditions.push(`barcode_catalog_id = $${values.length}`);
  }
  if (sku) {
    values.push(sku);
    conditions.push(`lower(sku) = lower($${values.length})`);
  }

  await client.query(
    `UPDATE products
        SET status = $1,
            updated_at = ${isMySql ? "CURRENT_TIMESTAMP" : "now()"}
      WHERE ${conditions.join(" OR ")}`,
    values,
  );
}

export default router;


