import { doc, getDocFromServer } from 'firebase/firestore';
import { auth, db, getFirebaseTargetInfo } from '../firebase';
import { getUtf8ByteLength } from '../types/accounting';

export interface FriendlyErrorResult {
  title: string;
  message: string;
}

export interface ExpenseRuleCheckResult {
  ok: boolean;
  reason?: string;
}

const ALLOWED_EXPENSE_KEYS = new Set<string>([
  'projectId',
  'eventName',
  'supplierId',
  'supplierName',
  'supplierTaxId',
  'supplierAddress',
  'payeeEntityType',
  'whtFormType',
  'whtIncomeCode',
  'categoryId',
  'categoryName',
  'description',
  'amount',
  'vatRate',
  'vatAmount',
  'vatTreatment',
  'preVatBaseAmount',
  'nonDeductibleVatAmount',
  'whtRate',
  'whtAmount',
  'netPaid',
  'paymentDate',
  'monthYear',
  'receiptUrl',
  'extraPhotoUrl',
  'scanFileUrl',
  'scanFileName',
  'scanFileType',
  'scanPageCount',
  'scanFileSizeBytes',
  'wht50TawiNo',
  'wht50TawiIssued',
  'incomeType50Tawi',
  'isEmergencyCash',
  'emergencyVoucherNo',
  'payerType',
  'payerName',
  'payerPhone',
  'urgencyReason',
  'emergencyStatus',
  'lineNotifiedAt',
  'lineNotifyChannel',
  'createdBy',
  'teamUids',
  'createdAt',
  'updatedAt',
]);

const REQUIRED_EXPENSE_KEYS = [
  'projectId',
  'eventName',
  'supplierName',
  'description',
  'amount',
  'vatRate',
  'vatAmount',
  'whtRate',
  'whtAmount',
  'netPaid',
  'paymentDate',
  'monthYear',
  'createdBy',
  'teamUids',
  'createdAt',
  'updatedAt',
];

function checkOptStr(
  payload: Record<string, unknown>,
  key: string,
  maxLen: number,
  labelTh: string
): string | null {
  if (!(key in payload) || payload[key] === undefined) return null;
  const val = payload[key];
  if (typeof val !== 'string') {
    return `ข้อมูลช่อง "${labelTh}" ต้องเป็นข้อความ`;
  }
  if (getUtf8ByteLength(val) > maxLen) {
    return `ข้อความในช่อง "${labelTh}" ยาวเกินกำหนด (สูงสุด ${maxLen} ไบต์)`;
  }
  return null;
}

const OPTIONAL_EMPTY_STRING_KEYS = new Set<string>([
  'supplierId',
  'supplierTaxId',
  'supplierAddress',
  'whtIncomeCode',
  'categoryId',
  'categoryName',
  'receiptUrl',
  'extraPhotoUrl',
  'scanFileUrl',
  'scanFileName',
  'scanFileType',
  'wht50TawiNo',
  'incomeType50Tawi',
  'emergencyVoucherNo',
  'payerName',
  'payerPhone',
  'urgencyReason',
  'lineNotifiedAt',
  'lineNotifyChannel',
]);

const OPTIONAL_ZERO_NUMBER_KEYS = new Set<string>([
  'nonDeductibleVatAmount',
  'scanPageCount',
  'scanFileSizeBytes',
]);

const OPTIONAL_FALSE_BOOL_KEYS = new Set<string>(['wht50TawiIssued', 'isEmergencyCash']);

/**
 * Strips empty optional strings, zero optional counters, and false optional flags
 * from a newly created `expenses` document so Firestore security rules short-circuit
 * optional checks cleanly and documents stay compact. Never strips required fields.
 */
export function compactExpenseCreatePayload<T extends Record<string, unknown>>(payload: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(payload)) {
    if (val === undefined) continue;
    if (OPTIONAL_EMPTY_STRING_KEYS.has(key) && val === '') continue;
    if (OPTIONAL_ZERO_NUMBER_KEYS.has(key) && val === 0) continue;
    if (OPTIONAL_FALSE_BOOL_KEYS.has(key) && val === false) continue;
    out[key] = val;
  }
  return out as T;
}

