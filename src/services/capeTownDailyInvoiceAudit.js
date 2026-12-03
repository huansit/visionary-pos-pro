import { q } from "../db.js";
import { branchBusinessDays } from "./branchBusinessDays.js";
import { buildMpesaInvoiceAudit } from "../../frontend/src/admin/mpesaInvoiceAudit.js";
import { applyApprovedInvoiceLineVoids } from "../../frontend/src/admin/invoiceLineVoidReconciliation.js";
import { reconcileInvoicePaymentState } from "../../frontend/src/admin/invoicePaymentReconciliation.js";
import { invoiceIsVoidedFromData } from "../../frontend/src/admin/invoiceVoidState.js";

const BRANCH = "b_cpt";
const DAY = 86_400_000;
const NAIROBI_OFFSET = 10_800_000;

function timestamp(value) {
  const numeric = Number(value);
  return numeric > 0 && Number.isFinite(numeric) ? numeric : Date.parse(value) || 0;
}

export async function loadCapeTownDailyInvoiceAudit(now = Date.now()) {
  const [{ dayClosedAt }, firstReceipt, events] = await Promise.all([
    branchBusinessDays(BRANCH),
    q(`SELECT origination_time, created_at FROM kopokopo_transactions
       WHERE branch_id = $1
       ORDER BY COALESCE(origination_time, created_at), created_at, id LIMIT 1`, [BRANCH]),
    q(`SELECT id, type, branch_id, client_ts, payload FROM events
       WHERE type IN ('invoice', 'invoiceSettlement', 'payment', 'paymentRelease',
         'invoiceVoidRequest', 'invoiceVoidDecision', 'invoiceLineVoidRequest', 'invoiceLineVoidDecision')
       ORDER BY server_ts, id`),
  ]);
  const receipt = firstReceipt.rows[0];
  const integrationStart = timestamp(receipt?.origination_time || receipt?.created_at);
  if (!integrationStart) return null;

  const startedAt = Math.max(integrationStart, dayClosedAt
    ? dayClosedAt + 1
    : Math.floor((now + NAIROBI_OFFSET) / DAY) * DAY - NAIROBI_OFFSET);
  const byType = new Map();
  for (const row of events.rows) {
    const payload = typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload || {};
    const entries = byType.get(row.type) || [];
    entries.push({ ...payload, id: row.id, branchId: payload.branchId ?? row.branch_id, ts: payload.ts ?? row.client_ts });
    byType.set(row.type, entries);
  }

  const payments = byType.get("payment") || [];
  const released = new Set((byType.get("paymentRelease") || []).map(({ paymentId }) => paymentId));
  const paidByInvoice = new Map();
  for (const payment of payments) {
    if ((payment.status && payment.status !== "captured") || released.has(payment.id)) continue;
    const invoiceId = payment.orderId || payment.invoiceId;
    paidByInvoice.set(invoiceId, (paidByInvoice.get(invoiceId) || 0) + (Number(payment.amountCents) || 0));
  }
  const settlements = new Map();
  for (const { invoiceId, paidCents } of byType.get("invoiceSettlement") || []) {
    settlements.set(invoiceId, Math.max(settlements.get(invoiceId) || 0, Number(paidCents) || 0));
  }

  const auditData = {
    invoiceVoidRequests: byType.get("invoiceVoidRequest") || [],
    invoiceVoidDecisions: byType.get("invoiceVoidDecision") || [],
    invoiceLineVoidRequests: byType.get("invoiceLineVoidRequest") || [],
    invoiceLineVoidDecisions: byType.get("invoiceLineVoidDecision") || [],
  };
  const scoped = (byType.get("invoice") || []).filter((invoice) => {
    const issued = timestamp(invoice.ts ?? invoice.issuedAt ?? invoice.createdAt ?? invoice.date);
    return invoice.branchId === BRANCH && issued >= startedAt && issued <= now;
  });
  const invoices = applyApprovedInvoiceLineVoids(auditData, scoped).map((invoice) =>
    reconcileInvoicePaymentState({
      ...invoice,
      paidCents: Math.max(Number(invoice.paidCents) || 0, settlements.get(invoice.id) || 0),
    }, paidByInvoice.get(invoice.id) || 0, { voided: invoiceIsVoidedFromData(auditData, invoice) })
  );

  return buildMpesaInvoiceAudit({
    ...auditData,
    invoices,
    payments: payments.filter(({ id }) => !released.has(id)),
    branchAuditStarts: { [BRANCH]: integrationStart },
    auditPeriod: { startedAt, endedAt: now },
  }).summary;
}
