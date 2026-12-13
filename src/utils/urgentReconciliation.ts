import {
  doc,
  FieldValue,
  getDoc,
  getDocFromServer,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
} from 'firebase/firestore';
import { db } from '../firebase';
import {
  clampString,
  Expense,
  FIELD_LIMITS,
  getUtf8ByteLength,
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

/**
 * Checks whether an urgent request appears to have a broken link
 * (e.g., marked as imported in `urgent_requests`, yet missing from `expenses`).
 */
export function hasBrokenExpenseLink(
  req: UrgentExpenseRequest,
  expenses: Expense[]
): boolean {
  if (req.status === 'rejected') return false;
  const matched = findMatchedExpenseForUrgentRequest(req, expenses);
  if (matched) return false;
  return req.status === 'imported' || Boolean((req.importedExpenseId || '').trim());
}

/**
 * Resolves the true effective status by cross-checking `expenses` in the database:
 * - Only reports `'imported'` when a real expense exists in `expenses` (prevents false
 *   "already imported" labels if the expense document was deleted or never created).
 * - If `expenses` hasn't loaded any rows yet and `req.status === 'imported'`, preserves `'imported'`.
 */
export function getEffectiveUrgentRequestStatus(
  req: UrgentExpenseRequest,
  expenses: Expense[]
): UrgentRequestStatus {
  if (req.status === 'rejected') return 'rejected';
  const matched = findMatchedExpenseForUrgentRequest(req, expenses);
  if (matched) return 'imported';

  // If expenses has records loaded and no match exists, do NOT mask a missing/broken import
  if (expenses.length > 0 && hasBrokenExpenseLink(req, expenses)) {
    return 'pending_review';
  }

  if (req.status === 'imported') return 'imported';
  return req.status || 'pending_review';
}

export function isUrgentRequestImported(
  req: UrgentExpenseRequest,
  expenses: Expense[]
): boolean {
  return getEffectiveUrgentRequestStatus(req, expenses) === 'imported';
}

export interface DuplicateVoucherGroup {
  voucherNo: string;
  expenses: Expense[];
}

export interface ExpenseMathMismatchItem {
  expense: Expense;
  expectedNetPaid: number;
  recordedNetPaid: number;
  diffAmount: number;
}

export interface TwoWayReconciliationAudit {
  totalUrgentRequests: number;
  totalExpenses: number;
  totalEmergencyExpenses: number;
  /** Urgent requests cleanly saved in `expenses` AND status is `'imported'` */
  matchedSynced: Array<{ request: UrgentExpenseRequest; expense: Expense }>;
  /** Urgent requests already present in `expenses`, but `urgent_requests.status` is still stale */
  matchedNeedsStatusSync: Array<{ request: UrgentExpenseRequest; expense: Expense }>;
  /** Urgent requests (`status !== 'rejected'`) missing in `expenses` */
  missingInExpenses: Array<{
    request: UrgentExpenseRequest;
    isBrokenImportFlag: boolean;
  }>;
  /** Rejected requests */
  rejectedRequests: UrgentExpenseRequest[];
  /** Same `emergencyVoucherNo` appearing more than once in `expenses` */
  duplicateVoucherGroups: DuplicateVoucherGroup[];
  /** Emergency/urgent expenses whose `amount + vatAmount - whtAmount` differs from `netPaid` */
  amountMismatchExpenses: ExpenseMathMismatchItem[];
  /** Emergency expenses in `expenses` created directly without an `urgent_requests` origin */
  directEmergencyExpenses: Expense[];
  /** True if any mismatch, duplicate, stale status, or missing record exists */
  hasAttentionItems: boolean;
}

/**
 * Performs a complete two-way consistency audit between:
 *  - Side A: `urgent_requests` (public/LINE urgent requests inbox)
 *  - Side B: `expenses` (official accounting ledger)
 */
export function auditUrgentAndExpenseConsistency(
  urgentRequests: UrgentExpenseRequest[],
  expenses: Expense[]
): TwoWayReconciliationAudit {
  const matchedSynced: Array<{ request: UrgentExpenseRequest; expense: Expense }> = [];
  const matchedNeedsStatusSync: Array<{ request: UrgentExpenseRequest; expense: Expense }> = [];
  const missingInExpenses: Array<{
    request: UrgentExpenseRequest;
    isBrokenImportFlag: boolean;
  }> = [];
  const rejectedRequests: UrgentExpenseRequest[] = [];

  const matchedExpenseIds = new Set<string>();
  const urgentVoucherKeys = new Set<string>();

  for (const req of urgentRequests) {
    const vKey = normalizeUrgentVoucherKey(req.voucherNo);
    if (vKey) urgentVoucherKeys.add(vKey);

    if (req.status === 'rejected') {
      rejectedRequests.push(req);
      continue;
    }

    const matched = findMatchedExpenseForUrgentRequest(req, expenses);
    if (matched) {
      matchedExpenseIds.add(matched.id);
      if (req.status === 'imported' && req.importedExpenseId === matched.id) {
        matchedSynced.push({ request: req, expense: matched });
      } else if (req.status === 'imported' && !req.importedExpenseId) {
        matchedNeedsStatusSync.push({ request: req, expense: matched });
      } else if (req.status !== 'imported') {
        matchedNeedsStatusSync.push({ request: req, expense: matched });
      } else {
        matchedSynced.push({ request: req, expense: matched });
      }
    } else {
      missingInExpenses.push({
        request: req,
        isBrokenImportFlag: hasBrokenExpenseLink(req, expenses),
      });
    }
  }

  // Side B analysis: detect duplicate emergencyVoucherNo entries in `expenses`
  const byVoucherMap = new Map<string, Expense[]>();
  const emergencyExpenses = expenses.filter((e) => e.isEmergencyCash);
  const directEmergencyExpenses: Expense[] = [];
  const amountMismatchExpenses: ExpenseMathMismatchItem[] = [];

  for (const exp of expenses) {
    const vKey = normalizeUrgentVoucherKey(exp.emergencyVoucherNo);
    if (vKey) {
      const list = byVoucherMap.get(vKey) || [];
      list.push(exp);
      byVoucherMap.set(vKey, list);
    }

    if (exp.isEmergencyCash && !matchedExpenseIds.has(exp.id)) {
      if (!vKey || !urgentVoucherKeys.has(vKey)) {
        directEmergencyExpenses.push(exp);
      }
    }

    const baseAmt = Number(exp.amount) || 0;
    const vatAmt = Number(exp.vatAmount) || 0;
    const whtAmt = Number(exp.whtAmount) || 0;
    const recordedNet = Number(exp.netPaid) || 0;
    const expectedNet = Number((baseAmt + vatAmt - whtAmt).toFixed(2));
    const diffAmount = Number(Math.abs(expectedNet - recordedNet).toFixed(2));
    if (diffAmount > 0.05) {
      amountMismatchExpenses.push({
        expense: exp,
        expectedNetPaid: expectedNet,
        recordedNetPaid: recordedNet,
        diffAmount,
      });
    }
  }

  const duplicateVoucherGroups: DuplicateVoucherGroup[] = [];
  byVoucherMap.forEach((group, key) => {
    if (group.length > 1) {
      duplicateVoucherGroups.push({
        voucherNo: group[0].emergencyVoucherNo || key,
        expenses: group,
      });
    }
  });

  const hasAttentionItems =
    matchedNeedsStatusSync.length > 0 ||
    missingInExpenses.length > 0 ||
    duplicateVoucherGroups.length > 0 ||
    amountMismatchExpenses.length > 0;

  return {
    totalUrgentRequests: urgentRequests.length,
    totalExpenses: expenses.length,
    totalEmergencyExpenses: emergencyExpenses.length,
    matchedSynced,
    matchedNeedsStatusSync,
    missingInExpenses,
    rejectedRequests,
    duplicateVoucherGroups,
    amountMismatchExpenses,
    directEmergencyExpenses,
    hasAttentionItems,
  };
}

function coerceTimestamp(value: unknown): Timestamp | undefined {
  if (!value) return undefined;
  if (value instanceof Timestamp) return value;
  const obj = value as { seconds?: unknown; nanoseconds?: unknown; toDate?: () => Date };
  if (typeof obj.toDate === 'function') {
    try {
      return Timestamp.fromDate(obj.toDate());
    } catch {
      // ignore
    }
  }
  if (typeof obj.seconds === 'number' && Number.isFinite(obj.seconds)) {
    const ns =
      typeof obj.nanoseconds === 'number' && Number.isFinite(obj.nanoseconds)
        ? obj.nanoseconds
        : 0;
    return new Timestamp(obj.seconds, ns);
  }
  return undefined;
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
    overrideCreatedAt || coerceTimestamp(req.createdAt) || serverTimestamp();

  return {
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
    receiptUrl:
      merged.receiptUrl && merged.receiptUrl.startsWith('data:image/')
        ? getUtf8ByteLength(merged.receiptUrl) <= 59500
          ? merged.receiptUrl
          : ''
        : clampString(merged.receiptUrl, 58000),
    extraPhotoUrl:
      merged.extraPhotoUrl && merged.extraPhotoUrl.startsWith('data:image/')
        ? getUtf8ByteLength(merged.extraPhotoUrl) <= 59500
          ? merged.extraPhotoUrl
          : ''
        : clampString(merged.extraPhotoUrl, 58000),
    status: overrides.status,
    importedExpenseId: clampString(merged.importedExpenseId, 128),
    lineNotifiedAt: clampString(merged.lineNotifiedAt, 50),
    lineNotifyChannel: clampString(merged.lineNotifyChannel, 50),
    reviewNotes: clampString(merged.reviewNotes, 500),
    createdAt: createdAtValue,
    updatedAt: overrideUpdatedAt,
  };
}

/**
 * Updates an `urgent_requests` document safely:
 * tries `updateDoc` first, and on schema-mismatch fallback reads the live server document
 * to preserve its exact `createdAt` Timestamp before running sanitized `setDoc`.
 */
export async function safeUpdateUrgentRequestDoc(
  reqId: string,
  req: UrgentExpenseRequest,
  patch: Omit<Partial<UrgentExpenseRequest>, 'createdAt' | 'updatedAt'> & {
    status: UrgentRequestStatus;
  }
): Promise<void> {
  const ref = doc(db, 'urgent_requests', reqId);
  try {
    await updateDoc(ref, {
      ...patch,
      updatedAt: serverTimestamp(),
    });
  } catch (updateErr) {
    let serverCreatedAt = coerceTimestamp(req.createdAt);
    try {
      const serverSnap = await getDocFromServer(ref);
      if (serverSnap.exists()) {
        serverCreatedAt = coerceTimestamp(serverSnap.data()?.createdAt) || serverCreatedAt;
      }
    } catch {
      try {
        const cacheSnap = await getDoc(ref);
        if (cacheSnap.exists()) {
          serverCreatedAt = coerceTimestamp(cacheSnap.data()?.createdAt) || serverCreatedAt;
        }
      } catch {
        // Proceed with local createdAt if available
      }
    }

    const sanitizedPayload = buildSanitizedUrgentRequestDoc(req, {
      ...patch,
      ...(serverCreatedAt ? { createdAt: serverCreatedAt } : {}),
      updatedAt: serverTimestamp(),
    });

    try {
      await setDoc(ref, sanitizedPayload);
    } catch (setErr) {
      void updateErr;
      throw setErr;
    }
  }
}