/**
 * Validates an outgoing `expenses` payload against Firestore rules invariants
 * before sending it to the server, returning plain Thai feedback naming the exact field if invalid.
 */
export function validateExpensePayloadForRules(
  payload: Record<string, unknown>,
  options?: { isUpdate?: boolean }
): ExpenseRuleCheckResult {
  const isUpdate = Boolean(options?.isUpdate);

  // Check unexpected keys (`hasOnly`)
  for (const key of Object.keys(payload)) {
    if (!ALLOWED_EXPENSE_KEYS.has(key)) {
      return {
        ok: false,
        reason: `พบข้อมูลส่วนเกินที่ไม่รองรับในโครงสร้างรายจ่าย (${key})`,
      };
    }
  }

  // Check required keys (`hasAll`) on create (or when full payload supplied)
  if (!isUpdate) {
    for (const reqKey of REQUIRED_EXPENSE_KEYS) {
      if (!(reqKey in payload) || payload[reqKey] === undefined || payload[reqKey] === null) {
        return {
          ok: false,
          reason: `ข้อมูลสำคัญหายไป (${reqKey}) กรุณาตรวจสอบแบบฟอร์มและลองใหม่อีกครั้ง`,
        };
      }
    }
  }

  const currentUser = auth.currentUser;
  if (!currentUser) {
    return {
      ok: false,
      reason: 'ยังไม่ได้เข้าสู่ระบบหรือเซสชันหมดอายุ กรุณาเข้าสู่ระบบด้วย Google ใหม่อีกครั้ง',
    };
  }
  if (!currentUser.emailVerified) {
    return {
      ok: false,
      reason: `บัญชี ${currentUser.email || ''} ยังไม่ได้ยืนยันอีเมล กรุณาเข้าสู่ระบบด้วย Google ใหม่อีกครั้ง`,
    };
  }

  const projectId = String(payload.projectId || '');
  if (!projectId || !/^[a-zA-Z0-9_-]{1,128}$/.test(projectId)) {
    return {
      ok: false,
      reason: 'รหัสโปรเจกต์ปลายทางไม่ถูกต้อง กรุณาเลือกโปรเจกต์ใหม่หรือลองตั้งค่าโปรเจกต์กลางอีกครั้ง',
    };
  }

  const eventName = String(payload.eventName || '');
  if (!eventName || getUtf8ByteLength(eventName) > 250) {
    return {
      ok: false,
      reason: 'ชื่อโปรเจกต์ / Event ว่างอยู่หรือยาวเกินกำหนด (สูงสุด 250 ไบต์)',
    };
  }

  const supplierName = String(payload.supplierName || '');
  if (!supplierName || getUtf8ByteLength(supplierName) > 250) {
    return {
      ok: false,
      reason: 'ชื่อร้านค้าหรือผู้รับเงินว่างอยู่หรือยาวเกินกำหนด',
    };
  }

  const description = String(payload.description || '');
  if (!description || getUtf8ByteLength(description) > 500) {
    return {
      ok: false,
      reason: 'รายละเอียดค่าใช้จ่ายว่างอยู่หรือยาวเกินกำหนด (เมื่อรวมข้อความภาษาไทยต้องไม่เกิน 500 ไบต์)',
    };
  }

  const optionalStringChecks: Array<[string, number, string]> = [
    ['supplierId', 128, 'รหัสซัพพลายเยอร์'],
    ['supplierTaxId', 30, 'เลขผู้เสียภาษีร้านค้า'],
    ['supplierAddress', 600, 'ที่อยู่ร้านค้า'],
    ['whtIncomeCode', 60, 'รหัสประเภทเงินได้ WHT'],
    ['categoryId', 128, 'รหัสหมวดหมู่'],
    ['categoryName', 150, 'ชื่อหมวดหมู่'],
    ['scanFileUrl', 2000, 'ลิงก์ไฟล์สแกน'],
    ['scanFileName', 250, 'ชื่อไฟล์สแกน'],
    ['scanFileType', 100, 'ชนิดไฟล์สแกน'],
    ['wht50TawiNo', 60, 'เลขที่ 50 ทวิ'],
    ['incomeType50Tawi', 200, 'ประเภทเงินได้ 50 ทวิ'],
    ['emergencyVoucherNo', 60, 'เลขที่ใบเบิกฉุกเฉิน'],
    ['payerName', 250, 'ชื่อผู้สำรองจ่าย'],
    ['payerPhone', 60, 'เบอร์โทรผู้สำรองจ่าย'],
    ['urgencyReason', 500, 'เหตุผลความจำเป็นเร่งด่วน'],
    ['lineNotifiedAt', 50, 'เวลาที่แจ้งเตือน LINE'],
    ['lineNotifyChannel', 50, 'ช่องทางแจ้งเตือน LINE'],
  ];

  for (const [key, maxLen, labelTh] of optionalStringChecks) {
    const errMsg = checkOptStr(payload, key, maxLen, labelTh);
    if (errMsg) return { ok: false, reason: errMsg };
  }

  if (
    'payeeEntityType' in payload &&
    payload.payeeEntityType !== undefined &&
    payload.payeeEntityType !== 'corporate' &&
    payload.payeeEntityType !== 'individual'
  ) {
    return { ok: false, reason: 'ประเภทผู้รับเงิน (นิติบุคคล/บุคคลธรรมดา) ไม่ถูกต้อง' };
  }

  if (
    'whtFormType' in payload &&
    payload.whtFormType !== undefined &&
    !['PND3', 'PND53', 'PND1', 'NONE'].includes(String(payload.whtFormType))
  ) {
    return { ok: false, reason: 'ประเภทแบบยื่นภาษีหัก ณ ที่จ่ายไม่ถูกต้อง' };
  }

  if (
    'vatTreatment' in payload &&
    payload.vatTreatment !== undefined &&
    !['none', 'deductible', 'non_deductible'].includes(String(payload.vatTreatment))
  ) {
    return { ok: false, reason: 'สิทธิ์การเคลม VAT ซื้อไม่ถูกต้อง' };
  }

  if (
    'payerType' in payload &&
    payload.payerType !== undefined &&
    payload.payerType !== 'employee' &&
    payload.payerType !== 'supplier'
  ) {
    return { ok: false, reason: 'ประเภทผู้สำรองจ่ายไม่ถูกต้อง' };
  }

  if (
    'emergencyStatus' in payload &&
    payload.emergencyStatus !== undefined &&
    !['pending_reimburse', 'approved', 'reimbursed'].includes(String(payload.emergencyStatus))
  ) {
    return { ok: false, reason: 'สถานะเบิกคืนเงินสดฉุกเฉินไม่ถูกต้อง' };
  }

  const paymentDate = String(payload.paymentDate || '');
  if (paymentDate.length < 8 || getUtf8ByteLength(paymentDate) > 30) {
    return {
      ok: false,
      reason: 'รูปแบบวันที่จ่ายเงินไม่ถูกต้อง กรุณาเลือกวัน/เดือน/ปีใหม่อีกครั้ง',
    };
  }

  const monthYear = String(payload.monthYear || '');
  if (!/^[0-9]{4}-[0-9]{2}$/.test(monthYear)) {
    return {
      ok: false,
      reason: 'รูปแบบเดือนบัญชี (YYYY-MM) ไม่ถูกต้อง กรุณาตรวจสอบวันที่จ่ายเงินอีกครั้ง',
    };
  }

  const amount = Number(payload.amount);
  const vatRate = Number(payload.vatRate);
  const vatAmount = Number(payload.vatAmount);
  const whtRate = Number(payload.whtRate);
  const whtAmount = Number(payload.whtAmount);
  const netPaid = Number(payload.netPaid);

  if (
    !Number.isFinite(amount) ||
    amount < 0 ||
    !Number.isFinite(vatAmount) ||
    vatAmount < 0 ||
    !Number.isFinite(whtAmount) ||
    whtAmount < 0 ||
    !Number.isFinite(netPaid) ||
    netPaid < 0
  ) {
    return {
      ok: false,
      reason: 'ยอดเงิน VAT หรือภาษีหัก ณ ที่จ่ายไม่ถูกต้อง (ต้องเป็นตัวเลขตั้งแต่ 0 ขึ้นไป)',
    };
  }

  if (!Number.isFinite(vatRate) || vatRate < 0 || vatRate > 30) {
    return {
      ok: false,
      reason: 'อัตรา VAT ต้องอยู่ระหว่าง 0% ถึง 30%',
    };
  }

  if (!Number.isFinite(whtRate) || whtRate < 0 || whtRate > 30) {
    return {
      ok: false,
      reason: 'อัตราหัก ณ ที่จ่าย (WHT) ต้องอยู่ระหว่าง 0% ถึง 30%',
    };
  }

  const optionalNumberChecks: Array<[string, string]> = [
    ['preVatBaseAmount', 'ฐานราคาก่อน VAT'],
    ['nonDeductibleVatAmount', 'ยอด VAT ต้องห้าม'],
    ['scanPageCount', 'จำนวนหน้าเอกสารสแกน'],
    ['scanFileSizeBytes', 'ขนาดไฟล์สแกน'],
  ];
  for (const [key, labelTh] of optionalNumberChecks) {
    if (key in payload && payload[key] !== undefined) {
      const n = Number(payload[key]);
      if (typeof payload[key] !== 'number' || !Number.isFinite(n) || n < 0) {
        return { ok: false, reason: `ข้อมูล "${labelTh}" ต้องเป็นตัวเลขที่ถูกต้องตั้งแต่ 0 ขึ้นไป` };
      }
    }
  }

  if (
    'wht50TawiIssued' in payload &&
    payload.wht50TawiIssued !== undefined &&
    typeof payload.wht50TawiIssued !== 'boolean'
  ) {
    return { ok: false, reason: 'สถานะการออก 50 ทวิไม่ถูกต้อง' };
  }

  if (
    'isEmergencyCash' in payload &&
    payload.isEmergencyCash !== undefined &&
    typeof payload.isEmergencyCash !== 'boolean'
  ) {
    return { ok: false, reason: 'ตัวบ่งชี้รายการเงินสดฉุกเฉินไม่ถูกต้อง' };
  }

  const receiptUrl = String(payload.receiptUrl || '');
  const extraPhotoUrl = String(payload.extraPhotoUrl || '');
  if (getUtf8ByteLength(receiptUrl) > 60000 || getUtf8ByteLength(extraPhotoUrl) > 60000) {
    return {
      ok: false,
      reason:
        'ขนาดรูปภาพใบเสร็จหรือภาพหน้างานยังใหญ่เกิน 60 KB ระบบกำลังปรับขนาดรูปให้อัตโนมัติไม่สำเร็จ กรุณาลองอัปโหลดหรือบีบอัดรูปอีกครั้ง',
    };
  }

  const createdBy = String(payload.createdBy || '');
  if (!isUpdate) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(createdBy) || createdBy !== currentUser.uid) {
      return {
        ok: false,
        reason: 'รหัสผู้บันทึกข้อมูลไม่ตรงกับบัญชีที่เข้าสู่ระบบ กรุณารีเฟรชหน้าเว็บหรือเข้าสู่ระบบใหม่',
      };
    }
  }

  const teamUids = Array.isArray(payload.teamUids) ? payload.teamUids : [];
  if (
    teamUids.length < 1 ||
    teamUids.length > 30 ||
    typeof teamUids[0] !== 'string' ||
    !teamUids.includes(currentUser.uid) ||
    !teamUids.every((id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id))
  ) {
    return {
      ok: false,
      reason: 'ข้อมูลสิทธิ์ผู้ใช้งานในทีมไม่สมบูรณ์ กรุณารีเฟรชหน้าเว็บหรือเข้าสู่ระบบใหม่อีกครั้ง',
    };
  }

  return { ok: true };
}

