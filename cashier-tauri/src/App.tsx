import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  ArrowLeftRight,
  Barcode,
  Boxes,
  Building2,
  ClipboardPaste,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  Check,
  Clock,
  Delete,
  FileText,
  Fingerprint,
  Grid2X2,
  Heart,
  KeyRound,
  Lock,
  LogOut,
  Menu,
  Minus,
  MonitorCheck,
  Moon,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  ShoppingCart,
  Smartphone,
  Sun,
  Send,
  Trash2,
  UserRound,
  WalletCards,
  Wine,
  Wifi,
  WifiOff,
  X
} from "lucide-react";
import {
  APP_VERSION,
  activateTerminal,
  applySupervisorStockCount,
  clearFingerprintTemplateCache,
  connectSyncStream,
  cashierDeviceRepair,
  dedupeCatalogProducts,
  type SyncVersionChange,
  loginCashier,
  listInvoiceCashDepositOffsets,
  listMpesaTransactions,
  logout,
  patchInvoiceNote,
  preloadCashierFingerprintTemplate,
  pullCatalog,
  pushCheckout,
  prepareCheckout,
  checkoutResultIsUncertain,
  terminalMpesa,
  terminalMpesaError,
  type TerminalMpesaCheckout,
  clearTerminalSyncCache,
  pushExpense,
  requestInvoiceVoid,
  requestStockTransfer,
  receiveTerminalPurchase,
  resolveBarcode,
  settleInvoiceWithVerifiedMpesa,
  isTerminalRegistrationError,
  verifyCashierFingerprint,
  verifyCheckoutWithSupervisorPin
} from "./api";
import { clearTerminalCredentials, loadTerminalCredentials, saveTerminalCredentials } from "./secureStore";
import { businessDateTimeBoundary, businessDateValue, formatBusinessDate, formatBusinessDateTime, formatBusinessTime } from "./businessTime";
import type { Account, Branch, BusinessDayPeriod, CartLine, CashierJointDebt, ExpenseCategory, Invoice, MpesaLedger, MpesaOffset, MpesaTransaction, Product, Receipt, StockTransferRequest, StockTransferRequestItem, TerminalCredentials } from "./types";

const LAST_CATALOG_KEY = "visionpos:cashier:last-catalog:v2";
// A full catalog refresh replays the branch history in order to keep the
// offline checkout data authoritative. Replaying it on every focus event is
// expensive on older terminals and mobile hardware, so resume events only
// trigger a safety refresh when the cache has genuinely become stale. Live
// sync-version changes and successful cashier actions still refresh at once.
const CATALOG_RESUME_REFRESH_MS = 30 * 1000;
const MPESA_BADGE_REFRESH_MS = 60 * 1000;
const LAST_FINGERPRINT_USER_KEY_PREFIX = "visionpos:cashier:last-fingerprint-user:v1:";
const UPDATE_LOG_KEY = "visionpos:cashier:update-log:v1";
const LEFT_RAIL_COLLAPSED_KEY = "visionpos:cashier:left-rail-collapsed:v2";
const MPESA_VIEWED_KEY_PREFIX = "visionpos:cashier:mpesa-viewed:v1:";
const MPESA_THEME_KEY = "visionpos:cashier:mpesa-theme:v1";
const COMMON_PRODUCTS_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const COMMON_PRODUCTS_LIMIT = 12;
const DEFAULT_CASHIER_EXPENSE_CATEGORIES: ExpenseCategory[] = [
  { id: "excat_police", name: "Police", icon: "shield", active: true, order: 50 },
  { id: "excat_utilities", name: "Utilities", icon: "zap", active: true, order: 60 },
  { id: "excat_other", name: "Other", icon: "circle", active: true, order: 999 }
];
const CASHIER_EXPENSE_CATEGORY_IDS = new Set(DEFAULT_CASHIER_EXPENSE_CATEGORIES.map((category) => category.id));
const CASHIER_EXPENSE_CATEGORY_NAMES = new Set(DEFAULT_CASHIER_EXPENSE_CATEGORIES.map((category) => category.name.toLowerCase()));
const CASHIER_INACTIVITY_LOGOUT_MS = 15 * 60 * 1000;

type UpdatePrompt = {
  version: string;
  currentVersion: string;
  releaseNotes: string[];
};

type CashierUpdateState = "idle" | "downloading" | "ready";
type DrawerSide = "left" | "right";
type InvoiceListMode = "invoices" | "debts";

type CashierJointDebtEntry = {
  debt: CashierJointDebt;
  outstandingCents: number;
};

type MpesaViewedMarker = {
  at: number;
  ids: string[];
  readThrough?: boolean;
};

function mpesaViewedKey(terminal: TerminalCredentials) {
  return `${MPESA_VIEWED_KEY_PREFIX}${terminal.uuid}:${terminal.branchId}`;
}

function mpesaTransactionTime(transaction: MpesaTransaction) {
  const createdAt = Date.parse(String(transaction.createdAt || ""));
  const originatedAt = Date.parse(String(transaction.originationTime || ""));
  return Math.max(Number.isFinite(createdAt) ? createdAt : 0, Number.isFinite(originatedAt) ? originatedAt : 0);
}

function newestMpesaMarker(transactions: MpesaTransaction[]): MpesaViewedMarker | null {
  const at = transactions.reduce((latest, transaction) => Math.max(latest, mpesaTransactionTime(transaction)), 0);
  if (!at) return null;
  return {
    at,
    ids: transactions.filter((transaction) => mpesaTransactionTime(transaction) === at).map((transaction) => transaction.id)
  };
}

function readMpesaViewedMarker(key: string): MpesaViewedMarker | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) || "null");
    const at = Number(parsed?.at || 0);
    if (!Number.isFinite(at) || at <= 0) return null;
    return {
      at,
      ids: Array.isArray(parsed?.ids) ? parsed.ids.map(String) : [],
      readThrough: parsed?.readThrough === true
    };
  } catch {
    return null;
  }
}

function writeMpesaViewedMarker(key: string, marker: MpesaViewedMarker) {
  try {
    localStorage.setItem(key, JSON.stringify(marker));
  } catch {
    // The unread badge remains session-scoped if local storage is unavailable.
  }
}

function countUnreadMpesaTransactions(transactions: MpesaTransaction[], marker: MpesaViewedMarker) {
  const idsAtBoundary = new Set(marker.ids);
  return transactions.filter((transaction) => {
    if (transaction.allocatedCents > 0) return false;
    const at = mpesaTransactionTime(transaction);
    return at > marker.at || (at === marker.at && !marker.readThrough && !idsAtBoundary.has(transaction.id));
  }).length;
}

function markMpesaViewedThrough(terminal: TerminalCredentials, viewedThrough: number) {
  if (!Number.isFinite(viewedThrough) || viewedThrough <= 0) return;
  const key = mpesaViewedKey(terminal);
  const current = readMpesaViewedMarker(key);
  if (current && current.at > viewedThrough) return;
  writeMpesaViewedMarker(key, {
    at: viewedThrough,
    ids: current?.at === viewedThrough ? current.ids : [],
    readThrough: true
  });
}

function money(cents: number) {
  return "KES " + Math.round(cents / 100).toLocaleString();
}

function middleReceipt(receiptNo: string, maxLength = 16) {
  const value = String(receiptNo || "").trim();
  if (value.length <= maxLength) return value;
  const keepStart = Math.max(4, Math.floor((maxLength - 1) / 2));
  const keepEnd = Math.max(6, maxLength - keepStart - 1);
  return `${value.slice(0, keepStart)}…${value.slice(-keepEnd)}`;
}

function logUpdateEvent(event: string, details: Record<string, unknown> = {}) {
  const entry = { ts: Date.now(), event, ...details };
  try {
    const current = JSON.parse(localStorage.getItem(UPDATE_LOG_KEY) || "[]");
    const next = Array.isArray(current) ? [entry, ...current].slice(0, 60) : [entry];
    localStorage.setItem(UPDATE_LOG_KEY, JSON.stringify(next));
  } catch {
    localStorage.setItem(UPDATE_LOG_KEY, JSON.stringify([entry]));
  }
  console.info("[visionpos:update]", entry);
}


function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function normalize(value: string) {
  return value.trim().toLowerCase();
}

function lastFingerprintUserKey(terminal: TerminalCredentials) {
  return `${LAST_FINGERPRINT_USER_KEY_PREFIX}${terminal.uuid}`;
}

function readLastFingerprintUserId(terminal: TerminalCredentials) {
  try {
    return localStorage.getItem(lastFingerprintUserKey(terminal)) || "";
  } catch {
    return "";
  }
}

function writeLastFingerprintUserId(terminal: TerminalCredentials, accountId: string) {
  try {
    localStorage.setItem(lastFingerprintUserKey(terminal), accountId);
  } catch {
    // Login must keep working even when localStorage is unavailable.
  }
}

function productStock(product: Product) {
  const stock = Number(product.stockQty ?? 0);
  return Number.isFinite(stock) ? stock : 0;
}

function productSaleBlockReason(product: Product, currentQty = 0) {
  if (["disabled", "inactive", "deleted"].includes(String(product.status || "active").trim().toLowerCase())) {
    return `${product.name} is disabled and cannot be sold.`;
  }
  const stock = productStock(product);
  if (stock <= 0) return `${product.name} is out of stock and cannot be added.`;
  if (currentQty >= stock) return `Only ${stock} available for ${product.name}.`;
  if (product.priceCents <= 0) return `${product.name} has no selling price set.`;
  if (product.costCents > 0 && product.priceCents < product.costCents) {
    return `${product.name} selling price is below buying price. Edit price before selling.`;
  }
  return "";
}

function productActionLabel(product: Product, reservedQty: number, takeaway: boolean) {
  if (["disabled", "inactive", "deleted"].includes(String(product.status || "active").trim().toLowerCase())) return "Disabled";
  const stock = productStock(product);
  if (stock <= 0) return "Out of stock";
  if (reservedQty >= stock) return "All in cart";
  if (product.priceCents <= 0) return takeaway ? "No takeaway price" : "No selling price";
  if (product.costCents > 0 && product.priceCents < product.costCents) return "Below cost";
  return "Add";
}

function productStatusClass(product: Product, reservedQty = 0) {
  const stock = Math.max(0, productStock(product) - reservedQty);
  if (stock <= 0) return "out";
  return stock <= 5 ? "low" : "ok";
}

function productStockLabel(product: Product, reservedQty = 0) {
  const stock = Math.max(0, productStock(product) - reservedQty);
  return `${stock} stock`;
}

function categoryAccentClass(category: string) {
  const value = category.toLowerCase();
  if (value.includes("beer")) return " beer";
  if (value.includes("spirit") || value.includes("whisky") || value.includes("vodka") || value.includes("gin")) return " spirits";
  if (value.includes("wine")) return " wine";
  if (value.includes("mixer") || value.includes("soft") || value.includes("soda")) return " mixers";
  return "";
}

function normalizedReceiptCashOffsets(receipt: Receipt) {
  return (Array.isArray(receipt.cashDepositOffsets) ? receipt.cashDepositOffsets : [])
    .map((offset) => ({
      ...offset,
      amountCents: Math.max(0, Math.round(Number(offset.amountCents || 0))),
      status: String(offset.status || "active").trim().toLowerCase()
    }))
    .filter((offset) => offset.amountCents > 0);
}

function activeReceiptCashOffsetTotal(receipt: Receipt) {
  return normalizedReceiptCashOffsets(receipt)
    .filter((offset) => offset.status !== "reversed" && !offset.reversedAt)
    .reduce((sum, offset) => sum + offset.amountCents, 0);
}

function receiptServiceHeading(receipt: Receipt) {
  if (receipt.serviceType === "takeaway") return "TAKE AWAY";
  if (receipt.serviceType === "dine_in") return "DINE IN";
  return "";
}

function receiptPageHeightMm(receipt: Receipt) {
  const itemLines = receipt.items.reduce((total, item) => total + Math.max(2, Math.ceil(item.name.length / 30)), 0);
  const noteLines = receipt.note ? Math.max(1, Math.ceil(receipt.note.length / 34)) : 0;
  const offsetLines = normalizedReceiptCashOffsets(receipt).length * 4;
  return Math.max(120, Math.min(1000, 78 + (receiptServiceHeading(receipt) ? 7 : 0) + itemLines * 7 + noteLines * 6 + offsetLines * 5));
}

