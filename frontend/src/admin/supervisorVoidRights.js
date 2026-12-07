export const SUPERVISOR_VOID_RIGHTS_CONFIGURED = "supervisor_void_rights_configured";

export function canSupervisorApproveVoids(rights) {
  if (!Array.isArray(rights)) return false;
  const invoiceRight = rights.includes("supervisor_app_rights") ? "supervisor_invoices" : "invoices";
  if (!rights.includes(invoiceRight)) return false;
  return rights.includes("supervisor_voids") || !rights.includes(SUPERVISOR_VOID_RIGHTS_CONFIGURED);
}