/**
 * Runs a targeted non-destructive server check when an `expenses` write fails with PERMISSION_DENIED
 * to pinpoint whether the cause is unverified auth, stale token, missing parent project on server, or rule schema mismatch.
 */
export async function diagnoseExpensePermissionFailure(
  payload: Record<string, unknown>,
  options?: { isUpdate?: boolean; error?: unknown }
): Promise<{ projectExistsOnServer?: boolean; diagnosticDetail?: string }> {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    return { diagnosticDetail: 'ไม่พบข้อมูลเซสชันผู้ใช้ (กรุณาเข้าสู่ระบบใหม่)' };
  }

  let emailVerifiedClaim = Boolean(currentUser.emailVerified);
  try {
    const tokenRes = await currentUser.getIdTokenResult(true);
    emailVerifiedClaim = Boolean(currentUser.emailVerified || tokenRes.claims.email_verified);
    if (!emailVerifiedClaim) {
      return {
        diagnosticDetail: `อีเมล ${currentUser.email || currentUser.uid} ยังไม่ได้ยืนยันสิทธิ์ (email_verified = false)`,
      };
    }
  } catch {
    // Continue checking
  }

  const ruleCheck = validateExpensePayloadForRules(payload, options);
  if (!ruleCheck.ok && ruleCheck.reason) {
    return { diagnosticDetail: ruleCheck.reason };
  }

  const projectId = typeof payload.projectId === 'string' ? payload.projectId.trim() : '';
  let projectExistsOnServer: boolean | undefined = undefined;
  if (projectId) {
    try {
      const snap = await getDocFromServer(doc(db, 'projects', projectId));
      projectExistsOnServer = snap.exists();
      if (!projectExistsOnServer) {
        return {
          projectExistsOnServer: false,
          diagnosticDetail: `ไม่พบเอกสารโปรเจกต์รหัส "${projectId}" อยู่จริงบนเซิร์ฟเวอร์ฐานข้อมูล`,
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || '');
      if (msg.toLowerCase().includes('permission')) {
        return {
          diagnosticDetail: `บัญชี ${currentUser.email || currentUser.uid} ไม่มีสิทธิ์อ่านโปรเจกต์ "${projectId}" บนเซิร์ฟเวอร์`,
        };
      }
    }
  }

  const rawErrCode =
    (options?.error as { code?: string } | undefined)?.code ||
    (options?.error instanceof Error ? options.error.name : '');
  const payloadKeys = Object.keys(payload).join(', ');
  const descriptionLen = String(payload.description || '').length;
  const eventNameLen = String(payload.eventName || '').length;
  const supplierNameLen = String(payload.supplierName || '').length;
  const monthYearVal = String(payload.monthYear || '');
  const paymentDateVal = String(payload.paymentDate || '');
  const teamUidsArr = Array.isArray(payload.teamUids) ? payload.teamUids : [];

  console.warn('[Accounting Diagnostic] Expense payload failed Firestore write:', {
    target: getFirebaseTargetInfo(),
    uid: currentUser.uid,
    email: currentUser.email,
    emailVerified: currentUser.emailVerified,
    emailVerifiedClaim,
    errorCode: rawErrCode,
    projectId,
    projectExistsOnServer,
    monthYear: monthYearVal,
    paymentDate: paymentDateVal,
    descriptionLen,
    eventNameLen,
    supplierNameLen,
    teamCount: teamUidsArr.length,
    keys: payloadKeys,
    receiptBytes: getUtf8ByteLength(String(payload.receiptUrl || '')),
    extraPhotoBytes: getUtf8ByteLength(String(payload.extraPhotoUrl || '')),
  });

  return {
    projectExistsOnServer,
    diagnosticDetail: projectExistsOnServer
      ? `โปรเจกต์ปลายทาง (${projectId}) และสิทธิ์ผู้ใช้ (${currentUser.email || currentUser.uid}) ถูกต้อง แต่คำขอเขียนถูกกฎความปลอดภัยของเซิร์ฟเวอร์ปฏิเสธ${rawErrCode ? ` [${rawErrCode}]` : ''}`
      : undefined,
  };
}

