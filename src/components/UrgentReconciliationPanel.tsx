import React, { useMemo, useState } from 'react';
import { doc, serverTimestamp, updateDoc } from 'firebase/firestore';
import {
  AlertTriangle,
  ArrowRightLeft,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Edit3,
  FileWarning,
  Image as ImageIcon,
  Minimize2,
  RefreshCw,
  Scale,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import {
  auth,
  db,
  ensureImageUrlWithinLimit,
  logFirestoreError,
  OperationType,
} from '../firebase';
import { Expense, UrgentExpenseRequest } from '../types/accounting';
import { formatShortDate, formatTHB } from '../utils/formatters';
import {
  findOversizedDatabaseImages,
  formatBytes,
} from '../utils/storageOptimizer';
import { formatFriendlyAccountingError } from '../utils/thaiErrorMessages';
import {
  auditUrgentAndExpenseConsistency,
  MatchedDataDriftItem,
  safeUpdateUrgentRequestDoc,
  syncExpenseToUrgentRequest,
  syncUrgentRequestToExpense,
} from '../utils/urgentReconciliation';
import { toastError, toastSuccess } from '../utils/swal';

interface UrgentReconciliationPanelProps {
  urgentRequests: UrgentExpenseRequest[];
  expenses: Expense[];
  onImportMissingRequest: (req: UrgentExpenseRequest) => void;
  onEditUrgentRequest: (req: UrgentExpenseRequest) => void;
  onDeleteUrgentRequest?: (req: UrgentExpenseRequest) => void;
  onEditExpense: (exp: Expense) => void;
  onDeleteDuplicateExpense: (exp: Expense) => void;
}

export const UrgentReconciliationPanel: React.FC<UrgentReconciliationPanelProps> = ({
  urgentRequests,
  expenses,
  onImportMissingRequest,
  onEditUrgentRequest,
  onDeleteUrgentRequest,
  onEditExpense,
  onDeleteDuplicateExpense,
}) => {
  const audit = useMemo(
    () => auditUrgentAndExpenseConsistency(urgentRequests, expenses),
    [urgentRequests, expenses]
  );

  const isAdmin = Boolean(
    auth.currentUser?.email === 'jaikladigital@gmail.com' && auth.currentUser?.emailVerified
  );
  const currentUid = auth.currentUser?.uid || '';

  const oversizedImages = useMemo(
    () =>
      findOversizedDatabaseImages(
        expenses,
        urgentRequests,
        28000,
        currentUid,
        isAdmin
      ),
    [expenses, urgentRequests, currentUid, isAdmin]
  );

  const [expanded, setExpanded] = useState<boolean>(audit.hasAttentionItems);
  const [syncingAll, setSyncingAll] = useState(false);
  const [syncingDriftAll, setSyncingDriftAll] = useState(false);
  const [syncingDriftId, setSyncingDriftId] = useState<string | null>(null);
  const [compressingImages, setCompressingImages] = useState(false);
  const [compressProgress, setCompressProgress] = useState<{ done: number; total: number } | null>(
    null
  );

  const handleCompressOversizedImages = async () => {
    if (compressingImages || oversizedImages.length === 0) return;
    setCompressingImages(true);
    setCompressProgress({ done: 0, total: oversizedImages.length });

    let compressedFiles = 0;
    let totalSavedBytes = 0;
    let lastError: unknown = null;

    // Group by collection + docId so each Firestore doc is updated at most once
    const grouped = new Map<string, typeof oversizedImages>();
    for (const item of oversizedImages) {
      const key = `${item.collectionName}:${item.docId}`;
      const arr = grouped.get(key) || [];
      arr.push(item);
      grouped.set(key, arr);
    }

    let processed = 0;
    for (const items of grouped.values()) {
      const first = items[0];
      const patch: Record<string, unknown> = { updatedAt: serverTimestamp() };
      let hasChange = false;

      for (const item of items) {
        try {
          const res = await ensureImageUrlWithinLimit(item.url, 38000, 560, 0.58);
          if (res.url && res.afterBytes > 0 && res.afterBytes < item.bytes) {
            patch[item.slot] = res.url;
            totalSavedBytes += item.bytes - res.afterBytes;
            compressedFiles += 1;
            hasChange = true;
          }
        } catch (err) {
          lastError = err;
        } finally {
          processed += 1;
          setCompressProgress({ done: processed, total: oversizedImages.length });
        }
      }

      if (!hasChange) continue;

      try {
        if (first.collectionName === 'expenses') {
          await updateDoc(doc(db, 'expenses', first.docId), patch);
        } else if (first.urgentRequest) {
          await safeUpdateUrgentRequestDoc(first.docId, first.urgentRequest, {
            status: first.urgentRequest.status || 'pending_review',
            ...(typeof patch.receiptUrl === 'string' ? { receiptUrl: patch.receiptUrl } : {}),
            ...(typeof patch.extraPhotoUrl === 'string'
              ? { extraPhotoUrl: patch.extraPhotoUrl }
              : {}),
          });
        }
      } catch (err) {
        lastError = err;
        logFirestoreError(
          err,
          OperationType.UPDATE,
          `${first.collectionName}/${first.docId}`
        );
      }
    }

    setCompressingImages(false);
    setCompressProgress(null);

    if (compressedFiles > 0) {
      toastSuccess(
        `ปรับลดขนาดภาพบิลในฐานข้อมูลสำเร็จ ${compressedFiles} รูป`,
        `ประหยัดพื้นที่รวม ${formatBytes(totalSavedBytes)} พร้อมนำเข้าบัญชีและส่งต่อได้ไม่มีสะดุด`
      );
    } else if (!lastError) {
      toastSuccess(
        'ภาพบิลทั้งหมดอยู่ในเกณฑ์ที่เหมาะสมแล้ว',
        'ไม่พบไฟล์ภาพขนาดเกินเกณฑ์ที่ต้องลดขนาดเพิ่มเติม'
      );
    }

    if (lastError && compressedFiles === 0) {
      const friendly = formatFriendlyAccountingError(lastError, {
        actionLabel: 'ปรับลดขนาดภาพบิลในฐานข้อมูล',
        targetCollection: 'general',
        failedStepLabel: 'บีบอัดและบันทึกภาพขนาดเล็กกลับเข้าฐานข้อมูล',
      });
      toastError(friendly.title, friendly.message);
    }
  };

  const handleSyncAllStaleStatuses = async () => {
    if (syncingAll || audit.matchedNeedsStatusSync.length === 0) return;
    setSyncingAll(true);
    let successCount = 0;
    let lastErr: unknown = null;

    for (const item of audit.matchedNeedsStatusSync) {
      try {
        await safeUpdateUrgentRequestDoc(item.request.id, item.request, {
          status: 'imported',
          importedExpenseId: item.expense.id,
        });
        successCount += 1;
      } catch (err) {
        lastErr = err;
        logFirestoreError(err, OperationType.UPDATE, `urgent_requests/${item.request.id}`);
      }
    }

    setSyncingAll(false);
    if (successCount > 0) {
      toastSuccess(
        `ปรับสถานะตรงกันแล้ว ${successCount} รายการ`,
        'กล่องคำขอเบิกด่วนและฐานข้อมูลรายจ่ายบัญชีแสดงสถานะ "นำเข้าบัญชีแล้ว" ตรงกันเรียบร้อย'
      );
    }
    if (lastErr && successCount < audit.matchedNeedsStatusSync.length) {
      const friendly = formatFriendlyAccountingError(lastErr, {
        actionLabel: 'ซิงก์สถานะคำขอเบิกด่วน',
        targetCollection: 'urgent_requests',
      });
      toastError(friendly.title, friendly.message);
    }
  };

  const handleSyncSingleDrift = async (
    item: MatchedDataDriftItem,
    direction: 'from_urgent' | 'from_expense'
  ) => {
    if (syncingDriftId || syncingDriftAll) return;
    setSyncingDriftId(item.request.id);
    try {
      if (direction === 'from_urgent') {
        await syncUrgentRequestToExpense(item.request, item.expense, { includePhotos: false });
        toastSuccess(
          `อัปเดตฝั่งรายจ่ายของ ${item.request.voucherNo} เรียบร้อย`,
          'ข้อมูลฝั่งค่าใช้จ่ายตรงกับคำขอเบิกด่วนล่าสุดแล้ว'
        );
      } else {
        await syncExpenseToUrgentRequest(item.expense, item.request);
        toastSuccess(
          `อัปเดตคำขอเบิกด่วน ${item.request.voucherNo} เรียบร้อย`,
          'ข้อมูลฝั่งคำขอเบิกด่วนตรงกับฝั่งบัญชีรายจ่ายแล้ว'
        );
      }
    } catch (err) {
      const targetPath =
        direction === 'from_urgent'
          ? `expenses/${item.expense.id}`
          : `urgent_requests/${item.request.id}`;
      logFirestoreError(err, OperationType.UPDATE, targetPath);
      const friendly = formatFriendlyAccountingError(err, {
        actionLabel: 'ซิงก์ข้อมูลทั้ง 2 ฝั่งให้ตรงกัน',
        targetCollection: direction === 'from_urgent' ? 'expenses' : 'urgent_requests',
      });
      toastError(friendly.title, friendly.message);
    } finally {
      setSyncingDriftId(null);
    }
  };

  const handleSyncAllDataDrifts = async (direction: 'from_urgent' | 'from_expense') => {
    if (syncingDriftAll || audit.matchedNeedsDataSync.length === 0) return;
    setSyncingDriftAll(true);
    let successCount = 0;
    let lastErr: unknown = null;

    for (const item of audit.matchedNeedsDataSync) {
      try {
        if (direction === 'from_urgent') {
          await syncUrgentRequestToExpense(item.request, item.expense, { includePhotos: false });
        } else {
          await syncExpenseToUrgentRequest(item.expense, item.request);
        }
        successCount += 1;
      } catch (err) {
        lastErr = err;
        logFirestoreError(
          err,
          OperationType.UPDATE,
          direction === 'from_urgent'
            ? `expenses/${item.expense.id}`
            : `urgent_requests/${item.request.id}`
        );
      }
    }

    setSyncingDriftAll(false);
    if (successCount > 0) {
      toastSuccess(
        `อัปเดตข้อมูลให้ตรงกันแล้ว ${successCount} รายการ`,
        direction === 'from_urgent'
          ? 'ปรับชื่อร้านค้าและรายละเอียดฝั่งบัญชีรายจ่ายให้ตรงกับรายการเบิกค่าใช้จ่ายล่าสุดเรียบร้อย'
          : 'ปรับข้อมูลฝั่งคำขอเบิกด่วนให้ตรงกับฝั่งบัญชีรายจ่ายเรียบร้อย'
      );
    }
    if (lastErr && successCount < audit.matchedNeedsDataSync.length) {
      const friendly = formatFriendlyAccountingError(lastErr, {
        actionLabel: 'ซิงก์ข้อมูลระหว่าง 2 ฝั่ง',
        targetCollection: direction === 'from_urgent' ? 'expenses' : 'urgent_requests',
      });
      toastError(friendly.title, friendly.message);
    }
  };

  const anomalyCount =
    audit.duplicateVoucherGroups.length + audit.amountMismatchExpenses.length;
  const pendingSyncTotal =
    audit.matchedNeedsStatusSync.length + audit.matchedNeedsDataSync.length;
  const cleanSyncedCount = useMemo(() => {
    if (audit.matchedNeedsDataSync.length === 0) return audit.matchedSynced.length;
    const driftIds = new Set(audit.matchedNeedsDataSync.map((d) => d.request.id));
    return audit.matchedSynced.filter((m) => !driftIds.has(m.request.id)).length;
  }, [audit.matchedSynced, audit.matchedNeedsDataSync]);
  const expenseNewerCount = useMemo(
    () => audit.matchedNeedsDataSync.filter((d) => d.newerSide === 'expense').length,
    [audit.matchedNeedsDataSync]
  );

  return (
    <div className="figma-card border border-slate-200 bg-white overflow-hidden">
      {/* Summary Header Bar */}
      <div className="p-3.5 sm:p-4 bg-slate-50/80 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Scale className="w-4 h-4 text-indigo-700 shrink-0" />
            <h2 className="text-sm sm:text-base font-bold text-slate-900 m-0 thai-heading">
              ตรวจสอบความถูกต้องข้อมูล 2 ฝั่ง (คำขอเบิกด่วน ↔ บัญชีรายจ่าย)
            </h2>
            {audit.hasAttentionItems ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-100 border border-amber-300 text-amber-900 text-[11px] font-bold">
                <AlertTriangle className="w-3 h-3" />
                {audit.matchedNeedsDataSync.length > 0
                  ? `พบข้อมูลต่างกัน ${audit.matchedNeedsDataSync.length} รายการ`
                  : 'พบรายการที่ต้องตรวจสอบ'}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-100 border border-emerald-300 text-emerald-900 text-[11px] font-bold">
                <ShieldCheck className="w-3 h-3" />
                ข้อมูลทั้ง 2 ฝั่งตรงกัน
              </span>
            )}
          </div>
          <p className="text-xs text-slate-600 m-0 mt-1 thai-prose">
            เทียบข้อมูลคำขอภายนอก ({audit.totalUrgentRequests} รายการ) กับฐานข้อมูลรายจ่ายบัญชี ({audit.totalExpenses} รายการ) ทั้งรหัสเอกสาร ชื่อร้านค้า วันที่ รายละเอียด และยอดเงิน
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {audit.matchedNeedsDataSync.length > 0 && (
            <button
              type="button"
              disabled={syncingDriftAll}
              onClick={() => void handleSyncAllDataDrifts('from_urgent')}
              className="btn btn-sm btn-primary inline-flex items-center gap-1.5 text-xs fw-semibold"
            >
              <ArrowRightLeft className={`w-3.5 h-3.5 ${syncingDriftAll ? 'animate-spin' : ''}`} />
              {syncingDriftAll
                ? 'กำลังอัปเดตให้ตรงกัน...'
                : `อัปเดตฝั่งรายจ่ายตามคำขอเบิก (${audit.matchedNeedsDataSync.length})`}
            </button>
          )}
          {oversizedImages.length > 0 && (
            <button
              type="button"
              disabled={compressingImages}
              onClick={() => void handleCompressOversizedImages()}
              className="btn btn-sm btn-outline-success inline-flex items-center gap-1.5 text-xs fw-semibold bg-white"
            >
              <Minimize2 className={`w-3.5 h-3.5 ${compressingImages ? 'animate-pulse' : ''}`} />
              {compressingImages && compressProgress
                ? `กำลังบีบอัด (${compressProgress.done}/${compressProgress.total})...`
                : `ลดขนาดภาพบิลในฐานข้อมูล (${oversizedImages.length} รูป)`}
            </button>
          )}
          {audit.matchedNeedsStatusSync.length > 0 && (
            <button
              type="button"
              disabled={syncingAll}
              onClick={() => void handleSyncAllStaleStatuses()}
              className="btn btn-sm btn-primary inline-flex items-center gap-1.5 text-xs fw-semibold"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${syncingAll ? 'animate-spin' : ''}`} />
              {syncingAll
                ? 'กำลังปรับสถานะ...'
                : `ซิงก์สถานะที่ตกค้าง (${audit.matchedNeedsStatusSync.length})`}
            </button>
          )}
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="btn btn-sm btn-outline-secondary inline-flex items-center gap-1 text-xs bg-white"
          >
            {expanded ? (
              <>
                <ChevronUp className="w-3.5 h-3.5" />
                ซ่อนรายละเอียดเทียบยอด
              </>
            ) : (
              <>
                <ChevronDown className="w-3.5 h-3.5" />
                ดูผลการเทียบข้อมูล 2 ฝั่ง
              </>
            )}
          </button>
        </div>
      </div>

      {/* Data Drift Alert Strip (Immediate visibility when vendor/details differ between both sides) */}
      {audit.matchedNeedsDataSync.length > 0 && (
        <div className="px-3.5 sm:px-4 py-2.5 bg-indigo-50/80 border-t border-indigo-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
          <div className="flex items-start sm:items-center gap-2 text-indigo-950">
            <ArrowRightLeft className="w-4 h-4 text-indigo-700 shrink-0 mt-0.5 sm:mt-0" />
            <span>
              พบข้อมูลไม่ตรงกันระหว่าง <strong>คำขอเบิกด่วน</strong> กับ <strong>ฝั่งบัญชีรายจ่าย</strong>{' '}
              จำนวน <strong className="font-mono-num">{audit.matchedNeedsDataSync.length} รายการ</strong> (เช่น{' '}
              {audit.matchedNeedsDataSync
                .slice(0, 2)
                .map((d) =>
                  d.diffs[0]
                    ? `${d.diffs[0].labelTh}: “${d.diffs[0].urgentValue}” ≠ “${d.diffs[0].expenseValue}”`
                    : d.request.voucherNo
                )
                .join(' · ')}
              )
              {expenseNewerCount > 0 && (
                <span className="ms-1 text-emerald-900 font-semibold">
                  · หมายเหตุ: มี {expenseNewerCount} รายการที่ฝั่งบัญชีรายจ่ายถูกแก้ไขล่าสุด กด &ldquo;ดูจุดที่ต่างกัน&rdquo; เพื่อเลือกทิศทางได้
                </span>
              )}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            <button
              type="button"
              disabled={syncingDriftAll}
              onClick={() => void handleSyncAllDataDrifts('from_urgent')}
              className="btn btn-sm btn-primary text-[11px] py-1 px-2.5 inline-flex items-center gap-1 fw-semibold whitespace-nowrap"
            >
              <RefreshCw className={`w-3 h-3 ${syncingDriftAll ? 'animate-spin' : ''}`} />
              {syncingDriftAll ? 'กำลังซิงก์...' : 'อัปเดตฝั่งรายจ่ายให้ตรงกันทันที'}
            </button>
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="btn btn-sm btn-outline-secondary text-[11px] py-1 px-2 bg-white whitespace-nowrap"
            >
              ดูจุดที่ต่างกัน
            </button>
          </div>
        </div>
      )}

      {/* Oversized database image alert strip */}
      {oversizedImages.length > 0 && (
        <div className="px-3.5 sm:px-4 py-2.5 bg-emerald-50/70 border-t border-emerald-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
          <div className="flex items-start sm:items-center gap-2 text-emerald-950">
            <ImageIcon className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5 sm:mt-0" />
            <span>
              ตรวจพบภาพบิลขนาดใหญ่เกินเกณฑ์ในฐานข้อมูล{' '}
              <strong className="font-mono-num">{oversizedImages.length} รูป</strong> (รวม{' '}
              <strong className="font-mono-num">
                {formatBytes(oversizedImages.reduce((s, x) => s + x.bytes, 0))}
              </strong>
              ) — แนะนำให้เข้ารหัสย่อขนาดให้ไม่เกิน ~38 KB เพื่อลดความเสี่ยงบันทึกไม่ผ่านและโหลดไวขึ้น
            </span>
          </div>
          <button
            type="button"
            disabled={compressingImages}
            onClick={() => void handleCompressOversizedImages()}
            className="btn btn-sm btn-success text-[11px] py-1 px-2.5 shrink-0 inline-flex items-center gap-1 fw-semibold"
          >
            <Minimize2 className="w-3 h-3" />
            {compressingImages ? 'กำลังบีบอัดทั้งหมด...' : 'ปรับลดขนาดภาพทั้งหมดทันที'}
          </button>
        </div>
      )}

      {/* 4 Compact Status Cards */}
      <div className="p-3.5 sm:p-4 grid grid-cols-2 lg:grid-cols-4 gap-2.5 border-t border-slate-100 text-xs">
        <div className="p-2.5 rounded-lg border border-emerald-200 bg-emerald-50/50">
          <div className="text-emerald-900 font-semibold">ลงบัญชีและตรงกันแล้ว</div>
          <div className="text-lg font-bold font-mono-num text-emerald-700 mt-0.5">
            {cleanSyncedCount} รายการ
          </div>
          <div className="text-[11px] text-slate-600">
            + บันทึกตรงในบัญชี {audit.directEmergencyExpenses.length} รายการ
          </div>
        </div>

        <div
          className={`p-2.5 rounded-lg border ${
            audit.missingInExpenses.length > 0
              ? 'border-amber-300 bg-amber-50/70'
              : 'border-slate-200 bg-slate-50/50'
          }`}
        >
          <div className="text-slate-800 font-semibold">ยังตกหล่น (ยังไม่ลงบัญชี)</div>
          <div
            className={`text-lg font-bold font-mono-num mt-0.5 ${
              audit.missingInExpenses.length > 0 ? 'text-amber-800' : 'text-slate-700'
            }`}
          >
            {audit.missingInExpenses.length} รายการ
          </div>
          <div className="text-[11px] text-slate-600">รอตรวจสอบและกดนำเข้าบัญชี</div>
        </div>

        <div
          className={`p-2.5 rounded-lg border ${
            pendingSyncTotal > 0
              ? 'border-indigo-300 bg-indigo-50/70'
              : 'border-slate-200 bg-slate-50/50'
          }`}
        >
          <div className="text-slate-800 font-semibold">ข้อมูล / สถานะรอซิงก์ 2 ฝั่ง</div>
          <div
            className={`text-lg font-bold font-mono-num mt-0.5 ${
              pendingSyncTotal > 0 ? 'text-indigo-700' : 'text-slate-700'
            }`}
          >
            {pendingSyncTotal} รายการ
          </div>
          <div className="text-[11px] text-slate-600">
            ข้อมูลต่างกัน {audit.matchedNeedsDataSync.length} · สถานะค้าง{' '}
            {audit.matchedNeedsStatusSync.length}
          </div>
        </div>

        <div
          className={`p-2.5 rounded-lg border ${
            anomalyCount > 0
              ? 'border-rose-300 bg-rose-50/70'
              : 'border-slate-200 bg-slate-50/50'
          }`}
        >
          <div className="text-slate-800 font-semibold">พบซ้ำซ้อน / ยอดคำนวณผิดปกติ</div>
          <div
            className={`text-lg font-bold font-mono-num mt-0.5 ${
              anomalyCount > 0 ? 'text-rose-700' : 'text-slate-700'
            }`}
          >
            {anomalyCount} จุด
          </div>
          <div className="text-[11px] text-slate-600">
            รหัสซ้ำ {audit.duplicateVoucherGroups.length} ชุด · ยอดไม่ตรง {audit.amountMismatchExpenses.length}
          </div>
        </div>
      </div>

      {/* Expanded Two-Way Audit Details */}
      {expanded && (
        <div className="px-3.5 sm:px-4 pb-4 space-y-3 border-t border-slate-100 pt-3 text-xs">
          {/* 0. Content / Vendor drift between urgent_requests and expenses */}
          {audit.matchedNeedsDataSync.length > 0 && (
            <div className="p-3 rounded-xl border border-indigo-300 bg-indigo-50/60 space-y-2.5">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="font-bold text-indigo-950 flex items-center gap-1.5">
                  <ArrowRightLeft className="w-4 h-4 text-indigo-700 shrink-0" />
                  พบข้อมูลระหว่างคำขอเบิกด่วนและฝั่งบัญชีรายจ่ายไม่ตรงกัน ({audit.matchedNeedsDataSync.length} รายการ)
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    disabled={syncingDriftAll}
                    onClick={() => void handleSyncAllDataDrifts('from_urgent')}
                    className="btn btn-sm btn-primary text-[11px] py-1 px-2.5 inline-flex items-center gap-1 fw-semibold"
                  >
                    <RefreshCw className={`w-3 h-3 ${syncingDriftAll ? 'animate-spin' : ''}`} />
                    ยึดคำขอเบิก → อัปเดตฝั่งรายจ่ายทั้งหมด
                  </button>
                  <button
                    type="button"
                    disabled={syncingDriftAll}
                    onClick={() => void handleSyncAllDataDrifts('from_expense')}
                    className="btn btn-sm btn-outline-primary text-[11px] py-1 px-2.5 bg-white inline-flex items-center gap-1"
                  >
                    ยึดฝั่งรายจ่าย → อัปเดตคำขอเบิกทั้งหมด
                  </button>
                </div>
              </div>

              <div className="space-y-2">
                {audit.matchedNeedsDataSync.map((item) => {
                  const busy = syncingDriftId === item.request.id || syncingDriftAll;
                  return (
                    <div
                      key={item.request.id}
                      className="p-2.5 rounded-lg bg-white border border-indigo-200 space-y-2"
                    >
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono-num font-bold text-rose-700">
                            {item.request.voucherNo}
                          </span>
                          <span className="text-slate-500 font-mono-num">
                            ({formatShortDate(item.request.paymentDate)})
                          </span>
                          <span className="font-bold font-mono-num text-slate-900">
                            ฿{formatTHB(item.request.netPaid)}
                          </span>
                          {item.newerSide === 'urgent' && (
                            <span className="text-[10.5px] font-semibold text-indigo-800">
                              · ฝั่งคำขอเบิกถูกแก้ไขล่าสุด
                            </span>
                          )}
                          {item.newerSide === 'expense' && (
                            <span className="text-[10.5px] font-semibold text-emerald-800">
                              · ฝั่งบัญชีรายจ่ายถูกแก้ไขล่าสุด
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleSyncSingleDrift(item, 'from_urgent')}
                            className="btn btn-sm btn-primary text-[11px] py-0.5 px-2 fw-semibold whitespace-nowrap"
                          >
                            {busy ? 'กำลังซิงก์...' : 'อัปเดตฝั่งรายจ่ายตามคำขอเบิก'}
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleSyncSingleDrift(item, 'from_expense')}
                            className="btn btn-sm btn-outline-secondary text-[11px] py-0.5 px-2 bg-white whitespace-nowrap"
                          >
                            อัปเดตคำขอตามฝั่งรายจ่าย
                          </button>
                        </div>
                      </div>

                      <div className="divide-y divide-slate-100 text-[11.5px]">
                        {item.diffs.map((d) => (
                          <div
                            key={d.field}
                            className="py-1 grid grid-cols-1 sm:grid-cols-12 gap-1 items-baseline"
                          >
                            <div className="sm:col-span-3 font-semibold text-slate-700">
                              {d.labelTh}:
                            </div>
                            <div className="sm:col-span-4 text-indigo-900">
                              <span className="text-slate-500">คำขอเบิก: </span>
                              <strong>{d.urgentValue}</strong>
                            </div>
                            <div className="sm:col-span-5 text-amber-900">
                              <span className="text-slate-500">ฝั่งรายจ่าย: </span>
                              <strong>{d.expenseValue}</strong>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* 1. Missing in expenses (ตกหล่นยังไม่ลงบัญชี) */}
          {audit.missingInExpenses.length > 0 && (
            <div className="p-3 rounded-xl border border-amber-300 bg-amber-50/60 space-y-2">
              <div className="font-bold text-amber-950 flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
                รายการที่ยังตกหล่น (ยังไม่พบข้อมูลในฐานข้อมูลรายจ่ายบัญชี — {audit.missingInExpenses.length} รายการ)
              </div>
              <div className="space-y-1.5">
                {audit.missingInExpenses.map(({ request, isBrokenImportFlag }) => (
                  <div
                    key={request.id}
                    className="p-2.5 rounded-lg bg-white border border-amber-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono-num font-bold text-rose-700">
                          {request.voucherNo}
                        </span>
                        <span className="text-slate-500 font-mono-num">
                          ({formatShortDate(request.paymentDate)})
                        </span>
                        <span className="font-bold font-mono-num text-slate-900">
                          ฿{formatTHB(request.netPaid)}
                        </span>
                        {isBrokenImportFlag && (
                          <span className="px-1.5 py-0.5 rounded bg-rose-100 text-rose-800 border border-rose-200 text-[10.5px] font-bold">
                            สถานะเดิมค้างว่านำเข้าแล้ว แต่ไม่พบรายการในฝั่งรายจ่าย
                          </span>
                        )}
                      </div>
                      <div className="text-slate-700 mt-0.5 truncate">
                        {request.vendorName || request.payerName} · {request.description}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => onEditUrgentRequest(request)}
                        className="btn btn-sm btn-outline-primary text-[11px] py-1 px-2 inline-flex items-center gap-1"
                      >
                        <Edit3 className="w-3 h-3" />
                        แก้ไขข้อมูล
                      </button>
                      <button
                        type="button"
                        onClick={() => onImportMissingRequest(request)}
                        className="btn btn-sm btn-success text-[11px] py-1 px-2.5 fw-semibold"
                      >
                        {isBrokenImportFlag ? 'นำเข้าบัญชีใหม่' : 'นำเข้าบัญชีและอนุมัติ'}
                      </button>
                      {onDeleteUrgentRequest && (
                        <button
                          type="button"
                          onClick={() => onDeleteUrgentRequest(request)}
                          className="btn btn-sm btn-outline-danger text-[11px] py-1 px-2 inline-flex items-center gap-1"
                        >
                          <Trash2 className="w-3 h-3" />
                          ลบ
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* 2. Duplicate voucher numbers in `expenses` */}
          {audit.duplicateVoucherGroups.length > 0 && (
            <div className="p-3 rounded-xl border border-rose-300 bg-rose-50/60 space-y-2">
              <div className="font-bold text-rose-950 flex items-center gap-1.5">
                <FileWarning className="w-4 h-4 text-rose-700 shrink-0" />
                พบเลขที่ใบเบิกฉุกเฉินถูกบันทึกซ้ำในฐานข้อมูลรายจ่าย ({audit.duplicateVoucherGroups.length} ชุด)
              </div>
              <p className="text-[11px] text-rose-900 m-0">
                แนะนำให้ตรวจสอบข้อมูลทั้ง 2 รายการด้านล่าง และลบรายการที่ไม่ถูกต้องออกเพื่อไม่ให้ยอดค่าใช้จ่ายในงบบัญชีเกินจริง
              </p>
              <div className="space-y-2">
                {audit.duplicateVoucherGroups.map((group) => (
                  <div
                    key={group.voucherNo}
                    className="p-2.5 rounded-lg bg-white border border-rose-200 space-y-1.5"
                  >
                    <div className="font-mono-num font-bold text-rose-800">
                      รหัสซ้ำ: {group.voucherNo} (พบ {group.expenses.length} รายการในฝั่งรายจ่าย)
                    </div>
                    <div className="divide-y divide-slate-100">
                      {group.expenses.map((exp, idx) => (
                        <div
                          key={exp.id}
                          className="py-1.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                        >
                          <div className="min-w-0">
                            <span className="font-semibold text-slate-800">
                              #{idx + 1} · {exp.supplierName}
                            </span>{' '}
                            <span className="text-slate-500 font-mono-num">
                              ({formatShortDate(exp.paymentDate)})
                            </span>
                            <div className="text-[11px] text-slate-600 font-mono-num">
                              ฐาน ฿{formatTHB(exp.amount)} · VAT ฿{formatTHB(exp.vatAmount)} · สุทธิ{' '}
                              <strong className="text-slate-900">฿{formatTHB(exp.netPaid)}</strong>
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => onEditExpense(exp)}
                              className="btn btn-sm btn-outline-primary text-[11px] py-0.5 px-2 inline-flex items-center gap-1"
                            >
                              <Edit3 className="w-3 h-3" />
                              แก้ไข
                            </button>
                            <button
                              type="button"
                              onClick={() => onDeleteDuplicateExpense(exp)}
                              className="btn btn-sm btn-outline-danger text-[11px] py-0.5 px-2 inline-flex items-center gap-1"
                            >
                              <Trash2 className="w-3 h-3" />
                              ลบรายการซ้ำนี้
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* 3. Amount calculation mismatch in `expenses` */}
          {audit.amountMismatchExpenses.length > 0 && (
            <div className="p-3 rounded-xl border border-orange-300 bg-orange-50/70 space-y-2">
              <div className="font-bold text-orange-950 flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4 text-orange-700 shrink-0" />
                พบรายการรายจ่ายที่ยอดรวมไม่สอดคล้องกับยอดจ่ายสุทธิ ({audit.amountMismatchExpenses.length} รายการ)
              </div>
              <div className="space-y-1.5">
                {audit.amountMismatchExpenses.map((m) => (
                  <div
                    key={m.expense.id}
                    className="p-2.5 rounded-lg bg-white border border-orange-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <div className="font-semibold text-slate-900">
                        {m.expense.emergencyVoucherNo || m.expense.eventName} · {m.expense.supplierName}
                      </div>
                      <div className="text-[11px] text-orange-900 font-mono-num">
                        ยอดลงบัญชี + VAT - WHT คำนวณได้ ฿{formatTHB(m.expectedNetPaid)} แต่บันทึกยอดสุทธิไว้ ฿
                        {formatTHB(m.recordedNetPaid)} (ต่างกัน ฿{formatTHB(m.diffAmount)})
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => onEditExpense(m.expense)}
                      className="btn btn-sm btn-outline-primary text-[11px] py-1 px-2.5 shrink-0 inline-flex items-center gap-1"
                    >
                      <Edit3 className="w-3 h-3" />
                      ตรวจสอบและแก้ไขยอด
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* 4. Matched & healthy note */}
          {!audit.hasAttentionItems && (
            <div className="p-3 rounded-xl border border-emerald-200 bg-emerald-50/60 text-emerald-900 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
              <span>
                ตรวจสอบทั้ง 2 ฝั่งแล้ว ชื่อร้านค้า รายละเอียด วันที่ ยอดเงิน และสถานะในฐานข้อมูลตรงกันครบถ้วน
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
