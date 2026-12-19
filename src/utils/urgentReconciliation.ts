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
  VatTreatment,
} from '../types/accounting';
import { getMonthYearFromDate } from './formatters';
import { resolveExpenseVatBreakdown } from './vatCompliance';

const NON_DEDUCTIBLE_TAG_REGEX = /\s*\[รวม\s*VAT\s*ต้องห้ามเป็นค่าใช้จ่าย\]/gi;

export function stripNonDeductibleTag(desc?: string): string {
  return (desc || '').replace(NON_DEDUCTIBLE_TAG_REGEX, '').trim();
}

export function normalizeUrgentVoucherKey(voucherNo?: string): string {
  return (voucherNo || '').trim().toUpperCase();
}

function getTimestampMillis(value: unknown): number {
  if (!value) return 0;
  if (value instanceof Timestamp) return value.toMillis();
  const obj = value as { toMillis?: () => number; seconds?: number };
  if (typeof obj.toMillis === 'function') {
    try {
      return obj.toMillis();
    } catch {
      return 0;
    }
  }
  if (typeof obj.seconds === 'number' && Number.isFinite(obj.seconds)) {
    return obj.seconds * 1000;
  }
  return 0;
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

export function findMatchedUrgentRequestForExpense(
  exp: Pick<Expense, 'id' | 'emergencyVoucherNo'>,
  urgentRequests: UrgentExpenseRequest[]
): UrgentExpenseRequest | undefined {
  if (!urgentRequests || urgentRequests.length === 0) return undefined;

  const byLinkedId = urgentRequests.find(
    (r) => (r.importedExpenseId || '').trim() === exp.id
  );
  if (byLinkedId) return byLinkedId;

  const expVoucher = normalizeUrgentVoucherKey(exp.emergencyVoucherNo);
  if (!expVoucher) return undefined;

  return urgentRequests.find(
    (r) => normalizeUrgentVoucherKey(r.voucherNo) === expVoucher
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

export interface FieldSyncDiff {
  field:
    | 'vendorName'
    | 'vendorTaxId'
    | 'payerName'
    | 'payerType'
    | 'paymentDate'
    | 'description'
    | 'netPaid';
  labelTh: string;
  urgentValue: string;
  expenseValue: string;
}

export interface MatchedDataDriftItem {
  request: UrgentExpenseRequest;
  expense: Expense;
  diffs: FieldSyncDiff[];
  newerSide: 'urgent' | 'expense' | 'equal';
}

export function detectLinkedRecordDrift(
  req: UrgentExpenseRequest,
  exp: Expense
): FieldSyncDiff[] {
  const diffs: FieldSyncDiff[] = [];

  const reqVendor = ((req.vendorName || '').trim() || (req.payerName || '').trim()).trim();
  const expVendor = (exp.supplierName || '').trim();
  if (reqVendor && expVendor && reqVendor !== expVendor) {
    diffs.push({
      field: 'vendorName',
      labelTh: 'ชื่อร้านค้า / ผู้รับเงิน',
      urgentValue: reqVendor,
      expenseValue: expVendor,
    });
  }

  const reqTax = (req.vendorTaxId || '').trim();
  const expTax = (exp.supplierTaxId || '').trim();
  if ((reqTax || expTax) && reqTax !== expTax) {
    diffs.push({
      field: 'vendorTaxId',
      labelTh: 'เลขผู้เสียภาษีร้านค้า',
      urgentValue: reqTax || '-',
      expenseValue: expTax || '-',
    });
  }

  const reqPayer = (req.payerName || '').trim();
  const expPayer = (exp.payerName || '').trim();
  if (reqPayer && expPayer && reqPayer !== expPayer) {
    diffs.push({
      field: 'payerName',
      labelTh: 'ผู้ทำเรื่อง / ผู้สำรองจ่าย',
      urgentValue: reqPayer,
      expenseValue: expPayer,
    });
  }

  if (exp.payerType && req.payerType && exp.payerType !== req.payerType) {
    diffs.push({
      field: 'payerType',
      labelTh: 'ประเภทผู้สำรองจ่าย',
      urgentValue: req.payerType === 'supplier' ? 'ซัพพลายเยอร์' : 'พนักงาน',
      expenseValue: exp.payerType === 'supplier' ? 'ซัพพลายเยอร์' : 'พนักงาน',
    });
  }

  const reqDate = (req.paymentDate || '').trim().slice(0, 10);
  const expDate = (exp.paymentDate || '').trim().slice(0, 10);
  if (reqDate && expDate && reqDate !== expDate) {
    diffs.push({
      field: 'paymentDate',
      labelTh: 'วันที่จ่ายเงิน',
      urgentValue: reqDate,
      expenseValue: expDate,
    });
  }

  const reqDesc = stripNonDeductibleTag(req.description);
  const expDesc = stripNonDeductibleTag(exp.description);
  if (reqDesc && expDesc && reqDesc !== expDesc) {
    diffs.push({
      field: 'description',
      labelTh: 'รายละเอียดค่าใช้จ่าย',
      urgentValue: reqDesc,
      expenseValue: expDesc,
    });
  }

  const reqNet = Number(req.netPaid) || 0;
  const expNet = Number(exp.netPaid) || 0;
  if (Math.abs(reqNet - expNet) > 0.05) {
    diffs.push({
      field: 'netPaid',
      labelTh: 'ยอดจ่ายสุทธิ',
      urgentValue: reqNet.toFixed(2),
      expenseValue: expNet.toFixed(2),
    });
  }

  return diffs;
}

export interface TwoWayReconciliationAudit {
  totalUrgentRequests: number;
  totalExpenses: number;
  totalEmergencyExpenses: number;
  /** Urgent requests cleanly saved in `expenses` AND status is `'imported'` */
  matchedSynced: Array<{ request: UrgentExpenseRequest; expense: Expense }>;
  /** Urgent requests already present in `expenses`, but `urgent_requests.status` is still stale */
  matchedNeedsStatusSync: Array<{ request: UrgentExpenseRequest; expense: Expense }>;
  /** Matched urgent/expense pairs whose content (e.g. vendor name, description, date, netPaid) differs */
  matchedNeedsDataSync: MatchedDataDriftItem[];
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
  /** True if any mismatch, drift, duplicate, stale status, or missing record exists */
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
  const matchedNeedsDataSync: MatchedDataDriftItem[] = [];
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

      const diffs = detectLinkedRecordDrift(req, matched);
      if (diffs.length > 0) {
        const reqMs = getTimestampMillis(req.updatedAt) || getTimestampMillis(req.createdAt);
        const expMs = getTimestampMillis(matched.updatedAt) || getTimestampMillis(matched.createdAt);
        const newerSide: 'urgent' | 'expense' | 'equal' =
          Math.abs(reqMs - expMs) <= 2000
            ? 'equal'
            : reqMs > expMs
              ? 'urgent'
              : 'expense';
        matchedNeedsDataSync.push({
          request: req,
          expense: matched,
          diffs,
          newerSide,
        });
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
    matchedNeedsDataSync.length > 0 ||
    missingInExpenses.length > 0 ||
    duplicateVoucherGroups.length > 0 ||
    amountMismatchExpenses.length > 0;

  return {
    totalUrgentRequests: urgentRequests.length,
    totalExpenses: expenses.length,
    totalEmergencyExpenses: emergencyExpenses.length,
    matchedSynced,
    matchedNeedsStatusSync,
    matchedNeedsDataSync,
    missingInExpenses,
    rejectedRequests,
    duplicateVoucherGroups,
    amountMismatchExpenses,
    directEmergencyExpenses,
    hasAttentionItems,
  };
}

/**
 * Builds a schema-compliant partial `expenses` update payload from an updated
 * `urgent_requests` record while preserving the expense's cost-center mapping
 * (`projectId`/`eventName`), WHT 50 Tawi status, and non-deductible VAT accounting split.
 */
export function buildExpensePatchFromUrgentRequest(
  req: UrgentExpenseRequest,
  existingExp?: Expense,
  options?: { includePhotos?: boolean; preserveExistingNonDeductibleVat?: boolean }
): Record<string, unknown> {
  const includePhotos = options?.includePhotos !== false;
  const preserveNonDeductible = options?.preserveExistingNonDeductibleVat !== false;
  const cleanSupplierName =
    clampString(
      (req.vendorName || '').trim() ||
        (req.payerName || '').trim() ||
        existingExp?.supplierName ||
        'ไม่ระบุร้านค้า',
      FIELD_LIMITS.companyName
    ) || 'ไม่ระบุร้านค้า';
  const cleanSupplierTaxId = clampString(req.vendorTaxId || '', FIELD_LIMITS.taxId);
  const cleanPayerName = clampString(
    (req.payerName || '').trim() || existingExp?.payerName || cleanSupplierName,
    FIELD_LIMITS.companyName
  );
  const cleanPayerPhone = clampString(
    (req.submitterPhone || '').trim() || existingExp?.payerPhone || '',
    FIELD_LIMITS.phone
  );
  const cleanUrgencyReason = clampString(req.urgencyReason || '', 500);

  const rawPaymentDate = clampString(req.paymentDate || existingExp?.paymentDate || '', 30);
  const cleanPaymentDate =
    rawPaymentDate.length >= 8 ? rawPaymentDate : new Date().toISOString().slice(0, 10);
  const cleanMonthYear = getMonthYearFromDate(cleanPaymentDate);

  const reqBase = Math.max(0, Number(req.amount) || 0);
  const reqVatRate = Math.min(30, Math.max(0, Number(req.vatRate) || 0));
  const reqVatAmt = Math.max(0, Number(req.vatAmount) || 0);
  const reqWhtRate = Math.min(30, Math.max(0, Number(req.whtRate) || 0));
  const reqWhtAmt = Math.max(0, Number(req.whtAmount) || 0);
  const reqNet = Math.max(0, Number(req.netPaid) || 0);

  const existingVb = existingExp ? resolveExpenseVatBreakdown(existingExp) : null;
  const canPreserveLegacyNonDeductible = Boolean(
    preserveNonDeductible &&
      existingExp &&
      existingVb?.treatment === 'non_deductible' &&
      existingVb.nonDeductibleVat > 0 &&
      Math.abs((existingExp.netPaid || 0) - reqNet) <= 0.05 &&
      reqVatAmt === 0 &&
      req.vatTreatment !== 'deductible'
  );

  // Determine effective VAT treatment: preserve existing non_deductible accounting split
  // when netPaid matches and the user wasn't explicitly changing tax treatment.
  let effectiveTreatment: VatTreatment;
  if (canPreserveLegacyNonDeductible) {
    effectiveTreatment = 'non_deductible';
  } else if (
    req.vatTreatment === 'deductible' ||
    req.vatTreatment === 'non_deductible' ||
    req.vatTreatment === 'none'
  ) {
    effectiveTreatment = req.vatTreatment;
  } else if (existingVb) {
    effectiveTreatment = existingVb.treatment;
  } else {
    effectiveTreatment = reqVatAmt > 0 || reqVatRate > 0 ? 'deductible' : 'none';
  }

  let finalAmount: number;
  let finalVatRate: number;
  let finalVatAmount: number;
  let finalPreVatBase: number;
  let finalNonDeductibleVat: number;
  let finalNetPaid: number;

  if (canPreserveLegacyNonDeductible && existingExp && existingVb) {
    // Keep existing folded non-deductible breakdown intact when only metadata changed
    finalPreVatBase = Number(existingVb.baseBeforeVat.toFixed(2));
    finalNonDeductibleVat = Number(existingVb.nonDeductibleVat.toFixed(2));
    finalAmount = Number((existingExp.amount || finalPreVatBase + finalNonDeductibleVat).toFixed(2));
    finalVatRate = 0;
    finalVatAmount = 0;
    finalNetPaid = Math.max(0, Number((finalAmount - reqWhtAmt).toFixed(2)));
  } else if (effectiveTreatment === 'non_deductible' && reqVatAmt > 0) {
    finalPreVatBase = Number(reqBase.toFixed(2));
    finalNonDeductibleVat = Number(reqVatAmt.toFixed(2));
    finalAmount = Number((reqBase + reqVatAmt).toFixed(2));
    finalVatRate = 0;
    finalVatAmount = 0;
    finalNetPaid = Math.max(0, Number((finalAmount - reqWhtAmt).toFixed(2)));
  } else if (effectiveTreatment === 'deductible' && reqVatAmt > 0) {
    finalPreVatBase = Number(reqBase.toFixed(2));
    finalNonDeductibleVat = 0;
    finalAmount = Number(reqBase.toFixed(2));
    finalVatRate = reqVatRate;
    finalVatAmount = Number(reqVatAmt.toFixed(2));
    finalNetPaid = Math.max(0, Number((finalAmount + finalVatAmount - reqWhtAmt).toFixed(2)));
  } else {
    effectiveTreatment = 'none';
    finalPreVatBase = Number(reqBase.toFixed(2));
    finalNonDeductibleVat = 0;
    finalAmount = Number(reqBase.toFixed(2));
    finalVatRate = 0;
    finalVatAmount = 0;
    finalNetPaid = Math.max(0, Number((finalAmount - reqWhtAmt).toFixed(2)));
  }

  const baseCleanDesc =
    stripNonDeductibleTag(req.description) ||
    stripNonDeductibleTag(existingExp?.description) ||
    'ค่าใช้จ่ายเบิกด่วน';
  const finalDescription =
    effectiveTreatment === 'non_deductible' && finalNonDeductibleVat > 0
      ? clampString(
          `${baseCleanDesc} [รวม VAT ต้องห้ามเป็นค่าใช้จ่าย]`,
          FIELD_LIMITS.description
        )
      : clampString(baseCleanDesc, FIELD_LIMITS.description);

  const patch: Record<string, unknown> = {
    supplierName: cleanSupplierName,
    supplierTaxId: cleanSupplierTaxId,
    payerType: req.payerType === 'supplier' ? 'supplier' : 'employee',
    payerName: cleanPayerName,
    payerPhone: cleanPayerPhone,
    description: finalDescription,
    urgencyReason: cleanUrgencyReason,
    paymentDate: cleanPaymentDate,
    monthYear: cleanMonthYear,
    amount: finalAmount,
    vatRate: finalVatRate,
    vatAmount: finalVatAmount,
    vatTreatment: effectiveTreatment,
    preVatBaseAmount: finalPreVatBase,
    nonDeductibleVatAmount: finalNonDeductibleVat,
    whtRate: reqWhtRate,
    whtAmount: Number(reqWhtAmt.toFixed(2)),
    netPaid: finalNetPaid,
    updatedAt: serverTimestamp(),
  };

  if (includePhotos) {
    const safeReceipt =
      req.receiptUrl && req.receiptUrl.startsWith('data:image/')
        ? getUtf8ByteLength(req.receiptUrl) <= 59500
          ? req.receiptUrl
          : undefined
        : req.receiptUrl !== undefined
          ? clampString(req.receiptUrl, 58000)
          : undefined;
    const safeExtra =
      req.extraPhotoUrl && req.extraPhotoUrl.startsWith('data:image/')
        ? getUtf8ByteLength(req.extraPhotoUrl) <= 59500
          ? req.extraPhotoUrl
          : undefined
        : req.extraPhotoUrl !== undefined
          ? clampString(req.extraPhotoUrl, 58000)
          : undefined;

    if (safeReceipt !== undefined) patch.receiptUrl = safeReceipt;
    if (safeExtra !== undefined) patch.extraPhotoUrl = safeExtra;
  }

  return patch;
}

export async function syncUrgentRequestToExpense(
  req: UrgentExpenseRequest,
  existingExp: Expense,
  options?: { includePhotos?: boolean; preserveExistingNonDeductibleVat?: boolean }
): Promise<void> {
  const patch = buildExpensePatchFromUrgentRequest(req, existingExp, options);
  await updateDoc(doc(db, 'expenses', existingExp.id), patch);
}

/**
 * Builds a schema-compliant `urgent_requests` update patch from an updated `Expense`
 * so edits in the accounting ledger stay synchronized back to the urgent request inbox.
 */
export function buildUrgentRequestPatchFromExpense(
  exp: Expense,
  existingReq: UrgentExpenseRequest
): Omit<Partial<UrgentExpenseRequest>, 'createdAt' | 'updatedAt'> & {
  status: UrgentRequestStatus;
} {
  const vb = resolveExpenseVatBreakdown(exp);
  const vatAmtForUrgent =
    vb.treatment === 'non_deductible'
      ? Number(vb.nonDeductibleVat.toFixed(2))
      : vb.treatment === 'deductible'
        ? Number(vb.claimableVat.toFixed(2))
        : 0;
  const vatRateForUrgent =
    vb.treatment === 'none' ? 0 : Math.min(30, Math.max(0, vb.effectiveVatRate));

  const cleanDesc =
    stripNonDeductibleTag(exp.description) ||
    stripNonDeductibleTag(existingReq.description) ||
    'ค่าใช้จ่ายเบิกด่วน';

  const safeReceipt =
    exp.receiptUrl && exp.receiptUrl.startsWith('data:image/')
      ? getUtf8ByteLength(exp.receiptUrl) <= 59500
        ? exp.receiptUrl
        : existingReq.receiptUrl || ''
      : clampString(exp.receiptUrl ?? existingReq.receiptUrl ?? '', 58000);
  const safeExtra =
    exp.extraPhotoUrl && exp.extraPhotoUrl.startsWith('data:image/')
      ? getUtf8ByteLength(exp.extraPhotoUrl) <= 59500
        ? exp.extraPhotoUrl
        : existingReq.extraPhotoUrl || ''
      : clampString(exp.extraPhotoUrl ?? existingReq.extraPhotoUrl ?? '', 58000);

  return {
    vendorName: clampString(exp.supplierName || existingReq.vendorName || '', FIELD_LIMITS.companyName),
    vendorTaxId: clampString(exp.supplierTaxId ?? existingReq.vendorTaxId ?? '', FIELD_LIMITS.taxId),
    payerType:
      exp.payerType === 'supplier' || exp.payerType === 'employee'
        ? exp.payerType
        : existingReq.payerType || 'employee',
    payerName:
      clampString(exp.payerName || existingReq.payerName || exp.supplierName, FIELD_LIMITS.companyName) ||
      existingReq.payerName,
    submitterPhone: clampString(
      (exp.payerPhone || '').trim() || existingReq.submitterPhone || '',
      FIELD_LIMITS.phone
    ),
    description: clampString(cleanDesc, FIELD_LIMITS.description) || existingReq.description,
    urgencyReason: clampString(
      exp.urgencyReason !== undefined ? exp.urgencyReason : existingReq.urgencyReason || '',
      500
    ),
    paymentDate:
      clampString(exp.paymentDate, 30).length >= 8
        ? clampString(exp.paymentDate, 30)
        : existingReq.paymentDate,
    amount: Math.min(50000000, Math.max(0, Number(vb.baseBeforeVat.toFixed(2)))),
    vatRate: vatRateForUrgent,
    vatAmount: vatAmtForUrgent,
    vatTreatment: vb.treatment,
    whtRate: Math.min(30, Math.max(0, Number(exp.whtRate) || 0)),
    whtAmount: Math.max(0, Number(exp.whtAmount) || 0),
    netPaid: Math.min(50000000, Math.max(0, Number(exp.netPaid) || 0)),
    receiptUrl: safeReceipt,
    extraPhotoUrl: safeExtra,
    status: 'imported',
    importedExpenseId: exp.id,
  };
}

export async function syncExpenseToUrgentRequest(
  exp: Expense,
  existingReq: UrgentExpenseRequest
): Promise<void> {
  const patch = buildUrgentRequestPatchFromExpense(exp, existingReq);
  await safeUpdateUrgentRequestDoc(existingReq.id, existingReq, patch);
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