export type AccountingTargetCollection =
  | 'expenses'
  | 'urgent_requests'
  | 'projects'
  | 'documents'
  | 'customers'
  | 'suppliers'
  | 'service_categories'
  | 'annual_ledgers'
  | 'settings'
  | 'users'
  | 'general';

const COLLECTION_LABEL_TH: Record<AccountingTargetCollection, string> = {
  expenses: 'สมุดรายจ่ายบัญชี',
  urgent_requests: 'กล่องคำขอเบิกด่วน',
  projects: 'โปรเจกต์ / ศูนย์ต้นทุน',
  documents: 'เอกสารบัญชี (QT/INV/REC)',
  customers: 'ฐานข้อมูลลูกค้า',
  suppliers: 'ซัพพลายเยอร์ / คู่ค้า',
  service_categories: 'หมวดหมู่บริการและค่าใช้จ่าย',
  annual_ledgers: 'งบการเงินประจำปี',
  settings: 'การตั้งค่าบริษัทและระบบ',
  users: 'ข้อมูลสิทธิ์ผู้ใช้งาน',
  general: 'ฐานข้อมูลระบบบัญชี',
};

/**
 * Converts technical Firebase/Firestore/Auth/Network errors into clear, plain Thai explanations
 * that accountants and business users can understand immediately.
 */
