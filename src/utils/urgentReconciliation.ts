import { FieldValue, serverTimestamp, Timestamp } from 'firebase/firestore';
import {
  clampString,
  Expense,
  FIELD_LIMITS,
  UrgentExpenseRequest,
  UrgentRequestStatus,
} from '../types/accounting';

export function normalizeUrgentVoucherKey(voucherNo?: string): string {
  return (voucherNo || '').trim().toUpperCase();
}

export function findMatchedExpenseForUrgentRequest(
  req: Pick<UrgentExpenseRequest, 'importedExpenseId' | 'voucherNo'>,
  expenses: Expense[]
): Expense | undefined {
  if (!expenses || expenses.length === 0) return undefined;

  const linkedId = (req.importedExpenseId || '').trim();
  if (linkedId) {
    const byId = expenses.find((e) => e.id === linkedId);
    if (byId) return byId;
  }

  const reqVoucher = normalizeUrgentVoucherKey(req.voucherNo);
  if (!reqVoucher) return undefined;

  return expenses.find(
    (e) => normalizeUrgentVoucherKey(e.emergencyVoucherNo) === reqVoucher
  );
}

export function getEffectiveUrgentRequestStatus(
  req: UrgentExpenseRequest,
  expenses: Expense[]
): UrgentRequestStatus {
  if (req.status === 'rejected') return 'rejected';
  if (req.status === 'imported') return 'imported';
  if (req.importedExpenseId && req.importedExpenseId.trim().length > 0) {
    return 'imported';
  }
  if (findMatchedExpenseForUrgentRequest(req, expenses)) {
    return 'imported';
  }
  return req.status || 'pending_review';
}

export function isUrgentRequestImported(
  req: UrgentExpenseRequest,
  expenses: Expense[]
): boolean {
  return getEffectiveUrgentRequestStatus(req, expenses) === 'imported';
}

/**
 * Builds a complete, schema-compliant urgent_requests document payload for
 * sanitized fallback `setDoc` writes when an older document fails partial `updateDoc`.
 */
export function buildSanitizedUrgentRequestDoc(
  req: UrgentExpenseRequest,
  overrides: Omit<Partial<UrgentExpenseRequest>, 'createdAt' | 'updatedAt'> & {
    status: UrgentRequestStatus;
    updatedAt: Timestamp | FieldValue;
    createdAt?: Timestamp | FieldValue;
  }
): Record<string, unknown> {
  const { updatedAt: overrideUpdatedAt, createdAt: overrideCreatedAt, ...restOverrides } =
    overrides;
  const merged: UrgentExpenseRequest = {
    ...req,
    ...restOverrides,
  };

  const phone = clampString(merged.submitterPhone, FIELD_LIMITS.phone);
  const lineId = clampString(merged.submitterLineId, 100);
  const rawEmail = clampString(merged.submitterEmail, FIELD_LIMITS.email);
  const hasValidContact =
    lineId.length >= 1 || rawEmail.length >= 3 || phone.length >= 6;

  const createdAtValue =
    overrideCreatedAt ||
    (req.createdAt instanceof Timestamp
      ? req.createdAt
      : req.createdAt &&
          typeof (req.createdAt as { seconds?: number }).seconds === 'number'
        ? req.createdAt
        : serverTimestamp());

  const payload: Record<string, unknown> = {
    voucherNo: clampString(merged.voucherNo, 60) || 'URG-LEGACY',
    payerType: merged.payerType === 'supplier' ? 'supplier' : 'employee',
    payerName: clampString(merged.payerName, FIELD_LIMITS.companyName) || 'ไม่ระบุผู้ส่ง',
    submitterLineId: lineId,
    submitterEmail: hasValidContact ? rawEmail : 'noreply@jaikladigital.com',
    submitterPhone: phone,
    projectName: clampString(merged.projectName, FIELD_LIMITS.eventName) || 'ค่าใช้จ่ายทั่วไป',
    vendorName: clampString(merged.vendorName, FIELD_LIMITS.companyName),
    vendorTaxId: clampString(merged.vendorTaxId, FIELD_LIMITS.taxId),
    description: clampString(merged.description, FIELD_LIMITS.description) || 'ค่าใช้จ่ายเบิกด่วน',
    urgencyReason: clampString(merged.urgencyReason, 500),
    amount: Math.min(50000000, Math.max(0, Number(merged.amount) || 0)),
    vatRate: Math.min(30, Math.max(0, Number(merged.vatRate) || 0)),
    vatAmount: Math.max(0, Number(merged.vatAmount) || 0),
    vatTreatment:
      merged.vatTreatment === 'deductible' ||
      merged.vatTreatment === 'non_deductible' ||
      merged.vatTreatment === 'none'
        ? merged.vatTreatment
        : (Number(merged.vatAmount) || 0) > 0
          ? 'deductible'
          : 'none',
    whtRate: Math.min(30, Math.max(0, Number(merged.whtRate) || 0)),
    whtAmount: Math.max(0, Number(merged.whtAmount) || 0),
    netPaid: Math.min(50000000, Math.max(0, Number(merged.netPaid) || 0)),
    paymentDate:
      clampString(merged.paymentDate, 30).length >= 8
        ? clampString(merged.paymentDate, 30)
        : new Date().toISOString().slice(0, 10),
    receiptUrl: clampString(merged.receiptUrl, 58000),
    extraPhotoUrl: clampString(merged.extraPhotoUrl, 58000),
    status: overrides.status,
    importedExpenseId: clampString(merged.importedExpenseId, 128),
    lineNotifiedAt: clampString(merged.lineNotifiedAt, 50),
    lineNotifyChannel: clampString(merged.lineNotifyChannel, 50),
    reviewNotes: clampString(merged.reviewNotes, 500),
    createdAt: createdAtValue,
    updatedAt: overrideUpdatedAt,
  };

  return payload;
}