function receiptPrintHtml(receipt: Receipt) {
  const pageHeightMm = receiptPageHeightMm(receipt);
  const serviceHeading = receiptServiceHeading(receipt);
  const cashOffsets = normalizedReceiptCashOffsets(receipt);
  const cashOffsetRows = cashOffsets.map((offset) => {
    const reversed = offset.status === "reversed" || Boolean(offset.reversedAt);
    const recordedAt = offset.offsetAt || offset.transactionTime;
    return `<div class="audit-row${reversed ? " reversed" : ""}">
      <div><b>${escapeHtml(offset.referenceMasked || "M-Pesa code unavailable")}${offset.tillNumber ? ` / Till ${escapeHtml(offset.tillNumber)}` : ""}</b><small>${recordedAt ? escapeHtml(formatBusinessDateTime(recordedAt)) : "Time unavailable"}<br/>Recorded by ${escapeHtml(offset.offsetByName || "Unknown operator")}${offset.note ? ` / ${escapeHtml(offset.note)}` : ""}</small></div>
      <strong>${reversed ? "REVERSED " : ""}${escapeHtml(money(offset.amountCents))}</strong>
    </div>`;
  }).join("");
  const lines = receipt.items.map((item) => `
    <div class="line">
      <strong>${escapeHtml(item.name)}</strong>
      <div class="line-detail">
        <span>${escapeHtml(String(item.qty))} x ${escapeHtml(money(item.priceCents))}</span>
        <b>${escapeHtml(money(item.qty * item.priceCents))}</b>
      </div>
    </div>
  `).join("");
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Receipt ${escapeHtml(receipt.number)}</title>
  <style>
    @page { size: 80mm ${pageHeightMm}mm; margin: 0; }
    * { box-sizing: border-box; }
    html { width: 80mm; background: #fff; }
    body {
      margin: 0;
      width: 80mm;
      min-height: 1px;
      padding: 3mm;
      color: #000;
      background: #fff;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11px;
      line-height: 1.35;
      overflow-wrap: anywhere;
      writing-mode: horizontal-tb;
    }
    .receipt { width: 74mm; }
    h1 { margin: 0 0 6px; text-align: center; font-size: 20px; line-height: 1.15; font-weight: 900; }
    p { margin: 2px 0; text-align: center; }
    hr { border: 0; border-top: 1px dashed #000; margin: 7px 0; }
    .line {
      display: block;
      padding: 3px 0;
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .line strong { display: block; font-weight: 700; }
    .line-detail, .total {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      align-items: start;
      gap: 3mm;
    }
    .line-detail { margin-top: 1px; }
    .line-detail span { min-width: 0; }
    .line-detail b, .total b { white-space: nowrap; text-align: right; }
    .total { margin-top: 2px; font-size: 18px; line-height: 1.2; font-weight: 900; }
    .cash-audit { margin-top: 8px; padding-top: 7px; border-top: 1px dashed #000; }
    .audit-total, .audit-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 3mm; align-items: start; }
    .audit-total { font-weight: 900; margin-bottom: 4px; }
    .audit-row { padding: 3px 0; border-top: 1px dotted #777; }
    .audit-row b, .audit-row small { display: block; }
    .audit-row small { margin-top: 1px; font-size: 9px; }
    .audit-row strong { white-space: nowrap; text-align: right; }
    .audit-row.reversed { text-decoration: line-through; opacity: .7; }
    @media print {
      html, body { width: 80mm; }
      body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    }
  </style>
</head>
<body>
  <main class="receipt">
  <h1>${escapeHtml(receipt.branchName)}</h1>
  ${serviceHeading ? `<p style="font-size:17px;font-weight:900;margin:3px 0 6px">${serviceHeading}</p>` : ""}
  <p>${escapeHtml(formatBusinessDateTime(receipt.ts))}</p>
  <p>Receipt: ${escapeHtml(receipt.number)}</p>
  <p>Cashier: ${escapeHtml(receipt.cashierName)}</p>
  <p>Customer: ${escapeHtml(receipt.customerName)}</p>
  ${receipt.note ? `<p>Note: ${escapeHtml(receipt.note)}</p>` : ""}
  <hr />
  ${lines}
  <hr />
  <div class="total"><span>Total</span><b>${escapeHtml(money(receipt.totalCents))}</b></div>
  <p>{receipt.paidCents ? "M-Pesa paid: " + money(receipt.paidCents) + " · Balance: " + money(receipt.totalCents - receipt.paidCents) : "Open invoice - not paid at checkout."}</p>
  ${cashOffsetRows ? `<section class="cash-audit"><div class="audit-total"><span>Cash deposited to till</span><b>${escapeHtml(money(activeReceiptCashOffsetTotal(receipt)))}</b></div>${cashOffsetRows}</section>` : ""}
  <p>Thank you.</p>
  </main>
</body>
</html>`;
}

const THERMAL_RECEIPT_COLUMNS = 42;

function thermalCenter(value: string) {
  const text = value.trim().slice(0, THERMAL_RECEIPT_COLUMNS);
  return `${" ".repeat(Math.max(0, Math.floor((THERMAL_RECEIPT_COLUMNS - text.length) / 2)))}${text}`;
}

function thermalLine(left: string, right: string) {
  const amount = right.trim();
  const available = Math.max(1, THERMAL_RECEIPT_COLUMNS - amount.length - 1);
  const label = left.trim().slice(0, available);
  return `${label}${" ".repeat(Math.max(1, THERMAL_RECEIPT_COLUMNS - label.length - amount.length))}${amount}`;
}

function thermalWrap(value: string) {
  const words = value.trim().split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = "";

  for (const word of words) {
    if (word.length > THERMAL_RECEIPT_COLUMNS) {
      if (current) lines.push(current);
      for (let index = 0; index < word.length; index += THERMAL_RECEIPT_COLUMNS) {
        lines.push(word.slice(index, index + THERMAL_RECEIPT_COLUMNS));
      }
      current = "";
      continue;
    }
    const next = current ? `${current} ${word}` : word;
    if (next.length > THERMAL_RECEIPT_COLUMNS) {
      lines.push(current);
      current = word;
    } else {
      current = next;
    }
  }

  if (current) lines.push(current);
  return lines.length ? lines : [""];
}

function thermalItemLines(item: Receipt["items"][number]) {
  return [
    ...thermalWrap(item.name),
    thermalLine(`  ${item.qty} x ${money(item.priceCents)}`, money(item.qty * item.priceCents)),
  ];
}

function thermalCashOffsetLines(offset: MpesaOffset) {
  const reversed = String(offset.status || "active").toLowerCase() === "reversed" || Boolean(offset.reversedAt);
  const recordedAt = offset.offsetAt || offset.transactionTime;
  return [
    thermalLine(reversed ? "REVERSED DEPOSIT" : "Cash deposited to till", money(offset.amountCents)),
    ...thermalWrap(`${offset.referenceMasked || "M-Pesa code unavailable"}${offset.tillNumber ? ` / Till ${offset.tillNumber}` : ""}`),
    ...thermalWrap(`${recordedAt ? formatBusinessDateTime(recordedAt) : "Time unavailable"} / Recorded by ${offset.offsetByName || "Unknown operator"}${offset.note ? ` / ${offset.note}` : ""}`)
  ];
}

function receiptPrintText(receipt: Receipt) {
  const serviceHeading = receiptServiceHeading(receipt);
  const separator = "-".repeat(THERMAL_RECEIPT_COLUMNS);
  const cashOffsets = normalizedReceiptCashOffsets(receipt);
  return [
    thermalCenter(receipt.branchName),
    ...(serviceHeading ? [thermalCenter(serviceHeading)] : []),
    thermalCenter(formatBusinessDateTime(receipt.ts)),
    "",
    `Receipt: ${receipt.number}`,
    `Cashier: ${receipt.cashierName}`,
    `Customer: ${receipt.customerName}`,
    ...(receipt.note ? [`Note: ${receipt.note}`] : []),
    separator,
    ...receipt.items.flatMap(thermalItemLines),
    separator,
    thermalLine("TOTAL", money(receipt.totalCents)),
    "",
    thermalCenter(receipt.paidCents ? "MPESA PAID: " + money(receipt.paidCents) : "OPEN INVOICE - NOT PAID"),
    ...(receipt.paidCents && receipt.paidCents < receipt.totalCents ? [thermalCenter("BALANCE: " + money(receipt.totalCents - receipt.paidCents))] : []),
    ...(cashOffsets.length ? [
      separator,
      thermalCenter("CASH DEPOSIT AUDIT"),
      thermalLine("Active deposit total", money(activeReceiptCashOffsetTotal(receipt))),
      ...cashOffsets.flatMap(thermalCashOffsetLines)
    ] : []),
    thermalCenter("Thank you"),
  ].join("\n");
}

function printReceiptWithDialog(receipt: Receipt) {
  const frame = document.createElement("iframe");
  frame.title = "Receipt print";
  frame.style.position = "fixed";
  frame.style.left = "-10000px";
  frame.style.top = "0";
  frame.style.width = "80mm";
  frame.style.height = `${receiptPageHeightMm(receipt)}mm`;
  frame.style.border = "0";
  frame.style.opacity = "0";
  frame.style.pointerEvents = "none";

  let printed = false;
  let cleanupTimer = 0;
  const cleanup = () => {
    if (cleanupTimer) window.clearTimeout(cleanupTimer);
    frame.remove();
  };

  frame.onload = async () => {
    if (printed) return;
    printed = true;
    const printWindow = frame.contentWindow;
    const printDocument = frame.contentDocument;
    if (!printWindow || !printDocument) {
      cleanup();
      return;
    }

    await printDocument.fonts?.ready.catch(() => undefined);
    await new Promise<void>((resolve) => {
      window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve()));
    });

    printWindow.addEventListener("afterprint", cleanup, { once: true });
    printWindow.focus();
    printWindow.print();
    cleanupTimer = window.setTimeout(cleanup, 30_000);
  };

  frame.srcdoc = receiptPrintHtml(receipt);
  document.body.appendChild(frame);
}

async function printReceipt(receipt: Receipt) {
  try {
    await invoke<string>("print_thermal_receipt", { receiptText: receiptPrintText(receipt) });
  } catch (error) {
    console.warn("Direct receipt printing unavailable; opening the system print dialog.", error);
    printReceiptWithDialog(receipt);
  }
}

function saveCatalog(
  branches: Branch[],
  products: Product[],
  invoices: Invoice[],
  cashierJointDebts: CashierJointDebt[],
  stockTransferRequests: StockTransferRequest[],
  expenseCategories: ExpenseCategory[],
  businessDays: BusinessDayPeriod[],
  dayClosedAt: number | null
) {
  const savedAt = Date.now();
  localStorage.setItem(LAST_CATALOG_KEY, JSON.stringify({
    branches,
    products: dedupeCatalogProducts(products),
    invoices,
    cashierJointDebts,
    stockTransferRequests,
    expenseCategories,
    businessDays,
    dayClosedAt,
    savedAt
  }));
  return savedAt;
}

function loadCatalog(): {
  branches: Branch[];
  products: Product[];
  invoices: Invoice[];
  cashierJointDebts: CashierJointDebt[];
  stockTransferRequests: StockTransferRequest[];
  expenseCategories: ExpenseCategory[];
  businessDays: BusinessDayPeriod[];
  dayClosedAt: number | null;
  savedAt?: number;
} {
  try {
    const raw = localStorage.getItem(LAST_CATALOG_KEY);
    if (!raw) return { branches: [], products: [], invoices: [], cashierJointDebts: [], stockTransferRequests: [], expenseCategories: DEFAULT_CASHIER_EXPENSE_CATEGORIES, businessDays: [], dayClosedAt: null };
    const parsed = JSON.parse(raw);
    const products = dedupeCatalogProducts(Array.isArray(parsed.products) ? parsed.products : []);
    const parsedClose = Number(parsed.dayClosedAt || 0);
    const repaired = {
      branches: parsed.branches || [],
      products,
      invoices: parsed.invoices || [],
      cashierJointDebts: Array.isArray(parsed.cashierJointDebts) ? parsed.cashierJointDebts : [],
      stockTransferRequests: Array.isArray(parsed.stockTransferRequests) ? parsed.stockTransferRequests : [],
      expenseCategories: Array.isArray(parsed.expenseCategories) && parsed.expenseCategories.length ? parsed.expenseCategories : DEFAULT_CASHIER_EXPENSE_CATEGORIES,
      businessDays: Array.isArray(parsed.businessDays) ? parsed.businessDays : [],
      dayClosedAt: Number.isFinite(parsedClose) && parsedClose > 0 ? parsedClose : null,
      savedAt: parsed.savedAt
    };
    localStorage.setItem(LAST_CATALOG_KEY, JSON.stringify(repaired));
    return repaired;
  } catch {
    return { branches: [], products: [], invoices: [], cashierJointDebts: [], stockTransferRequests: [], expenseCategories: DEFAULT_CASHIER_EXPENSE_CATEGORIES, businessDays: [], dayClosedAt: null };
  }
}

function cashierManagedExpenseCategories(categories: ExpenseCategory[]) {
  const scoped = (categories || [])
    .filter((category) => category.active !== false)
    .filter((category) => CASHIER_EXPENSE_CATEGORY_IDS.has(category.id) || CASHIER_EXPENSE_CATEGORY_NAMES.has(category.name.toLowerCase()))
    .sort((a, b) => Number(a.order || 0) - Number(b.order || 0) || a.name.localeCompare(b.name));
  return scoped.length ? scoped : DEFAULT_CASHIER_EXPENSE_CATEGORIES;
}

function syncLabel(ts?: number) {
  if (!ts) return "Not synced yet";
  const seconds = Math.max(1, Math.round((Date.now() - ts) / 1000));
  if (seconds < 60) return `${seconds} seconds ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} minutes ago`;
  return formatBusinessDateTime(ts);
}

function outstanding(invoice: Invoice) {
  return Math.max(0, Number(invoice.totalCents || 0) - Number(invoice.paidCents || 0));
}

function isToday(ts?: number) {
  if (!ts) return false;
  return businessDateValue(ts) === businessDateValue();
}

function isPendingVoidInvoice(invoice: Invoice) {
  return invoice.voidRequestStatus === "pending";
}

function timeShort(ts?: number) {
  if (!ts) return "--:--";
  return formatBusinessTime(ts);
}

function railDateLabel(ts: number) {
  return formatBusinessDate(ts, { weekday: "short", year: undefined });
}

function railTimeLabel(ts: number) {
  return formatBusinessTime(ts);
}

function invoiceCustomerLabel(invoice: Invoice) {
  const name = String(invoice.customerName || "").trim();
  return name.length > 1 ? name : invoice.number || "Open invoice";
}

function avatarInitial(label: string) {
  return (label.trim().charAt(0) || "I").toUpperCase();
}

const DAY_MS = 24 * 60 * 60 * 1000;

function invoiceAgeDays(invoice: Invoice) {
  if (!invoice.ts) return 0;
  return Math.max(0, Math.floor((Date.now() - Number(invoice.ts)) / DAY_MS));
}

function isOverdueOpenInvoice(invoice: Invoice) {
  return outstanding(invoice) > 0 && !invoice.carriedOver && invoiceAgeDays(invoice) >= 1;
}

function invoiceDueDate(invoice: Invoice) {
  if (!invoice.ts) return "Not set";
  if (invoice.carriedOver) return "Carried at end of day";
  return formatBusinessDate(Number(invoice.ts) + DAY_MS);
}

function invoiceAgeText(invoice: Invoice) {
  const ageDays = invoiceAgeDays(invoice);
  if (invoice.carriedOver) return "Cashier debt";
  if (isOverdueOpenInvoice(invoice)) return `${Math.max(1, ageDays)}d overdue`;
  if (ageDays <= 0) return "Due today";
  return `${ageDays}d old`;
}

function isInventoryCountShortage(debt: CashierJointDebt) {
  return ["stock_count", "quick_inventory"].includes(String(debt.source || "").trim().toLowerCase());
}

function cashierDebtIsChargeable(debt: CashierJointDebt) {
  const status = String(debt.status || "open").trim().toLowerCase();
  if (["pending_review", "written_off", "reversed", "rejected", "cancelled", "canceled"].includes(status)) return false;
  // A legacy count record may still say "open". It is a branch variance, not
  // a cashier liability, until the server has returned an approved review.
  if (isInventoryCountShortage(debt)) return debt.autoReversible === true ? status === "open" : status === "approved";
  return ["open", "approved"].includes(status);
}

function cashierJointDebtEntries(debts: CashierJointDebt[], account: Account | null, branchId?: string): CashierJointDebtEntry[] {
  if (!account) return [];
  const accountName = normalize(account.name || "");
  return debts.flatMap((debt) => {
    if (branchId && debt.branchId !== branchId) return [];
    if (!cashierDebtIsChargeable(debt)) return [];
    const share = debt.shares.find((entry) => entry.cashierId === account.id)
      || debt.shares.find((entry) => accountName && normalize(entry.cashierName || "") === accountName);
    if (!share) return [];
    const outstandingCents = Math.max(0, Number(share.amountCents || 0) - Number(share.paidCents || 0));
    return outstandingCents > 0 ? [{ debt, outstandingCents }] : [];
  }).sort((a, b) => Number(b.debt.ts || 0) - Number(a.debt.ts || 0));
}

function cashierJointDebtAccumulator(debts: CashierJointDebt[], account: Account | null, branchId?: string) {
  if (!account) return { assignedCents: 0, paidCents: 0, outstandingCents: 0 };
  const accountName = normalize(account.name || "");
  return debts.reduce((totals, debt) => {
    if (branchId && debt.branchId !== branchId) return totals;
    if (!cashierDebtIsChargeable(debt)) return totals;
    const share = debt.shares.find((entry) => entry.cashierId === account.id)
      || debt.shares.find((entry) => accountName && normalize(entry.cashierName || "") === accountName);
    if (!share) return totals;
    const assignedCents = Math.max(0, Number(share.amountCents || 0));
    const paidCents = Math.min(assignedCents, Math.max(0, Number(share.paidCents || 0)));
    return {
      assignedCents: totals.assignedCents + assignedCents,
      paidCents: totals.paidCents + paidCents,
      outstandingCents: totals.outstandingCents + Math.max(0, assignedCents - paidCents)
    };
  }, { assignedCents: 0, paidCents: 0, outstandingCents: 0 });
}

function invoiceSearchText(invoice: Invoice) {
  const extra = invoice as Invoice & { customerPhone?: string; phone?: string; customerId?: string };
  return [
    invoice.customerName,
    invoice.number,
    extra.customerPhone,
    extra.phone,
    extra.customerId
  ].filter(Boolean).join(" ").toLowerCase();
}

function invoiceDate(invoice: Invoice) {
  return invoice.ts ? formatBusinessDateTime(invoice.ts) : "Not dated";
}

function useScanner(onScan: (barcode: string) => void, enabled = true) {
  const buffer = useRef("");
  const lastAt = useRef(0);
  const lastScan = useRef({ code: "", at: 0 });

  useEffect(() => {
    if (!enabled) return;
    const handler = (event: KeyboardEvent) => {
      if (["F1", "F2", "F3", "F4", "F5", "F6", "Escape", "Delete"].includes(event.key)) return;
      const now = Date.now();
      if (now - lastAt.current > 80) buffer.current = "";
      lastAt.current = now;

      if (event.key === "Enter" || event.key === "Tab") {
        const code = buffer.current.trim();
        buffer.current = "";
        if (code.length >= 4) {
          if (lastScan.current.code === code && now - lastScan.current.at < 900) return;
          lastScan.current = { code, at: now };
          event.preventDefault();
          onScan(code);
        }
        return;
      }

      if (event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey) {
        buffer.current += event.key;
      }
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [enabled, onScan]);
}

export default function App() {
  const [terminal, setTerminal] = useState<TerminalCredentials | null>(null);
  const [account, setAccount] = useState<Account | null>(null);
  const [sessionToken, setSessionToken] = useState("");
  const [clearingCache, setClearingCache] = useState(false);
  const [branches, setBranches] = useState<Branch[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [cashierJointDebts, setCashierJointDebts] = useState<CashierJointDebt[]>([]);
  const [stockTransferRequests, setStockTransferRequests] = useState<StockTransferRequest[]>([]);
  const [expenseCategories, setExpenseCategories] = useState<ExpenseCategory[]>(DEFAULT_CASHIER_EXPENSE_CATEGORIES);
  const [businessDays, setBusinessDays] = useState<BusinessDayPeriod[]>([]);
  const [cart, setCart] = useState<Record<string, CartLine>>({});
  const [serviceType, setServiceType] = useState<Receipt["serviceType"]>(undefined);
  const [query, setQuery] = useState("");
  const [selectedCategory, setSelectedCategory] = useState("All Products");
  const [customerName, setCustomerName] = useState("");
  const [salePayment, setSalePayment] = useState<"save" | "sell">("save");
  const [saleCode, setSaleCode] = useState("");
  const [salePreview, setSalePreview] = useState<{ code: string; total: number; paymentCents: number; customerName: string } | null>(null);
  const [saleCodeError, setSaleCodeError] = useState("");
  const [paidConfirmation, setPaidConfirmation] = useState<Receipt | null>(null);
  const [status, setStatus] = useState("Starting VISIONPOS Cashier...");
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [lastReceipt, setLastReceipt] = useState<Receipt | null>(null);
  const [checkoutFingerprintOpen, setCheckoutFingerprintOpen] = useState(false);
  const pendingCheckout = useRef<{ terminalId: string; cashierId: string; receipt: Receipt; request?: ReturnType<typeof prepareCheckout>; paidRequest?: TerminalMpesaCheckout } | null>(null);
  const checkoutSubmitting = useRef(false);
  const [scannerOn, setScannerOn] = useState(true);
  const [expenseOpen, setExpenseOpen] = useState(false);
  const [mpesaOpen, setMpesaOpen] = useState(false);
  const [mpesaUnreadCount, setMpesaUnreadCount] = useState(0);
  const [mpesaBadgeRefreshNonce, setMpesaBadgeRefreshNonce] = useState(0);
  const [transferRequestOpen, setTransferRequestOpen] = useState(false);
  const [stockCountOpen, setStockCountOpen] = useState(false);
  const [invoiceListMode, setInvoiceListMode] = useState<InvoiceListMode | null>(null);
  const [openPaidInvoices, setOpenPaidInvoices] = useState(false);
  const [invoiceDetail, setInvoiceDetail] = useState<{ invoice: Invoice; side: DrawerSide } | null>(null);
  const [updatePrompt, setUpdatePrompt] = useState<UpdatePrompt | null>(null);
  const [updateState, setUpdateState] = useState<CashierUpdateState>("idle");
  const [updateInstallOpen, setUpdateInstallOpen] = useState(false);
  const [updateToastDismissed, setUpdateToastDismissed] = useState(false);
  const [restartWhenCartEmpty, setRestartWhenCartEmpty] = useState(false);
  const [latestUpdateNotice, setLatestUpdateNotice] = useState(false);
  const [dayClosedAt, setDayClosedAt] = useState<number | null>(null);
  const [dayCloseNoticeAt, setDayCloseNoticeAt] = useState<number | null>(null);
  const [leftCollapsed, setLeftCollapsed] = useState(() => {
    try {
      return localStorage.getItem(LEFT_RAIL_COLLAPSED_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [online, setOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine));
  const [now, setNow] = useState(Date.now());
  const [realtimeState, setRealtimeState] = useState<"connected" | "reconnecting">("reconnecting");
  const [lastSyncAt, setLastSyncAt] = useState<number | undefined>(undefined);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const catalogSyncInFlight = useRef(false);
  const catalogSyncPending = useRef(false);
  const catalogLastRefreshAt = useRef(0);
  const updateCheckInFlight = useRef(false);
  const updateStateRef = useRef<CashierUpdateState>("idle");
  const dayClosedAtRef = useRef<number | null>(null);
  const mpesaBadgeRequestInFlight = useRef(false);

  const branch = branches.find((item) => item.id === terminal?.branchId) || null;
  const accountRole = String(account?.role || account?.kind || "").trim().toLowerCase();
  const canManageStockCounts = ["owner", "admin", "manager", "supervisor"].includes(accountRole);
  const canChooseService = terminal?.branchId === "b_cpt" && Boolean(account?.rights?.includes("cape_town_takeaway"));
  const takeaway = canChooseService && serviceType === "takeaway";
  const pricedProduct = (product: Product) => takeaway
    ? { ...product, priceCents: product.takeawayPriceCents || 0 }
    : product;
  const productsById = useMemo(() => new Map(products.map((product) => [product.id, product])), [products]);
  const cartLines = Object.values(cart).map((line) => ({
    ...line,
    product: pricedProduct(productsById.get(line.product.id) || line.product),
  }));
  const totalCents = cartLines.reduce((sum, line) => sum + line.qty * line.product.priceCents, 0);
  const itemCount = cartLines.reduce((sum, line) => sum + line.qty, 0);
  const myInvoices = useMemo(() => {
    if (!account?.id) return [];
    const accountName = normalize(account.name || "");
    return invoices.filter((invoice) => {
      if (invoice.cashierId === account.id) return true;
      const invoiceCashierName = normalize(invoice.cashierName || "");
      if (accountName && invoiceCashierName === accountName) return true;
      // Keep legacy invoices that predate cashier identity fields visible.
      return !invoice.cashierId && !invoiceCashierName;
    });
  }, [account?.id, account?.name, invoices]);
  const businessDayInvoices = useMemo(() => myInvoices.map((invoice) => {
    const invoiceTs = Number(invoice.ts || 0);
    return dayClosedAt && invoiceTs > 0 && invoiceTs <= dayClosedAt && outstanding(invoice) > 0
      ? { ...invoice, carriedOver: true }
      : invoice;
  }), [dayClosedAt, myInvoices]);
  const openInvoices = useMemo(() => businessDayInvoices.filter((invoice) => outstanding(invoice) > 0 && !invoice.carriedOver && invoice.voidRequestStatus !== "approved"), [businessDayInvoices]);
  const overdueInvoices = useMemo(() => openInvoices.filter(isOverdueOpenInvoice), [openInvoices]);
  const currentOpenInvoices = useMemo(() => openInvoices.filter((invoice) => !isOverdueOpenInvoice(invoice)), [openInvoices]);
  const carriedDebts = useMemo(() => businessDayInvoices.filter((invoice) => outstanding(invoice) > 0 && invoice.carriedOver && invoice.voidRequestStatus !== "approved"), [businessDayInvoices]);
  const inventoryDebtEntries = useMemo(
    () => cashierJointDebtEntries(cashierJointDebts, account, terminal?.branchId),
    [account, cashierJointDebts, terminal?.branchId]
  );
  const inventoryDebtAccumulator = useMemo(
    () => cashierJointDebtAccumulator(cashierJointDebts, account, terminal?.branchId),
    [account, cashierJointDebts, terminal?.branchId]
  );
  const myTransferRequests = useMemo(() => {
    if (!account) return [];
    const accountName = normalize(account.name || "");
    return stockTransferRequests.filter((request) => (
      request.cashierId === account.id
      || (accountName && normalize(request.cashierName || "") === accountName)
    ));
  }, [account, stockTransferRequests]);
  const pendingTransferRequestCount = myTransferRequests.filter((request) => request.status === "pending").length;
  const activeTodayInvoices = useMemo(
    () => businessDayInvoices.filter((invoice) => (
      invoice.voidRequestStatus !== "approved"
      && (dayClosedAt ? Number(invoice.ts || 0) > dayClosedAt : isToday(invoice.ts))
    )),
    [businessDayInvoices, dayClosedAt]
  );
  const openInvoicesToday = useMemo(() => activeTodayInvoices.filter((invoice) => outstanding(invoice) > 0 && !invoice.carriedOver && invoice.voidRequestStatus !== "approved"), [activeTodayInvoices]);
  const paidTodayCount = activeTodayInvoices.filter((invoice) => outstanding(invoice) <= 0).length;
  const pendingTodayCount = activeTodayInvoices.filter(isPendingVoidInvoice).length;
  const ordinaryOpenTodayCount = openInvoicesToday.filter((invoice) => !isPendingVoidInvoice(invoice)).length;
  const openInvoiceTotal = openInvoices.reduce((sum, invoice) => sum + outstanding(invoice), 0);
  const carriedDebtTotal = carriedDebts.reduce((sum, invoice) => sum + outstanding(invoice), 0);
  const inventoryDebtTotal = inventoryDebtEntries.reduce((sum, entry) => sum + entry.outstandingCents, 0);
  const debtTrackerTotal = carriedDebtTotal + inventoryDebtTotal;
  const cashierDebtCount = carriedDebts.length + inventoryDebtEntries.length;
  const serviceSales = useMemo(() => {
    const totals = { dine_in: 0, takeaway: 0 };
    for (const invoice of activeTodayInvoices) {
      if (invoice.serviceType) totals[invoice.serviceType] += Number(invoice.totalCents || 0);
    }
    return totals;
  }, [activeTodayInvoices]);
  const salesInvoiceTotal = activeTodayInvoices.reduce((sum, invoice) => sum + Number(invoice.totalCents || 0), 0);
  const customerDebtInvoices = useMemo(() => {
    const customerKey = normalize(customerName);
    if (customerKey.length < 2) return [];
    return carriedDebts.filter((invoice) => {
      const invoiceCustomer = normalize(invoice.customerName || "");
      return invoiceCustomer === customerKey;
    });
  }, [carriedDebts, customerName]);
  const customerOutstandingDebt = customerDebtInvoices.reduce((sum, invoice) => sum + outstanding(invoice), 0);
  const creditLocked = customerOutstandingDebt > 0;
  const capeTownPaymentEnabled = terminal?.branchId === "b_cpt";
  const sellingWithMpesa = capeTownPaymentEnabled && salePayment === "sell";
  const validSalePreview = salePreview?.code === saleCode && salePreview.total === totalCents ? salePreview : null;
  const canCompleteSale = cartLines.length > 0
    && (sellingWithMpesa ? Boolean(validSalePreview) : Boolean(customerName.trim()) && !creditLocked);
  useEffect(() => {
    if (!terminal || !sessionToken || !sellingWithMpesa || saleCode.length !== 4 || totalCents <= 0) return;
    let active = true;
    setSalePreview(null);
    setSaleCodeError("");
    terminalMpesa(terminal, sessionToken, "receipt-preview", { reference: saleCode, totalCents })
      .then((result) => { if (active) setSalePreview({ ...result, code: saleCode, total: totalCents }); })
      .catch((error) => { if (active) setSaleCodeError(terminalMpesaError(error)); });
    return () => { active = false; };
  }, [terminal, sessionToken, sellingWithMpesa, saleCode, totalCents]);
  useEffect(() => {
    if (!paidConfirmation) return;
    const timer = window.setTimeout(() => setPaidConfirmation(null), 1800);
    return () => window.clearTimeout(timer);
  }, [paidConfirmation]);
  const updateStatusLabel = `v${APP_VERSION} · manual updates`;
  const session = useMemo(() => ({
    businessName: "VisionPOS",
    cashierName: account?.name || "Cashier",
    dateTime: now,
    online
  }), [account?.name, now, online]);
  const mpesaUnreadLabel = mpesaUnreadCount > 99 ? "99+" : String(mpesaUnreadCount);

  const markMpesaTransactionsViewed = useCallback((transactions: MpesaTransaction[]) => {
    if (!terminal) return;
    const nextMarker = newestMpesaMarker(transactions);
    if (nextMarker) {
      const key = mpesaViewedKey(terminal);
      const currentMarker = readMpesaViewedMarker(key);
      if (!currentMarker || nextMarker.at > currentMarker.at || (nextMarker.at === currentMarker.at && nextMarker.ids.some((id) => !currentMarker.ids.includes(id)))) {
        writeMpesaViewedMarker(key, nextMarker);
      }
    }
    setMpesaUnreadCount(0);
  }, [terminal?.branchId, terminal?.uuid]);

  const categories = useMemo(() => {
    const names = Array.from(new Set(products.map((product) => product.category || "Uncategorised").filter(Boolean))).sort((a, b) => a.localeCompare(b));
    return ["All Products", ...names.slice(0, 5)];
  }, [products]);

  const commonProductIds = useMemo(() => {
    const availableProductIds = new Set(products.map((product) => product.id));
    const productIdByName = new Map<string, string>();
    products.forEach((product) => {
      const name = normalize(product.name || "");
      if (name && !productIdByName.has(name)) productIdByName.set(name, product.id);
    });
    const cutoff = Date.now() - COMMON_PRODUCTS_WINDOW_MS;
    const scores = new Map<string, { units: number; invoiceCount: number; latestSaleAt: number }>();

    invoices.forEach((invoice) => {
      const invoiceTs = Number(invoice.ts || 0);
      if (invoiceTs < cutoff || invoice.voidRequestStatus === "approved") return;
      if (terminal?.branchId && invoice.branchId !== terminal.branchId) return;
      const productsInInvoice = new Set<string>();
      (invoice.items || []).forEach((item) => {
        const explicitProductId = String(item.productId || "").trim();
        const productId = availableProductIds.has(explicitProductId)
          ? explicitProductId
          : productIdByName.get(normalize(item.name || ""));
        const units = Math.max(0, Number(item.qty || 0));
        if (!productId || units <= 0) return;
        const current = scores.get(productId) || { units: 0, invoiceCount: 0, latestSaleAt: 0 };
        current.units += units;
        current.latestSaleAt = Math.max(current.latestSaleAt, invoiceTs);
        scores.set(productId, current);
        productsInInvoice.add(productId);
      });
      productsInInvoice.forEach((productId) => {
        const current = scores.get(productId);
        if (current) current.invoiceCount += 1;
      });
    });

    return [...scores.entries()]
      .sort(([leftId, left], [rightId, right]) => (
        right.units - left.units
        || right.invoiceCount - left.invoiceCount
        || right.latestSaleAt - left.latestSaleAt
        || leftId.localeCompare(rightId)
      ))
      .slice(0, COMMON_PRODUCTS_LIMIT)
      .map(([productId]) => productId);
  }, [invoices, products, terminal?.branchId]);

  const filteredProducts = useMemo(() => {
    const q = normalize(query);
    const scoped = selectedCategory === "Favorites"
      ? commonProductIds.flatMap((productId) => {
        const product = products.find((item) => item.id === productId);
        return product ? [product] : [];
      })
      : selectedCategory === "All Products"
        ? products
        : products.filter((product) => (product.category || "Uncategorised") === selectedCategory);
    if (!q) return scoped;
    return scoped.filter((product) => {
      const haystack = [product.name, product.sku, product.barcode, product.category, ...(product.barcodes || [])].join(" ").toLowerCase();
      return haystack.includes(q);
    });
  }, [commonProductIds, products, query, selectedCategory]);

  const focusSearch = () => setTimeout(() => searchRef.current?.focus(), 20);

  function retainLatestDayClose(candidate: number | null | undefined) {
    const parsed = Number(candidate || 0);
    const current = Number(dayClosedAtRef.current || 0);
    const latest = Math.max(current, Number.isFinite(parsed) ? parsed : 0);
    dayClosedAtRef.current = latest > 0 ? latest : null;
    setDayClosedAt(dayClosedAtRef.current);
    return dayClosedAtRef.current;
  }

  function replaceDayClose(candidate: number | null | undefined) {
    const parsed = Number(candidate || 0);
    dayClosedAtRef.current = Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    setDayClosedAt(dayClosedAtRef.current);
    return dayClosedAtRef.current;
  }

  async function resetInvalidTerminalRegistration() {
    await clearTerminalCredentials();
    clearFingerprintTemplateCache();
    setTerminal(null);
    setAccount(null);
    setSessionToken("");
    setBranches([]);
    setProducts([]);
    setInvoices([]);
    setCashierJointDebts([]);
    setStockTransferRequests([]);
    setExpenseCategories(DEFAULT_CASHIER_EXPENSE_CATEGORIES);
    setBusinessDays([]);
    dayClosedAtRef.current = null;
    setDayClosedAt(null);
    resetCashierSessionUi();
    catalogSyncPending.current = false;
    setStatus("Terminal registration reset.");
    setError("This terminal is no longer registered. Enter a new activation code.");
  }

  useEffect(() => {
    loadTerminalCredentials().then((stored) => {
      const cached = loadCatalog();
      setBranches(cached.branches);
      setProducts(cached.products);
      setInvoices(cached.invoices);
      setCashierJointDebts(cached.cashierJointDebts);
      setStockTransferRequests(cached.stockTransferRequests);
      setExpenseCategories(cashierManagedExpenseCategories(cached.expenseCategories));
      setBusinessDays(cached.businessDays);
      retainLatestDayClose(cached.dayClosedAt);
      setLastSyncAt(cached.savedAt);
      if (stored) {
        markMpesaViewedThrough(stored, Number(cached.dayClosedAt || 0));
        setMpesaUnreadCount(0);
        setTerminal(stored);
        setStatus("Terminal registered.");
        refreshCatalog(stored);
      } else {
        setStatus("Register this terminal with an activation code.");
      }
    }).catch((err) => setError(String(err)));
  }, []);

  useEffect(() => {
    if (account) focusSearch();
  }, [account]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const handleOnline = () => setOnline(true);
    const handleOffline = () => setOnline(false);
    const handleResize = () => {
      if (window.innerWidth < 900) setLeftCollapsed(true);
    };
    handleResize();
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    window.addEventListener("resize", handleResize);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("resize", handleResize);
    };
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(LEFT_RAIL_COLLAPSED_KEY, leftCollapsed ? "1" : "0");
    } catch {
      // Local storage is best-effort. The layout still works without persistence.
    }
  }, [leftCollapsed]);

  useEffect(() => {
    updateStateRef.current = updateState;
  }, [updateState]);

  async function checkForUpdates(manual = false) {
    // Releases are manually approved and distributed after independent malware
    // scanning. Do not fetch or install binaries from an in-app manifest.
    setUpdatePrompt(null);
    setUpdateState("idle");
    setUpdateToastDismissed(false);
    if (manual) {
      setStatus("Desktop updates are installed manually by an administrator.");
      setLatestUpdateNotice(true);
    }
  }

  useEffect(() => {
    if (!account && updatePrompt && updateState === "ready") {
      setUpdateToastDismissed(true);
      setUpdateInstallOpen(true);
    }
  }, [account, updatePrompt, updateState]);

  useEffect(() => {
    if (restartWhenCartEmpty && updateState === "ready" && cartLines.length === 0) {
      void restartForUpdate();
    }
  }, [cartLines.length, restartWhenCartEmpty, updateState]);

  useEffect(() => {
    if (!terminal) return;
    let stopped = false;
    let checkingRepair = false;
    let receipt: { id: string; outcome: "completed" | "failed" } | undefined;
    const checkRepair = async () => {
      if (stopped || checkingRepair || !navigator.onLine || catalogSyncInFlight.current) return;
      checkingRepair = true;
      try {
        if (!receipt) {
          const { repair } = await cashierDeviceRepair(terminal);
          if (!repair || stopped || catalogSyncInFlight.current) return;
          const synced = repair.action === "cache-sync"
            ? await rebuildDeviceCache(terminal)
            : await refreshCatalog(terminal, { silent: true });
          receipt = { id: repair.id, outcome: synced ? "completed" : "failed" };
        }
        if (!stopped) {
          await cashierDeviceRepair(terminal, receipt);
          receipt = undefined;
        }
      } catch {
        // Retry outstanding work or its acknowledgement on the next poll.
      } finally {
        checkingRepair = false;
      }
    };
    const repairTimer = window.setInterval(checkRepair, 15_000);
    void checkRepair();
    const syncQuietly = () => refreshCatalog(terminal, { silent: true });
    const syncIfCatalogIsStale = () => {
      if (Date.now() - catalogLastRefreshAt.current >= CATALOG_RESUME_REFRESH_MS) {
        syncQuietly();
      }
    };
    let realtimeTimer: number | undefined;
    const scheduleRealtimeSync = (_change?: SyncVersionChange) => {
      // Realtime versions are global and do not identify the branch whose day
      // was closed. The branch-scoped catalog is the only carry-over authority.
      window.clearTimeout(realtimeTimer);
      realtimeTimer = window.setTimeout(syncQuietly, 150);
      setMpesaBadgeRefreshNonce((value) => value + 1);
    };
    const disconnectStream = connectSyncStream(terminal, scheduleRealtimeSync, setRealtimeState);
    const onFocus = () => syncIfCatalogIsStale();
    const onOnline = () => syncQuietly();
    const onVisibility = () => {
      if (document.visibilityState === "visible") syncIfCatalogIsStale();
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stopped = true;
      window.clearInterval(repairTimer);
      disconnectStream();
      window.clearTimeout(realtimeTimer);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [terminal?.uuid]);

  useEffect(() => {
    if (!terminal || !account || !sessionToken || mpesaOpen) return;
    let active = true;
    const refreshBadge = async () => {
      if (mpesaBadgeRequestInFlight.current || document.hidden || !navigator.onLine) return;
      mpesaBadgeRequestInFlight.current = true;
      try {
        const result = await listMpesaTransactions(sessionToken, terminal.branchId, { sort: "desc", limit: 100, offset: 0 });
        if (!active) return;
        const key = mpesaViewedKey(terminal);
        const viewedMarker = readMpesaViewedMarker(key);
        const latestMarker = newestMpesaMarker(result.transactions);
        if (!viewedMarker) {
          if (latestMarker) writeMpesaViewedMarker(key, latestMarker);
          setMpesaUnreadCount(0);
          return;
        }
        setMpesaUnreadCount(countUnreadMpesaTransactions(result.transactions, viewedMarker));
      } catch {
        // Notification polling is best-effort and must not interrupt sales.
      } finally {
        mpesaBadgeRequestInFlight.current = false;
      }
    };
    const refreshVisible = () => {
      if (!document.hidden && navigator.onLine) void refreshBadge();
    };
    void refreshBadge();
    // New M-Pesa activity is also signalled by the sync-version stream. This
    // fallback is deliberately infrequent so an unread badge cannot compete
    // with the checkout screen for network and main-thread time.
    const intervalId = window.setInterval(refreshVisible, MPESA_BADGE_REFRESH_MS);
    window.addEventListener("focus", refreshVisible);
    window.addEventListener("online", refreshVisible);
    document.addEventListener("visibilitychange", refreshVisible);
    return () => {
      active = false;
      window.clearInterval(intervalId);
      window.removeEventListener("focus", refreshVisible);
      window.removeEventListener("online", refreshVisible);
      document.removeEventListener("visibilitychange", refreshVisible);
    };
  }, [account?.id, mpesaBadgeRefreshNonce, mpesaOpen, sessionToken, terminal?.branchId, terminal?.uuid]);

  useScanner((barcode) => handleScan(barcode), Boolean(account) && scannerOn && !transferRequestOpen && !mpesaOpen);

  useEffect(() => {
    if (!account) return;
    const handler = (event: KeyboardEvent) => {
      if (event.key === "F2") {
        event.preventDefault();
        focusSearch();
      }
      if (event.key === "F4") {
        event.preventDefault();
        completeSale();
      }
      if (event.key === "F6") {
        event.preventDefault();
        if (cartLines.length && !pendingCheckout.current && !checkoutSubmitting.current) {
          setCart({});
          setCustomerName("");
          setStatus("Sale held. Start a new invoice when ready.");
        }
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setQuery("");
        focusSearch();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [account, cartLines.length, canCompleteSale, terminal]);

  useEffect(() => {
    if (!account) return;
    let timer: number | undefined;
    let endingSession = false;
    let lastActivityAt = Date.now();
    const expireSession = () => {
      if (endingSession) return;
      endingSession = true;
      if (timer) window.clearTimeout(timer);
      void handleLogout("inactivity");
    };
    const checkIdle = () => {
      if (endingSession) return;
      const remaining = CASHIER_INACTIVITY_LOGOUT_MS - (Date.now() - lastActivityAt);
      if (remaining <= 0) {
        expireSession();
        return;
      }
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(checkIdle, remaining);
    };
    const recordActivity = (event: Event) => {
      if (endingSession || event.isTrusted === false) return;
      if (Date.now() - lastActivityAt >= CASHIER_INACTIVITY_LOGOUT_MS) {
        expireSession();
        return;
      }
      lastActivityAt = Date.now();
      checkIdle();
    };
    const verifyActiveSession = () => {
      if (!document.hidden) checkIdle();
    };
    const activityEvents = ["mousemove", "mousedown", "keydown", "touchstart", "pointerdown", "wheel", "scroll"];
    checkIdle();
    activityEvents.forEach((eventName) => window.addEventListener(eventName, recordActivity, { passive: true }));
    window.addEventListener("focus", verifyActiveSession);
    window.addEventListener("pageshow", verifyActiveSession);
    document.addEventListener("visibilitychange", verifyActiveSession);
    return () => {
      if (timer) window.clearTimeout(timer);
      activityEvents.forEach((eventName) => window.removeEventListener(eventName, recordActivity));
      window.removeEventListener("focus", verifyActiveSession);
      window.removeEventListener("pageshow", verifyActiveSession);
      document.removeEventListener("visibilitychange", verifyActiveSession);
    };
  }, [account?.id, sessionToken]);

  async function refreshCatalog(nextTerminal = terminal, options: { silent?: boolean } = {}) {
    if (!nextTerminal) return false;
    if (catalogSyncInFlight.current) {
      catalogSyncPending.current = true;
      return false;
    }
    catalogSyncInFlight.current = true;
    let synced = false;
    try {
      do {
        catalogSyncPending.current = false;
        synced = false;
        try {
          if (!options.silent) setStatus("Syncing products...");
          const pulled = await pullCatalog(nextTerminal);
          const previousDayClosedAt = Number(dayClosedAtRef.current || 0);
          const effectiveDayClosedAt = replaceDayClose(pulled.dayClosedAt);
          if (effectiveDayClosedAt && effectiveDayClosedAt > previousDayClosedAt) {
            setDayCloseNoticeAt(effectiveDayClosedAt);
            markMpesaViewedThrough(nextTerminal, effectiveDayClosedAt);
            setMpesaUnreadCount(0);
          }
          const effectiveInvoices = pulled.invoices.map((invoice) => {
            const invoiceTs = Number(invoice.ts || 0);
            return effectiveDayClosedAt && invoiceTs > 0 && invoiceTs <= effectiveDayClosedAt && outstanding(invoice) > 0
              ? { ...invoice, carriedOver: true }
              : invoice;
          });
          setBranches(pulled.branches);
          setProducts(pulled.products);
          const availableProductIds = new Set(pulled.products.map((product) => product.id));
          setCart((current) => {
            const entries = Object.entries(current).filter(([productId]) => availableProductIds.has(productId));
            return entries.length === Object.keys(current).length ? current : Object.fromEntries(entries) as Record<string, CartLine>;
          });
          setInvoices(effectiveInvoices);
          setCashierJointDebts(pulled.cashierJointDebts);
          setStockTransferRequests(pulled.stockTransferRequests);
          setBusinessDays(pulled.businessDays);
          const currentExpenseCategories = cashierManagedExpenseCategories(pulled.expenseCategories);
          setExpenseCategories(currentExpenseCategories);
          setLastSyncAt(saveCatalog(
            pulled.branches,
            pulled.products,
            effectiveInvoices,
            pulled.cashierJointDebts,
            pulled.stockTransferRequests,
            currentExpenseCategories,
            pulled.businessDays,
            effectiveDayClosedAt
          ));
          catalogLastRefreshAt.current = Date.now();
          setStatus(`Connected. Synced ${pulled.products.length} products, ${effectiveInvoices.length} invoices and ${pulled.stockTransferRequests.length} transfer requests.`);
          setError("");
          synced = true;
        } catch (err) {
          if (isTerminalRegistrationError(err)) {
            await resetInvalidTerminalRegistration();
            return false;
          }
          if (!options.silent) setStatus("Using last cached catalog.");
          setError(String(err));
        }
      } while (catalogSyncPending.current);
      return synced;
    } finally {
      catalogSyncInFlight.current = false;
    }
  }

  async function rebuildDeviceCache(nextTerminal: TerminalCredentials) {
    // Replace the saved catalogue only after the cloud returns fresh data.
    clearTerminalSyncCache(nextTerminal);
    const refreshed = await refreshCatalog(nextTerminal, { silent: true });
    if (refreshed) clearFingerprintTemplateCache();
    return refreshed;
  }

  async function clearDeviceCache() {
    if (!terminal || clearingCache) return;
    if (!navigator.onLine) {
      setError("Connect to the internet before clearing the cashier cache.");
      return;
    }
    if (catalogSyncInFlight.current) {
      setStatus("Sync is already running. Try Clear cache once it finishes.");
      return;
    }
    setClearingCache(true);
    setStatus("Rebuilding the cashier cache from the cloud...");
    try {
      if (await rebuildDeviceCache(terminal)) {
        setStatus("Cache cleared. Catalogue refreshed from the cloud.");
      } else {
        setStatus("Cache refresh did not complete. Try again when connected.");
      }
    } finally {
      setClearingCache(false);
    }
  }

  async function handleScan(barcode: string) {
    setQuery(barcode);
    const local = products.find((product) => {
      const codes = [product.barcode, product.sku, ...(product.barcodes || [])].filter(Boolean).map((value) => normalize(String(value)));
      return codes.includes(normalize(barcode));
    });
    if (local) {
      if (addToCart(local)) setStatus(`Added ${local.name}`);
      focusSearch();
      return;
    }
    if (!terminal) return;
    try {
      const remote = await resolveBarcode(terminal, barcode);
      if (!remote) {
        setError("This product is not available in this branch.");
        focusSearch();
        return;
      }
      setProducts((current) => [...current.filter((item) => item.id !== remote.id), remote].sort((a, b) => a.name.localeCompare(b.name)));
      if (addToCart(remote)) setStatus(`Added ${remote.name}`);
    } catch (err) {
      setError(String(err));
    } finally {
      focusSearch();
    }
  }

  function addToCart(product: Product) {
    if (pendingCheckout.current || checkoutSubmitting.current) return false;
    const currentQty = cart[product.id]?.qty || 0;
    const blocked = productSaleBlockReason(pricedProduct(product), currentQty);
    if (blocked) {
      setError(takeaway && (product.takeawayPriceCents ?? 0) <= 0 && productStock(product) > currentQty
        ? `${product.name} has no takeaway price set.` : blocked);
      setStatus("Sale blocked.");
      setQuery("");
      focusSearch();
      return false;
    }
    setCart((current) => ({
      ...current,
      [product.id]: { product, qty: (current[product.id]?.qty || 0) + 1 }
    }));
    setQuery("");
    setError("");
    return true;
  }

  function changeQty(productId: string, delta: number) {
    if (pendingCheckout.current || checkoutSubmitting.current) return;
    setCart((current) => {
      const line = current[productId];
      if (!line) return current;
      const qty = line.qty + delta;
      if (qty <= 0) {
        const { [productId]: _removed, ...rest } = current;
        return rest;
      }
      const blocked = delta > 0 ? productSaleBlockReason(pricedProduct(productsById.get(productId) || line.product), qty - 1) : "";
      if (blocked) {
        setError(blocked);
        setStatus("Sale blocked.");
        return current;
      }
      setError("");
      return { ...current, [productId]: { ...line, qty } };
    });
    focusSearch();
  }

  function completeSale() {
    if (!terminal || !account || (!canCompleteSale && !pendingCheckout.current)) return;
    setCheckoutFingerprintOpen(true);
  }

  async function issueInvoiceAfterAuthorization(authorize: () => Promise<string | void>) {
    if (!terminal || !account || (!canCompleteSale && !pendingCheckout.current)) return;
    if (checkoutSubmitting.current) return;
    const pending = pendingCheckout.current;
    if (pending && (pending.terminalId !== terminal.uuid || pending.cashierId !== account.id)) {
      throw new Error("The previous checkout must be confirmed by the cashier who started it.");
    }
    setError("");
    const unavailable = !pending && cartLines.find((line) => productSaleBlockReason(line.product, line.qty - 1));
    if (unavailable) {
      setError(productSaleBlockReason(unavailable.product, unavailable.qty - 1));
      setStatus("Sale blocked by stock control.");
      focusSearch();
      return;
    }
    const receiptNumber = `RCP-${terminal.branchId.toUpperCase()}-${Date.now().toString().slice(-6)}`;
    const nextReceipt: Receipt = pending?.receipt || {
      number: receiptNumber,
      serviceType: takeaway ? "takeaway" : "dine_in",
      branchName: branch?.name || terminal.branchId,
      cashierName: account.name,
      customerName: sellingWithMpesa ? validSalePreview?.customerName || "Walk-in" : customerName.trim(),
      note: "",
      totalCents,
      ts: Date.now(),
      items: cartLines.map((line) => ({
        productId: line.product.id,
        name: line.product.name,
        qty: line.qty,
        priceCents: line.product.priceCents,
        unitCostCents: line.product.costCents
      }))
    };
    checkoutSubmitting.current = true;
    let sent = false;
    try {
      const activeToken = await authorize() || sessionToken;
      const paidRequest = pending?.paidRequest || (!pending && sellingWithMpesa && validSalePreview ? {
        requestId: crypto.randomUUID(), reference: saleCode, paymentMethod: "mpesa_receipt" as const,
        approvedPaymentCents: validSalePreview.paymentCents, customerName: nextReceipt.customerName,
        serviceType: nextReceipt.serviceType || "dine_in", items: nextReceipt.items
      } : undefined);
      const request = paidRequest ? undefined : pending?.request || prepareCheckout(terminal, account, nextReceipt);
      pendingCheckout.current = { terminalId: terminal.uuid, cashierId: account.id, receipt: nextReceipt, request, paidRequest };
      setStatus("Waiting for cloud confirmation…");
      sent = true;
      const paid = paidRequest ? await terminalMpesa(terminal, activeToken, "checkout", paidRequest) : null;
      const assignedReceiptNumber = paid?.number || await pushCheckout(terminal, request!);
      pendingCheckout.current = null;
      const issuedReceipt = { ...nextReceipt, number: assignedReceiptNumber,
        ...(paid ? { paidCents: paid.paidCents, customerName: paid.customerName || nextReceipt.customerName } : {}) };
      if (paid) {
        setPaidConfirmation(issuedReceipt);
        setMpesaBadgeRefreshNonce((value) => value + 1);
        setSaleCode("");
        setSalePreview(null);
      } else setReceipt(issuedReceipt);
      setLastReceipt(issuedReceipt);
      setCart({});
      setCustomerName("");
      setCheckoutFingerprintOpen(false);
      setStatus((paid ? "M-Pesa payment recorded for " : "Open invoice issued: ") + assignedReceiptNumber);
      refreshCatalog(terminal);
    } catch (err) {
      const uncertain = sent ? checkoutResultIsUncertain(err) : Boolean(pending);
      if (sent && !uncertain) pendingCheckout.current = null;
      const message = uncertain
        ? "Checkout is awaiting confirmation. Retry the same invoice to retrieve its cloud receipt."
        : `Checkout failed: ${String(err).replace(/^Error:\s*/, "")}`;
      setError(message);
      throw new Error(message);
    } finally {
      checkoutSubmitting.current = false;
      focusSearch();
    }
  }

  async function issueInvoiceAfterFingerprint() {
    if (!terminal || !account) return;
    await issueInvoiceAfterAuthorization(async () => {
      const verification = await verifyCashierFingerprint(terminal, account, sessionToken);
      if (verification.renewedSessionToken) {
        setSessionToken(verification.renewedSessionToken);
        if (verification.account) setAccount(verification.account);
        setStatus("Cashier session renewed.");
      }
      return verification.renewedSessionToken;
    });
  }

  async function issueInvoiceAfterSupervisorPin(pin: string) {
    if (!terminal || !account) return;
    await issueInvoiceAfterAuthorization(async () => {
      await verifyCheckoutWithSupervisorPin(terminal, account, sessionToken, pin);
    });
  }

  function resetCashierSessionUi() {
    setServiceType(undefined);
    setSalePayment("save");
    setSaleCode("");
    setSalePreview(null);
    setPaidConfirmation(null);
    setCart({});
    setCustomerName("");
    setReceipt(null);
    setLastReceipt(null);
    setCheckoutFingerprintOpen(false);
    setExpenseOpen(false);
    setMpesaOpen(false);
    setMpesaUnreadCount(0);
    setTransferRequestOpen(false);
    setStockCountOpen(false);
    setInvoiceListMode(null);
    setInvoiceDetail(null);
  }

  async function handleLogout(reason: "manual" | "inactivity" = "manual") {
    try {
      await logout(sessionToken);
    } finally {
      resetCashierSessionUi();
      clearFingerprintTemplateCache();
      setAccount(null);
      setSessionToken("");
      setStatus(reason === "inactivity" ? "Signed out after 15 minutes of inactivity." : "Signed out.");
    }
  }

  async function handleCloseApp() {
    if (cartLines.length && !window.confirm("Close VISIONPOS Cashier and discard the current sale?")) return;
    await invoke("close_app");
  }

  function restartForUpdate() {
    setStatus("Desktop updates are installed manually by an administrator.");
    setLatestUpdateNotice(true);
  }

  const updateModal = latestUpdateNotice
      ? <LatestUpdateModal version={APP_VERSION} onClose={() => setLatestUpdateNotice(false)} />
    : updatePrompt && updateInstallOpen
      ? <UpdatePromptModal update={updatePrompt} onClose={() => setUpdateInstallOpen(false)} />
    : null;

  if (!terminal) {
    return (
      <>
        <ActivationScreen
          onActivated={(next) => { clearFingerprintTemplateCache(); setTerminal(next); refreshCatalog(next); }}
          error={error}
          status={status}
          lastSyncAt={lastSyncAt}
          onClose={handleCloseApp}
          updateState={updateState}
          updateVersion={updatePrompt?.version}
          onCheckForUpdates={() => checkForUpdates(true)}
          onInstallUpdate={restartForUpdate}
        />
        {updateModal}
      </>
    );
  }

  if (!account) {
    return (
      <>
        <LoginScreen
          terminal={terminal}
          branch={branch}
          lastSyncAt={lastSyncAt}
          status={status}
          error={error}
          onClose={handleCloseApp}
          updateState={updateState}
          updateVersion={updatePrompt?.version}
          onCheckForUpdates={() => checkForUpdates(true)}
          onInstallUpdate={restartForUpdate}
          onCashierLogin={async (employeeNumber, pin) => {
            setError("");
            let result;
            try {
              result = await loginCashier(terminal, employeeNumber, pin);
            } catch (err) {
              if (isTerminalRegistrationError(err)) await resetInvalidTerminalRegistration();
              throw err;
            }
            resetCashierSessionUi();
            setAccount(result.account);
            setSessionToken(result.sessionToken);
            setStatus(`Signed in as ${result.account.name}.`);
            writeLastFingerprintUserId(terminal, result.account.id);
            void preloadCashierFingerprintTemplate(terminal, result.account.id);
            await refreshCatalog(terminal);
          }}
        />
        {updateModal}
      </>
    );
  }

  // Cashier terminals intentionally do not expose the web administration
  // workspace. Owner and admin work is performed on visionarypos.cloud,
  // leaving this app focused on cashiers and supervisor-approved operations.
  if (["owner", "admin"].includes(accountRole)) {
    return <main className="terminal-role-notice">
      <section>
        <span>VisionPOS Cashier</span>
        <h1>Use the admin website</h1>
        <p>This terminal is reserved for cashier and supervisor operations. Open <b>visionarypos.cloud</b> to use the owner or admin workspace.</p>
        <div>
          <a href="https://visionarypos.cloud" target="_blank" rel="noreferrer">Open admin website</a>
          <button type="button" onClick={() => { void handleLogout(); }}>Sign out</button>
        </div>
      </section>
    </main>;
  }

  return (
    <main className="workstation">
      <header className="topbar">
        <div className="brand"><span>V</span><strong>Vision<b>POS</b></strong></div>
        <div className="topmeta">
          <div
            className={"connectivity-pill " + (session.online ? "online" : "offline")}
            title={session.online ? "Internet connection active" : "No internet connection"}
          >
            <i />
            <span>{session.online ? "Online" : "Offline"}</span>
          </div>
          <div
            className="branch-pill online"
            title={(branch?.name || terminal.branchId) + " · " + terminal.terminalName}
          >
            <Building2 size={19} aria-hidden="true" /><div className="terminal-identity"><b>{branch?.name || terminal.branchId}</b><small>{terminal.terminalName}</small></div>
          </div>
          <div className="cashier-id"><b>{account.name}</b><span>{account.role || account.kind || "Cashier"}</span></div>
        </div>
      </header>

      <section className={"layout" + (leftCollapsed ? " left-collapsed" : "")}>
        <aside className="left-panel">
          {leftCollapsed ? (
            <>
              <button
                className="sidebar-menu-button"
                onClick={() => setLeftCollapsed(false)}
                aria-label="Open cashier sidebar"
                title="Open menu"
              >
                <Menu size={22} />
              </button>
              <div className="mini-sidebar">
                <button title={`Sales today: ${money(salesInvoiceTotal)}`}><FileText size={18} /><span>{money(salesInvoiceTotal)}</span></button>
                <button className="mini-badge-button" onClick={() => setInvoiceListMode("invoices")} title={`${currentOpenInvoices.length} open and ${overdueInvoices.length} overdue invoices`}>
                  <FileText size={18} />
                  {openInvoices.length > 0 && <b>{openInvoices.length}</b>}
                </button>
                <button onClick={() => setExpenseOpen(true)} title="Expense"><WalletCards size={18} /></button>
                <button className="mini-badge-button" onClick={() => setMpesaOpen(true)} title={mpesaUnreadCount > 0 ? `${mpesaUnreadCount} new M-Pesa transaction${mpesaUnreadCount === 1 ? "" : "s"}` : "Verify M-Pesa payment"}>
                  <Smartphone size={18} />
                  {mpesaUnreadCount > 0 && <b>{mpesaUnreadLabel}</b>}
                </button>
                <button className="mini-badge-button" onClick={() => setTransferRequestOpen(true)} title={`${pendingTransferRequestCount} stock transfers awaiting approval`}>
                  <ArrowLeftRight size={18} />
                  {pendingTransferRequestCount > 0 && <b>{pendingTransferRequestCount}</b>}
                </button>
                {canManageStockCounts && <button onClick={() => setStockCountOpen(true)} title="Supervisor stock count"><Boxes size={18} /></button>}
                <button className="mini-badge-button" onClick={() => setInvoiceListMode("debts")} title={`${cashierDebtCount} cashier debts`}>
                  <span className="info-dot">!</span>
                  {cashierDebtCount > 0 && <b>{cashierDebtCount}</b>}
                </button>
                <button onClick={() => lastReceipt ? setReceipt(lastReceipt) : setStatus("No receipt to reprint yet.")} title="Reprint receipt"><FileText size={18} /></button>
                <button className="mini-logout" onClick={() => handleLogout()} title="Logout"><LogOut size={18} /></button>
              </div>
            </>
          ) : (
          <>
          <div className="rail-header-row">
            <button
              className="sidebar-menu-button"
              onClick={() => setLeftCollapsed(true)}
              aria-label="Collapse cashier sidebar"
              title="Collapse menu"
            >
              <Menu size={22} />
            </button>
            <time dateTime={new Date(session.dateTime).toISOString()}>
              <span>{railDateLabel(session.dateTime)}</span>
              <b>{railTimeLabel(session.dateTime)}</b>
            </time>
          </div>

          <section className="rail-card rail-sales-card">
            <div className="rail-card-head">
              <span>Sales today</span>
              <strong>{money(salesInvoiceTotal)}</strong>
            </div>
            <div className="cashier-service-wallets" aria-label="Sales by service">
              <div className="dine-in"><span>Dine in sales</span><strong>{money(serviceSales.dine_in)}</strong></div>
              <div className="takeaway"><span>Take away sales</span><strong>{money(serviceSales.takeaway)}</strong></div>
            </div>
            <div className="rail-sales-chips">
              <button type="button" className="rail-chip paid cashier-paid-link" onClick={() => { setOpenPaidInvoices(true); setInvoiceListMode("invoices"); }}><b>{paidTodayCount}</b><span>Paid</span></button>
              <div className="rail-chip open"><b>{ordinaryOpenTodayCount}</b><span>Open</span></div>
              <div className="rail-chip pending"><b>{pendingTodayCount}</b><span>Pending</span></div>
            </div>
            {dayClosedAt && activeTodayInvoices.length === 0 && (
              <p className="rail-fresh-start">Fresh start - sell to fill this up.</p>
            )}
          </section>

          <section className="rail-card rail-open-card">
            <div className="rail-card-title">
              <h3>Today's open invoices</h3>
              <b>{openInvoicesToday.length}</b>
            </div>
            <div className="rail-invoice-list">
              {openInvoicesToday.length === 0 ? (
                <div className="rail-empty">
                  <FileText size={24} />
                  <b>No open invoices</b>
                  <span>Paid and closed invoices stay out of the cashier workspace.</span>
                </div>
              ) : openInvoicesToday.map((invoice) => {
                const label = invoiceCustomerLabel(invoice);
                const voidPending = isPendingVoidInvoice(invoice);
                return (
                  <button
                    className={"rail-invoice-row" + (voidPending ? " void-pending" : "")}
                    key={invoice.id}
                    onClick={() => setInvoiceDetail({ invoice, side: "left" })}
                    title={voidPending ? `Void pending for ${invoice.number}` : `Open ${invoice.number}`}
                  >
                    <span className="rail-avatar">{avatarInitial(label)}</span>
                    <span className="rail-invoice-main">
                      <b>{label}</b>
                      <small>{voidPending ? "Void pending - " : ""}{invoice.number} - opened {timeShort(invoice.ts)}</small>
                    </span>
                    <strong>{money(outstanding(invoice))}</strong>
                  </button>
                );
              })}
            </div>
            <div
              className="rail-open-footer"
              role="button"
              tabIndex={0}
              onClick={() => setInvoiceListMode("invoices")}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  setInvoiceListMode("invoices");
                }
              }}
              title="View all open and overdue invoices"
            >
              <span>{overdueInvoices.length > 0 ? `${overdueInvoices.length} overdue - view all` : "Open total - view all"}</span>
              <b>{money(openInvoiceTotal)}</b>
            </div>
          </section>
          <div
            className="card dark debt-card clickable-card rail-hidden"
            role="button"
            tabIndex={0}
            onClick={() => setInvoiceListMode("debts")}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                setInvoiceListMode("debts");
              }
            }}
          >
            <div className="card-head">
              <h3>Debt tracker</h3>
              <button
                className="text-link"
                onClick={(event) => {
                  event.stopPropagation();
                  setInvoiceListMode("debts");
                }}
              >
                View
              </button>
            </div>
            <div className="debt-line"><span>Invoice debt</span><b>{money(carriedDebtTotal)}</b></div>
            <div className="debt-line"><span>Inventory debt</span><b>{money(inventoryDebtTotal)}</b></div>
            <div className="debt-line debt-grand-total"><span>Total cashier debt</span><b>{money(debtTrackerTotal)}</b></div>
            <p>Assigned {money(inventoryDebtAccumulator.assignedCents)} - paid {money(inventoryDebtAccumulator.paidCents)}</p>
            <p>{carriedDebts.length} invoice debt{carriedDebts.length === 1 ? "" : "s"} - {inventoryDebtEntries.length} inventory debt{inventoryDebtEntries.length === 1 ? "" : "s"}</p>
            {carriedDebts.length === 0 && inventoryDebtEntries.length === 0 ? (
              <p>No cashier debts for your login.</p>
            ) : (
              <div className="debt-preview-list">
                {inventoryDebtEntries.slice(0, 2).map(({ debt, outstandingCents }) => (
                  <button
                    key={debt.id}
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      setInvoiceListMode("debts");
                    }}
                  >
                    <span><b>Missing inventory</b><small>{debt.stockCountCode}</small></span>
                    <strong>{money(outstandingCents)}</strong>
                  </button>
                ))}
                {carriedDebts.slice(0, Math.max(0, 3 - inventoryDebtEntries.length)).map((invoice) => (
                  <button
                    key={invoice.id}
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      setInvoiceListMode("debts");
                    }}
                  >
                    <span><b>{invoice.number}</b><small>{invoice.customerName || "Walk-in"}</small></span>
                    <strong>{money(outstanding(invoice))}</strong>
                  </button>
                ))}
              </div>
            )}
          </div>
          <section className="rail-quick-actions">
            <button onClick={() => setExpenseOpen(true)}><WalletCards size={18} />Expense</button>
            <button className="rail-action-badge" onClick={() => setMpesaOpen(true)}><Smartphone size={18} />M-Pesa{mpesaUnreadCount > 0 && <b>{mpesaUnreadLabel}</b>}</button>
            <button className="rail-action-badge" onClick={() => setTransferRequestOpen(true)}>
              <ArrowLeftRight size={18} />Transfer
              {pendingTransferRequestCount > 0 && <b>{pendingTransferRequestCount}</b>}
            </button>
            {canManageStockCounts && <button onClick={() => setStockCountOpen(true)}><Boxes size={18} />Stock count</button>}
            <button className="rail-action-badge" onClick={() => setInvoiceListMode("debts")}>
              <span className="info-dot">!</span>
              Debts
              {cashierDebtCount > 0 && <b>{cashierDebtCount}</b>}
            </button>
            <button onClick={() => lastReceipt ? setReceipt(lastReceipt) : setStatus("No receipt to reprint yet.")}><FileText size={18} />Reprint</button>
          </section>

          <footer className="rail-footer">
            <div className="rail-update-wrap">
              <button className="rail-update-status idle" onClick={() => checkForUpdates(true)}>
                <Check size={14} />
                {updateStatusLabel}
              </button>
              {updatePrompt && updateState === "ready" && (
                <button className="rail-update-pill" onClick={restartForUpdate}>Update</button>
              )}
            </div>
            <button className="rail-logout-small" onClick={() => handleLogout()}><LogOut size={15} />Logout</button>
          </footer>
          </>
          )}
        </aside>

        <section className="products-panel">
            <div className="search-row">
              <label className="searchbar">
                <Search size={24} />
                <input
                  ref={searchRef}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && filteredProducts[0]) addToCart(filteredProducts[0]);
                  }}
                  placeholder="Scan barcode or search product, SKU, or barcode..."
                  autoFocus
                />
              </label>
              <button className={"scanner-toggle" + (scannerOn ? " on" : "")} onClick={() => setScannerOn((value) => !value)}><Barcode size={20} />Scanner</button>
              <button type="button" className="scanner-toggle cashier-cache-button" disabled={clearingCache} onClick={clearDeviceCache}>
                <RefreshCw size={17} aria-hidden="true" />{clearingCache ? "Clearing…" : "Clear cache"}
              </button>
            </div>
            {canChooseService && <div className="cashier-service-choice" role="group" aria-label="Sale service">
              <button type="button" className="service-dine-in" aria-pressed={!takeaway} disabled={cartLines.length > 0}
                onClick={() => setServiceType("dine_in")}>Dine in</button>
              <button type="button" className="service-takeaway" aria-pressed={takeaway} disabled={cartLines.length > 0}
                onClick={() => setServiceType("takeaway")}>Take away</button>
            </div>}
            <div className="product-strip">
              <button
                className={"category-chip favorites" + (selectedCategory === "Favorites" ? " active" : "")}
                onClick={() => setSelectedCategory("Favorites")}
              >
                <Heart size={16} fill={selectedCategory === "Favorites" ? "currentColor" : "none"} />Favorites
              </button>
              {categories.map((category) => (
                <button
                  key={category}
                  className={"category-chip" + categoryAccentClass(category) + (selectedCategory === category ? " active" : "")}
                  onClick={() => setSelectedCategory(category)}
                >
                  {category === "All Products" ? <Grid2X2 size={16} /> : <Wine size={16} />}
                  {category}
                </button>
              ))}
              <small>F2 Search - F4 Checkout - F6 Hold - Esc Clear search</small>
            </div>
            <div className="product-grid">
              {filteredProducts.length === 0 && selectedCategory === "Favorites" && (
                <div className="product-grid-empty">
                  <Heart size={28} />
                  <b>{commonProductIds.length === 0 ? "No recent sales yet" : "No matching favorites"}</b>
                </div>
              )}
              {filteredProducts.map((catalogProduct) => {
                const product = pricedProduct(catalogProduct);
                const reservedQty = cart[product.id]?.qty || 0;
                const blocked = productSaleBlockReason(product, reservedQty);
                const actionLabel = productActionLabel(product, reservedQty, takeaway);
                const productName = String(product.name || "").trim()
                  || String(product.sku || product.barcode || "").trim()
                  || "Unnamed product";
                return (
                  <button
                    className={"product-card" + (blocked ? " is-blocked" : "")}
                    key={product.id}
                    aria-disabled={Boolean(blocked)}
                    title={blocked || undefined}
                    onClick={() => addToCart(catalogProduct)}
                  >
                    <span className="product-name" title={productName}>{productName}</span>
                    <b className="product-price">{product.priceCents > 0 ? money(product.priceCents) : "Price not set"}</b>
                    <span className="product-sku">SKU {product.sku || product.barcode || "No code"}</span>
                    <span className={"product-stock-row " + productStatusClass(product, reservedQty)}>
                      <i />
                      <b>{productStockLabel(product, reservedQty)}</b>
                    </span>
                    <span className={"product-action " + (blocked ? "blocked" : "available")}>{actionLabel}</span>
                  </button>
                );
              })}
            </div>
        </section>

        <aside className="cart-panel">
          <div className="cart-head">
            <div>
              <h2>Cart</h2>
              <span>{itemCount} item{itemCount === 1 ? "" : "s"}</span>
            </div>
          </div>
          <div className="cart-lines">
            {cartLines.length === 0 && (
              <div className="cart-empty-state">
                <ShoppingCart size={26} />
                <b>Cart is empty</b>
                <span>Scan or tap a product</span>
              </div>
            )}
            {cartLines.map((line) => (
              <div className="cart-line" key={line.product.id}>
                <div><b>{line.product.name}</b><span>{line.qty} x {money(line.product.priceCents)}</span></div>
                <div className="qty"><button onClick={() => changeQty(line.product.id, -1)}>-</button><b>{line.qty}</b><button onClick={() => changeQty(line.product.id, 1)}>+</button></div>
                <strong>{money(line.qty * line.product.priceCents)}</strong>
              </div>
            ))}
          </div>
          {capeTownPaymentEnabled && <div className="cashier-sale-modes" aria-label="Checkout action">
            <button type="button" aria-pressed={!sellingWithMpesa} disabled={Boolean(pendingCheckout.current)} onClick={() => setSalePayment("save")}>Save</button>
            <button type="button" className="cashier-sell-mode" aria-pressed={sellingWithMpesa} disabled={Boolean(pendingCheckout.current)} onClick={() => setSalePayment("sell")}>Sell via M-Pesa</button>
          </div>}
          {sellingWithMpesa ? <div className="cashier-sale-code">
            <label htmlFor="cashier-sale-mpesa-code">M-Pesa code</label>
            <input id="cashier-sale-mpesa-code" placeholder="Last 4 characters" maxLength={4} value={saleCode}
              disabled={Boolean(pendingCheckout.current)} onChange={(event) => {
                setSalePreview(null); setSaleCodeError(""); setSaleCode(event.target.value.replace(/[^a-z0-9]/gi, "").toUpperCase());
              }} />
            {validSalePreview && <p role="status">{validSalePreview.customerName || "Walk-in"} · {money(validSalePreview.paymentCents)} received · {money(totalCents - validSalePreview.paymentCents)} due</p>}
            {saleCodeError && <p className="cashier-sale-code-error" role="alert"><X size={16} /> {saleCodeError}</p>}
          </div> : <>
          <label>Customer name / ID <em>*</em></label>
          <input value={customerName} onChange={(event) => setCustomerName(event.target.value)} placeholder="Required - name, phone or ID" />
          {creditLocked && (
            <div className="credit-lock-warning" role="alert">
              <b>Owes {money(customerOutstandingDebt)} &middot; {customerDebtInvoices.length} open invoice{customerDebtInvoices.length === 1 ? "" : "s"}</b>
              <span>No new invoice until existing debt is cleared by a supervisor.</span>
            </div>
          )}
          </>}
          <div className="subtotal"><span>Subtotal</span><b>{money(totalCents)}</b></div>
          <div className="total-row"><span>Total</span><strong>{money(totalCents)}</strong></div>
          <button className={"checkout" + (sellingWithMpesa ? " cashier-sell-confirm" : "")} disabled={!canCompleteSale && !pendingCheckout.current} onClick={completeSale}><Check size={21} />{pendingCheckout.current ? "Retry checkout" : sellingWithMpesa ? "Confirm M-Pesa sale" : "Save invoice"} <span>F4</span></button>
          <div className="cart-actions">
            <button disabled={Boolean(pendingCheckout.current) || !cartLines.length || creditLocked} onClick={() => { setCart({}); setCustomerName(""); setStatus("Sale held. Start a new invoice when ready."); }}>Hold</button>
            <button disabled={Boolean(pendingCheckout.current) || (!cartLines.length && !customerName)} onClick={() => { setCart({}); setCustomerName(""); setQuery(""); focusSearch(); }}>Clear</button>
          </div>
          {!sellingWithMpesa && cartLines.length > 0 && !customerName.trim() && <p className="hint">Enter a customer name / identifier to issue the invoice.</p>}
        </aside>
      </section>
      {paidConfirmation && <div className="cashier-sale-success" role="status"><span><Check size={48} /></span>
        <strong>{paidConfirmation.paidCents === paidConfirmation.totalCents ? "Sale complete" : "Part payment received"}</strong></div>}
      {!session.online && (
        <div className="offline-body-blocker" role="alert" aria-live="assertive">
          <section>
            <WifiOff size={34} />
            <h2>No internet connection</h2>
            <p>VisionPOS needs to be online to sell. Reconnect to continue - nothing is lost.</p>
            <span><i /> Auto-retrying connection...</span>
          </section>
        </div>
      )}
      {dayCloseNoticeAt && (
        <div className="day-close-notice" role="status">
          <Server size={19} />
          <span>Day closed by supervisor at {timeShort(dayCloseNoticeAt)}. New day started.</span>
          <button onClick={() => setDayCloseNoticeAt(null)} aria-label="Dismiss day close notice"><X size={16} /></button>
        </div>
      )}

      {receipt && <ReceiptPreview receipt={receipt} onClose={() => setReceipt(null)} />}
      {checkoutFingerprintOpen && account && (
        <FingerprintCheckoutPrompt
          cashierName={account.name}
          onClose={() => { setCheckoutFingerprintOpen(false); focusSearch(); }}
          onConfirm={issueInvoiceAfterFingerprint}
          onSupervisorConfirm={issueInvoiceAfterSupervisorPin}
        />
      )}
      {updateModal}
      {updatePrompt && updateState === "ready" && !updateToastDismissed && (
        <UpdateReadyToast
          version={updatePrompt.version}
          cartBlocked={cartLines.length > 0}
          queued={restartWhenCartEmpty}
          onLater={() => setUpdateToastDismissed(true)}
          onRestart={restartForUpdate}
        />
      )}
      {expenseOpen && terminal && account && (
        <Drawer side="left" onClose={() => { setExpenseOpen(false); focusSearch(); }} labelledBy="expense-sheet-title">
          <ExpenseModal
            cashierName={account.name}
            categories={expenseCategories}
            onClose={() => { setExpenseOpen(false); focusSearch(); }}
            onSave={async (expense) => {
              setError("");
              await pushExpense(terminal, account, expense);
              setStatus(expense.amountCents > 50000 ? "Expense sent for supervisor approval." : "Expense recorded.");
              setExpenseOpen(false);
              await refreshCatalog(terminal);
              focusSearch();
            }}
          />
        </Drawer>
      )}
      {mpesaOpen && terminal && account && sessionToken && (
        <Drawer side="left" onClose={() => { setMpesaOpen(false); focusSearch(); }} labelledBy="cashier-mpesa-title">
          <CashierMpesaView
            branchId={terminal.branchId}
            branchName={branch?.name || terminal.branchId}
            sessionToken={sessionToken}
            businessDays={businessDays}
            dayClosedAt={dayClosedAt}
            onTransactionsViewed={markMpesaTransactionsViewed}
            onClose={() => { setMpesaOpen(false); focusSearch(); }}
          />
        </Drawer>
      )}
      {transferRequestOpen && terminal && account && (
        <Drawer side="left" onClose={() => { setTransferRequestOpen(false); focusSearch(); }} labelledBy="transfer-request-title">
          <StockTransferRequestView
            branchName={branch?.name || terminal.branchId}
            sourceBranchId={terminal.branchId}
            branches={branches}
            products={products}
            requests={myTransferRequests}
            onClose={() => { setTransferRequestOpen(false); focusSearch(); }}
            onSave={async (request) => {
              setError("");
              await requestStockTransfer(terminal, account, request);
              setStatus("Stock transfer request sent for admin or supervisor approval.");
              await refreshCatalog(terminal, { silent: true });
            }}
          />
        </Drawer>
      )}
      {stockCountOpen && terminal && account && canManageStockCounts && (
        <Drawer side="left" modal showClose={false} variant="stock-count-drawer" onClose={() => { setStockCountOpen(false); focusSearch(); }} labelledBy="terminal-stock-count-title">
          <SupervisorStockCountView
            terminal={terminal}
            account={account}
            sessionToken={sessionToken}
            branchName={branch?.name || terminal.branchId}
            fridgeProductIds={branch?.fridgeProductIds}
            products={products}
            onClose={() => { setStockCountOpen(false); focusSearch(); }}
            onApply={async (rows) => {
              const result = await applySupervisorStockCount(sessionToken, account, terminal.branchId, rows);
              setStatus(`Stock count saved at ${formatBusinessDateTime(result.committedAt)}. ${result.changes} adjustment${result.changes === 1 ? "" : "s"} synced.${result.automaticDebtCreated ? " A reversible shortage debt was created." : ""}`);
              await refreshCatalog(terminal, { silent: true });
            }}
          />
        </Drawer>
      )}
      {invoiceListMode && (
        <Drawer side="left" onClose={() => { setInvoiceListMode(null); setOpenPaidInvoices(false); focusSearch(); }} labelledBy="debts-center-title">
          <DebtsCenterView
            mode={invoiceListMode}
            initialPaid={openPaidInvoices}
            allInvoices={businessDayInvoices}
            carriedDebts={carriedDebts}
            inventoryDebts={inventoryDebtEntries}
            carriedTotalCents={carriedDebtTotal}
            inventoryTotalCents={inventoryDebtTotal}
            businessDays={businessDays}
            dayClosedAt={dayClosedAt}
            onSelect={(invoice) => {
              setInvoiceListMode(null);
              setOpenPaidInvoices(false);
              setInvoiceDetail({ invoice, side: "left" });
            }}
          />
        </Drawer>
      )}
      {invoiceDetail && (
        <InvoiceDetailSlideOver
          invoice={invoices.find((item) => item.id === invoiceDetail.invoice.id) || invoiceDetail.invoice}
          side={invoiceDetail.side}
          sessionToken={sessionToken}
          account={account}
          dayClosedAt={dayClosedAt}
          cashierName={account.name}
          branchName={branch?.name || terminal.branchId}
          terminal={capeTownPaymentEnabled ? terminal : undefined}
          onCashierPayment={(saved) => {
            const next = { ...invoiceDetail.invoice, customerName: saved.customerName || invoiceDetail.invoice.customerName,
              paidCents: saved.paidCents, status: saved.paidCents >= saved.totalCents ? "paid" : "open",
              carriedOver: saved.paidCents >= saved.totalCents ? false : invoiceDetail.invoice.carriedOver };
            setInvoices((current) => current.map((invoice) => invoice.id === next.id ? next : invoice));
            setInvoiceDetail((current) => current?.invoice.id === next.id ? { ...current, invoice: next } : current);
            setStatus("M-Pesa payment recorded for " + saved.number + ".");
            setMpesaBadgeRefreshNonce((value) => value + 1);
            void refreshCatalog(terminal, { silent: true });
          }}
          onReprint={(invoice, cashDepositOffsets) => {
            const nextReceipt: Receipt = {
              number: invoice.number,
              serviceType: invoice.serviceType,
              branchName: branch?.name || terminal.branchId,
              cashierName: invoice.cashierName || account.name,
              customerName: invoiceCustomerLabel(invoice),
              note: invoice.note,
              totalCents: invoice.totalCents,
              items: (invoice.items || []).map((item) => ({
                productId: item.productId || item.name,
                name: item.name,
                qty: item.qty,
                priceCents: item.priceCents
              })),
              ts: invoice.ts || Date.now(),
              cashDepositOffsets
            };
            setInvoiceDetail(null);
            setReceipt(nextReceipt);
            setStatus(`Ready to reprint ${invoice.number}.`);
          }}
          onSaveNote={async (invoice, note) => {
            if (!terminal || !account) return;
            await patchInvoiceNote(terminal, account, invoice, note);
            setInvoices((current) => current.map((item) => item.id === invoice.id ? { ...item, note } : item));
            setInvoiceDetail((current) => current && current.invoice.id === invoice.id ? {
              ...current,
              invoice: { ...current.invoice, note }
            } : current);
            setStatus(`Open note saved for ${invoice.number}.`);
            void refreshCatalog(terminal, { silent: true });
          }}
          onRequestVoid={async (invoice, reason) => {
            if (!terminal || !account) return;
            if (capeTownPaymentEnabled) {
              await terminalMpesa(terminal, sessionToken, "void-request", { invoiceId: invoice.id, reason });
            } else {
              await requestInvoiceVoid(terminal, account, invoice, reason);
            }
            const pendingInvoice = {
              ...invoice,
              voidRequestStatus: "pending" as const,
              voidReason: reason
            };
            setInvoices((current) => current.map((item) => item.id === invoice.id ? pendingInvoice : item));
            setInvoiceDetail((current) => current && current.invoice.id === invoice.id ? {
              ...current,
              invoice: pendingInvoice
            } : current);
            setStatus(`Void request sent for ${invoice.number}. Awaiting supervisor approval.`);
            void refreshCatalog(terminal, { silent: true });
          }}
          onSettleMpesa={async (invoice, transaction, amountCents) => {
            if (!terminal || !account) throw new Error("management_session_required");
            const result = await settleInvoiceWithVerifiedMpesa(sessionToken, account, invoice, transaction, amountCents);
            const nextInvoice: Invoice = {
              ...invoice,
              paidCents: result.paidCents,
              status: result.paidCents >= invoice.totalCents ? "paid" : "open",
              carriedOver: result.paidCents >= invoice.totalCents ? false : invoice.carriedOver
            };
            setInvoices((current) => current.map((item) => item.id === invoice.id ? nextInvoice : item));
            setInvoiceDetail((current) => current && current.invoice.id === invoice.id ? {
              ...current,
              invoice: nextInvoice
            } : current);
            setStatus(`${money(amountCents)} M-Pesa payment recorded for ${invoice.number}.`);
            void refreshCatalog(terminal, { silent: true });
            return result;
          }}
          onClose={() => {
            setInvoiceDetail(null);
            focusSearch();
          }}
        />
      )}
    </main>
  );
}

function ManagementTerminalWorkspace({
  terminal,
  account,
  sessionToken,
  branchName,
  invoices,
  products,
  branches,
  businessDays,
  dayClosedAt,
  online,
  lastSyncAt,
  onRefresh,
  onLogout,
  onSettleMpesa,
  onApplyStockCount
}: {
  terminal: TerminalCredentials;
  account: Account;
  sessionToken: string;
  branchName: string;
  invoices: Invoice[];
  products: Product[];
  branches: Branch[];
  businessDays: BusinessDayPeriod[];
  dayClosedAt: number | null;
  online: boolean;
  lastSyncAt?: number;
  onRefresh: (branchId?: string) => Promise<void>;
  onLogout: () => void;
  onSettleMpesa: (invoice: Invoice, transaction: MpesaTransaction, amountCents: number) => Promise<{ paidCents: number; settledAt: number }>;
  onApplyStockCount: (branchId: string, rows: Array<{ productId: string; productName: string; previousQty: number; countedQty: number; fridgeQty: number | null; shelvesQty: number | null }>, startedAt: number) => Promise<void>;
}) {
  const [query, setQuery] = useState("");
  const [invoiceFilter, setInvoiceFilter] = useState<"all" | "open" | "partial" | "paid" | "debts">("all");
  const [cashierFilter, setCashierFilter] = useState("all");
  const [businessPeriod, setBusinessPeriod] = useState<"all" | "current">("all");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [oldestFirst, setOldestFirst] = useState(false);
  const [selectedInvoice, setSelectedInvoice] = useState<Invoice | null>(null);
  const [activeView, setActiveView] = useState<"invoices" | "mpesa" | "stock-count" | "transfers" | "purchases">("invoices");
  const [selectedBranchId, setSelectedBranchId] = useState(terminal.branchId);
  const [branchLoading, setBranchLoading] = useState(false);
  const managementCatalogLoaded = useRef(false);
  const selectedBranch = branches.find((entry) => entry.id === selectedBranchId);
  const selectedBranchName = selectedBranch?.name || (selectedBranchId === terminal.branchId ? branchName : selectedBranchId);
  const cashierNames = useMemo(() => [...new Set(invoices.filter((invoice) => invoice.branchId === selectedBranchId).map((invoice) => invoice.cashierName || "Unknown cashier"))].sort(), [invoices, selectedBranchId]);

  useEffect(() => {
    if (managementCatalogLoaded.current) return;
    managementCatalogLoaded.current = true;
    void onRefresh(selectedBranchId);
  }, [onRefresh, selectedBranchId]);

  async function changeManagementBranch(nextBranchId: string) {
    if (!nextBranchId || nextBranchId === selectedBranchId || branchLoading) return;
    setBranchLoading(true);
    setSelectedBranchId(nextBranchId);
    setSelectedInvoice(null);
    setCashierFilter("all");
    setQuery("");
    try {
      await onRefresh(nextBranchId);
    } finally {
      setBranchLoading(false);
    }
  }

  const filteredInvoices = useMemo(() => invoices
    .filter((invoice) => invoice.branchId === selectedBranchId)
    .filter((invoice) => invoice.voidRequestStatus !== "approved")
    .filter((invoice) => {
      const due = outstanding(invoice) > 0;
      const paid = !due;
      const partial = due && Number(invoice.paidCents || 0) > 0;
      const debt = due && (Boolean(invoice.carriedOver) || isOverdueOpenInvoice(invoice));
      return invoiceFilter === "all" || (invoiceFilter === "open" && due) || (invoiceFilter === "partial" && partial) || (invoiceFilter === "paid" && paid) || (invoiceFilter === "debts" && debt);
    })
    .filter((invoice) => cashierFilter === "all" || (invoice.cashierName || "Unknown cashier") === cashierFilter)
    .filter((invoice) => businessPeriod !== "current" || Number(invoice.ts || 0) >= (Number(dayClosedAt || 0) || Date.parse(businessDateTimeBoundary(`${businessDateValue()}T00:00`, "start"))))
    .filter((invoice) => !query.trim() || invoiceSearchText(invoice).includes(query.trim().toLowerCase()))
    .filter((invoice) => !fromDate || new Date(Number(invoice.ts || 0)).toISOString().slice(0, 10) >= fromDate)
    .filter((invoice) => !toDate || new Date(Number(invoice.ts || 0)).toISOString().slice(0, 10) <= toDate)
    .sort((a, b) => oldestFirst ? Number(a.ts || 0) - Number(b.ts || 0) : Number(b.ts || 0) - Number(a.ts || 0)), [businessPeriod, cashierFilter, dayClosedAt, fromDate, invoiceFilter, invoices, oldestFirst, query, selectedBranchId, toDate]);
  const openInvoices = filteredInvoices.filter((invoice) => outstanding(invoice) > 0);
  const balanceDue = openInvoices.reduce((sum, invoice) => sum + outstanding(invoice), 0);

  return <main className="management-workspace">
    <header className="management-topbar">
      <div className="brand"><span>V</span><strong>Vision<b>POS</b></strong></div>
      <div className="management-terminal-meta">
        <span className={online ? "management-online" : "management-offline"}><i />{online ? "Online" : "Offline"}</span>
        <span><Building2 size={17} />{selectedBranchName}</span>
        <span>{account.name} · {account.role || "admin"}</span>
        <button type="button" onClick={onLogout}><LogOut size={16} />Sign out</button>
      </div>
    </header>

    <section className="management-content">
      <nav className="management-commandbar" aria-label="Branch operations">
        <div className="management-branch-identity">
          <span><Building2 size={18} /></span>
          <label><small>Branch operations</small><select value={selectedBranchId} disabled={branchLoading} onChange={(event) => { void changeManagementBranch(event.target.value); }}>{branches.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}</select></label>
        </div>
        <div className="management-command-tabs" role="tablist" aria-label="Management workspace">
          <button type="button" role="tab" aria-selected={activeView === "invoices"} className={activeView === "invoices" ? "active" : ""} onClick={() => setActiveView("invoices")}><FileText size={17} />Invoices</button>
          <button type="button" role="tab" aria-selected={activeView === "mpesa"} className={activeView === "mpesa" ? "active" : ""} onClick={() => setActiveView("mpesa")}><Smartphone size={17} />M-Pesa</button>
          <button type="button" role="tab" aria-selected={activeView === "stock-count"} className={activeView === "stock-count" ? "active" : ""} onClick={() => setActiveView("stock-count")}><Boxes size={17} />Stock count</button>
          <button type="button" role="tab" aria-selected={activeView === "transfers"} className={activeView === "transfers" ? "active" : ""} onClick={() => setActiveView("transfers")}><ArrowLeftRight size={17} />Transfers</button>
          <button type="button" role="tab" aria-selected={activeView === "purchases"} className={activeView === "purchases" ? "active" : ""} onClick={() => setActiveView("purchases")}><WalletCards size={17} />Purchases</button>
        </div>
        <button type="button" className="management-refresh" disabled={branchLoading} onClick={() => { void onRefresh(selectedBranchId); }}><RefreshCw size={16} />{branchLoading ? "Loading" : "Sync"}</button>
      </nav>

      {activeView === "invoices" && <section className="management-invoice-panel">
        <div className="management-invoice-head">
          <div><span>Invoice clearing</span><h2>All {selectedBranchName} cashier invoices</h2><p>{openInvoices.length} open · {money(balanceDue)} due</p></div>
          <label><Search size={17} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search receipt, customer, cashier, or code" /></label>
        </div>
        <div className="management-filters">
          <div className="management-filter-tabs" role="group" aria-label="Invoice status">
            {(["all", "open", "partial", "paid", "debts"] as const).map((filter) => <button type="button" key={filter} className={invoiceFilter === filter ? "active" : ""} onClick={() => setInvoiceFilter(filter)}>{filter === "all" ? "All" : filter === "partial" ? "Part paid" : filter[0].toUpperCase() + filter.slice(1)}</button>)}
          </div>
          <select value={businessPeriod} onChange={(event) => setBusinessPeriod(event.target.value as "all" | "current")} aria-label="Business day"><option value="all">All dates</option><option value="current">Current business day</option></select>
          <select value={cashierFilter} onChange={(event) => setCashierFilter(event.target.value)}><option value="all">All cashiers</option>{cashierNames.map((name) => <option key={name} value={name}>{name}</option>)}</select>
          <label>From<input type="date" value={fromDate} onChange={(event) => setFromDate(event.target.value)} /></label>
          <label>To<input type="date" value={toDate} onChange={(event) => setToDate(event.target.value)} /></label>
          <button type="button" className="management-sort" onClick={() => setOldestFirst((value) => !value)}>{oldestFirst ? "Oldest first" : "Newest first"}</button>
          <button type="button" className="management-clear-filters" onClick={() => { setInvoiceFilter("all"); setCashierFilter("all"); setBusinessPeriod("all"); setFromDate(""); setToDate(""); setQuery(""); }}>Clear</button>
        </div>
        <div className="management-invoice-list">
          {filteredInvoices.length === 0 ? <div className="management-empty">No invoices match these filters.</div> : filteredInvoices.map((invoice) => (
            <button type="button" key={invoice.id} className="management-invoice-row" onClick={() => setSelectedInvoice(invoice)}>
              <span><b>{invoice.number}</b><small>{invoiceCustomerLabel(invoice)} · {invoice.cashierName || "Cashier"}</small></span>
              <time>{invoiceDate(invoice)}</time>
              <strong>{money(outstanding(invoice))}</strong>
              <em>Clear</em>
            </button>
          ))}
        </div>
        <footer>Last branch sync: {syncLabel(lastSyncAt)}</footer>
      </section>}
      {activeView === "mpesa" && <section className="management-tool-panel management-mpesa-panel">
        <CashierMpesaView branchId={selectedBranchId} branchName={selectedBranchName} sessionToken={sessionToken} businessDays={businessDays} dayClosedAt={dayClosedAt} onTransactionsViewed={() => {}} onClose={() => setActiveView("invoices")} />
      </section>}
      {activeView === "stock-count" && <section className="management-tool-panel management-stock-count-panel">
        <SupervisorStockCountView terminal={terminal} account={account} sessionToken={sessionToken} branchName={selectedBranchName} fridgeProductIds={selectedBranch?.fridgeProductIds} products={products} onClose={() => setActiveView("invoices")} onApply={(rows, startedAt) => onApplyStockCount(selectedBranchId, rows, startedAt)} />
      </section>}
      {activeView === "transfers" && <section className="management-tool-panel management-transfer-panel">
        <StockTransferRequestView branchName={selectedBranchName} sourceBranchId={selectedBranchId} branches={branches} products={products} requests={[]} onClose={() => setActiveView("invoices")} onSave={async (request) => {
          await requestStockTransfer(terminal, account, request, { sessionToken, branchId: selectedBranchId });
          await onRefresh(selectedBranchId);
          setActiveView("invoices");
        }} />
      </section>}
      {activeView === "purchases" && <section className="management-tool-panel management-purchase-panel">
        <PurchaseReceivingView branchName={selectedBranchName} products={products} onClose={() => setActiveView("invoices")} onReceive={async (purchase) => {
          await receiveTerminalPurchase(sessionToken, selectedBranchId, account, purchase);
          await onRefresh(selectedBranchId);
        }} />
      </section>}
    </section>

    {selectedInvoice && <InvoiceDetailSlideOver invoice={selectedInvoice} side="left" sessionToken={sessionToken} account={account} dayClosedAt={dayClosedAt} cashierName={account.name} branchName={selectedBranchName} managementOnly onReprint={() => {}} onSaveNote={async () => {}} onRequestVoid={async () => {}} onSettleMpesa={onSettleMpesa} onClose={() => setSelectedInvoice(null)} />}
  </main>;
}

function mpesaDateBoundary(value: string, edge: "start" | "end" = "start") {
  return businessDateTimeBoundary(value, edge);
}

function PurchaseReceivingView({
  branchName,
  products,
  onClose,
  onReceive
}: {
  branchName: string;
  products: Product[];
  onClose: () => void;
  onReceive: (purchase: { supplierName: string; items: Array<{ productId: string; productName: string; qty: number; unitCostCents: number }> }) => Promise<void>;
}) {
  const [supplierName, setSupplierName] = useState("");
  const [query, setQuery] = useState("");
  const [lines, setLines] = useState<Array<{ productId: string; productName: string; qty: string; unitCost: string }>>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const visibleProducts = useMemo(() => {
    const term = normalize(query);
    return products.filter((product) => !term || [product.name, product.sku, product.barcode, ...(product.barcodes || [])]
      .filter(Boolean).some((value) => normalize(String(value)).includes(term))).slice(0, 12);
  }, [products, query]);
  const totalCents = lines.reduce((sum, line) => sum + Math.max(0, Number(line.qty) || 0) * Math.round(Math.max(0, Number(line.unitCost) || 0) * 100), 0);

  function addProduct(product: Product) {
    setLines((current) => current.some((line) => line.productId === product.id) ? current : [...current, {
      productId: product.id,
      productName: product.name,
      qty: "1",
      unitCost: ""
    }]);
  }

  async function receive() {
    const items = lines.map((line) => ({
      productId: line.productId,
      productName: line.productName,
      qty: Math.floor(Number(line.qty)),
      unitCostCents: Math.round(Number(line.unitCost) * 100)
    })).filter((line) => line.productId && Number.isInteger(line.qty) && line.qty > 0 && Number.isInteger(line.unitCostCents) && line.unitCostCents >= 0);
    if (!items.length) {
      setMessage("Add at least one product with a whole quantity and buying cost.");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      await onReceive({ supplierName, items });
      setLines([]);
      setSupplierName("");
      setQuery("");
      setMessage("Purchase received and stock updated across the branch.");
    } catch (error) {
      setMessage(String(error).replace(/^Error:\s*/, ""));
    } finally {
      setBusy(false);
    }
  }

  return <section className="purchase-receive" aria-labelledby="terminal-purchases-title">
    <header className="management-tool-head">
      <div><span>Purchases</span><h2 id="terminal-purchases-title">New purchase</h2><p>{branchName} · build the delivery first, then receive it once into the shared stock ledger.</p></div>
      <button type="button" className="management-close-tool" onClick={onClose}><X size={17} />Close</button>
    </header>
    {message && <div className="purchase-receive-message" role="status">{message}</div>}
    <div className="purchase-receive-form">
      <label>Supplier<input value={supplierName} onChange={(event) => setSupplierName(event.target.value)} placeholder="Supplier name" maxLength={100} /></label>
      <label>Find product<span className="purchase-product-search"><Search size={17} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search product, SKU, or barcode" autoFocus /></span></label>
    </div>
    {query.trim() && <div className="purchase-product-results" aria-label="Matching products">
      {visibleProducts.length === 0 ? <div className="purchase-product-empty">No products match “{query}”.</div> : visibleProducts.map((product) => <button type="button" key={product.id} onClick={() => addProduct(product)} disabled={lines.some((line) => line.productId === product.id)}>
        <span><b>{product.name}</b><small>{product.sku || product.barcode || "No SKU"} · {productStock(product)} on hand</small></span><Plus size={17} />
      </button>)}
    </div>}
    <div className="purchase-lines">
      <div className="purchase-lines-head"><b>Purchase lines</b><span>{money(totalCents)}</span></div>
      {lines.length === 0 ? <div className="purchase-lines-empty"><ShoppingCart size={22} /><b>Start a purchase batch</b><span>Search the catalogue above, add every delivered product, then enter the quantity and unit cost.</span></div> : <>
        <div className="purchase-line-columns" aria-hidden="true"><span>Product</span><span>Quantity</span><span>Unit cost</span><span>Line total</span><span /></div>
        {lines.map((line) => <div className="purchase-line" key={line.productId}>
        <b>{line.productName}</b>
        <label>Qty<input inputMode="numeric" value={line.qty} onChange={(event) => setLines((current) => current.map((entry) => entry.productId === line.productId ? { ...entry, qty: event.target.value.replace(/\D/g, "") } : entry))} /></label>
        <label>Buying cost<input inputMode="decimal" value={line.unitCost} onChange={(event) => setLines((current) => current.map((entry) => entry.productId === line.productId ? { ...entry, unitCost: event.target.value.replace(/[^\d.]/g, "") } : entry))} placeholder="0.00" /></label>
        <strong>{money((Number(line.qty) || 0) * Math.round((Number(line.unitCost) || 0) * 100))}</strong>
        <button type="button" aria-label={`Remove ${line.productName}`} onClick={() => setLines((current) => current.filter((entry) => entry.productId !== line.productId))}><Trash2 size={17} /></button>
      </div>)}</>}
    </div>
    <footer className="purchase-receive-footer"><div><span>Batch total</span><b>{money(totalCents)}</b></div><button type="button" disabled={busy || lines.length === 0} onClick={() => void receive()}><Check size={17} />{busy ? "Receiving…" : "Receive purchase"}</button></footer>
  </section>;
}

function cashierMpesaStatus(transaction: MpesaTransaction) {
  if (transaction.reversedAt) return { key: "reversed", label: "Reversed" };
  if (transaction.purpose === "stock_funding") return { key: "funding", label: "Stock funding" };
  const activeAllocations = (transaction.allocations || []).filter((entry) => String(entry.status || "active").toLowerCase() === "active");
  const activeOffsets = (transaction.offsets || []).filter((entry) => String(entry.status || "active").toLowerCase() === "active");
  const offsetOnly = activeOffsets.length > 0 && activeAllocations.length === 0;
  if (Number(transaction.remainingCents || 0) <= 0 && offsetOnly) return { key: "offset", label: "Offset" };
  if (Number(transaction.remainingCents || 0) <= 0) return { key: "allocated", label: "Used" };
  if (Number(transaction.allocatedCents || 0) > 0 && offsetOnly) return { key: "offset-partial", label: "Partly offset" };
  if (Number(transaction.allocatedCents || 0) > 0) return { key: "partial", label: "Partly used" };
  return { key: "available", label: "Available" };
}

async function copyCashierText(value: string) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // Fall through to the WebView-compatible copy path.
  }
  try {
    const input = document.createElement("textarea");
    input.value = value;
    input.setAttribute("readonly", "");
    input.style.position = "fixed";
    input.style.opacity = "0";
    document.body.appendChild(input);
    input.select();
    const copied = document.execCommand("copy");
    input.remove();
    return copied;
  } catch {
    return false;
  }
}

function CashierMpesaView({
  branchId,
  branchName,
  sessionToken,
  businessDays,
  dayClosedAt,
  onTransactionsViewed,
  onClose
}: {
  branchId: string;
  branchName: string;
  sessionToken: string;
  businessDays: BusinessDayPeriod[];
  dayClosedAt: number | null;
  onTransactionsViewed: (transactions: MpesaTransaction[]) => void;
  onClose: () => void;
}) {
  const pageSize = 30;
  const [theme, setTheme] = useState<"dark" | "light">(() => {
    try {
      return localStorage.getItem(MPESA_THEME_KEY) === "light" ? "light" : "dark";
    } catch {
      return "dark";
    }
  });
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [timeFilterMode, setTimeFilterMode] = useState<"business" | "specific" | "range">("business");
  const [businessDaySelection, setBusinessDaySelection] = useState("current");
  const [specificTime, setSpecificTime] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [sort, setSort] = useState<"asc" | "desc">("desc");
  const [offset, setOffset] = useState(0);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [copiedReference, setCopiedReference] = useState("");
  const [liveState, setLiveState] = useState<"connected" | "reconnecting">("reconnecting");
  const [ledger, setLedger] = useState<MpesaLedger & { loading: boolean; error: string }>({
    enabled: true,
    branchId,
    providerRequired: false,
    transactions: [],
    page: { total: 0, limit: pageSize, offset: 0 },
    summary: { amountCents: 0, allocatedCents: 0, remainingCents: 0, branches: [] },
    loading: true,
    error: ""
  });
  const closedBusinessDays = useMemo(
    () => businessDays
      .filter((period) => period.branchId === branchId && period.endedAt > period.startedAt)
      .sort((a, b) => b.endedAt - a.endedAt),
    [branchId, businessDays]
  );
  const selectedBusinessDay = closedBusinessDays.find((period) => period.id === businessDaySelection) || null;

  useEffect(() => {
    try {
      localStorage.setItem(MPESA_THEME_KEY, theme);
    } catch {
      // Theme persistence is optional.
    }
  }, [theme]);

  useEffect(() => {
    let active = true;
    let pollTimer = 0;
    const selectedFrom = timeFilterMode === "specific"
      ? mpesaDateBoundary(specificTime, "start")
      : mpesaDateBoundary(dateFrom, "start");
    const businessDayFrom = dayClosedAt && Number.isFinite(dayClosedAt)
      ? new Date(dayClosedAt + 1).toISOString()
      : mpesaDateBoundary(`${businessDateValue()}T00:00`, "start");
    const from = timeFilterMode === "business" ? "" : selectedFrom;
    const to = timeFilterMode === "business" ? "" : timeFilterMode === "specific"
      ? mpesaDateBoundary(specificTime, "end")
      : mpesaDateBoundary(dateTo, "end");
    const branchStarts = timeFilterMode === "business" && !selectedBusinessDay
      ? { [branchId]: businessDayFrom }
      : undefined;
    const branchPeriods = timeFilterMode === "business" && selectedBusinessDay
      ? { [branchId]: { from: new Date(selectedBusinessDay.startedAt).toISOString(), to: new Date(selectedBusinessDay.endedAt).toISOString() } }
      : undefined;
    const invalidTime = timeFilterMode === "business" ? false : timeFilterMode === "specific"
      ? Boolean(specificTime && (!from || !to))
      : Boolean((dateFrom && !from) || (dateTo && !to));
    if (invalidTime || (from && to && from > to)) {
      setLedger((current) => ({ ...current, loading: false, error: "Choose a valid transaction date range." }));
      return () => { active = false; };
    }
    setLedger((current) => ({ ...current, loading: true, error: "" }));
    const scheduleRefresh = () => {
      if (!active) return;
      pollTimer = window.setTimeout(() => {
        if (active && !document.hidden && navigator.onLine) {
          setRefreshNonce((value) => value + 1);
        } else {
          scheduleRefresh();
        }
      }, 5000);
    };
    const requestTimer = window.setTimeout(() => {
      listMpesaTransactions(sessionToken, branchId, {
        search,
        status: statusFilter,
        from,
        to,
        branchStarts,
        branchPeriods,
        sort,
        limit: pageSize,
        offset
      }).then((result) => {
        if (!active) return;
        setLiveState("connected");
        setLedger({ ...result, loading: false, error: "" });
        onTransactionsViewed(result.transactions);
      }).catch((error) => {
        if (!active) return;
        setLiveState("reconnecting");
        const code = error instanceof Error ? error.message : String(error || "");
        const message = code.includes("branch_not_authorized")
          ? "This cashier login cannot view M-Pesa payments for this branch."
          : code.includes("invalid_or_missing_user_session")
            ? "Your cashier session has expired. Sign in again to verify M-Pesa."
            : "M-Pesa transactions could not be loaded. Check the connection and retry.";
        setLedger((current) => ({ ...current, loading: false, error: message }));
      }).finally(() => {
        scheduleRefresh();
      });
    }, search.trim() ? 250 : 0);
    return () => {
      active = false;
      window.clearTimeout(requestTimer);
      window.clearTimeout(pollTimer);
    };
  }, [branchId, businessDaySelection, dayClosedAt, selectedBusinessDay?.endedAt, selectedBusinessDay?.startedAt, timeFilterMode, specificTime, dateFrom, dateTo, offset, onTransactionsViewed, refreshNonce, search, sessionToken, sort, statusFilter]);

  useEffect(() => {
    const refreshVisible = () => {
      if (!document.hidden && navigator.onLine) setRefreshNonce((value) => value + 1);
    };
    window.addEventListener("focus", refreshVisible);
    document.addEventListener("visibilitychange", refreshVisible);
    return () => {
      window.removeEventListener("focus", refreshVisible);
      document.removeEventListener("visibilitychange", refreshVisible);
    };
  }, []);

  const total = Number(ledger.page.total || 0);
  const pageStart = total ? offset + 1 : 0;
  const pageEnd = Math.min(total, offset + pageSize);
  const clearFilters = () => {
    setSearch("");
    setStatusFilter("all");
    setTimeFilterMode("business");
    setBusinessDaySelection("current");
    setSpecificTime("");
    setDateFrom("");
    setDateTo("");
    setOffset(0);
  };

  return (
    <section className={`cashier-mpesa-panel ${theme}`}>
      <header className="cashier-mpesa-header">
        <div className="cashier-mpesa-heading-icon"><Smartphone size={23} /></div>
        <div>
          <span>Verified payments</span>
          <h2 id="cashier-mpesa-title">M-Pesa transactions</h2>
          <p>{branchName} - read-only verification</p>
        </div>
        <div className="cashier-mpesa-header-actions">
          <span className={`cashier-mpesa-live ${liveState}`}><i />{liveState === "connected" ? "Live" : "Reconnecting"}</span>
          <button
            className="cashier-mpesa-theme-toggle"
            type="button"
            aria-label={`Use ${theme === "dark" ? "light" : "dark"} mode`}
            title={`Use ${theme === "dark" ? "light" : "dark"} mode`}
            onClick={() => setTheme((value) => value === "dark" ? "light" : "dark")}
          >
            {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
          </button>
        </div>
      </header>

      <div className="cashier-mpesa-summary">
        <div><span>Received</span><b>{money(ledger.summary.amountCents)}</b></div>
        <div><span>Used</span><b>{money(ledger.summary.allocatedCents)}</b></div>
        <div className="available"><span>Available</span><b>{money(ledger.summary.remainingCents)}</b></div>
      </div>

      <div className="cashier-mpesa-filters">
        <label className="cashier-mpesa-search">
          <span>Payer, phone, code, or receipt</span>
          <Search size={17} />
          <input value={search} onChange={(event) => { setSearch(event.target.value); setOffset(0); }} placeholder="Name, phone ending, code, receipt" maxLength={80} />
        </label>
        <label>
          <span>Status</span>
          <select value={statusFilter} onChange={(event) => { setStatusFilter(event.target.value); setOffset(0); }}>
            <option value="all">All payments</option>
            <option value="available">Available</option>
            <option value="partial">Partly used</option>
            <option value="allocated">Used</option>
            <option value="funding">Stock funding</option>
            <option value="reversed">Reversed</option>
          </select>
        </label>
      </div>

      <details className="cashier-mpesa-date-filter">
        <summary><Clock size={16} /> Date and time filter</summary>
        <div>
          <div className="cashier-mpesa-time-mode" aria-label="Transaction time filter mode">
            <button type="button" className={timeFilterMode === "business" ? "active" : ""} onClick={() => { setTimeFilterMode("business"); setOffset(0); }}>Business day</button>
            <button type="button" className={timeFilterMode === "specific" ? "active" : ""} onClick={() => { setTimeFilterMode("specific"); setOffset(0); }}>Specific minute</button>
            <button type="button" className={timeFilterMode === "range" ? "active" : ""} onClick={() => { setTimeFilterMode("range"); setOffset(0); }}>Time range</button>
          </div>
          {timeFilterMode === "business" ? (
            <label><span>Business day</span><select value={businessDaySelection} onChange={(event) => { setBusinessDaySelection(event.target.value); setOffset(0); }}><option value="current">Current business day</option>{closedBusinessDays.map((period) => <option key={period.id} value={period.id}>{formatBusinessDate(period.businessDate)}</option>)}</select><small>{selectedBusinessDay ? `${formatBusinessDateTime(selectedBusinessDay.startedAt)} to ${formatBusinessDateTime(selectedBusinessDay.endedAt)}` : "Since the latest End of Day close"}</small></label>
          ) : timeFilterMode === "specific" ? (
            <label><span>Exact minute (East Africa Time)</span><input type="datetime-local" step={60} value={specificTime} onChange={(event) => { setSpecificTime(event.target.value.slice(0, 16)); setOffset(0); }} /></label>
          ) : <>
            <label><span>From (East Africa Time)</span><input type="datetime-local" step={60} value={dateFrom} max={dateTo || undefined} onChange={(event) => { setDateFrom(event.target.value.slice(0, 16)); setOffset(0); }} /></label>
            <label><span>To (East Africa Time)</span><input type="datetime-local" step={60} value={dateTo} min={dateFrom || undefined} onChange={(event) => { setDateTo(event.target.value.slice(0, 16)); setOffset(0); }} /></label>
          </>}
        </div>
      </details>

      <div className="cashier-mpesa-toolbar">
        <button type="button" onClick={() => { setSort((value) => value === "desc" ? "asc" : "desc"); setOffset(0); }}><Clock size={16} />{sort === "desc" ? "Newest first" : "Oldest first"}</button>
        {(search || statusFilter !== "all" || timeFilterMode !== "business" || businessDaySelection !== "current" || specificTime || dateFrom || dateTo) && <button type="button" onClick={clearFilters}><X size={16} />Clear filters</button>}
        <button type="button" disabled={ledger.loading} onClick={() => setRefreshNonce((value) => value + 1)}><RefreshCw size={16} />Refresh</button>
      </div>

      {ledger.error && <div className="cashier-mpesa-message error" role="alert">{ledger.error}</div>}
      {!ledger.error && !ledger.enabled && <div className="cashier-mpesa-message">Kopo Kopo is not enabled on this server.</div>}
      {!ledger.error && ledger.loading && ledger.transactions.length === 0 && <div className="cashier-mpesa-message">Loading verified payments...</div>}
      {!ledger.error && !ledger.loading && ledger.transactions.length === 0 && <div className="cashier-mpesa-message">No M-Pesa transactions match these filters.</div>}

      <div className="cashier-mpesa-list" aria-live="polite">
        {ledger.transactions.map((transaction) => {
          const paymentStatus = cashierMpesaStatus(transaction);
          const allocations = Array.isArray(transaction.allocations) ? transaction.allocations : [];
          const offsets = Array.isArray(transaction.offsets) ? transaction.offsets : [];
          const transactionTime = transaction.originationTime || transaction.createdAt;
          const referenceLast4 = transaction.referenceLast4 || transaction.referenceMasked?.slice(-4) || "----";
          return (
            <article className={`cashier-mpesa-row ${paymentStatus.key}`} key={transaction.id}>
              <div className="cashier-mpesa-row-main">
                <div>
                  <div className="cashier-mpesa-payer">
                    <b>{transaction.payerName || "Payer name not supplied"}</b>
                    {transaction.payerPhoneLast4 && <span>Phone ending {transaction.payerPhoneLast4}</span>}
                  </div>
                  <div className="cashier-mpesa-meta">
                    <button
                      type="button"
                      className="cashier-mpesa-copy"
                      title={copiedReference === transaction.id ? "Copied" : `Copy M-Pesa code ending ${referenceLast4}`}
                      aria-label={copiedReference === transaction.id ? `Copied ${referenceLast4}` : `Copy M-Pesa code ending ${referenceLast4}`}
                      onClick={async (event) => {
                        event.stopPropagation();
                        if (!await copyCashierText(referenceLast4)) return;
                        setCopiedReference(transaction.id);
                        window.setTimeout(() => setCopiedReference((current) => current === transaction.id ? "" : current), 1400);
                      }}
                    >
                      <span className="cashier-mpesa-code-prefix">****</span>
                      <strong className="cashier-mpesa-code-last4">{referenceLast4}</strong>
                      {copiedReference === transaction.id && <span className="cashier-mpesa-copy-state" aria-live="polite">Copied</span>}
                    </button>
                    <span className="cashier-mpesa-meta-separator">/</span>
                    <time dateTime={transactionTime || undefined}>{transactionTime ? formatBusinessDateTime(transactionTime) : "Time not supplied"}</time>
                  </div>
                </div>
                <div className="cashier-mpesa-amount">
                  <b>{money(transaction.amountCents)}</b>
                  <span className={`cashier-mpesa-status ${paymentStatus.key}`}>{paymentStatus.label}</span>
                </div>
              </div>
              <div className="cashier-mpesa-balance">
                <span>{money(transaction.allocatedCents)} applied</span>
                <b>{money(transaction.remainingCents)} available</b>
              </div>
              <div className="cashier-mpesa-allocations">
                {transaction.purpose === "stock_funding" ? (
                  <span>Excluded from sales totals and invoice settlement{transaction.purposeChangedByName ? ` by ${transaction.purposeChangedByName}` : ""}.</span>
                ) : allocations.length === 0 && offsets.length === 0 ? (
                  <span>{transaction.transactionKind === "customer_transfer" ? "Till/Bank payment - not allocated" : "Not allocated or offset to a receipt"}</span>
                ) : allocations.map((allocation) => (
                  <div key={allocation.id || `${allocation.invoiceId}:${allocation.amountCents}`}>
                    <b>{allocation.invoiceNumber || allocation.invoiceId}</b>
                    <strong>{money(allocation.amountCents)}</strong>
                    <small>Invoice payment by {allocation.allocatedByName || "supervisor"}{allocation.allocatedAt ? ` - ${formatBusinessDateTime(allocation.allocatedAt)}` : ""}{String(allocation.status || "active").toLowerCase() !== "active" ? ` - ${allocation.status}` : ""}</small>
                  </div>
                ))}
                {offsets.map((entry) => {
                  const isActive = String(entry.status || "active").toLowerCase() === "active";
                  return <div className={`cashier-mpesa-offset${isActive ? "" : " reversed"}`} key={entry.id || `${entry.invoiceId}:${entry.amountCents}`}>
                    <b>Cash receipt {entry.invoiceNumber || entry.invoiceId}</b>
                    <strong>{money(entry.amountCents)}</strong>
                    <small>{isActive ? "Cash deposit offset" : "Reversed cash deposit offset"} by {entry.offsetByName || "supervisor"}{entry.offsetAt ? ` - ${formatBusinessDateTime(entry.offsetAt)}` : ""}{entry.note ? ` - ${entry.note}` : ""}</small>
                  </div>;
                })}
              </div>
            </article>
          );
        })}
      </div>

      <footer className="cashier-mpesa-footer">
        <span>Showing {pageStart}-{pageEnd} of {total}</span>
        <div>
          <button type="button" disabled={offset <= 0 || ledger.loading} onClick={() => setOffset((value) => Math.max(0, value - pageSize))}><ChevronLeft size={16} />Previous</button>
          <button type="button" disabled={offset + pageSize >= total || ledger.loading} onClick={() => setOffset((value) => value + pageSize)}>Next<ChevronRight size={16} /></button>
        </div>
        <button className="cashier-mpesa-done" type="button" onClick={onClose}><Check size={17} />Done</button>
      </footer>
    </section>
  );
}

function SupervisorStockCountView({
  terminal,
  account,
  sessionToken,
  branchName,
  fridgeProductIds,
  products,
  onClose,
  onApply
}: {
  terminal: TerminalCredentials;
  account: Account;
  sessionToken: string;
  branchName: string;
  fridgeProductIds?: string[];
  products: Product[];
  onClose: () => void;
  onApply: (rows: Array<{ productId: string; productName: string; previousQty: number; countedQty: number; fridgeQty: number | null; shelvesQty: number | null }>, startedAt: number) => Promise<void>;
}) {
  const [pin, setPin] = useState("");
  const [query, setQuery] = useState("");
  const [reviewedOnly, setReviewedOnly] = useState(false);
  const [page, setPage] = useState(0);
  const [focusProductId, setFocusProductId] = useState<string | null>(null);
  const countInputs = useRef(new Map<string, HTMLInputElement>());
  const [counts, setCounts] = useState<Record<string, { fridge: string; shelves: string }>>({});
  const fridgeProducts = useMemo(() => new Set(fridgeProductIds), [fridgeProductIds]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [sessionStartedAt] = useState(() => Date.now());
  const activeProducts = useMemo(() => products.filter((product) =>
    !["disabled", "inactive", "deleted"].includes(String(product.status || "active").trim().toLowerCase())), [products]);
  const filteredProducts = useMemo(() => {
    const term = normalize(query);
    return activeProducts.filter((product) => !term || [product.name, product.sku, product.barcode, ...(product.barcodes || [])]
      .filter(Boolean).some((value) => normalize(String(value)).includes(term)));
  }, [activeProducts, query]);
  const productsById = useMemo(() => new Map(activeProducts.map((product) => [product.id, product])), [activeProducts]);
  const countRows = Object.entries(counts).flatMap(([productId, locations]) => {
    const product = productsById.get(productId);
    const fridgeQty = locations.fridge === "" ? null : Number(locations.fridge);
    const shelvesQty = locations.shelves === "" ? null : Number(locations.shelves);
    const countedQty = (fridgeQty ?? 0) + (shelvesQty ?? 0);
    if (!product || !Number.isSafeInteger(countedQty)) return [];
    return [{ productId, productName: product.name, previousQty: productStock(product), countedQty, fridgeQty, shelvesQty }];
  });
  const changes = countRows.filter((row) => row.previousQty !== row.countedQty);
  const results = reviewedOnly ? filteredProducts.filter((product) => Boolean(counts[product.id])) : filteredProducts;
  const pageSize = 32;
  const currentPage = Math.min(page, Math.max(0, Math.ceil(results.length / pageSize) - 1));
  const visibleProducts = results.slice(currentPage * pageSize, (currentPage + 1) * pageSize);
  useLayoutEffect(() => {
    if (!focusProductId) return;
    const input = countInputs.current.get(focusProductId);
    input?.focus();
    input?.select();
    setFocusProductId(null);
  }, [currentPage, focusProductId]);

  function advanceCount(productId: string) {
    const nextIndex = results.findIndex((product) => product.id === productId) + 1;
    const nextProduct = results[nextIndex];
    if (!nextProduct) {
      countInputs.current.get(productId)?.blur();
      return;
    }
    setPage(Math.floor(nextIndex / pageSize));
    setFocusProductId(nextProduct.id);
  }

  function setPhysicalCount(productId: string, location: "fridge" | "shelves", value: string) {
    const normalized = value.replace(/\D/g, "");
    if (normalized && !Number.isSafeInteger(Number(normalized))) return;
    setCounts((current) => {
      const locations = { ...(current[productId] ?? { fridge: "", shelves: "" }), [location]: normalized };
      if (locations.fridge || locations.shelves) return { ...current, [productId]: locations };
      const next = { ...current };
      delete next[productId];
      return next;
    });
  }

  async function verify(method: "fingerprint" | "pin", _legacyPurpose?: "open" | "approve") {
    if (busy || !countRows.length) return;
    if (method === "pin" && !/^\d{4}$/.test(pin)) {
      setMessage("Enter the four-digit supervisor PIN.");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      if (method === "fingerprint") await verifyCashierFingerprint(terminal, account, sessionToken);
      else await verifyCheckoutWithSupervisorPin(terminal, account, sessionToken, pin);
      setPin("");
      await onApply(countRows, sessionStartedAt);
      onClose();
    } catch (error) {
      const errorText = String(error).replace(/^Error:\s*/, "");
      setMessage(errorText.includes("stock_quantity_changed_refresh_and_retry")
        ? "Stock changed on another device. Sync, review the latest figures, then approve again."
        : errorText);
      setPin("");
    } finally {
      setBusy(false);
    }
  }

  if (false) return <section className="stock-count-panel stock-count-gate" aria-labelledby="terminal-stock-count-title">
    <header className="stock-count-header">
      <div><span className="stock-count-eyebrow"><ShieldCheck size={14} />Restricted inventory control</span><h2 id="terminal-stock-count-title">Stock count</h2><p>{branchName}</p></div>
      <button className="stock-count-close" onClick={onClose} aria-label="Close stock count"><X size={20} /></button>
    </header>
    <div className="stock-count-gate-card">
      <div className="stock-count-gate-icon"><Boxes size={28} /></div>
      <div><b>Supervisor verification</b><span>Confirm your identity to begin a count.</span></div>
    </div>
    {message && <div className="stock-count-message">{message}</div>}
    <div className="stock-count-gate-actions">
      <button className="stock-count-primary" disabled={busy} onClick={() => void verify("fingerprint", "open")}><Fingerprint size={19} />{busy ? "Verifying…" : "Use fingerprint"}</button>
      <div className="stock-count-pin-row">
        <input className="stock-count-pin" type="password" inputMode="numeric" autoComplete="off" maxLength={4} value={pin} onChange={(event) => setPin(event.target.value.replace(/\D/g, "").slice(0, 4))} onKeyDown={(event) => { if (event.key === "Enter") void verify("pin", "open"); }} placeholder="PIN" aria-label="Supervisor PIN" />
        <button className="stock-count-secondary" disabled={busy || !/^\d{4}$/.test(pin)} onClick={() => void verify("pin", "open")}><KeyRound size={18} />Continue</button>
      </div>
    </div>
  </section>;

  return <section className="stock-count-panel" aria-labelledby="terminal-stock-count-title">
    <header className="stock-count-header">
      <div><span className="stock-count-eyebrow"><ShieldCheck size={14} />Supervisor approval required to confirm</span><h2 id="terminal-stock-count-title">Stock count</h2><p>{branchName}</p></div>
      <button className="stock-count-close" onClick={onClose} aria-label="Close stock count"><X size={20} /></button>
    </header>
    {message && <div className="stock-count-message">{message}</div>}
    <div className="stock-count-summary" aria-label="Stock count summary">
      <div><span>Reviewed</span><b>{countRows.length}</b></div>
      <div className={changes.length ? "has-changes" : ""}><span>Adjustments</span><b>{changes.length}</b></div>
      <small>Press Enter for the next product. Confirm the count with PIN or fingerprint.</small>
    </div>
    <div className="stock-count-search"><Search size={18} /><input value={query} onChange={(event) => { setQuery(event.target.value); setPage(0); }} placeholder="Search product, SKU, or barcode" autoFocus /></div>
    <div className="stock-count-page-controls">
      <label><input type="checkbox" checked={reviewedOnly} onChange={(event) => { setReviewedOnly(event.target.checked); setPage(0); }} /> Counted only</label>
      <div aria-label="Stock count pages">
        <button type="button" className="stock-count-secondary" disabled={currentPage === 0}
          onClick={() => setPage(currentPage - 1)}>Previous</button>
        <span>{results.length ? `${currentPage * pageSize + 1}–${Math.min(results.length, (currentPage + 1) * pageSize)} of ${results.length}` : "0 products"}</span>
        <button type="button" className="stock-count-secondary" disabled={(currentPage + 1) * pageSize >= results.length}
          onClick={() => setPage(currentPage + 1)}>Next</button>
      </div>
    </div>
    <div className="stock-count-list">
      {visibleProducts.map((product) => {
        const hasCount = Object.prototype.hasOwnProperty.call(counts, product.id);
        const showFridge = fridgeProducts.has(product.id) || Boolean(counts[product.id]?.fridge);
        const locations = showFridge ? (["shelves", "fridge"] as const) : (["shelves"] as const);
        const systemQty = productStock(product);
        return <article className={"stock-count-row" + (hasCount ? " is-reviewed" : "")} key={product.id}>
          <div className="stock-count-product"><b>{product.name}</b><span>{product.sku || product.barcode || "No SKU"}<i />System {systemQty}</span></div>
          <div className={"stock-count-locations" + (showFridge ? " has-fridge" : "")}>
            {locations.map((location) => (
              <label key={location} className={"count-" + location}>{location === "fridge" ? "Fridge" : "Shelves"}
                <input inputMode="numeric" aria-label={location + " count for " + product.name}
                  ref={location === "shelves" ? (node) => { if (node) countInputs.current.set(product.id, node); else countInputs.current.delete(product.id); } : undefined}
                  value={counts[product.id]?.[location] ?? ""}
                  onChange={(event) => setPhysicalCount(product.id, location, event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                    event.preventDefault();
                    if (location === "shelves" && showFridge) event.currentTarget.parentElement?.nextElementSibling?.querySelector("input")?.focus();
                    else advanceCount(product.id);
                  }} />
              </label>
            ))}
            {showFridge && <strong>Total {hasCount ? Number(counts[product.id].fridge) + Number(counts[product.id].shelves) : "—"}</strong>}
          </div>
        </article>;
      })}
      {results.length === 0 && <div className="stock-count-empty">No matching products.</div>}
    </div>
    <footer className="stock-count-approval">
      <div className="stock-count-pin-row"><input className="stock-count-pin" type="password" inputMode="numeric" autoComplete="off" maxLength={4} value={pin} onChange={(event) => setPin(event.target.value.replace(/\D/g, "").slice(0, 4))} onKeyDown={(event) => { if (event.key === "Enter") void verify("pin"); }} placeholder="Approval PIN" aria-label="Supervisor approval PIN" /><button className="stock-count-secondary" disabled={busy || countRows.length === 0 || !/^\d{4}$/.test(pin)} onClick={() => void verify("pin")}><Check size={18} />Confirm count</button></div>
      <button className="stock-count-primary" disabled={busy || countRows.length === 0} onClick={() => void verify("fingerprint")}><Fingerprint size={19} />Confirm with fingerprint</button>
    </footer>
  </section>;
}

function Drawer({
  side,
  onClose,
  labelledBy,
  modal = false,
  variant = "",
  showClose = true,
  children
}: {
  side: DrawerSide;
  onClose: () => void;
  labelledBy?: string;
  modal?: boolean;
  variant?: string;
  showClose?: boolean;
  children: ReactNode;
}) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div className={"drawer-backdrop " + side + (variant ? ` ${variant}` : "")}>
      <aside
        className={"app-drawer " + side}
        role="dialog"
        aria-modal={modal}
        aria-labelledby={labelledBy}
      >
        {showClose && <button className="drawer-close" onClick={onClose} aria-label="Close panel">
          {side === "left" ? <ChevronLeft size={20} /> : <ChevronRight size={20} />}
        </button>}
        {children}
      </aside>
    </div>
  );
}

function TerminalInvoiceMpesaPayment({ terminal, sessionToken, invoice, balance, onPaid }: {
  terminal: TerminalCredentials; sessionToken: string; invoice: Invoice; balance: number;
  onPaid: (result: Awaited<ReturnType<typeof terminalMpesa<"invoice-payment">>>) => void;
}) {
  const [code, setCode] = useState("");
  const [preview, setPreview] = useState<{ code: string; balance: number; customerName: string; paymentCents: number } | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef<{ requestId: string; invoiceId: string; reference: string; expectedBalanceCents: number; approvedPaymentCents: number } | null>(null);
  useEffect(() => {
    if (code.length !== 4 || pending.current) return;
    let active = true;
    setPreview(null);
    setMessage("");
    terminalMpesa(terminal, sessionToken, "receipt-preview", { reference: code, totalCents: balance })
      .then((result) => { if (active) setPreview({ ...result, code, balance }); })
      .catch((error) => { if (active) setMessage(terminalMpesaError(error)); });
    return () => { active = false; };
  }, [terminal, sessionToken, code, balance]);
  const match = preview?.code === code && preview.balance === balance ? preview : null;
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy || (!pending.current && !match)) return;
    const request = pending.current || { requestId: crypto.randomUUID(), invoiceId: invoice.id,
      reference: code, expectedBalanceCents: balance, approvedPaymentCents: match!.paymentCents };
    pending.current = request;
    setBusy(true);
    setMessage("");
    try {
      const saved = await terminalMpesa(terminal, sessionToken, "invoice-payment", request);
      pending.current = null;
      setCode("");
      setPreview(null);
      onPaid(saved);
    } catch (error) {
      if (!checkoutResultIsUncertain(error)) {
        pending.current = null;
        setPreview(null);
      }
      setMessage(pending.current ? "Payment confirmation is pending. Retry the same payment." : terminalMpesaError(error));
    } finally { setBusy(false); }
  }
  return <form className="invoice-mpesa-settlement cashier-sale-code invoice-cashier-payment" onSubmit={submit} aria-label="Apply M-Pesa payment">
    <div className="invoice-mpesa-settlement-head">
      <span><Smartphone size={17} aria-hidden="true" /> Apply M-Pesa payment</span>
      <em>{money(balance)} due</em>
    </div>
    <label>Receipt code
      <input value={code} maxLength={4} placeholder="Last 4 characters" disabled={busy || Boolean(pending.current)}
        onChange={(event) => { setPreview(null); setMessage(""); setCode(event.target.value.replace(/[^a-z0-9]/gi, "").toUpperCase()); }} />
    </label>
    {match && <p role="status">{match.customerName} · {money(match.paymentCents)} received · {money(balance - match.paymentCents)} due</p>}
    {message && <p className="cashier-sale-code-error" role="alert"><X size={16} /> {message}</p>}
    <button className="invoice-mpesa-submit" disabled={busy || (!match && !pending.current)}>
      {busy ? "Applying…" : pending.current ? "Retry payment" : "Confirm payment"}
    </button>
  </form>;
}

function InvoiceDetailSlideOver({
  invoice,
  side,
  sessionToken,
  account,
  dayClosedAt,
  cashierName,
  branchName,
  onReprint,
  onSaveNote,
  onRequestVoid,
  onSettleMpesa,
  terminal,
  onCashierPayment,
  managementOnly = false,
  onClose
}: {
  invoice: Invoice;
  side: DrawerSide;
  sessionToken: string;
  account: Account;
  dayClosedAt: number | null;
  cashierName: string;
  branchName: string;
  onReprint: (invoice: Invoice, cashDepositOffsets: MpesaOffset[]) => void;
  onSaveNote: (invoice: Invoice, note: string) => Promise<void>;
  onRequestVoid: (invoice: Invoice, reason: string) => Promise<void>;
  onSettleMpesa: (invoice: Invoice, transaction: MpesaTransaction, amountCents: number) => Promise<{ paidCents: number; settledAt: number }>;
  terminal?: TerminalCredentials;
  onCashierPayment?: (result: Awaited<ReturnType<typeof terminalMpesa<"invoice-payment">>>) => void;
  managementOnly?: boolean;
  onClose: () => void;
}) {
  const items = invoice.items || [];
  const customer = invoiceCustomerLabel(invoice);
  const overdue = Boolean(invoice.carriedOver) || isOverdueOpenInvoice(invoice);
  const paidCents = Number(invoice.paidCents || 0);
  const balanceCents = outstanding(invoice);
  const [openNote, setOpenNote] = useState(invoice.note || "");
  const [noteStatus, setNoteStatus] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [voidReason, setVoidReason] = useState("");
  const [voidError, setVoidError] = useState("");
  const [voidStatus, setVoidStatus] = useState<"idle" | "sending" | "error">("idle");
  const [mpesaState, setMpesaState] = useState<{ loading: boolean; error: string; transactions: MpesaTransaction[] }>({ loading: false, error: "", transactions: [] });
  const [selectedMpesaId, setSelectedMpesaId] = useState("");
  const [mpesaSearch, setMpesaSearch] = useState("");
  const [mpesaAmount, setMpesaAmount] = useState("");
  const [mpesaStatus, setMpesaStatus] = useState<"idle" | "submitting" | "error" | "saved">("idle");
  const [auditNonce, setAuditNonce] = useState(0);
  const [cashOffsetAudit, setCashOffsetAudit] = useState<{
    loading: boolean;
    loaded: boolean;
    error: string;
    offsets: MpesaOffset[];
  }>({ loading: true, loaded: false, error: "", offsets: [] });
  const activeCashOffsetTotal = cashOffsetAudit.offsets
    .filter((offset) => String(offset.status || "active").toLowerCase() !== "reversed" && !offset.reversedAt)
    .reduce((sum, offset) => sum + Math.max(0, Number(offset.amountCents || 0)), 0);
  const settlementRole = String(account.role || account.kind || "").trim().toLowerCase();
  const voided = invoice.voidRequestStatus === "approved"
    || ["void", "voided", "cancelled", "canceled"].includes(String(invoice.status).toLowerCase());
  const voidPending = invoice.voidRequestStatus === "pending";
  const canApplyPayment = balanceCents > 0 && !voided && !voidPending;
  const canSettleWithMpesa = ["owner", "admin"].includes(settlementRole) && canApplyPayment;
  const canCashierPay = terminal && onCashierPayment && settlementRole === "cashier"
    && invoice.cashierId === account.id && canApplyPayment;
  const selectedMpesaReceipt = mpesaState.transactions.find((transaction) => transaction.id === selectedMpesaId) || null;
  const mpesaAmountCents = Math.round(Number(mpesaAmount) * 100);
  const mpesaMaximumCents = Math.min(balanceCents, Math.max(0, Number(selectedMpesaReceipt?.remainingCents || 0)));
  const currentBusinessStart = dayClosedAt && Number.isFinite(dayClosedAt)
    ? new Date(dayClosedAt + 1).toISOString()
    : mpesaDateBoundary(`${businessDateValue()}T00:00`, "start");
  const visibleMpesaReceipts = useMemo(() => {
    const query = mpesaSearch.trim().toLowerCase();
    if (!query) return mpesaState.transactions;
    const compact = query.replace(/[^a-z0-9]/g, "");
    const codeSuffix = compact.length >= 4 ? compact.slice(-4) : compact;
    return mpesaState.transactions.filter((transaction) => {
      const text = [transaction.referenceMasked, transaction.referenceLast4, transaction.payerName, transaction.payerPhoneLast4]
        .filter(Boolean).join(" ").toLowerCase();
      return text.includes(query) || (codeSuffix.length >= 3 && String(transaction.referenceLast4 || "").toLowerCase().includes(codeSuffix));
    });
  }, [mpesaSearch, mpesaState.transactions]);

  function searchMpesaReceipt(value: string) {
    setMpesaSearch(value);
    setMpesaStatus("idle");
    const compact = value.replace(/[^a-z0-9]/gi, "").toLowerCase();
    const suffix = compact.length >= 4 ? compact.slice(-4) : "";
    if (!suffix) return;
    const match = mpesaState.transactions.find((transaction) => String(transaction.referenceLast4 || "").toLowerCase() === suffix);
    if (match) setSelectedMpesaId(match.id);
  }

  async function pasteMpesaReceiptCode() {
    try {
      searchMpesaReceipt(await navigator.clipboard.readText());
    } catch {
      setMpesaStatus("error");
    }
  }

  useEffect(() => {
    setOpenNote(invoice.note || "");
    setNoteStatus("idle");
    setVoidReason("");
    setVoidStatus("idle");
    setSelectedMpesaId("");
    setMpesaSearch("");
    setMpesaAmount(balanceCents > 0 ? String(balanceCents / 100) : "");
    setMpesaStatus("idle");
  }, [invoice.id, invoice.note]);

  useEffect(() => {
    if (!canSettleWithMpesa) {
      setMpesaState({ loading: false, error: "", transactions: [] });
      return undefined;
    }
    let active = true;
    setMpesaState({ loading: true, error: "", transactions: [] });
    listMpesaTransactions(sessionToken, invoice.branchId, {
      status: "available",
      sort: "desc",
      limit: 100,
      branchStarts: { [invoice.branchId]: currentBusinessStart }
    })
      .then((ledger) => {
        if (!active) return;
        const transactions = (ledger.transactions || []).filter((transaction) => transaction.providerVerified
          && transaction.purpose !== "stock_funding"
          && transaction.branchId === invoice.branchId
          && transaction.allocatable !== false
          && Number(transaction.remainingCents || 0) > 0);
        setMpesaState({ loading: false, error: "", transactions });
        setSelectedMpesaId((current) => transactions.some((transaction) => transaction.id === current) ? current : "");
      })
      .catch(() => {
        if (!active) return;
        setMpesaState({ loading: false, error: "Verified M-Pesa receipts could not be loaded.", transactions: [] });
      });
    return () => { active = false; };
  }, [canSettleWithMpesa, currentBusinessStart, invoice.branchId, sessionToken]);

  useEffect(() => {
    let active = true;
    setCashOffsetAudit({ loading: true, loaded: false, error: "", offsets: [] });
    listInvoiceCashDepositOffsets(sessionToken, [invoice.id]).then((offsetsByInvoiceId) => {
      if (!active) return;
      setCashOffsetAudit({ loading: false, loaded: true, error: "", offsets: offsetsByInvoiceId[invoice.id] || [] });
    }).catch(() => {
      if (!active) return;
      setCashOffsetAudit({ loading: false, loaded: false, error: "Cash deposit audit could not be loaded.", offsets: [] });
    });
    return () => { active = false; };
  }, [auditNonce, invoice.id, sessionToken]);

  async function submitVoidRequest() {
    const reason = voidReason.trim();
    if (reason.length < 3 || voidStatus === "sending") return;
    setVoidStatus("sending");
    setVoidError("");
    try {
      await onRequestVoid(invoice, reason);
      setVoidStatus("idle");
    } catch (error) {
      setVoidError(error instanceof Error && error.message.includes("paid_invoice_requires_refund")
        ? "This payment needs supervisor refund review." : terminalMpesaError(error));
      setVoidStatus("error");
    }
  }

  async function saveOpenNote() {
    const nextNote = openNote.trim();
    if (nextNote === (invoice.note || "").trim() || noteStatus === "saving") return;
    setNoteStatus("saving");
    try {
      await onSaveNote(invoice, nextNote);
      setNoteStatus("saved");
      window.setTimeout(() => setNoteStatus("idle"), 1800);
    } catch {
      setNoteStatus("error");
    }
  }

  async function settleWithMpesa() {
    if (!selectedMpesaReceipt || !Number.isSafeInteger(mpesaAmountCents) || mpesaAmountCents <= 0 || mpesaAmountCents > mpesaMaximumCents || mpesaStatus === "submitting") return;
    setMpesaStatus("submitting");
    try {
      await onSettleMpesa(invoice, selectedMpesaReceipt, mpesaAmountCents);
      setMpesaStatus("saved");
      setMpesaState((current) => ({
        ...current,
        transactions: current.transactions.map((transaction) => transaction.id === selectedMpesaReceipt.id
          ? { ...transaction, remainingCents: Math.max(0, Number(transaction.remainingCents || 0) - mpesaAmountCents) }
          : transaction)
      }));
    } catch (error) {
      console.warn("verified M-Pesa settlement failed", error);
      setMpesaStatus("error");
    }
  }

  return (
    <Drawer side={side} onClose={onClose} labelledBy="invoice-slide-title">
      <section className="invoice-slide">
        <header className="invoice-slide-header">
          <span className="invoice-slide-avatar">{avatarInitial(customer)}</span>
          <div>
            <span className="invoice-slide-kicker">Invoice details</span>
            <h2 id="invoice-slide-title">{customer}</h2>
            <p>{invoice.number} &middot; {branchName}</p>
          </div>
          <b className={"invoice-status-pill " + (overdue ? "overdue" : "recent")}>{invoiceAgeText(invoice)}</b>
        </header>

        <div className="invoice-slide-meta">
          <div><span>Issued</span><b>{invoiceDate(invoice)}</b></div>
          <div><span>Due</span><b>{invoiceDueDate(invoice)}</b></div>
          <div><span>Sold by</span><b>{invoice.cashierName || cashierName}</b></div>
        </div>

        <h3>Items</h3>
        <div className="invoice-slide-items">
          {items.length === 0 ? (
            <div className="invoice-slide-empty">No item lines have synced for this invoice yet.</div>
          ) : items.map((item, index) => (
            <div className="invoice-slide-item" key={(item.productId || item.name) + index}>
              <div><b>{item.name}</b><span>{item.qty} x {money(item.priceCents)}</span></div>
              <strong>{money(item.qty * item.priceCents)}</strong>
            </div>
          ))}
        </div>

        <div className="invoice-balance-block">
          <div><span>Invoice total</span><b>{money(invoice.totalCents)}</b></div>
          <div><span>Paid so far</span><b>{money(paidCents)}</b></div>
          <div className="balance-due"><span>Balance due</span><b>{money(balanceCents)}</b></div>
        </div>

        {canCashierPay && terminal && onCashierPayment ? (
          <TerminalInvoiceMpesaPayment key={invoice.id} terminal={terminal} sessionToken={sessionToken}
            invoice={invoice} balance={balanceCents} onPaid={onCashierPayment} />
        ) : canSettleWithMpesa ? (
          <section className="invoice-mpesa-settlement" aria-label="Verified M-Pesa settlement">
            <div className="invoice-mpesa-settlement-head">
              <span><Smartphone size={17} />Verified M-Pesa</span>
              <em>{mpesaState.loading ? "Loading receipts..." : `${money(balanceCents)} due today`}</em>
            </div>
            <label>
              <span>Find receipt</span>
              <div className="invoice-mpesa-search">
                <Search size={16} />
                <input value={mpesaSearch} onChange={(event) => searchMpesaReceipt(event.target.value)} placeholder="Search or paste M-Pesa code" autoComplete="off" />
                <button type="button" onClick={() => { void pasteMpesaReceiptCode(); }} title="Paste M-Pesa code"><ClipboardPaste size={16} />Paste</button>
              </div>
            </label>
            <label>
              <span>Verified receipt</span>
              <select value={selectedMpesaId} disabled={mpesaState.loading || mpesaStatus === "submitting"} onChange={(event) => {
                setSelectedMpesaId(event.target.value);
                setMpesaStatus("idle");
              }}>
                <option value="">Select verified M-Pesa receipt</option>
                {visibleMpesaReceipts.map((transaction) => (
                  <option key={transaction.id} value={transaction.id}>
                    {transaction.referenceMasked || transaction.referenceLast4} · {transaction.payerName || "M-Pesa payer"} · {money(transaction.remainingCents)} available
                  </option>
                ))}
              </select>
            </label>
            {selectedMpesaReceipt ? <div className="invoice-mpesa-receipt-meta">
              <span>{selectedMpesaReceipt.payerName || "Verified payer"}</span>
              <b>{money(selectedMpesaReceipt.remainingCents)} available</b>
            </div> : null}
            <div className="invoice-mpesa-entry">
              <label>
                <span>Amount (KES)</span>
                <input inputMode="decimal" value={mpesaAmount} onChange={(event) => { setMpesaAmount(event.target.value.replace(/[^\d.]/g, "")); setMpesaStatus("idle"); }} placeholder="0.00" />
              </label>
              <button type="button" onClick={() => setMpesaAmount(String(mpesaMaximumCents / 100))} disabled={!selectedMpesaReceipt || mpesaStatus === "submitting"}>Full</button>
            </div>
            {mpesaState.error ? <p className="invoice-mpesa-error">{mpesaState.error}</p> : null}
            {mpesaStatus === "error" ? <p className="invoice-mpesa-error">Settlement was not saved. Confirm the receipt is still available and try again.</p> : null}
            {mpesaStatus === "saved" ? <p className="invoice-mpesa-success">Settlement saved and synced with the website.</p> : null}
            <button type="button" className="invoice-mpesa-submit" disabled={!selectedMpesaReceipt || mpesaStatus === "submitting" || !Number.isSafeInteger(mpesaAmountCents) || mpesaAmountCents <= 0 || mpesaAmountCents > mpesaMaximumCents} onClick={() => { void settleWithMpesa(); }}>
              <Check size={17} />{mpesaStatus === "submitting" ? "Saving verified payment..." : "Settle with M-Pesa"}
            </button>
          </section>
        ) : (
          <div className={"invoice-payment-state" + (!voided && !voidPending && !balanceCents ? " paid" : "")}>
            {!voided && !voidPending && !balanceCents ? <Check size={18} /> : <ShieldCheck size={18} />}
            <span>{voided ? "Invoice voided" : voidPending ? "Void awaiting supervisor approval"
              : !balanceCents ? "Paid in full" : "Ask a supervisor to apply payment to this invoice."}</span>
          </div>
        )}

        {!managementOnly && <details className="invoice-cash-offset-audit" aria-label="Cash deposit audit">
          <summary className="invoice-cash-offset-head">
            <div><ShieldCheck size={17} /><span>Cash deposit audit</span></div>
            <b>{money(activeCashOffsetTotal)}</b><ChevronDown size={16} aria-hidden="true" />
          </summary>
          {cashOffsetAudit.loading ? (
            <div className="invoice-cash-offset-state">Loading linked till deposits...</div>
          ) : cashOffsetAudit.error ? (
            <div className="invoice-cash-offset-state error">
              <span>{cashOffsetAudit.error}</span>
              <button type="button" onClick={() => setAuditNonce((value) => value + 1)}><RefreshCw size={14} />Retry</button>
            </div>
          ) : cashOffsetAudit.offsets.length === 0 ? (
            <div className="invoice-cash-offset-state">No cash deposit has been linked to this invoice.</div>
          ) : cashOffsetAudit.offsets.map((offset) => {
            const reversed = String(offset.status || "active").toLowerCase() === "reversed" || Boolean(offset.reversedAt);
            const recordedAt = offset.offsetAt || offset.transactionTime;
            return (
              <div className={`invoice-cash-offset-row${reversed ? " reversed" : ""}`} key={offset.id}>
                <div>
                  <b>{offset.referenceMasked || "M-Pesa code unavailable"}</b>
                  <span>{offset.tillNumber ? `Till ${offset.tillNumber}` : "Till unavailable"}{recordedAt ? ` · ${formatBusinessDateTime(recordedAt)}` : ""}</span>
                  <span>Recorded by {offset.offsetByName || "Unknown operator"}{offset.note ? ` · ${offset.note}` : ""}</span>
                </div>
                <strong>{reversed ? "Reversed " : ""}{money(offset.amountCents)}</strong>
              </div>
            );
          })}
        </details>}

        {!managementOnly && <details className="invoice-open-note">
          <summary className="invoice-open-note-head">
            <span><Pencil size={15} />Invoice note</span>
            <em>{noteStatus === "saved" ? "Saved" : noteStatus === "saving" ? "Saving…" : noteStatus === "error" ? "Try again" : openNote.trim() ? "Has note" : ""}</em>
            <ChevronDown size={16} aria-hidden="true" />
          </summary>
          <textarea
            value={openNote}
            onChange={(event) => {
              setOpenNote(event.target.value);
              if (noteStatus !== "idle") setNoteStatus("idle");
            }}
            onBlur={() => { void saveOpenNote(); }}
            placeholder="Follow-up or collection note…"
            rows={3}
          />
          <button
            type="button"
            className="invoice-save-note"
            disabled={noteStatus === "saving" || openNote.trim() === (invoice.note || "").trim()}
            onClick={() => { void saveOpenNote(); }}
          >
            <Check size={16} />Save note
          </button>
        </details>}

        {!managementOnly && <div className={`invoice-void-request ${invoice.voidRequestStatus || "idle"}`}>
          <div className="invoice-void-request-head">
            <span><ShieldCheck size={16} />VOID INVOICE</span>
            {invoice.voidRequestStatus === "pending" && <em>Awaiting supervisor</em>}
            {invoice.voidRequestStatus === "approved" && <em>Approved</em>}
            {invoice.voidRequestStatus === "rejected" && <em>Rejected</em>}
          </div>
          {invoice.voidRequestStatus === "pending" ? (
            <p>Awaiting supervisor approval. An approved void releases eligible M-Pesa receipts and restores stock.</p>
          ) : invoice.voidRequestStatus === "approved" ? (
            <p>This invoice was voided with supervisor authorization.</p>
          ) : (
            <>
              {invoice.voidRequestStatus === "rejected" && (
                <p className="invoice-void-rejected">The previous request was rejected{invoice.voidDecisionReason ? `: ${invoice.voidDecisionReason}` : "."}</p>
              )}
              <textarea
                value={voidReason}
                onChange={(event) => {
                  setVoidReason(event.target.value);
                  if (voidStatus === "error") setVoidStatus("idle");
                }}
                placeholder="Reason for void request"
                rows={2}
                maxLength={240}
              />
              {voidStatus === "error" && <small role="alert">{voidError || "Could not send the request. Try again."}</small>}
              <button type="button" disabled={voidReason.trim().length < 3 || voidStatus === "sending"} onClick={() => { void submitVoidRequest(); }}>
                <Send size={16} />{voidStatus === "sending" ? "Sending..." : "Request supervisor void"}
              </button>
            </>
          )}
          {invoice.voidReason && <small>Reason: {invoice.voidReason}</small>}
        </div>}

        {!managementOnly && <footer className="invoice-slide-actions">
          <button type="button" disabled={!cashOffsetAudit.loaded} onClick={() => onReprint(invoice, cashOffsetAudit.offsets)}><FileText size={18} />{cashOffsetAudit.loading ? "Loading audit..." : "Reprint"}</button>
        </footer>}
      </section>
    </Drawer>
  );
}

function DebtsCenterView({
  mode,
  initialPaid,
  allInvoices,
  carriedDebts,
  inventoryDebts,
  carriedTotalCents,
  inventoryTotalCents,
  businessDays,
  dayClosedAt,
  onSelect
}: {
  mode: InvoiceListMode;
  initialPaid: boolean;
  allInvoices: Invoice[];
  carriedDebts: Invoice[];
  inventoryDebts: CashierJointDebtEntry[];
  carriedTotalCents: number;
  inventoryTotalCents: number;
  businessDays: BusinessDayPeriod[];
  dayClosedAt: number | null;
  onSelect: (invoice: Invoice) => void;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "open" | "overdue" | "paid" | "invoice" | "inventory">(initialPaid ? "paid" : "all");
  const [oldestFirst, setOldestFirst] = useState(mode === "debts");
  const [businessDaySelection, setBusinessDaySelection] = useState("current");
  const closedBusinessDays = useMemo(
    () => businessDays.filter((period) => period.endedAt > period.startedAt).sort((a, b) => b.endedAt - a.endedAt),
    [businessDays]
  );
  const selectedBusinessDay = closedBusinessDays.find((period) => period.id === businessDaySelection) || null;
  const scopedInvoices = useMemo(() => allInvoices.filter((invoice) => {
    const ts = Number(invoice.ts || 0);
    if (selectedBusinessDay) return ts > selectedBusinessDay.startedAt && ts <= selectedBusinessDay.endedAt;
    if (businessDaySelection === "all") return true;
    return dayClosedAt ? ts > dayClosedAt : isToday(invoice.ts);
  }), [allInvoices, selectedBusinessDay, businessDaySelection, dayClosedAt]);
  const billableInvoices = scopedInvoices.filter((invoice) => invoice.voidRequestStatus !== "approved"
    && !["void", "voided", "cancelled", "canceled"].includes(String(invoice.status).toLowerCase()));
  const scopedOpenInvoices = billableInvoices.filter((invoice) => outstanding(invoice) > 0 && !isOverdueOpenInvoice(invoice));
  const scopedOverdueInvoices = billableInvoices.filter((invoice) => outstanding(invoice) > 0 && isOverdueOpenInvoice(invoice));
  const scopedPaidInvoices = billableInvoices.filter((invoice) => outstanding(invoice) <= 0);
  const customerDebts = useMemo(() => {
    const grouped = new Map<string, {
      key: string;
      name: string;
      amountCents: number;
      count: number;
      oldestAgeDays: number;
    }>();
    carriedDebts.forEach((invoice) => {
      const label = invoiceCustomerLabel(invoice);
      const name = label.trim().length > 1 ? label : invoice.number;
      const key = name.trim().toLowerCase();
      const current = grouped.get(key) || {
        key,
        name,
        amountCents: 0,
        count: 0,
        oldestAgeDays: 0
      };
      current.amountCents += outstanding(invoice);
      current.count += 1;
      current.oldestAgeDays = Math.max(current.oldestAgeDays, invoiceAgeDays(invoice));
      grouped.set(key, current);
    });
    return [...grouped.values()].sort((a, b) => b.amountCents - a.amountCents);
  }, [carriedDebts]);
  const title = mode === "invoices" ? "Invoices" : "Cashier debts";
  const subline = mode === "invoices"
    ? selectedBusinessDay
      ? `${formatBusinessDate(selectedBusinessDay.businessDate)} - ${scopedInvoices.length} invoices`
      : `${scopedOpenInvoices.length} open · ${scopedOverdueInvoices.length} overdue · ${scopedPaidInvoices.length} paid`
    : `${carriedDebts.length} invoice - ${inventoryDebts.length} missing inventory`;
  const scopeCount = mode === "invoices" ? scopedInvoices.length : carriedDebts.length + inventoryDebts.length;
  const totalForMode = mode === "invoices"
    ? billableInvoices.reduce((sum, invoice) => sum + Number(invoice.totalCents || 0), 0)
    : carriedTotalCents + inventoryTotalCents;
  const searchTerm = query.trim().toLowerCase();

  useEffect(() => {
    setFilter(initialPaid ? "paid" : "all");
    setOldestFirst(mode === "debts");
    setBusinessDaySelection("current");
  }, [mode, initialPaid]);

  const visibleInvoices = useMemo(() => {
    const source = mode === "invoices"
      ? filter === "open"
        ? scopedOpenInvoices
        : filter === "overdue"
          ? scopedOverdueInvoices
          : filter === "paid"
            ? scopedPaidInvoices
            : scopedInvoices
      : filter === "inventory"
        ? []
        : carriedDebts;
    return source
      .filter((invoice) => !searchTerm || invoiceSearchText(invoice).includes(searchTerm))
      .sort((a, b) => oldestFirst ? Number(a.ts || 0) - Number(b.ts || 0) : Number(b.ts || 0) - Number(a.ts || 0));
  }, [carriedDebts, filter, mode, oldestFirst, scopedInvoices, scopedOpenInvoices, scopedOverdueInvoices, scopedPaidInvoices, searchTerm]);
  const visibleInventoryDebts = useMemo(() => {
    if (mode !== "debts" || filter === "invoice") return [];
    return inventoryDebts
      .filter(({ debt }) => !searchTerm || [
        debt.stockCountCode,
        debt.source,
        ...debt.items.flatMap((item) => [item.productName, item.sku || ""])
      ].join(" ").toLowerCase().includes(searchTerm))
      .sort((a, b) => oldestFirst ? a.debt.ts - b.debt.ts : b.debt.ts - a.debt.ts);
  }, [filter, inventoryDebts, mode, oldestFirst, searchTerm]);

  return (
    <section className={`debts-center-panel${mode === "invoices" ? " has-business-day-filter" : ""}${mode === "debts" && filter === "invoice" && customerDebts.length > 0 ? " has-customer-summary" : ""}`}>
      <header className="debts-center-header">
        <div>
          <h2 id="debts-center-title">{title}</h2>
          <p>{subline}</p>
        </div>
        <div className="debts-total">
          <span>{mode === "debts" ? "Total invoice + inventory debt" : "Sales total"}</span>
          <b>{money(totalForMode)}</b>
        </div>
      </header>

      {mode === "invoices" && (
        <label className="debts-business-day-filter">
          <span>Business day</span>
          <select value={businessDaySelection} onChange={(event) => { setBusinessDaySelection(event.target.value); setFilter("all"); }}>
            <option value="current">Current business day</option>
            <option value="all">All business days</option>
            {closedBusinessDays.map((period) => <option key={period.id} value={period.id}>{formatBusinessDate(period.businessDate)}</option>)}
          </select>
          <small>{selectedBusinessDay ? `${formatBusinessDateTime(selectedBusinessDay.startedAt)} to ${formatBusinessDateTime(selectedBusinessDay.endedAt)}` : dayClosedAt ? `Since ${formatBusinessDateTime(dayClosedAt)}` : "No End of Day close recorded yet"}</small>
        </label>
      )}

      <label className="debts-search">
        <Search size={20} />
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={mode === "debts"
            ? filter === "inventory"
              ? "Search stock count or product..."
              : filter === "invoice"
                ? "Search customer, phone, or receipt..."
                : "Search invoice or inventory debt..."
            : "Search customer, phone, or receipt..."}
        />
      </label>

      <div className="debts-controls">
        <div className="debts-filter-chips" role="tablist" aria-label={mode === "debts" ? "Debt filters" : "Invoice filters"}>
          <button className={filter === "all" ? "active" : ""} type="button" onClick={() => setFilter("all")}>All ({scopeCount})</button>
          {mode === "invoices" ? (
            <>
              <button className={filter === "open" ? "active amber" : "amber"} type="button" onClick={() => setFilter("open")}>Open ({scopedOpenInvoices.length})</button>
              <button className={filter === "overdue" ? "active danger" : "danger"} type="button" onClick={() => setFilter("overdue")}>Overdue ({scopedOverdueInvoices.length})</button>
              <button className={filter === "paid" ? "active paid" : "paid"} type="button" onClick={() => setFilter("paid")}>Paid ({scopedPaidInvoices.length})</button>
            </>
          ) : (
            <>
              <button className={filter === "invoice" ? "active amber" : "amber"} type="button" onClick={() => setFilter("invoice")}>Invoice debt ({carriedDebts.length})</button>
              <button className={filter === "inventory" ? "active danger" : "danger"} type="button" onClick={() => setFilter("inventory")}>Inventory debt ({inventoryDebts.length})</button>
            </>
          )}
        </div>
        <button className="debts-sort" type="button" onClick={() => setOldestFirst((value) => !value)}>
          {oldestFirst ? "Oldest first" : "Newest first"}
        </button>
      </div>

      {mode === "debts" && filter === "invoice" && customerDebts.length > 0 && (
        <section className="customer-debt-summary" aria-label="Customer debt balances">
          <div className="customer-debt-heading">
            <b>Customer balances</b>
            <span>{customerDebts.length} customer{customerDebts.length === 1 ? "" : "s"}</span>
          </div>
          <div className="customer-debt-grid">
            {customerDebts.map((customer) => (
              <button type="button" key={customer.key} onClick={() => setQuery(customer.name)}>
                <span>
                  <b>{customer.name}</b>
                  <small>
                    {customer.count} debt invoice{customer.count === 1 ? "" : "s"}
                    {customer.oldestAgeDays > 0 ? ` · oldest ${customer.oldestAgeDays}d` : ""}
                  </small>
                </span>
                <strong>{money(customer.amountCents)}</strong>
              </button>
            ))}
          </div>
        </section>
      )}

      <div className="debts-list">
        {visibleInvoices.length === 0 && visibleInventoryDebts.length === 0 ? (
          <div className="debts-empty">
            {mode === "debts" ? <Boxes size={28} /> : <FileText size={28} />}
            <b>No {mode === "debts" ? "debts" : "invoices"} match</b>
            <span>Try another search or filter.</span>
          </div>
        ) : visibleInvoices.map((invoice) => {
          const label = invoiceCustomerLabel(invoice);
          const displayLabel = label.trim().length > 1 ? label : invoice.number;
          const ageDays = invoiceAgeDays(invoice);
          const overdue = isOverdueOpenInvoice(invoice);
          const voided = invoice.voidRequestStatus === "approved" || ["void", "voided", "cancelled", "canceled"].includes(String(invoice.status).toLowerCase());
          const paid = !voided && outstanding(invoice) <= 0;
          const ageText = ageDays <= 0 ? "Today" : `${ageDays}d`;
          return (
            <button className="debts-row" type="button" key={invoice.id} onClick={() => onSelect(invoice)}>
              <span className="debts-avatar">{avatarInitial(displayLabel)}</span>
              <span className="debts-main">
                <b>{displayLabel}</b>
                <small title={invoice.number}>{middleReceipt(invoice.number)} &middot; {ageText}</small>
              </span>
              <span className={"debts-age " + (paid ? "paid" : mode === "debts" || overdue ? "overdue" : "recent")}>
                {voided ? "Voided" : invoice.voidRequestStatus === "pending" ? "Void pending" : mode === "debts" ? "Invoice debt" : paid ? "Paid" : overdue ? "Overdue" : "Open"}
              </span>
              <strong>{money(paid || voided ? invoice.totalCents : outstanding(invoice))}</strong>
              <ChevronRight size={18} />
            </button>
          );
        })}
        {visibleInventoryDebts.map(({ debt, outstandingCents }) => (
          <div className="debts-row inventory-debt-row" key={`inventory-${debt.id}`}>
            <span className="debts-avatar"><Boxes size={17} /></span>
            <span className="debts-main">
              <b>Missing inventory</b>
              <small>{debt.stockCountCode} &middot; {debt.shortageUnits} missing unit{debt.shortageUnits === 1 ? "" : "s"} &middot; {new Date(debt.ts).toLocaleDateString()}</small>
            </span>
            <span className="debts-age overdue">Joint debt</span>
            <strong>{money(outstandingCents)}</strong>
            <span aria-hidden="true" />
          </div>
        ))}
      </div>

      <footer className={`debts-footer-note${mode === "debts" ? " debt-category-footer" : ""}`}>
        {mode === "debts" ? (
          <>
            <div>
              <span>Invoice debt total</span>
              <b>{money(carriedTotalCents)}</b>
            </div>
            <div>
              <span>Inventory debt total</span>
              <b>{money(inventoryTotalCents)}</b>
            </div>
            <div className="debt-footer-grand-total">
              <span>Total cashier debt</span>
              <b>{money(carriedTotalCents + inventoryTotalCents)}</b>
            </div>
          </>
        ) : (
          <>
            <span>View only &middot; settlement is done by a supervisor.</span>
            <b>{money(totalForMode)}</b>
          </>
        )}
      </footer>
    </section>
  );
}

function UpdatePromptModal({ update, onClose }: { update: UpdatePrompt; onClose: () => void }) {
  return (
    <div className="update-backdrop">
      <section className="update-modal" role="dialog" aria-modal="true" aria-labelledby="update-title">
        <button className="update-close" onClick={onClose} aria-label="Remind me later"><X size={18} /></button>
        <div className="update-icon"><Check size={28} /></div>
        <span>Manual update required</span>
        <h2 id="update-title">VISIONPOS Cashier {update.version}</h2>
        <p>Automatic installer downloads are disabled. An administrator must approve, scan, and install every Cashier release.</p>
        <div className="update-actions">
          <button onClick={onClose}>OK</button>
        </div>
      </section>
    </div>
  );
}

function LatestUpdateModal({ version, onClose }: { version: string; onClose: () => void }) {
  return (
    <div className="update-backdrop">
      <section className="update-modal latest-modal" role="dialog" aria-modal="true" aria-labelledby="latest-title">
        <button className="update-close" onClick={onClose} aria-label="Close update status"><X size={18} /></button>
        <div className="update-icon latest-icon"><Check size={28} /></div>
        <span>Update status</span>
        <h2 id="latest-title">This is the latest update</h2>
        <p>VISIONPOS Cashier is already running version {version}. No installer download is needed on this terminal.</p>
        <div className="update-actions single">
          <button onClick={onClose}>OK</button>
        </div>
      </section>
    </div>
  );
}

function UpdateReadyToast({
  version,
  cartBlocked,
  queued,
  onLater,
  onRestart
}: {
  version: string;
  cartBlocked: boolean;
  queued: boolean;
  onLater: () => void;
  onRestart: () => void;
}) {
  return (
    <aside className="update-ready-toast" role="status">
      <button className="toast-close" onClick={onLater} aria-label="Dismiss update notice"><X size={16} /></button>
      <div className="toast-icon"><Check size={18} /></div>
      <div className="toast-copy">
        <b>Update v{version} available</b>
        <span>Install inside VisionPOS when this terminal is idle.</span>
        {cartBlocked && <small>Finish or clear the current cart before updating.</small>}
        {queued && <small>The installer will open once the cart is empty.</small>}
      </div>
      <div className="toast-actions">
        <button onClick={onLater}>Later</button>
        <button className="primary" onClick={onRestart} disabled={cartBlocked}>Update now</button>
      </div>
    </aside>
  );
}

function StockTransferRequestView({
  branchName,
  sourceBranchId,
  branches,
  products,
  requests,
  onClose,
  onSave
}: {
  branchName: string;
  sourceBranchId: string;
  branches: Branch[];
  products: Product[];
  requests: StockTransferRequest[];
  onClose: () => void;
  onSave: (request: { toBranchId: string; note?: string; items: StockTransferRequestItem[] }) => Promise<void>;
}) {
  type RequestLine = StockTransferRequestItem & { stockQty: number };
  const destinations = branches.filter((item) => item.id !== sourceBranchId);
  const [toBranchId, setToBranchId] = useState(destinations[0]?.id || "");
  const destinationKey = destinations.map((item) => item.id).join("|");
  const [query, setQuery] = useState("");
  const [lines, setLines] = useState<RequestLine[]>([]);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [messageKind, setMessageKind] = useState<"error" | "success" | "info">("info");
  const visibleProducts = useMemo(() => {
    const needle = normalize(query);
    if (!needle) return [];
    return products
      .filter((product) => productStock(product) > 0)
      .filter((product) => [product.name, product.sku, product.barcode, ...(product.barcodes || [])]
        .some((value) => normalize(String(value || "")).includes(needle)))
      .slice(0, 6);
  }, [products, query]);
  const totalUnits = lines.reduce((sum, line) => sum + line.qty, 0);

  // The catalog can finish loading after this sheet opens. Keep the selected
  // destination valid without overwriting a cashier's deliberate choice.
  useEffect(() => {
    if (destinations.some((branch) => branch.id === toBranchId)) return;
    setToBranchId(destinations[0]?.id || "");
  }, [destinationKey, toBranchId]);

  function addProduct(product: Product) {
    const stockQty = Math.max(0, Math.floor(productStock(product)));
    if (stockQty <= 0) {
      setMessage(`${product.name} has no available stock.`);
      setMessageKind("error");
      return;
    }
    setLines((current) => {
      const existing = current.find((line) => line.productId === product.id);
      if (existing) {
        return current.map((line) => line.productId === product.id
          ? { ...line, qty: Math.min(line.stockQty, line.qty + 1) }
          : line);
      }
      return [...current, {
        productId: product.id,
        productName: product.name,
        sku: product.sku || "",
        qty: 1,
        stockQty
      }];
    });
    setQuery("");
    setMessage(`${product.name} added.`);
    setMessageKind("success");
  }

  function adjustQuantity(productId: string, value: number) {
    setLines((current) => current.flatMap((line) => {
      if (line.productId !== productId) return [line];
      const qty = Math.min(line.stockQty, Math.max(0, Math.floor(Number(value || 0))));
      return qty > 0 ? [{ ...line, qty }] : [];
    }));
  }

  useScanner((barcode) => {
    const code = normalize(barcode);
    const product = products.find((item) => [item.barcode, item.sku, ...(item.barcodes || [])]
      .some((value) => normalize(String(value || "")) === code));
    if (!product) {
      setQuery("");
      setMessage(`Barcode ${barcode} was not found at ${branchName}.`);
      setMessageKind("error");
      return;
    }
    addProduct(product);
  }, true);

  async function submit() {
    if (!toBranchId) {
      setMessage("Select the destination shop.");
      setMessageKind("error");
      return;
    }
    if (!lines.length) {
      setMessage("Add at least one product.");
      setMessageKind("error");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      await onSave({
        toBranchId,
        note: note.trim(),
        items: lines.map(({ stockQty: _stockQty, ...item }) => item)
      });
      setLines([]);
      setNote("");
      setQuery("");
      setMessage("Request submitted. Stock will move only after approval.");
      setMessageKind("success");
    } catch (error) {
      setMessage(String(error));
      setMessageKind("error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="transfer-request-sheet">
      <header className="transfer-request-head">
        <div className="transfer-request-icon"><ArrowLeftRight size={22} /></div>
        <div>
          <h2 id="transfer-request-title">Request stock transfer</h2>
          <p>{branchName} - admin or supervisor approval required</p>
        </div>
        <button type="button" onClick={onClose} aria-label="Close stock transfer"><X size={20} /></button>
      </header>

      <div className="transfer-route">
        <span><small>From</small><b>{branchName}</b></span>
        <ArrowLeftRight size={18} />
        <label>
          <small>To shop</small>
          <select value={toBranchId} onChange={(event) => setToBranchId(event.target.value)}>
            {destinations.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
      </div>

      {!destinations.length && <div className="transfer-request-message error">Add another active branch before requesting a transfer.</div>}

      <div className="transfer-product-search">
        <Search size={17} />
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search name, SKU, or scan barcode"
          autoComplete="off"
        />
      </div>
      {visibleProducts.length > 0 && (
        <div className="transfer-search-results">
          {visibleProducts.map((product) => (
            <button key={product.id} type="button" onClick={() => addProduct(product)}>
              <span><b>{product.name}</b><small>{product.sku || "No SKU"}</small></span>
              <strong>{Math.floor(productStock(product))} in stock</strong>
              <Plus size={17} />
            </button>
          ))}
        </div>
      )}

      <div className="transfer-request-lines">
        <div className="transfer-request-section-title">
          <span>Products</span><small>{lines.length} products - {totalUnits} units</small>
        </div>
        {!lines.length ? (
          <div className="transfer-lines-empty"><Barcode size={24} /><span>Scan or search products to add them.</span></div>
        ) : lines.map((line) => (
          <div className="transfer-request-line" key={line.productId}>
            <span><b>{line.productName}</b><small>{line.sku || "No SKU"} - {line.stockQty} available</small></span>
            <div className="transfer-line-qty">
              <button type="button" onClick={() => adjustQuantity(line.productId, line.qty - 1)} aria-label={`Reduce ${line.productName}`}><Minus size={15} /></button>
              <input type="number" min="1" max={line.stockQty} value={line.qty} onChange={(event) => adjustQuantity(line.productId, Number(event.target.value))} />
              <button type="button" disabled={line.qty >= line.stockQty} onClick={() => adjustQuantity(line.productId, line.qty + 1)} aria-label={`Increase ${line.productName}`}><Plus size={15} /></button>
            </div>
            <button className="transfer-line-remove" type="button" onClick={() => adjustQuantity(line.productId, 0)} aria-label={`Remove ${line.productName}`}><Trash2 size={16} /></button>
          </div>
        ))}
      </div>

      <label className="transfer-request-note">
        <span>Note <small>optional</small></span>
        <textarea rows={2} value={note} onChange={(event) => setNote(event.target.value)} placeholder="Reason or instructions for the receiving shop" />
      </label>

      {message && <div className={`transfer-request-message ${messageKind}`}>{message}</div>}

      <button className="transfer-request-submit" type="button" disabled={busy || !destinations.length || !lines.length} onClick={submit}>
        <Send size={18} />{busy ? "Submitting..." : `Request ${totalUnits} unit${totalUnits === 1 ? "" : "s"}`}
      </button>

      <section className="transfer-request-history">
        <div className="transfer-request-section-title"><span>My recent requests</span><small>{requests.length}</small></div>
        {!requests.length ? <p>No stock transfer requests yet.</p> : requests.slice(0, 8).map((request) => {
          const destination = branches.find((item) => item.id === request.toBranchId)?.name || request.toBranchId;
          const units = request.items.reduce((sum, item) => sum + item.qty, 0);
          return (
            <details className="transfer-request-history-entry" key={request.id}>
              <summary className="transfer-request-history-row">
                <span><b>{destination}</b><small>{request.items.length} products - {units} units - {new Date(request.requestedAt).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</small></span>
                <strong className={request.status}>{request.status}</strong>
                {request.transferNumber && <small>{request.transferNumber}</small>}
              </summary>
              <div className="transfer-request-history-products">
                {request.items.map((item) => (
                  <div key={`${request.id}:${item.productId}`}>
                    <span><b>{item.productName}</b>{item.sku && <small>{item.sku}</small>}</span>
                    <strong>{item.qty} unit{item.qty === 1 ? "" : "s"}</strong>
                  </div>
                ))}
                {request.note && <p><b>Note:</b> {request.note}</p>}
                {request.decisionReason && <p><b>Decision:</b> {request.decisionReason}</p>}
              </div>
            </details>
          );
        })}
      </section>
    </section>
  );
}

function ExpenseModal({
  cashierName,
  categories,
  onClose,
  onSave
}: {
  cashierName: string;
  categories: ExpenseCategory[];
  onClose: () => void;
  onSave: (expense: { categoryId: string; category: string; amountCents: number; note?: string; source: "cash_till" | "mpesa"; status: "approved" | "pending" }) => Promise<void>;
}) {
  const availableCategories = cashierManagedExpenseCategories(categories);
  const [categoryId, setCategoryId] = useState(availableCategories[0]?.id || "excat_other");
  const [digits, setDigits] = useState("");
  const [source, setSource] = useState<"cash_till" | "mpesa">("cash_till");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [openedAt] = useState(Date.now());
  const amountKes = Number(digits || "0");
  const amountCents = amountKes * 100;
  const needsApproval = amountCents > 50000;
  const footerText = needsApproval
    ? "Sent to the supervisor - shows as Pending until they decide."
    : "Added to today's expenses - supervisor reviews at day close.";

  useEffect(() => {
    if (!availableCategories.some((category) => category.id === categoryId)) {
      setCategoryId(availableCategories[0]?.id || "excat_other");
    }
  }, [availableCategories, categoryId]);

  function pressKey(key: string) {
    setMessage("");
    if (key === "backspace") {
      setDigits((current) => current.slice(0, -1));
      return;
    }
    setDigits((current) => {
      const next = (current + key).replace(/^0+(?=\d)/, "");
      return next.slice(0, 7);
    });
  }

  async function submit() {
    if (amountCents <= 0) {
      setMessage("Enter a valid expense amount.");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      const category = availableCategories.find((item) => item.id === categoryId) || availableCategories[0];
      await onSave({
        categoryId: category?.id || categoryId,
        category: category?.name || "Other",
        amountCents,
        note: note.trim(),
        source,
        status: needsApproval ? "pending" : "approved"
      });
    } catch (err) {
      setMessage(String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
      <div className="expense-sheet">
        <div className="expense-sheet-head">
          <div className="expense-head-icon"><WalletCards size={22} /></div>
          <div>
            <h2 id="expense-sheet-title">Record expense</h2>
            <p>{cashierName} · {new Date(openedAt).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</p>
          </div>
          <button className="expense-close" onClick={onClose} aria-label="Close expense sheet"><X size={20} /></button>
        </div>

        <section className="expense-amount-panel">
          <span>Amount</span>
          <strong className={needsApproval ? "approval" : ""}>{money(amountCents)}</strong>
          <div className="expense-source-toggle" role="group" aria-label="Expense source">
            <button className={source === "cash_till" ? "active" : ""} onClick={() => setSource("cash_till")}>Cash till</button>
            <button className={source === "mpesa" ? "active" : ""} onClick={() => setSource("mpesa")}>M-Pesa</button>
          </div>
        </section>

        <section className="expense-section">
          <div className="expense-section-title">
            <span>Category</span>
            <small>set by supervisor</small>
          </div>
          <div className="expense-category-chips">
            {availableCategories.map((item) => (
              <button
                key={item.id}
                className={categoryId === item.id ? "active" : ""}
                onClick={() => setCategoryId(item.id)}
              >
                {item.name}
              </button>
            ))}
          </div>
        </section>

        <section className="expense-note-block">
          <label htmlFor="expense-note">Optional note</label>
          <textarea
            id="expense-note"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="What was this expense for?"
            rows={2}
          />
        </section>

        <div className="expense-keypad" aria-label="Expense amount keypad">
          {["1", "2", "3", "4", "5", "6", "7", "8", "9", "0", "00", "backspace"].map((key) => (
            <button key={key} onClick={() => pressKey(key)} aria-label={key === "backspace" ? "Backspace" : key}>
              {key === "backspace" ? <Delete size={22} /> : key}
            </button>
          ))}
        </div>

        {needsApproval && (
          <div className="expense-warning">
            Over KES 500 - this needs supervisor approval. It won't count against the till until approved.
          </div>
        )}
        {message && <div className="expense-error">{message}</div>}

        <button
          className={"expense-primary" + (needsApproval ? " approval" : "")}
          disabled={busy || amountCents <= 0}
          onClick={submit}
        >
          {needsApproval ? <Send size={18} /> : <Check size={18} />}
          {busy
            ? "Saving..."
            : needsApproval
              ? `Submit ${money(amountCents)} for approval`
              : `Record ${money(amountCents)} expense`}
        </button>
        <p className="expense-footer-copy">{footerText}</p>
      </div>
  );
}

function DebtsAndInvoicesModal({
  cashierName,
  openInvoices,
  carriedDebts,
  openTotalCents,
  carriedTotalCents,
  onClose
}: {
  cashierName: string;
  openInvoices: Invoice[];
  carriedDebts: Invoice[];
  openTotalCents: number;
  carriedTotalCents: number;
  onClose: () => void;
}) {
  const allInvoices = [...openInvoices, ...carriedDebts].sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0));
  const [selected, setSelected] = useState<Invoice | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>(() => {
    try {
      return JSON.parse(localStorage.getItem("visionpos:cashier:invoice-notes:v1") || "{}");
    } catch {
      return {};
    }
  });
  const selectedNote = selected ? notes[selected.id] || selected.note || "" : "";
  const saveSelectedNote = (value: string) => {
    if (!selected) return;
    const next = { ...notes, [selected.id]: value };
    setNotes(next);
    localStorage.setItem("visionpos:cashier:invoice-notes:v1", JSON.stringify(next));
  };

  if (selected) {
    const items = selected.items || [];
    return (
      <div className="modal-backdrop">
        <div className="cashier-modal ledger-modal">
          <div className="ledger-detail-head">
            <div>
              <span>Invoice</span>
              <h2>{selected.number}</h2>
            </div>
            <button className="close-button ledger-close" onClick={() => setSelected(null)}><X size={24} /></button>
          </div>
          <div className="ledger-detail-grid">
            <div><span>Customer</span><b>{selected.customerName || "Walk-in"}</b></div>
            <div><span>Cashier</span><b>{selected.cashierName || cashierName}</b></div>
            <div><span>Date</span><b>{invoiceDate(selected)}</b></div>
            <div><span>Status</span><b className="ledger-status">{selected.status || (selected.carriedOver ? "carried" : "open")}</b></div>
            <div><span>Total</span><b>{money(selected.totalCents)}</b></div>
            <div><span>Outstanding</span><b>{money(outstanding(selected))}</b></div>
          </div>
          <h3 className="ledger-section-title">Items</h3>
          <div className="ledger-items">
            {items.length === 0 ? (
              <div className="ledger-empty">No item lines were synced for this invoice yet.</div>
            ) : items.map((item, index) => (
              <div className="ledger-item" key={(item.productId || item.name) + index}>
                <div><b>{item.name}</b><span>{item.qty} x {money(item.priceCents)}</span></div>
                <strong>{money(item.qty * item.priceCents)}</strong>
              </div>
            ))}
          </div>
          <label className="ledger-note-label">Employee tracking note</label>
          <textarea
            className="ledger-note"
            value={selectedNote}
            onChange={(event) => saveSelectedNote(event.target.value)}
            placeholder="Track this invoice - who collected, follow-up, reason for credit, etc."
          />
          <button className="modal-primary ledger-save" onClick={() => setSelected(null)}><Check size={20} />Save note</button>
        </div>
      </div>
    );
  }

  return (
    <div className="modal-backdrop">
      <div className="cashier-modal ledger-modal">
        <div className="ledger-title-row">
          <div>
            <p>{cashierName}</p>
            <h2>Debts & Open Invoices</h2>
          </div>
          <button className="close-button ledger-close" onClick={onClose}><X size={24} /></button>
        </div>
        <div className="ledger-stats">
          <div className="ledger-stat">
            <span className="ledger-stat-icon">!</span>
            <p>Total outstanding</p>
            <b>{money(openTotalCents)}</b>
            <small>{openInvoices.length} open invoice{openInvoices.length === 1 ? "" : "s"}</small>
          </div>
          <div className="ledger-stat">
            <FileText size={25} />
            <p>Carried-over debt</p>
            <b>{money(carriedTotalCents)}</b>
            <small>{carriedDebts.length} carried over</small>
          </div>
        </div>
        <h3 className="ledger-section-title">Open invoices ({openInvoices.length})</h3>
        {allInvoices.length === 0 ? (
          <div className="ledger-empty">No open invoices or carried-over debts for this login.</div>
        ) : (
          <div className="ledger-list">
            {allInvoices.map((invoice) => (
              <button className="ledger-row" key={invoice.id} onClick={() => setSelected(invoice)}>
                <div><b>{invoice.number}</b><span>{invoice.customerName || "Walk-in"} · {invoiceDate(invoice)}</span></div>
                <strong>{money(outstanding(invoice))}</strong>
                <em>{invoice.carriedOver ? "Debt" : "Open"}</em>
              </button>
            ))}
          </div>
        )}
        <p className="ledger-help">Includes all your open invoices and carried-over debts - cleared by an admin or supervisor. Tap one to view its details.</p>
      </div>
    </div>
  );
}

function InvoicesModal({
  invoices,
  totalCents,
  branchName,
  onUseCustomer,
  onClose
}: {
  invoices: Invoice[];
  totalCents: number;
  branchName: string;
  onUseCustomer: (name: string) => void;
  onClose: () => void;
}) {
  return (
    <div className="modal-backdrop">
      <div className="cashier-modal wide">
        <div className="modal-head">
          <div>
            <span>{branchName}</span>
            <h2>Open Invoices</h2>
          </div>
          <button className="close-button" onClick={onClose}><X size={20} /></button>
        </div>
        <div className="debt-summary"><span>Unpaid open invoices</span><b>{money(totalCents)}</b></div>
        {invoices.length === 0 ? (
          <div className="empty-modal">No open invoices for your login.</div>
        ) : (
          <div className="modal-list">
            {invoices.map((invoice) => (
              <button
                className="modal-row modal-row-button"
                key={invoice.id}
                onClick={() => onUseCustomer(invoice.customerName || "Walk-in")}
              >
                <div><b>{invoice.number}</b><span>{invoice.customerName || "Walk-in"}</span></div>
                <strong>{money(outstanding(invoice))}</strong>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function DebtsModal({ debts, totalCents, onClose }: { debts: Invoice[]; totalCents: number; onClose: () => void }) {
  return (
    <div className="modal-backdrop">
      <div className="cashier-modal wide">
        <div className="modal-head">
          <div>
            <span>Cashier</span>
            <h2>My Debts</h2>
          </div>
          <button className="close-button" onClick={onClose}><X size={20} /></button>
        </div>
        <div className="debt-summary"><span>Carried-over unpaid invoices</span><b>{money(totalCents)}</b></div>
        {debts.length === 0 ? (
          <div className="empty-modal">No carried-over debts for your login.</div>
        ) : (
          <div className="modal-list">
            {debts.map((invoice) => (
              <div className="modal-row" key={invoice.id}>
                <div><b>{invoice.number}</b><span>{invoice.customerName || "Walk-in"}</span></div>
                <strong>{money(outstanding(invoice))}</strong>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function ConnectionIndicator({ label, state = "online" }: { label: string; state?: "online" | "warning" | "muted" }) {
  return (
    <div className={`connection-indicator ${state}`}>
      <span className="pulse-dot" />
      <span>{label}</span>
    </div>
  );
}

function BrandSection() {
  return (
    <section className="auth-brand">
      <div className="brand-mark">V</div>
      <div>
        <h1>VisionPOS</h1>
        <p>Business in Focus</p>
      </div>
      <div className="auth-visual" aria-hidden="true">
        <span className="orb orb-one" />
        <span className="orb orb-two" />
        <span className="orb orb-three" />
        <div className="glass-terminal">
          <div className="terminal-top"><span /><span /><span /></div>
          <div className="terminal-grid"><b /><b /><b /><b /></div>
          <div className="terminal-line" />
        </div>
      </div>
    </section>
  );
}

function StatusPanel({
  terminal,
  branch,
  lastSyncAt,
  status,
  activationMode = false
}: {
  terminal?: TerminalCredentials | null;
  branch?: Branch | null;
  lastSyncAt?: number;
  status: string;
  activationMode?: boolean;
}) {
  const online = !/cached|failed|error/i.test(status);
  return (
    <section className="status-panel">
      <div className="status-title">
        <span>System Status</span>
        <ConnectionIndicator label={online ? "Online" : "Attention"} state={online ? "online" : "warning"} />
      </div>
      <div className="status-checks">
        <div><ShieldCheck size={17} />Secure Connection</div>
        <div><MonitorCheck size={17} />{activationMode ? "Activation Required" : "Terminal Registered"}</div>
        <div><Server size={17} />Connected to Server</div>
      </div>
      <div className="status-cards">
        <div><span>Branch Name</span><b>{branch?.name || terminal?.branchId || "Pending activation"}</b></div>
        <div><span>Terminal Name</span><b>{terminal?.terminalName || "Not registered"}</b></div>
        <div><span>Last Synchronization</span><b>{syncLabel(lastSyncAt)}</b></div>
        <div><span>Current Version</span><b>v{APP_VERSION}</b></div>
      </div>
    </section>
  );
}

function Footer() {
  return (
    <footer className="auth-footer">
      <span>VisionPOS</span>
      <span>Business in Focus</span>
      <span>Version {APP_VERSION}</span>
      <span>Copyright {new Date().getFullYear()}</span>
    </footer>
  );
}

function AuthShell({
  children,
  terminal,
  branch,
  lastSyncAt,
  status,
  activationMode = false,
  onClose
}: {
  children: ReactNode;
  terminal?: TerminalCredentials | null;
  branch?: Branch | null;
  lastSyncAt?: number;
  status: string;
  activationMode?: boolean;
  onClose?: () => void;
}) {
  return (
    <main className="auth premium-auth">
      <AuthClock />
      <div className="auth-left">
        <BrandSection />
        <StatusPanel
          terminal={terminal}
          branch={branch}
          lastSyncAt={lastSyncAt}
          status={status}
          activationMode={activationMode}
        />
        <Footer />
      </div>
      <div className="auth-right">{children}</div>
    </main>
  );
}

function AuthClock() {
  const [currentTime, setCurrentTime] = useState(() => new Date());

  useEffect(() => {
    const intervalId = window.setInterval(() => setCurrentTime(new Date()), 1000);
    return () => window.clearInterval(intervalId);
  }, []);

  const time = currentTime.toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  });
  const date = currentTime.toLocaleDateString("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "short",
    year: "numeric"
  });

  return (
    <div className="auth-clock-chip" aria-label={`Local time ${time}, ${date}`}>
      <Clock size={18} />
      <span>
        <b>{time}</b>
        <small>{date}</small>
      </span>
    </div>
  );
}

function LoginCard({ eyebrow, title, subtitle, children }: { eyebrow: string; title: string; subtitle: string; children: ReactNode }) {
  return (
    <section className="auth-card login-panel">
      <div className="panel-eyebrow">{eyebrow}</div>
      <h1>{title}</h1>
      <p>{subtitle}</p>
      {children}
    </section>
  );
}

function PreLoginUpdateControl({
  updateState,
  updateVersion,
  onCheckForUpdates,
  onInstallUpdate
}: {
  updateState: CashierUpdateState;
  updateVersion?: string;
  onCheckForUpdates: () => Promise<void> | void;
  onInstallUpdate: () => void;
}) {
  const checking = updateState === "downloading";
  return (
    <div className={`prelogin-update ${updateVersion ? "available" : ""}`}>
      <div>
        <span>VISIONPOS Cashier</span>
        <b>v{APP_VERSION}</b>
      </div>
      {updateVersion ? (
        <button type="button" onClick={onInstallUpdate}>
          <Check size={16} />
          Install v{updateVersion}
        </button>
      ) : (
        <button type="button" disabled={checking} onClick={() => void onCheckForUpdates()}>
          <Check size={16} />
          {checking ? "Checking..." : "Check for updates"}
        </button>
      )}
    </div>
  );
}

function ActivationScreen({
  onActivated,
  error,
  status,
  lastSyncAt,
  onClose,
  updateState,
  updateVersion,
  onCheckForUpdates,
  onInstallUpdate
}: {
  onActivated: (terminal: TerminalCredentials) => void;
  error: string;
  status: string;
  lastSyncAt?: number;
  onClose: () => void;
  updateState: CashierUpdateState;
  updateVersion?: string;
  onCheckForUpdates: () => Promise<void> | void;
  onInstallUpdate: () => void;
}) {
  const [code, setCode] = useState("");
  const [terminalName, setTerminalName] = useState(`Till ${new Date().toLocaleDateString()}`);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(error);

  async function submit() {
    setBusy(true);
    setMessage("");
    try {
      const terminal = await activateTerminal(code, terminalName);
      await saveTerminalCredentials(terminal);
      onActivated(terminal);
    } catch (err) {
      setMessage(String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthShell lastSyncAt={lastSyncAt} status={status} activationMode onClose={onClose}>
      <LoginCard eyebrow="Terminal Setup" title="Register Terminal" subtitle="Activate this computer as a trusted cashier workstation.">
        <label>Terminal name</label>
        <div className="premium-input"><MonitorCheck size={20} /><input value={terminalName} onChange={(event) => setTerminalName(event.target.value)} /></div>
        <label>Activation code</label>
        <div className="premium-input"><KeyRound size={20} /><input value={code} onChange={(event) => setCode(event.target.value.toUpperCase())} placeholder="ABCD-1234-EFGH" /></div>
        {message && <div className="error">{message}</div>}
        <button className="premium-primary" disabled={busy || code.length < 8} onClick={submit}>{busy ? <span className="spinner" /> : <ShieldCheck size={20} />}{busy ? "Registering..." : "Activate Terminal"}</button>
        <PreLoginUpdateControl updateState={updateState} updateVersion={updateVersion} onCheckForUpdates={onCheckForUpdates} onInstallUpdate={onInstallUpdate} />
      </LoginCard>
    </AuthShell>
  );
}

function LoginScreen({
  terminal,
  branch,
  lastSyncAt,
  status,
  error,
  onClose,
  updateState,
  updateVersion,
  onCheckForUpdates,
  onInstallUpdate,
  onCashierLogin
}: {
  terminal: TerminalCredentials;
  branch: Branch | null;
  lastSyncAt?: number;
  status: string;
  error: string;
  onClose: () => void;
  updateState: CashierUpdateState;
  updateVersion?: string;
  onCheckForUpdates: () => Promise<void> | void;
  onInstallUpdate: () => void;
  onCashierLogin: (employeeNumber: string, pin: string) => Promise<void>;
}) {
  const [employeeNumber, setEmployeeNumber] = useState("");
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(error);
  const canSubmit = !busy && employeeNumber.trim().length > 0 && pin.length >= 4;

  async function submit() {
    if (!canSubmit) return;
    setBusy(true);
    setMessage("");
    try {
      await onCashierLogin(employeeNumber, pin);
    } catch (err) {
      setMessage(String(err).replace(/^Error:\s*/, ""));
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthShell terminal={terminal} branch={branch} lastSyncAt={lastSyncAt} status={status} onClose={onClose}>
      <LoginCard eyebrow="Trusted Terminal" title="Cashier sign in" subtitle="Cashiers and supervisors sign in with their employee number and PIN.">
        <div className="terminal-summary">
          <ConnectionIndicator label="Terminal Registered" />
          <span>{branch?.name || terminal.branchId} / {terminal.terminalName}</span>
        </div>
        <p>{branch?.name || terminal.branchId} · {terminal.terminalName}</p>
        <label>Employee or supervisor number</label>
        <div className="premium-input"><UserRound size={20} /><input value={employeeNumber} onChange={(event) => setEmployeeNumber(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") submit(); }} autoFocus /></div>
        <label>PIN</label>
        <div className="premium-input"><Lock size={20} /><input value={pin} onChange={(event) => setPin(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") submit(); }} type="password" inputMode="numeric" /></div>
        {message && <div className="error">{message}</div>}
        <button className="premium-primary" disabled={!canSubmit} onClick={submit}>{busy ? <span className="spinner" /> : <Wifi size={20} />}{busy ? "Signing in..." : "Sign in with PIN"}</button>
        <PreLoginUpdateControl updateState={updateState} updateVersion={updateVersion} onCheckForUpdates={onCheckForUpdates} onInstallUpdate={onInstallUpdate} />
      </LoginCard>
    </AuthShell>
  );
}

function FingerprintCheckoutPrompt({
  cashierName,
  onClose,
  onConfirm,
  onSupervisorConfirm
}: {
  cashierName: string;
  onClose: () => void;
  onConfirm: () => Promise<void>;
  onSupervisorConfirm: (pin: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState("");
  const [fallbackOpen, setFallbackOpen] = useState(false);
  const [supervisorPin, setSupervisorPin] = useState("");
  const automaticScanStarted = useRef(false);

  async function scanAndConfirm() {
    setBusy(true);
    setMessage("");
    try {
      await onConfirm();
    } catch (err) {
      setMessage(String(err).replace(/^Error:\s*/, ""));
      setBusy(false);
    }
  }

  useEffect(() => {
    if (automaticScanStarted.current) return;
    automaticScanStarted.current = true;
    const timer = window.setTimeout(() => {
      void scanAndConfirm();
    }, 150);
    return () => window.clearTimeout(timer);
  }, []);

  async function confirmSupervisorPin() {
    if (busy || !/^\d{4}$/.test(supervisorPin)) return;
    setBusy(true);
    setMessage("");
    try {
      await onSupervisorConfirm(supervisorPin);
    } catch (err) {
      setMessage(String(err).replace(/^Error:\s*/, ""));
      setSupervisorPin("");
      setBusy(false);
    }
  }

  return (
    <div className="pin-confirm-backdrop" role="presentation">
      <section className="pin-confirm-card fingerprint-confirm-card" role="dialog" aria-modal="true" aria-labelledby="fingerprint-checkout-title">
        <div className="pin-confirm-head">
          <span><ShieldCheck size={18} /> Secure checkout</span>
          <button type="button" onClick={onClose} aria-label="Cancel fingerprint confirmation"><X size={18} /></button>
        </div>
        {!fallbackOpen ? (
          <>
            <div className={"fingerprint-scan-visual" + (busy ? " scanning" : "")}>
              <Fingerprint size={58} />
              <i />
            </div>
            <h2 id="fingerprint-checkout-title">Confirm {cashierName}'s fingerprint</h2>
          </>
        ) : (
          <>
            <div className="supervisor-override-icon"><KeyRound size={34} /></div>
            <h2 id="fingerprint-checkout-title">Supervisor emergency approval</h2>
            <p>Use only when the fingerprint reader or cashier's finger is unavailable. This approval is recorded.</p>
            <label className="supervisor-pin-label" htmlFor="supervisor-checkout-pin">Supervisor PIN</label>
            <input
              id="supervisor-checkout-pin"
              className="supervisor-pin-input"
              type="password"
              inputMode="numeric"
              autoComplete="off"
              maxLength={4}
              autoFocus
              value={supervisorPin}
              onChange={(event) => setSupervisorPin(event.target.value.replace(/\D/g, "").slice(0, 4))}
              onKeyDown={(event) => { if (event.key === "Enter") confirmSupervisorPin(); }}
              aria-label="Four digit supervisor emergency PIN"
            />
          </>
        )}
        {message && <div className="pin-confirm-error">{message}</div>}
        {!fallbackOpen ? (
          <>
            <button className="pin-confirm-primary" type="button" disabled={busy || !message} onClick={scanAndConfirm}>
              {busy ? <span className="spinner" /> : <Fingerprint size={22} />}
              {busy ? "Reading fingerprint..." : "Try fingerprint again"}
            </button>
            <button className="supervisor-fallback-toggle" type="button" disabled={busy} onClick={() => { setFallbackOpen(true); setMessage(""); }}>
              <KeyRound size={16} /> Scanner unavailable? Use supervisor PIN
            </button>
          </>
        ) : (
          <>
            <button className="pin-confirm-primary" type="button" disabled={busy || !/^\d{4}$/.test(supervisorPin)} onClick={confirmSupervisorPin}>
              {busy ? <span className="spinner" /> : <ShieldCheck size={22} />}
              {busy ? "Verifying supervisor..." : "Approve and issue invoice"}
            </button>
            <button className="supervisor-fallback-toggle" type="button" disabled={busy} onClick={() => {
              setFallbackOpen(false);
              setSupervisorPin("");
              setMessage("");
              setBusy(true);
              window.setTimeout(() => { void scanAndConfirm(); }, 150);
            }}>
              <Fingerprint size={16} /> Return to fingerprint
            </button>
          </>
        )}
      </section>
    </div>
  );
}

function ReceiptPreview({ receipt, onClose }: { receipt: Receipt; onClose: () => void }) {
  return (
    <div className="receipt-backdrop">
      <div className="receipt-modal">
        <div className="receipt-title">
          <div>
            <span>Invoice receipt</span>
            <strong>{receipt.number}</strong>
          </div>
          <button className="receipt-x" onClick={onClose} aria-label="Close receipt">×</button>
        </div>
        <div className="receipt" id="receipt-print">
          <h2>{receipt.branchName}</h2>
          {receiptServiceHeading(receipt) && <p><strong>{receiptServiceHeading(receipt)}</strong></p>}
          <p>{formatBusinessDateTime(receipt.ts)}</p>
          <p>Receipt: {receipt.number}</p>
          <p>Cashier: {receipt.cashierName}</p>
          <p>Customer: {receipt.customerName}</p>
          {receipt.note && <p>Note: {receipt.note}</p>}
          <hr />
          {receipt.items.map((item) => (
            <div className="receipt-line" key={item.name + item.qty}>
              <span>{item.qty} x {item.name}</span>
              <b>{money(item.qty * item.priceCents)}</b>
            </div>
          ))}
          <hr />
          <div className="receipt-total"><span>Total</span><b>{money(receipt.totalCents)}</b></div>
          <p>{receipt.paidCents ? "M-Pesa paid: " + money(receipt.paidCents) + " · Balance: " + money(receipt.totalCents - receipt.paidCents) : "Open invoice - not paid at checkout."}</p>
          <p>Thank you.</p>
        </div>
        <div className="receipt-actions">
          <button onClick={() => printReceipt(receipt)}>Print receipt</button>
          <button className="ghost" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}