export function formatFriendlyAccountingError(
  error: unknown,
  context: {
    actionLabel: string;
    targetCollection?: AccountingTargetCollection;
    projectExistsInDb?: boolean;
    alreadySavedExpenseId?: string;
    failedStepLabel?: string;
    diagnosticDetail?: string;
  }
): FriendlyErrorResult {
  const raw = error instanceof Error ? error.message : String(error || '');
  const lower = raw.toLowerCase();
  const currentUser = auth.currentUser;
  const email = currentUser?.email || '';
  const isVerified = Boolean(currentUser?.emailVerified);
  const { databaseId } = getFirebaseTargetInfo();
  const targetCol = context.targetCollection || 'general';
  const colLabel = COLLECTION_LABEL_TH[targetCol] || COLLECTION_LABEL_TH.general;

  const title = `${context.actionLabel}ไม่สำเร็จ`;
  const stepNote = context.failedStepLabel ? ` (ขั้นตอน: ${context.failedStepLabel})` : '';
  const diagNote = context.diagnosticDetail ? ` [สาเหตุ: ${context.diagnosticDetail}]` : '';

  if (!currentUser) {
    return {
      title,
      message: 'ยังไม่ได้เข้าสู่ระบบหรือเซสชันหมดอายุ กรุณาเข้าสู่ระบบด้วย Google ใหม่อีกครั้ง',
    };
  }

  if (lower.includes('permission') || lower.includes('permission_denied')) {
    if (!isVerified) {
      return {
        title,
        message: `บัญชี ${email || 'ปัจจุบัน'} ยังไม่ได้รับการยืนยันอีเมลในระบบความปลอดภัย กรุณาออกจากระบบแล้วเข้าสู่ระบบด้วย Google ใหม่อีกครั้ง`,
      };
    }

    if (targetCol === 'urgent_requests' && email !== 'jaikladigital@gmail.com') {
      return {
        title,
        message: `การจัดการกล่องคำขอเบิกด่วนจำกัดเฉพาะบัญชีผู้ดูแลระบบ (jaikladigital@gmail.com) เท่านั้น ขณะนี้คุณเข้าสู่ระบบด้วย ${email || 'บัญชีอื่น'}`,
      };
    }

    if (
      (targetCol === 'settings' || targetCol === 'users') &&
      email !== 'jaikladigital@gmail.com'
    ) {
      return {
        title,
        message: `การปรับแก้${colLabel}จำกัดเฉพาะบัญชีผู้ดูแลระบบ (Admin) เท่านั้น ขณะนี้คุณเข้าสู่ระบบด้วย ${email || 'บัญชีอื่น'}`,
      };
    }

    if (context.alreadySavedExpenseId) {
      return {
        title,
        message:
          'รายการรายจ่ายถูกบันทึกลงบัญชีเรียบร้อยแล้ว แต่ระบบไม่สามารถอัปเดตสถานะในกล่องคำขอเบิกด่วนให้ตรงกันได้ กรุณากดปุ่ม "ซิงก์สถานะที่ตกค้าง" เพื่ออัปเดตป้ายสถานะให้ตรงกัน',
      };
    }

    if (context.projectExistsInDb === false) {
      return {
        title,
        message:
          'ไม่พบโปรเจกต์ปลายทางที่เลือกอยู่ในฐานข้อมูลจริง (อาจถูกลบหรือยังสร้างไม่เสร็จ) กรุณาเลือกโปรเจกต์ใหม่ หรือกด "ตั้งค่าโปรเจกต์กลางบริษัท" ก่อนบันทึกอีกครั้ง',
      };
    }

    if (targetCol === 'expenses') {
      return {
        title,
        message: `ฐานข้อมูล (${databaseId}) ปฏิเสธการบันทึก${colLabel}${stepNote}${diagNote} สำหรับบัญชี ${email || currentUser.uid} — กรุณารีเฟรชหน้าเว็บ 1 ครั้งแล้วลองบันทึกใหม่อีกครั้ง`,
      };
    }

    if (targetCol === 'urgent_requests') {
      return {
        title,
        message: `ไม่สามารถอัปเดต${colLabel}ได้${stepNote}${diagNote} สำหรับบัญชี ${email || currentUser.uid} บนฐานข้อมูล ${databaseId || '(default)'} กรุณาลองรีเฟรชหน้าเว็บหรือตรวจสอบว่าคำขอยังไม่ถูกลบ`,
      };
    }

    return {
      title,
      message: `ระบบไม่ได้รับอนุญาตให้ดำเนินการในส่วน "${colLabel}"${stepNote}${diagNote} (บัญชี: ${email || currentUser.uid}) กรุณาตรวจสอบความครบถ้วนของข้อมูลหรือรีเฟรชหน้าเว็บแล้วลองใหม่`,
    };
  }

  if (
    lower.includes('unavailable') ||
    lower.includes('network') ||
    lower.includes('offline') ||
    lower.includes('timeout')
  ) {
    return {
      title,
      message: 'ไม่สามารถเชื่อมต่อฐานข้อมูลได้ชั่วคราว (อินเทอร์เน็ตขาดช่วง) กรุณาตรวจสอบสัญญาณแล้วลองใหม่อีกครั้ง',
    };
  }

  if (lower.includes('resource-exhausted') || lower.includes('quota') || lower.includes('too large')) {
    return {
      title,
      message: 'ขนาดข้อมูลหรือรูปหลักฐานใหญ่เกินกำหนด กรุณาลดขนาดรูปภาพแล้วลองบันทึกใหม่อีกครั้ง',
    };
  }

  if (lower.includes('not-found')) {
    return {
      title,
      message: 'ไม่พบเอกสารต้นทางในฐานข้อมูล (รายการอาจถูกลบไปแล้ว) กรุณารีเฟรชหน้าจอเพื่อดึงข้อมูลล่าสุด',
    };
  }

  return {
    title,
    message: raw
      ? `เกิดข้อผิดพลาดระหว่าง${context.actionLabel}${stepNote}: ${raw}`
      : 'เกิดข้อผิดพลาดที่ไม่คาดคิด กรุณาลองใหม่อีกครั้ง',
  };
}
