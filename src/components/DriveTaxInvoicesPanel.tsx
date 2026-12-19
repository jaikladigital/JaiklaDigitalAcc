import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  deleteDoc,
  doc,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import {
  AlertTriangle,
  CalendarDays,
  CheckCircle2,
  ChevronsDownUp,
  ChevronsUpDown,
  CopyCheck,
  ExternalLink,
  FilePlus2,
  FileSearch,
  FolderOpen,
  Link2,
  List,
  Pause,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
} from 'lucide-react';
import {
  auth,
  clearDriveAccessToken,
  db,
  getDriveAccessToken,
  logFirestoreError,
  OperationType,
  requestDriveAccessToken,
} from '../firebase';
import {
  clampString,
  CompanyProfile,
  DriveTaxInvoiceRecord,
  Expense,
  FIELD_LIMITS,
  sanitizeTeamUids,
} from '../types/accounting';
import {
  buildDriveTaxInvoicePayload,
  DEFAULT_TAX_INVOICE_DRIVE_FOLDER_ID,
  DEFAULT_TAX_INVOICE_DRIVE_FOLDER_URL,
  DriveFileItem,
  extractDrivePdfWithAi,
  fetchDriveFolderMeta,
  findDuplicateTaxInvoiceMap,
  formatThaiMonthYear,
  getDriveInvoiceMonthKey,
  isAutoLinkEligible,
  listDrivePdfFiles,
  matchTaxInvoiceToExpenses,
  parseDriveFolderId,
  TaxInvoiceReconciliationResult,
} from '../utils/driveTaxInvoiceMatcher';
import { formatShortDate, formatTHB } from '../utils/formatters';
import { formatBytes } from '../utils/storageOptimizer';
import { formatFriendlyAccountingError } from '../utils/thaiErrorMessages';
import { confirmAction, toastError, toastSuccess } from '../utils/swal';
import { resolveExpenseVatBreakdown } from '../utils/vatCompliance';
import {
  LedgerGroupAlertItem,
  LedgerGroupHeaderContent,
} from './LedgerFilterGroupBar';

const DRIVE_FOLDER_STORAGE_KEY = 'jkd_tax_invoice_drive_folder_id';

function isTransientScanError(status?: number, errorText?: string): boolean {
  if (status === 503 || status === 429 || status === 500 || status === 502 || status === 504) {
    return true;
  }
  if (status === 400 || status === 401 || status === 403 || status === 404 || status === 413) {
    return false;
  }
  const lower = (errorText || '').toLowerCase();
  return (
    !status ||
    lower.includes('503') ||
    lower.includes('429') ||
    lower.includes('หนาแน่น') ||
    lower.includes('unavailable') ||
    lower.includes('overloaded') ||
    lower.includes('timeout') ||
    lower.includes('fetch failed') ||
    lower.includes('โควต้า')
  );
}

export interface CreateExpenseFromDrivePdfPayload {
  fileId: string;
  fileName: string;
  webViewLink: string;
  sizeBytes: number;
  vendorName: string;
  vendorTaxId: string;
  vendorAddress: string;
  vendorEntityType: 'corporate' | 'individual' | 'unknown';
  receiptDate: string;
  description: string;
  subtotal: number;
  vatRate: number;
  vatAmount: number;
  whtRate: number;
  totalAmount: number;
  taxInvoiceNo?: string;
}

interface DriveTaxInvoicesPanelProps {
  expenses: Expense[];
  driveRecords: DriveTaxInvoiceRecord[];
  company: CompanyProfile;
  teamUids: string[];
  onCreateExpenseFromPdf: (payload: CreateExpenseFromDrivePdfPayload) => void;
  onEditExpense?: (exp: Expense) => void;
}

export const DriveTaxInvoicesPanel: React.FC<DriveTaxInvoicesPanelProps> = ({
  expenses,
  driveRecords,
  company,
  teamUids,
  onCreateExpenseFromPdf,
  onEditExpense,
}) => {
  const [folderId, setFolderId] = useState<string>(() => {
    try {
      const saved = window.localStorage.getItem(DRIVE_FOLDER_STORAGE_KEY);
      if (saved && /^[a-zA-Z0-9_-]{10,128}$/.test(saved)) return saved;
    } catch {
      // ignore storage errors
    }
    return DEFAULT_TAX_INVOICE_DRIVE_FOLDER_ID;
  });
  const [editingFolder, setEditingFolder] = useState(false);
  const [folderInput, setFolderInput] = useState(DEFAULT_TAX_INVOICE_DRIVE_FOLDER_URL);
  const [folderMeta, setFolderMeta] = useState<{ id: string; name: string; webViewLink: string } | null>(
    null
  );

  const [driveToken, setDriveToken] = useState<string | null>(() => getDriveAccessToken());
  const [connecting, setConnecting] = useState(false);
  const [loadingList, setLoadingList] = useState(false);
  const [driveError, setDriveError] = useState<string>('');
  const [needsReauth, setNeedsReauth] = useState(false);
  const [driveFiles, setDriveFiles] = useState<DriveFileItem[]>([]);
  const [lastCheckedAt, setLastCheckedAt] = useState<string>('');
  const [autoPollEnabled, setAutoPollEnabled] = useState(false);

  const [scanningId, setScanningId] = useState<string | null>(null);
  const [scanningBatch, setScanningBatch] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null);
  const [queuePhase, setQueuePhase] = useState<'idle' | 'scanning' | 'retrying' | 'paused'>('idle');
  const [queuePaused, setQueuePaused] = useState(false);
  const [currentScanFileName, setCurrentScanFileName] = useState<string>('');
  const [retryQueueCount, setRetryQueueCount] = useState(0);
  const [batchLinking, setBatchLinking] = useState(false);
  const [linkingId, setLinkingId] = useState<string | null>(null);
  const [filterMode, setFilterMode] = useState<
    'all' | 'new' | 'pending_link' | 'unmatched' | 'linked' | 'scan_error' | 'warnings'
  >('all');
  const [viewMode, setViewMode] = useState<'month' | 'list'>('month');
  const [collapsedMonths, setCollapsedMonths] = useState<Record<string, boolean>>({});

  const autoScanStartedRef = useRef<string>('');
  const queuePausedRef = useRef(false);
  const queueStoppedRef = useRef(false);

  const duplicateMap = useMemo(
    () => findDuplicateTaxInvoiceMap(driveRecords, expenses),
    [driveRecords, expenses]
  );

  const recordById = useMemo(() => {
    const map = new Map<string, DriveTaxInvoiceRecord>();
    for (const r of driveRecords) {
      map.set(r.id, r);
    }
    return map;
  }, [driveRecords]);

  // Live re-match every stored record against the latest `expenses` list in Firestore
  const liveMatchesByFileId = useMemo(() => {
    const map = new Map<string, TaxInvoiceReconciliationResult>();
    for (const r of driveRecords) {
      if (r.matchStatus === 'scan_error') continue;
      map.set(
        r.id,
        matchTaxInvoiceToExpenses(
          {
            vendorName: r.vendorName,
            vendorTaxId: r.vendorTaxId,
            buyerName: r.buyerName,
            buyerTaxId: r.buyerTaxId,
            receiptDate: r.receiptDate,
            totalAmount: r.totalAmount,
            subtotal: r.subtotal,
            vatAmount: r.vatAmount,
            isFullTaxInvoice: r.isFullTaxInvoice,
          },
          r.id,
          expenses,
          company.taxId
        )
      );
    }
    return map;
  }, [driveRecords, expenses, company.taxId]);

  const handleLoadDriveFolder = useCallback(
    async (tokenOverride?: string, quiet = false) => {
      const token = tokenOverride || getDriveAccessToken() || driveToken;
      if (!token) {
        setNeedsReauth(true);
        return;
      }

      if (!quiet) setLoadingList(true);
      setDriveError('');
      setNeedsReauth(false);
      try {
        const [meta, files] = await Promise.all([
          fetchDriveFolderMeta(folderId, token),
          listDrivePdfFiles(folderId, token),
        ]);
        setFolderMeta(meta);
        setDriveFiles(files);
        setLastCheckedAt(
          new Date().toLocaleTimeString('th-TH', {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
          })
        );
      } catch (err) {
        const typed = err as { isAuthError?: boolean; message?: string };
        if (typed?.isAuthError) {
          clearDriveAccessToken();
          setDriveToken(null);
          setNeedsReauth(true);
          setDriveError('สิทธิ์การเชื่อมต่อ Google Drive หมดอายุ กรุณากดเชื่อมต่อใหม่อีกครั้ง');
        } else {
          setDriveError(typed?.message || 'ไม่สามารถอ่านรายการไฟล์จาก Google Drive ได้');
        }
      } finally {
        if (!quiet) setLoadingList(false);
      }
    },
    [driveToken, folderId]
  );

  // Sync in-memory token on mount and auto-fetch folder list once connected
  useEffect(() => {
    const token = getDriveAccessToken();
    if (token && token !== driveToken) {
      setDriveToken(token);
    }
  }, [driveToken]);

  useEffect(() => {
    if (!driveToken) return;
    const loadKey = `${folderId}:${driveToken.slice(-8)}`;
    if (autoScanStartedRef.current === loadKey) return;
    autoScanStartedRef.current = loadKey;
    void handleLoadDriveFolder(driveToken, false);
  }, [driveToken, folderId, handleLoadDriveFolder]);

  // Optional 60-second auto-check for newly uploaded PDFs while this tab is open
  useEffect(() => {
    if (!autoPollEnabled || !driveToken) return;
    const timer = window.setInterval(() => {
      void handleLoadDriveFolder(driveToken, true);
    }, 60000);
    return () => window.clearInterval(timer);
  }, [autoPollEnabled, driveToken, handleLoadDriveFolder]);

  const handleConnectDrive = async () => {
    setConnecting(true);
    setDriveError('');
    try {
      const { accessToken } = await requestDriveAccessToken();
      setDriveToken(accessToken);
      setNeedsReauth(false);
      toastSuccess('เชื่อมต่อ Google Drive สำเร็จ', 'กำลังตรวจสอบไฟล์ PDF ใบกำกับภาษีในโฟลเดอร์...');
      await handleLoadDriveFolder(accessToken, false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'ไม่สามารถเชื่อมต่อ Google Drive ได้';
      if (msg.toLowerCase().includes('popup-blocked')) {
        setDriveError('เบราว์เซอร์บล็อกหน้าต่างยืนยันตัวตน Google กรุณาอนุญาต Pop-up แล้วลองอีกครั้ง');
      } else if (!msg.toLowerCase().includes('popup-closed')) {
        setDriveError(msg);
      }
    } finally {
      setConnecting(false);
    }
  };

  const handleSaveFolderUrl = () => {
    const parsed = parseDriveFolderId(folderInput);
    if (!parsed) {
      toastError('ลิงก์โฟลเดอร์ Google Drive ไม่ถูกต้อง', 'กรุณาวางลิงก์โฟลเดอร์ที่มี /folders/...');
      return;
    }
    setFolderId(parsed);
    try {
      window.localStorage.setItem(DRIVE_FOLDER_STORAGE_KEY, parsed);
    } catch {
      // ignore
    }
    setEditingFolder(false);
    setFolderMeta(null);
    setDriveFiles([]);
    autoScanStartedRef.current = '';
    if (driveToken) {
      void handleLoadDriveFolder(driveToken, false);
    }
    toastSuccess('อัปเดตโฟลเดอร์ Google Drive แล้ว');
  };

  const scanAndSaveSingleFile = useCallback(
    async (
      file: DriveFileItem,
      token: string,
      opts?: { deferErrorWrite?: boolean }
    ): Promise<'ok' | 'auth_error' | 'retryable_error' | 'failed'> => {
      const uid = auth.currentUser?.uid || '';
      if (!uid) return 'failed';
      const activeTeam = sanitizeTeamUids(uid, teamUids);
      const existingRec = recordById.get(file.id);

      const aiRes = await extractDrivePdfWithAi(file, token, company.taxId);
      if (!aiRes.ok || !aiRes.data) {
        if (aiRes.status === 401) {
          clearDriveAccessToken();
          setDriveToken(null);
          setNeedsReauth(true);
          return 'auth_error';
        }
        const transient = isTransientScanError(aiRes.status, aiRes.error);
        if (opts?.deferErrorWrite && transient) {
          return 'retryable_error';
        }
        const errPayload = buildDriveTaxInvoicePayload({
          file,
          folderId,
          errorMessage: aiRes.error || 'ไม่สามารถอ่านไฟล์ PDF นี้ได้',
          createdBy: existingRec?.createdBy || uid,
          teamUids: activeTeam,
        });
        await setDoc(doc(db, 'drive_tax_invoices', file.id), {
          ...errPayload,
          createdAt: existingRec?.createdAt || serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        return transient ? 'retryable_error' : 'failed';
      }

      const matchResult = matchTaxInvoiceToExpenses(
        aiRes.data,
        file.id,
        expenses,
        company.taxId
      );

      const payload = buildDriveTaxInvoicePayload({
        file,
        folderId,
        extracted: aiRes.data,
        match: matchResult,
        createdBy: existingRec?.createdBy || uid,
        teamUids: activeTeam,
      });

      await setDoc(doc(db, 'drive_tax_invoices', file.id), {
        ...payload,
        createdAt: existingRec?.createdAt || serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      return 'ok';
    },
    [company.taxId, expenses, folderId, recordById, teamUids]
  );

  const handleScanSingle = async (file: DriveFileItem) => {
    const token = getDriveAccessToken() || driveToken;
    if (!token) {
      setNeedsReauth(true);
      toastError('กรุณาเชื่อมต่อ Google Drive ก่อนสแกนไฟล์');
      return;
    }
    setScanningId(file.id);
    try {
      const outcome = await scanAndSaveSingleFile(file, token);
      if (outcome === 'ok') {
        toastSuccess(`สแกนและตรวจสอบ "${file.name}" เรียบร้อย`);
      } else if (outcome === 'auth_error') {
        toastError('สิทธิ์ Google Drive หมดอายุ', 'กรุณากดเชื่อมต่อใหม่อีกครั้ง');
      } else {
        toastError(`สแกนไฟล์ "${file.name}" ไม่สำเร็จ`, 'สามารถกดตรวจสอบและสแกนใหม่ได้อีกครั้ง');
      }
    } catch (err) {
      logFirestoreError(err, OperationType.WRITE, `drive_tax_invoices/${file.id}`);
      const friendly = formatFriendlyAccountingError(err, {
        actionLabel: 'บันทึกผลการสแกนใบกำกับภาษี PDF',
        targetCollection: 'general',
      });
      toastError(friendly.title, friendly.message);
    } finally {
      setScanningId(null);
    }
  };

  // Combine live Drive files with previously scanned Firestore records
  const mergedRows = useMemo(() => {
    const seenIds = new Set<string>();
    const rows: Array<{
      fileId: string;
      fileName: string;
      sizeBytes: number;
      webViewLink: string;
      modifiedTime?: string;
      folderPath?: string;
      driveFile?: DriveFileItem;
      record?: DriveTaxInvoiceRecord;
      liveMatch?: TaxInvoiceReconciliationResult;
      isNewOrModified: boolean;
      inDriveNow: boolean;
    }> = [];

    for (const f of driveFiles) {
      seenIds.add(f.id);
      const rec = recordById.get(f.id);
      const isModified =
        Boolean(rec) &&
        Boolean(
          (f.md5Checksum && rec?.md5Checksum && f.md5Checksum !== rec.md5Checksum) ||
            (f.modifiedTime && rec?.modifiedTime && f.modifiedTime !== rec.modifiedTime)
        );
      rows.push({
        fileId: f.id,
        fileName: f.name,
        sizeBytes: f.size,
        webViewLink: f.webViewLink,
        modifiedTime: f.modifiedTime,
        folderPath: f.folderPath,
        driveFile: f,
        record: rec,
        liveMatch: liveMatchesByFileId.get(f.id),
        isNewOrModified: !rec || isModified,
        inDriveNow: true,
      });
    }

    for (const rec of driveRecords) {
      if (rec.folderId !== folderId || seenIds.has(rec.id)) continue;
      rows.push({
        fileId: rec.id,
        fileName: rec.fileName,
        sizeBytes: rec.sizeBytes,
        webViewLink: rec.webViewLink,
        modifiedTime: rec.modifiedTime,
        record: rec,
        liveMatch: liveMatchesByFileId.get(rec.id),
        isNewOrModified: false,
        inDriveNow: false,
      });
    }

    return rows;
  }, [driveFiles, driveRecords, folderId, liveMatchesByFileId, recordById]);

  const newOrModifiedFiles = useMemo(
    () => mergedRows.filter((r) => r.isNewOrModified && r.driveFile).map((r) => r.driveFile!),
    [mergedRows]
  );

  const failedScanFiles = useMemo(
    () =>
      mergedRows
        .filter(
          (r) =>
            !r.isNewOrModified &&
            r.driveFile &&
            r.record?.matchStatus === 'scan_error'
        )
        .map((r) => r.driveFile!),
    [mergedRows]
  );

  const unchangedSkippedCount = useMemo(
    () => mergedRows.filter((r) => !r.isNewOrModified && r.inDriveNow && r.record && r.record.matchStatus !== 'scan_error').length,
    [mergedRows]
  );

  const autoLinkPairs = useMemo(() => {
    const usedExpenseIds = new Set<string>();
    const pairs: Array<{
      row: (typeof mergedRows)[number];
      expense: Expense;
    }> = [];

    for (const r of mergedRows) {
      const hasDup = duplicateMap.has(r.fileId);
      if (
        !isAutoLinkEligible({
          fileId: r.fileId,
          isNewOrModified: r.isNewOrModified,
          record: r.record,
          liveMatch: r.liveMatch,
          hasDuplicate: hasDup,
        })
      ) {
        continue;
      }
      const exp = r.liveMatch!.bestExpense!;
      if (usedExpenseIds.has(exp.id)) continue;
      usedExpenseIds.add(exp.id);
      pairs.push({ row: r, expense: exp });
    }
    return pairs;
  }, [duplicateMap, mergedRows]);

  const summary = useMemo(() => {
    let newCount = 0;
    let linkedCount = 0;
    let pendingLinkCount = 0;
    let unmatchedCount = 0;
    let scanErrorCount = 0;
    let warningCount = 0;

    for (const r of mergedRows) {
      if (r.isNewOrModified) {
        newCount += 1;
        continue;
      }
      const st = r.liveMatch?.status || r.record?.matchStatus;
      if (st === 'scan_error') {
        scanErrorCount += 1;
        unmatchedCount += 1;
      } else if (st === 'linked') {
        linkedCount += 1;
      } else if (st === 'exact_match' || st === 'partial_match' || st === 'mismatch_warning') {
        pendingLinkCount += 1;
      } else {
        unmatchedCount += 1;
      }

      if (r.record && st !== 'scan_error') {
        const hasWarn =
          duplicateMap.has(r.fileId) ||
          r.record.isFullTaxInvoice === false ||
          r.record.buyerCheckOk === false;
        if (hasWarn) warningCount += 1;
      }
    }

    return {
      total: mergedRows.length,
      newCount,
      linkedCount,
      pendingLinkCount,
      unmatchedCount,
      scanErrorCount,
      warningCount,
    };
  }, [duplicateMap, mergedRows]);

  const visibleRows = useMemo(() => {
    return mergedRows.filter((r) => {
      if (filterMode === 'all') return true;
      if (filterMode === 'new') return r.isNewOrModified;
      const st = r.liveMatch?.status || r.record?.matchStatus;
      if (filterMode === 'linked') return !r.isNewOrModified && st === 'linked';
      if (filterMode === 'pending_link')
        return (
          !r.isNewOrModified &&
          (st === 'exact_match' || st === 'partial_match' || st === 'mismatch_warning')
        );
      if (filterMode === 'unmatched')
        return !r.isNewOrModified && (st === 'unmatched' || st === 'scan_error');
      if (filterMode === 'scan_error') return !r.isNewOrModified && st === 'scan_error';
      if (filterMode === 'warnings') {
        return (
          !r.isNewOrModified &&
          Boolean(r.record) &&
          st !== 'scan_error' &&
          (duplicateMap.has(r.fileId) ||
            r.record?.isFullTaxInvoice === false ||
            r.record?.buyerCheckOk === false)
        );
      }
      return true;
    });
  }, [duplicateMap, filterMode, mergedRows]);

  const groupedByMonth = useMemo(() => {
    const map = new Map<string, typeof visibleRows>();
    for (const r of visibleRows) {
      const mKey = getDriveInvoiceMonthKey(r.record, r.modifiedTime);
      const bucket = map.get(mKey) || [];
      bucket.push(r);
      map.set(mKey, bucket);
    }

    const keys = Array.from(map.keys()).sort((a, b) => {
      if (a === 'unknown') return 1;
      if (b === 'unknown') return -1;
      return b.localeCompare(a);
    });

    return keys.map((monthKey) => {
      const items = map.get(monthKey) || [];
      let totalAmount = 0;
      let newCount = 0;
      let pendingLinkCount = 0;
      let unmatchedCount = 0;
      let scanErrorCount = 0;
      let dupCount = 0;
      let complianceWarnCount = 0;

      for (const r of items) {
        if (r.isNewOrModified) {
          newCount += 1;
          continue;
        }
        const st = r.liveMatch?.status || r.record?.matchStatus;
        if (st !== 'scan_error') {
          totalAmount += Number(r.record?.totalAmount) || 0;
        }
        if (st === 'scan_error') scanErrorCount += 1;
        else if (st === 'exact_match' || st === 'partial_match' || st === 'mismatch_warning')
          pendingLinkCount += 1;
        else if (st === 'unmatched') unmatchedCount += 1;

        if (r.record && st !== 'scan_error') {
          if (duplicateMap.has(r.fileId)) dupCount += 1;
          if (r.record.isFullTaxInvoice === false || r.record.buyerCheckOk === false) {
            complianceWarnCount += 1;
          }
        }
      }

      const alerts: LedgerGroupAlertItem[] = [];
      if (newCount > 0) alerts.push({ id: 'new', label: 'ไฟล์ใหม่', count: newCount, tone: 'amber' });
      if (pendingLinkCount > 0)
        alerts.push({ id: 'pending', label: 'รอเชื่อมโยง', count: pendingLinkCount, tone: 'blue' });
      if (unmatchedCount > 0)
        alerts.push({ id: 'unmatched', label: 'ยังไม่พบในบัญชี', count: unmatchedCount, tone: 'rose' });
      if (scanErrorCount > 0)
        alerts.push({ id: 'error', label: 'สแกนไม่สำเร็จ', count: scanErrorCount, tone: 'rose' });
      if (dupCount > 0)
        alerts.push({ id: 'dup', label: 'เลขใบกำกับซ้ำ', count: dupCount, tone: 'rose' });
      if (complianceWarnCount > 0)
        alerts.push({
          id: 'compliance',
          label: 'ไม่เต็มรูป/ผู้ซื้อไม่ตรง',
          count: complianceWarnCount,
          tone: 'amber',
        });

      return {
        monthKey,
        title: formatThaiMonthYear(monthKey),
        items,
        totalAmount,
        alerts,
      };
    });
  }, [duplicateMap, visibleRows]);

  const allMonthsCollapsed = useMemo(
    () =>
      groupedByMonth.length > 0 &&
      groupedByMonth.every((g) => Boolean(collapsedMonths[g.monthKey])),
    [collapsedMonths, groupedByMonth]
  );

  const handleToggleAllMonths = () => {
    const nextCollapsed = !allMonthsCollapsed;
    const nextMap: Record<string, boolean> = {};
    for (const g of groupedByMonth) {
      nextMap[g.monthKey] = nextCollapsed;
    }
    setCollapsedMonths(nextMap);
  };

  const handleTogglePauseQueue = () => {
    const next = !queuePausedRef.current;
    queuePausedRef.current = next;
    setQueuePaused(next);
    if (next) {
      setQueuePhase('paused');
    } else if (scanningBatch) {
      setQueuePhase(retryQueueCount > 0 ? 'retrying' : 'scanning');
    }
  };

  const handleStopQueue = () => {
    queueStoppedRef.current = true;
    queuePausedRef.current = false;
    setQueuePaused(false);
  };

  const sleepInterruptible = async (ms: number) => {
    const step = 150;
    let elapsed = 0;
    while (elapsed < ms) {
      if (queueStoppedRef.current) return;
      while (queuePausedRef.current && !queueStoppedRef.current) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      if (queueStoppedRef.current) return;
      await new Promise((resolve) => setTimeout(resolve, Math.min(step, ms - elapsed)));
      elapsed += step;
    }
  };

  const runScanBatch = async (files: DriveFileItem[], labelPrefix: string) => {
    const token = getDriveAccessToken() || driveToken;
    if (!token) {
      setNeedsReauth(true);
      return;
    }
    if (files.length === 0 || scanningBatch) return;

    const batch = files.slice(0, 50);
    queuePausedRef.current = false;
    queueStoppedRef.current = false;
    setQueuePaused(false);
    setQueuePhase('scanning');
    setRetryQueueCount(0);
    setScanningBatch(true);
    setBatchProgress({ done: 0, total: batch.length });

    let okCount = 0;
    let failedCount = 0;
    let authStopped = false;
    const retryQueue: DriveFileItem[] = [];

    for (let i = 0; i < batch.length; i++) {
      while (queuePausedRef.current && !queueStoppedRef.current) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      if (queueStoppedRef.current) break;

      const file = batch[i];
      setCurrentScanFileName(file.name);
      const outcome = await scanAndSaveSingleFile(file, token, { deferErrorWrite: true }).catch(
        () => 'retryable_error' as const
      );
      if (outcome === 'auth_error') {
        authStopped = true;
        toastError('สิทธิ์ Google Drive หมดอายุระหว่างสแกน', 'กรุณากดเชื่อมต่อใหม่เพื่อสแกนต่อ');
        break;
      }
      if (outcome === 'ok') okCount += 1;
      else if (outcome === 'retryable_error') retryQueue.push(file);
      else failedCount += 1;

      setBatchProgress({ done: i + 1, total: batch.length });
      if (i + 1 < batch.length && !queueStoppedRef.current) {
        await sleepInterruptible(450);
      }
    }

    // 1-pass automatic end-of-queue retry for transient 503/429/network errors
    if (!authStopped && !queueStoppedRef.current && retryQueue.length > 0) {
      setQueuePhase('retrying');
      setRetryQueueCount(retryQueue.length);
      setBatchProgress({ done: 0, total: retryQueue.length });
      await sleepInterruptible(1800);

      for (let rIdx = 0; rIdx < retryQueue.length; rIdx++) {
        while (queuePausedRef.current && !queueStoppedRef.current) {
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        if (queueStoppedRef.current) {
          failedCount += retryQueue.length - rIdx;
          break;
        }
        const retryFile = retryQueue[rIdx];
        setCurrentScanFileName(retryFile.name);
        const retryOutcome = await scanAndSaveSingleFile(retryFile, token, {
          deferErrorWrite: false,
        }).catch(() => 'failed' as const);
        if (retryOutcome === 'auth_error') {
          authStopped = true;
          toastError('สิทธิ์ Google Drive หมดอายุระหว่างสแกนซ้ำ', 'กรุณากดเชื่อมต่อใหม่เพื่อสแกนต่อ');
          break;
        }
        if (retryOutcome === 'ok') okCount += 1;
        else failedCount += 1;

        setBatchProgress({ done: rIdx + 1, total: retryQueue.length });
        if (rIdx + 1 < retryQueue.length && !queueStoppedRef.current) {
          await sleepInterruptible(750);
        }
      }
    }

    const wasStopped = queueStoppedRef.current;
    queuePausedRef.current = false;
    queueStoppedRef.current = false;
    setQueuePaused(false);
    setQueuePhase('idle');
    setRetryQueueCount(0);
    setCurrentScanFileName('');
    setScanningBatch(false);
    setBatchProgress(null);

    if (wasStopped) {
      toastSuccess(
        `หยุดคิวสแกนแล้ว (สำเร็จ ${okCount} ไฟล์)`,
        failedCount > 0 ? `เหลือไฟล์ที่ยังพลาด ${failedCount} ไฟล์` : 'สามารถกดสแกนต่อได้ทุกเมื่อ'
      );
      return;
    }

    if (okCount > 0) {
      toastSuccess(
        `${labelPrefix}สำเร็จ ${okCount} ไฟล์`,
        failedCount > 0
          ? `ลองสแกนซ้ำอัตโนมัติแล้วยังพลาด ${failedCount} ไฟล์ (กด “สแกนซ้ำไฟล์ที่พลาด” ได้อีกครั้ง)`
          : retryQueue.length > 0
            ? 'กู้คืนไฟล์ที่ขัดข้องชั่วคราวครบทั้งหมดแล้ว'
            : 'ตรวจสอบผลการจับคู่ด้านล่างได้เลยครับ'
      );
    } else if (failedCount > 0 && !authStopped) {
      toastError(
        `ไม่สามารถสแกน ${failedCount} ไฟล์ได้`,
        'ลองสลับโมเดลและสแกนซ้ำอัตโนมัติแล้ว กรุณารอสักครู่แล้วกด “สแกนซ้ำไฟล์ที่พลาด”'
      );
    }
  };

  const handleScanAllNew = () => runScanBatch(newOrModifiedFiles, 'สแกนและตรวจสอบกับฐานข้อมูลบัญชี');
  const handleRetryFailed = () => runScanBatch(failedScanFiles, 'สแกนซ้ำไฟล์ที่พลาด');

  const handleBatchAutoLink = async () => {
    if (autoLinkPairs.length === 0 || batchLinking || linkingId) return;

    const taxFillCount = autoLinkPairs.filter(
      ({ row, expense }) =>
        row.record?.vendorTaxId &&
        row.record.vendorTaxId.replace(/\D/g, '').length >= 10 &&
        !expense.supplierTaxId
    ).length;

    const previewLines = autoLinkPairs
      .slice(0, 6)
      .map(
        ({ row, expense }) =>
          `• ${row.fileName} → ${expense.supplierName} (฿${formatTHB(expense.netPaid)})`
      );
    if (autoLinkPairs.length > 6) {
      previewLines.push(`...และอีก ${autoLinkPairs.length - 6} รายการ`);
    }
    if (taxFillCount > 0) {
      previewLines.push(`ระบบจะเติมเลขผู้เสียภาษีร้านค้าที่ยังว่างให้อัตโนมัติ ${taxFillCount} รายการ`);
    }

    const ok = await confirmAction(
      `ยืนยันเชื่อมโยงทั้งหมดที่ตรง 100% (${autoLinkPairs.length} ไฟล์)?`,
      previewLines.join('\n'),
      `ยืนยันเชื่อมโยง ${autoLinkPairs.length} รายการ`
    );
    if (!ok) return;

    setBatchLinking(true);
    let linkedOk = 0;
    let linkedFail = 0;

    for (const { row, expense } of autoLinkPairs) {
      const rec = row.record;
      if (!rec) continue;
      try {
        const missingTaxIdCanFill = Boolean(
          rec.vendorTaxId &&
            rec.vendorTaxId.replace(/\D/g, '').length >= 10 &&
            !expense.supplierTaxId
        );
        const expPatch: Record<string, unknown> = {
          scanFileUrl: clampString(row.webViewLink, 2000),
          scanFileName: clampString(row.fileName, 250),
          scanFileType: 'application/pdf',
          scanFileSizeBytes: Math.max(0, Number(row.sizeBytes) || 0),
          updatedAt: serverTimestamp(),
        };
        if (missingTaxIdCanFill && rec.vendorTaxId) {
          expPatch.supplierTaxId = clampString(rec.vendorTaxId, FIELD_LIMITS.taxId);
        }
        if (rec.vendorAddress && !expense.supplierAddress) {
          expPatch.supplierAddress = clampString(rec.vendorAddress, FIELD_LIMITS.address);
        }
        await updateDoc(doc(db, 'expenses', expense.id), expPatch);
        await updateDoc(doc(db, 'drive_tax_invoices', row.fileId), {
          matchStatus: 'linked',
          matchedExpenseId: expense.id,
          matchConfidence: 100,
          updatedAt: serverTimestamp(),
        });
        linkedOk += 1;
      } catch (err) {
        linkedFail += 1;
        logFirestoreError(err, OperationType.UPDATE, `expenses/${expense.id}`);
      }
    }

    setBatchLinking(false);
    if (linkedOk > 0) {
      toastSuccess(
        `เชื่อมโยงอัตโนมัติสำเร็จ ${linkedOk} รายการ`,
        linkedFail > 0 ? `ไม่สำเร็จ ${linkedFail} รายการ กรุณากดเชื่อมโยงแยกทีละรายการ` : 'ข้อมูลรายจ่ายและลิงก์ PDF อัปเดตครบถ้วนแล้ว'
      );
    } else if (linkedFail > 0) {
      toastError('เชื่อมโยงอัตโนมัติไม่สำเร็จ', 'กรุณาตรวจสอบสิทธิ์หรือเชื่อมโยงแยกทีละรายการ');
    }
  };

  const handleLinkPdfToExpense = async (
    row: (typeof mergedRows)[number],
    targetExp: Expense
  ) => {
    const rec = row.record;
    if (!rec || linkingId) return;

    const missingTaxIdCanFill = Boolean(
      rec.vendorTaxId && rec.vendorTaxId.replace(/\D/g, '').length >= 10 && !targetExp.supplierTaxId
    );
    const noteLines = [
      `ไฟล์ PDF: ${row.fileName}`,
      `รายการรายจ่าย: ${targetExp.supplierName} · ฿${formatTHB(targetExp.netPaid)} (${formatShortDate(targetExp.paymentDate)})`,
    ];
    if (missingTaxIdCanFill) {
      noteLines.push(`ระบบจะเติมเลขประจำตัวผู้เสียภาษีร้านค้า (${rec.vendorTaxId}) ที่ยังว่างอยู่ให้ด้วย`);
    }

    const ok = await confirmAction(
      'เชื่อมโยงใบกำกับภาษี PDF กับรายจ่ายนี้?',
      noteLines.join('\n'),
      'ยืนยันเชื่อมโยง'
    );
    if (!ok) return;

    setLinkingId(row.fileId);
    try {
      const expPatch: Record<string, unknown> = {
        scanFileUrl: clampString(row.webViewLink, 2000),
        scanFileName: clampString(row.fileName, 250),
        scanFileType: 'application/pdf',
        scanFileSizeBytes: Math.max(0, Number(row.sizeBytes) || 0),
        updatedAt: serverTimestamp(),
      };
      if (missingTaxIdCanFill && rec.vendorTaxId) {
        expPatch.supplierTaxId = clampString(rec.vendorTaxId, FIELD_LIMITS.taxId);
      }
      if (rec.vendorAddress && !targetExp.supplierAddress) {
        expPatch.supplierAddress = clampString(rec.vendorAddress, FIELD_LIMITS.address);
      }

      await updateDoc(doc(db, 'expenses', targetExp.id), expPatch);
      await updateDoc(doc(db, 'drive_tax_invoices', row.fileId), {
        matchStatus: 'linked',
        matchedExpenseId: targetExp.id,
        matchConfidence: 100,
        updatedAt: serverTimestamp(),
      });

      toastSuccess(
        `เชื่อมโยงไฟล์ "${row.fileName}" เข้ากับรายจ่ายเรียบร้อย`,
        missingTaxIdCanFill ? 'พร้อมเติมเลขผู้เสียภาษี 13 หลักให้ครบถ้วนแล้ว' : undefined
      );
    } catch (err) {
      logFirestoreError(err, OperationType.UPDATE, `expenses/${targetExp.id}`);
      const friendly = formatFriendlyAccountingError(err, {
        actionLabel: 'เชื่อมโยงใบกำกับภาษี PDF เข้ากับรายจ่าย',
        targetCollection: 'expenses',
      });
      toastError(friendly.title, friendly.message);
    } finally {
      setLinkingId(null);
    }
  };

  const handleRemoveRecord = async (row: (typeof mergedRows)[number]) => {
    if (!row.record) return;
    const ok = await confirmAction(
      'ลบประวัติการตรวจสอบไฟล์นี้?',
      `ลบเฉพาะประวัติการจับคู่ในระบบบัญชีสำหรับไฟล์ "${row.fileName}" (ไฟล์ต้นฉบับใน Google Drive จะไม่ถูกลบ)`,
      'ลบประวัติ'
    );
    if (!ok) return;

    try {
      await deleteDoc(doc(db, 'drive_tax_invoices', row.fileId));
      toastSuccess('ลบประวัติการตรวจสอบเรียบร้อยแล้ว');
    } catch (err) {
      logFirestoreError(err, OperationType.DELETE, `drive_tax_invoices/${row.fileId}`);
      toastError('ลบประวัติไม่สำเร็จ', err instanceof Error ? err.message : undefined);
    }
  };

  const folderDisplayUrl =
    folderMeta?.webViewLink || `https://drive.google.com/drive/u/0/folders/${encodeURIComponent(folderId)}`;

  return (
    <div className="space-y-4">
      {/* Header & Folder Connection Bar */}
      <div className="figma-card p-4 sm:p-5 border border-indigo-200 bg-indigo-50/40 space-y-3.5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <FolderOpen className="w-5 h-5 text-indigo-700 shrink-0" />
              <h2 className="text-base sm:text-lg font-bold text-slate-900 m-0 thai-heading">
                คลังใบกำกับภาษีเต็มรูปแบบ PDF (Google Drive)
              </h2>
              {driveToken ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-100 border border-emerald-300 text-emerald-900 text-[11px] font-bold">
                  <ShieldCheck className="w-3 h-3" />
                  เชื่อมต่อ Google Drive แล้ว
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-100 border border-amber-300 text-amber-900 text-[11px] font-bold">
                  <AlertTriangle className="w-3 h-3" />
                  รอเชื่อมต่อ Google Drive
                </span>
              )}
            </div>
            <p className="text-xs text-slate-600 m-0 thai-prose">
              โฟลเดอร์ปลายทาง:{' '}
              <a
                href={folderDisplayUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="font-semibold text-indigo-700 hover:text-indigo-900 underline inline-flex items-center gap-1 break-all"
              >
                {folderMeta?.name || `Google Drive Folder (${folderId.slice(0, 12)}...)`}
                <ExternalLink className="w-3 h-3 shrink-0" />
              </a>
              {lastCheckedAt && (
                <span className="ms-2 text-slate-500 font-mono-num">
                  · ตรวจล่าสุด {lastCheckedAt}
                </span>
              )}
              {unchangedSkippedCount > 0 && (
                <span className="ms-2 text-emerald-700">
                  · ข้าม {unchangedSkippedCount} ไฟล์เดิมที่ไม่มีการแก้ไข (md5 ตรงกัน)
                </span>
              )}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => {
                setFolderInput(`https://drive.google.com/drive/u/0/folders/${folderId}`);
                setEditingFolder((v) => !v);
              }}
              className="btn btn-sm btn-outline-secondary bg-white text-xs"
            >
              เปลี่ยนโฟลเดอร์
            </button>

            {driveToken && (
              <>
                <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white border border-slate-300 text-xs font-medium text-slate-700 cursor-pointer mb-0">
                  <input
                    type="checkbox"
                    className="form-check-input mt-0"
                    checked={autoPollEnabled}
                    onChange={(e) => setAutoPollEnabled(e.target.checked)}
                  />
                  ตรวจจับไฟล์ใหม่อัตโนมัติ (60 วิ)
                </label>

                <button
                  type="button"
                  disabled={loadingList || scanningBatch}
                  onClick={() => void handleLoadDriveFolder(driveToken, false)}
                  className="btn btn-sm btn-outline-primary bg-white text-xs inline-flex items-center gap-1.5 fw-semibold"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingList ? 'animate-spin' : ''}`} />
                  {loadingList ? 'กำลังตรวจโฟลเดอร์...' : 'ตรวจหาไฟล์ใหม่'}
                </button>

                {newOrModifiedFiles.length > 0 && (
                  <button
                    type="button"
                    disabled={scanningBatch}
                    onClick={() => void handleScanAllNew()}
                    className="btn btn-sm btn-primary text-xs inline-flex items-center gap-1.5 fw-semibold"
                  >
                    <Sparkles className={`w-3.5 h-3.5 ${scanningBatch ? 'animate-pulse' : ''}`} />
                    {scanningBatch && batchProgress
                      ? `กำลังสแกน AI (${batchProgress.done}/${batchProgress.total})...`
                      : `สแกนและเทียบฐานข้อมูล (${newOrModifiedFiles.length})`}
                  </button>
                )}

                {failedScanFiles.length > 0 && (
                  <button
                    type="button"
                    disabled={scanningBatch}
                    onClick={() => void handleRetryFailed()}
                    className="btn btn-sm btn-outline-danger bg-white text-xs inline-flex items-center gap-1.5 fw-semibold"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${scanningBatch ? 'animate-spin' : ''}`} />
                    {scanningBatch && batchProgress
                      ? `กำลังสแกนซ้ำ (${batchProgress.done}/${batchProgress.total})...`
                      : `สแกนซ้ำไฟล์ที่พลาด (${failedScanFiles.length})`}
                  </button>
                )}
              </>
            )}
          </div>
        </div>

        {editingFolder && (
          <div className="p-3 rounded-xl bg-white border border-slate-200 flex flex-col sm:flex-row gap-2">
            <input
              type="text"
              className="form-control form-control-sm text-xs flex-1 font-mono-num"
              placeholder="วางลิงก์โฟลเดอร์ Google Drive เช่น https://drive.google.com/drive/u/0/folders/..."
              value={folderInput}
              onChange={(e) => setFolderInput(e.target.value)}
            />
            <div className="flex items-center gap-2 shrink-0">
              <button type="button" onClick={handleSaveFolderUrl} className="btn btn-sm btn-primary text-xs">
                บันทึกโฟลเดอร์
              </button>
              <button
                type="button"
                onClick={() => setEditingFolder(false)}
                className="btn btn-sm btn-light border text-xs"
              >
                ยกเลิก
              </button>
            </div>
          </div>
        )}

        {/* Inline Connect / Re-auth Card (Official Sign in with Google Style) */}
        {(!driveToken || needsReauth) && (
          <div className="p-4 rounded-xl bg-white border border-indigo-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="space-y-1">
              <div className="text-sm font-bold text-slate-900">
                {needsReauth
                  ? 'กรุณาเชื่อมต่อ Google Drive เพื่อตรวจสอบไฟล์ PDF ล่าสุด'
                  : 'เชื่อมต่อ Google Drive เพื่อดึงและตรวจใบกำกับภาษี PDF อัตโนมัติ'}
              </div>
              <p className="text-xs text-slate-600 m-0">
                ระบบจะขอสิทธิ์อ่านไฟล์ PDF ในโฟลเดอร์ของคุณแบบอ่านอย่างเดียวเท่านั้น (ไม่แก้ไขหรือลบไฟล์ใน Google Drive) และไม่เก็บรหัสผ่านหรือโทเค็นลงในอุปกรณ์
              </p>
            </div>
            <button
              type="button"
              disabled={connecting}
              onClick={() => void handleConnectDrive()}
              className="inline-flex items-center justify-center gap-2.5 px-4 py-2.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-sm font-semibold shadow-xs transition-colors shrink-0 cursor-pointer"
            >
              <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
                <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
                <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
                <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
                <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
              </svg>
              <span>{connecting ? 'กำลังเชื่อมต่อ...' : 'เชื่อมต่อ Google Drive'}</span>
            </button>
          </div>
        )}

        {scanningBatch && batchProgress && (
          <div className="p-3.5 rounded-xl bg-white border border-indigo-300 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0 space-y-0.5">
                <div className="text-xs font-bold text-indigo-950 flex flex-wrap items-center gap-1.5">
                  <RefreshCw className={`w-3.5 h-3.5 text-indigo-600 ${queuePaused ? '' : 'animate-spin'}`} />
                  <span>
                    {queuePhase === 'paused'
                      ? 'พักคิวการสแกนชั่วคราว'
                      : queuePhase === 'retrying'
                        ? `กำลังลองสแกนซ้ำอัตโนมัติ (รอบเก็บตก ${batchProgress.done}/${batchProgress.total})`
                        : `กำลังสแกนไฟล์ PDF (${batchProgress.done}/${batchProgress.total})`}
                  </span>
                </div>
                {currentScanFileName && (
                  <div className="text-[11px] text-slate-600 truncate">
                    ไฟล์ปัจจุบัน: <span className="font-semibold text-slate-800">{currentScanFileName}</span>
                  </div>
                )}
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={handleTogglePauseQueue}
                  className="btn btn-sm btn-outline-primary bg-white text-xs inline-flex items-center gap-1 fw-semibold"
                >
                  {queuePaused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
                  {queuePaused ? 'ทำต่อ' : 'หยุดชั่วคราว'}
                </button>
                <button
                  type="button"
                  onClick={handleStopQueue}
                  className="btn btn-sm btn-outline-danger bg-white text-xs inline-flex items-center gap-1 fw-semibold"
                >
                  <Square className="w-3 h-3 fill-current" />
                  หยุดคิว
                </button>
              </div>
            </div>

            <div className="w-full h-2 rounded-full bg-indigo-100 overflow-hidden">
              <div
                className={`h-full transition-all duration-300 ${
                  queuePhase === 'retrying' ? 'bg-amber-500' : queuePaused ? 'bg-slate-400' : 'bg-indigo-600'
                }`}
                style={{
                  width: `${Math.min(
                    100,
                    Math.round((batchProgress.done / Math.max(1, batchProgress.total)) * 100)
                  )}%`,
                }}
              />
            </div>
          </div>
        )}

        {driveError && (
          <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-900 flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
            <span>{driveError}</span>
          </div>
        )}
      </div>

      {/* 4 Summary Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
        <button
          type="button"
          onClick={() => setFilterMode('new')}
          className={`p-3 rounded-xl border text-left transition-colors cursor-pointer ${
            filterMode === 'new'
              ? 'bg-indigo-50 border-indigo-400'
              : summary.newCount > 0
                ? 'bg-amber-50/70 border-amber-300'
                : 'bg-white border-slate-200'
          }`}
        >
          <div className="font-semibold text-slate-800">ไฟล์ใหม่รอสแกนเทียบ</div>
          <div className="text-xl font-bold font-mono-num text-amber-800 mt-0.5">
            {summary.newCount} ไฟล์
          </div>
          <div className="text-[11px] text-slate-600">อัปโหลดใหม่หรือมีการแก้ไขไฟล์</div>
        </button>

        <button
          type="button"
          onClick={() => setFilterMode('pending_link')}
          className={`p-3 rounded-xl border text-left transition-colors cursor-pointer ${
            filterMode === 'pending_link'
              ? 'bg-indigo-50 border-indigo-400'
              : summary.pendingLinkCount > 0
                ? 'bg-blue-50/70 border-blue-300'
                : 'bg-white border-slate-200'
          }`}
        >
          <div className="font-semibold text-slate-800">พบรายการตรง (รอเชื่อมโยง)</div>
          <div className="text-xl font-bold font-mono-num text-blue-800 mt-0.5">
            {summary.pendingLinkCount} ไฟล์
          </div>
          <div className="text-[11px] text-slate-600">จับคู่กับรายจ่ายได้แล้ว รอกดผูก</div>
        </button>

        <button
          type="button"
          onClick={() => setFilterMode('linked')}
          className={`p-3 rounded-xl border text-left transition-colors cursor-pointer ${
            filterMode === 'linked'
              ? 'bg-emerald-50 border-emerald-400'
              : 'bg-white border-slate-200'
          }`}
        >
          <div className="font-semibold text-slate-800">เชื่อมโยงเข้าบัญชีแล้ว</div>
          <div className="text-xl font-bold font-mono-num text-emerald-700 mt-0.5">
            {summary.linkedCount} ไฟล์
          </div>
          <div className="text-[11px] text-slate-600">มีลิงก์ PDF เก็บในรายจ่ายแล้ว</div>
        </button>

        <button
          type="button"
          onClick={() => setFilterMode('unmatched')}
          className={`p-3 rounded-xl border text-left transition-colors cursor-pointer ${
            filterMode === 'unmatched'
              ? 'bg-rose-50 border-rose-400'
              : 'bg-white border-slate-200'
          }`}
        >
          <div className="font-semibold text-slate-800">ยังไม่พบในบัญชี / ต้องตรวจ</div>
          <div className="text-xl font-bold font-mono-num text-rose-700 mt-0.5">
            {summary.unmatchedCount} ไฟล์
          </div>
          <div className="text-[11px] text-slate-600">สร้างรายจ่ายใหม่จาก PDF ได้ทันที</div>
        </button>
      </div>

      {/* Filter & View Bar */}
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { id: 'all', label: `ทั้งหมด (${summary.total})` },
              { id: 'new', label: `ไฟล์ใหม่ (${summary.newCount})` },
              { id: 'pending_link', label: `รอเชื่อมโยง (${summary.pendingLinkCount})` },
              { id: 'linked', label: `เชื่อมแล้ว (${summary.linkedCount})` },
              { id: 'unmatched', label: `ยังไม่พบในบัญชี (${summary.unmatchedCount})` },
              ...(summary.scanErrorCount > 0
                ? [{ id: 'scan_error' as const, label: `สแกนไม่สำเร็จ (${summary.scanErrorCount})` }]
                : []),
              ...(summary.warningCount > 0
                ? [{ id: 'warnings' as const, label: `มีข้อควรตรวจ (${summary.warningCount})` }]
                : []),
            ] as const
          ).map((tab) => {
            const isDangerTab = tab.id === 'scan_error' && filterMode !== tab.id;
            const isWarnTab = tab.id === 'warnings' && filterMode !== tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setFilterMode(tab.id)}
                className={`px-3 py-1.5 rounded-lg border text-xs font-semibold transition-colors cursor-pointer ${
                  filterMode === tab.id
                    ? 'bg-slate-900 text-white border-slate-900'
                    : isDangerTab
                      ? 'bg-rose-50 text-rose-800 border-rose-300 hover:bg-rose-100'
                      : isWarnTab
                        ? 'bg-amber-50 text-amber-900 border-amber-300 hover:bg-amber-100'
                        : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {autoLinkPairs.length > 0 && (
            <button
              type="button"
              disabled={batchLinking || Boolean(linkingId) || scanningBatch}
              onClick={() => void handleBatchAutoLink()}
              className="btn btn-sm btn-success text-xs inline-flex items-center gap-1.5 fw-semibold shadow-xs"
            >
              <CopyCheck className="w-3.5 h-3.5" />
              {batchLinking
                ? 'กำลังเชื่อมโยง...'
                : `ยืนยันเชื่อมโยงทั้งหมดที่ตรง 100% (${autoLinkPairs.length})`}
            </button>
          )}

          <div className="inline-flex items-center rounded-lg border border-slate-200 bg-white p-0.5">
            <button
              type="button"
              onClick={() => setViewMode('month')}
              className={`px-2.5 py-1 rounded-md text-xs font-semibold inline-flex items-center gap-1 transition-colors cursor-pointer ${
                viewMode === 'month' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              <CalendarDays className="w-3.5 h-3.5" />
              แยกตามเดือน
            </button>
            <button
              type="button"
              onClick={() => setViewMode('list')}
              className={`px-2.5 py-1 rounded-md text-xs font-semibold inline-flex items-center gap-1 transition-colors cursor-pointer ${
                viewMode === 'list' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              <List className="w-3.5 h-3.5" />
              ทั้งหมด
            </button>
          </div>

          {viewMode === 'month' && groupedByMonth.length > 1 && (
            <button
              type="button"
              onClick={handleToggleAllMonths}
              className="btn btn-sm btn-outline-secondary bg-white text-xs inline-flex items-center gap-1"
            >
              {allMonthsCollapsed ? (
                <>
                  <ChevronsUpDown className="w-3.5 h-3.5" />
                  ขยายทั้งหมด
                </>
              ) : (
                <>
                  <ChevronsDownUp className="w-3.5 h-3.5" />
                  ย่อทั้งหมด
                </>
              )}
            </button>
          )}
        </div>
      </div>

      {/* File List */}
      {loadingList && mergedRows.length === 0 ? (
        <div className="figma-card p-8 text-center text-sm text-slate-600 space-y-2">
          <RefreshCw className="w-6 h-6 animate-spin text-indigo-600 mx-auto" />
          <div>กำลังอ่านรายการไฟล์ PDF จาก Google Drive...</div>
        </div>
      ) : visibleRows.length === 0 ? (
        <div className="figma-card p-8 text-center text-sm text-slate-500 space-y-2 border border-dashed border-slate-300">
          <FileSearch className="w-8 h-8 text-slate-400 mx-auto" />
          <div className="font-semibold text-slate-700">
            {driveToken
              ? mergedRows.length === 0
                ? 'ยังไม่พบไฟล์ .pdf ในโฟลเดอร์ Google Drive นี้'
                : 'ไม่พบไฟล์ในตัวกรองที่เลือก'
              : 'กรุณาเชื่อมต่อ Google Drive ด้านบนเพื่อเริ่มตรวจหาไฟล์ใบกำกับภาษี PDF'}
          </div>
          {driveToken && mergedRows.length === 0 && (
            <div className="text-xs text-slate-500">
              ลองอัปโหลดไฟล์ .pdf ใบกำกับภาษีเต็มรูปแบบลงในโฟลเดอร์ Google Drive แล้วกด &ldquo;ตรวจหาไฟล์ใหม่&rdquo;
            </div>
          )}
        </div>
      ) : (() => {
        const renderPdfCard = (row: (typeof mergedRows)[number]) => {
          const rec = row.record;
          const live = row.liveMatch;
          const st = row.isNewOrModified ? 'new' : live?.status || rec?.matchStatus || 'unmatched';
          const bestExp =
            live?.bestExpense ||
            (rec?.matchedExpenseId ? expenses.find((e) => e.id === rec.matchedExpenseId) : undefined);
          const busyScan = scanningId === row.fileId || scanningBatch;
          const busyLink = linkingId === row.fileId || batchLinking;
          const expVb = bestExp ? resolveExpenseVatBreakdown(bestExp) : null;
          const dupInfo = duplicateMap.get(row.fileId);

          return (
            <div
              key={row.fileId}
              className={`figma-card p-4 border bg-white space-y-3 ${
                dupInfo
                  ? 'border-rose-300'
                  : st === 'scan_error'
                    ? 'border-rose-200'
                    : 'border-slate-200'
              }`}
            >
              <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2.5">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <a
                      href={row.webViewLink}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="font-bold text-slate-900 hover:text-indigo-700 text-sm inline-flex items-center gap-1 break-all"
                    >
                      {row.fileName}
                      <ExternalLink className="w-3.5 h-3.5 shrink-0 text-indigo-600" />
                    </a>
                    {st === 'new' && (
                      <span className="px-2 py-0.5 rounded bg-amber-100 border border-amber-300 text-amber-900 text-[11px] font-bold">
                        ไฟล์ใหม่ / รอสแกน AI
                      </span>
                    )}
                    {st === 'linked' && (
                      <span className="px-2 py-0.5 rounded bg-emerald-100 border border-emerald-300 text-emerald-900 text-[11px] font-bold inline-flex items-center gap-1">
                        <CheckCircle2 className="w-3 h-3" />
                        เชื่อมโยงแล้ว
                      </span>
                    )}
                    {st === 'exact_match' && (
                      <span className="px-2 py-0.5 rounded bg-blue-100 border border-blue-300 text-blue-900 text-[11px] font-bold">
                        ตรงกับรายจ่ายในระบบ ({live?.confidence ?? rec?.matchConfidence}%)
                      </span>
                    )}
                    {st === 'partial_match' && (
                      <span className="px-2 py-0.5 rounded bg-indigo-100 border border-indigo-300 text-indigo-900 text-[11px] font-bold">
                        พบรายการใกล้เคียง ({live?.confidence ?? rec?.matchConfidence}%)
                      </span>
                    )}
                    {st === 'mismatch_warning' && (
                      <span className="px-2 py-0.5 rounded bg-orange-100 border border-orange-300 text-orange-900 text-[11px] font-bold inline-flex items-center gap-1">
                        <AlertTriangle className="w-3 h-3" />
                        พบจุดต่างยอด/Tax ID
                      </span>
                    )}
                    {st === 'unmatched' && (
                      <span className="px-2 py-0.5 rounded bg-rose-100 border border-rose-300 text-rose-900 text-[11px] font-bold">
                        ยังไม่พบในบัญชี
                      </span>
                    )}
                    {st === 'scan_error' && (
                      <span className="px-2 py-0.5 rounded bg-rose-100 border border-rose-300 text-rose-900 text-[11px] font-bold">
                        สแกนไม่สำเร็จ
                      </span>
                    )}
                    {dupInfo && (
                      <span
                        title={`เลขที่ใบกำกับ ${dupInfo.rawNo} ซ้ำกันในระบบ`}
                        className="px-2 py-0.5 rounded bg-rose-600 text-white text-[10.5px] font-bold inline-flex items-center gap-1"
                      >
                        <AlertTriangle className="w-3 h-3" />
                        เลขใบกำกับซ้ำ
                      </span>
                    )}
                    {rec && !row.isNewOrModified && st !== 'scan_error' && rec.isFullTaxInvoice === false && (
                      <span className="px-2 py-0.5 rounded bg-amber-100 border border-amber-300 text-amber-950 text-[10.5px] font-bold">
                        ไม่ใช่ใบกำกับภาษีเต็มรูป
                      </span>
                    )}
                    {rec && !row.isNewOrModified && st !== 'scan_error' && (
                      rec.buyerCheckOk ? (
                        <span className="px-2 py-0.5 rounded bg-emerald-50 border border-emerald-200 text-emerald-800 text-[10.5px] font-semibold">
                          ผู้ซื้อตรงบริษัท ✓
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 rounded bg-amber-50 border border-amber-200 text-amber-800 text-[10.5px] font-semibold inline-flex items-center gap-1">
                          <ShieldAlert className="w-3 h-3" />
                          ตรวจชื่อ/เลขผู้ซื้อ
                        </span>
                      )
                    )}
                  </div>
                  <div className="text-[11px] text-slate-500 font-mono-num flex flex-wrap gap-x-2 gap-y-0.5">
                    <span>ขนาด {formatBytes(row.sizeBytes)}</span>
                    {row.folderPath && <span>· โฟลเดอร์ย่อย: {row.folderPath}</span>}
                    {row.modifiedTime && <span>· อัปเดต {formatShortDate(row.modifiedTime.slice(0, 10))}</span>}
                    {rec?.taxInvoiceNo && <span>· เลขที่ใบกำกับ: {rec.taxInvoiceNo}</span>}
                    {rec?.extractMode && st !== 'scan_error' && (
                      <span className="text-slate-600">
                        ·{' '}
                        {rec.extractedModel === 'local-pdf-parser'
                          ? 'อ่านอัตโนมัติในเบราว์เซอร์ (โหมดสำรอง)'
                          : rec.extractMode === 'text'
                            ? 'อ่านจากข้อความ PDF (e-Tax)'
                            : 'อ่านจากภาพ (AI)'}
                        {rec.extractedModel && rec.extractedModel !== 'local-pdf-parser'
                          ? ` · ${rec.extractedModel}`
                          : ''}
                      </span>
                    )}
                    {!row.inDriveNow && (
                      <span className="text-amber-700 font-semibold">· ไม่พบไฟล์ในโฟลเดอร์ Drive ปัจจุบัน</span>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                  {row.driveFile && driveToken && (
                    <button
                      type="button"
                      disabled={busyScan}
                      onClick={() => void handleScanSingle(row.driveFile!)}
                      className="btn btn-sm btn-outline-primary text-xs inline-flex items-center gap-1 bg-white"
                    >
                      <Sparkles className={`w-3.5 h-3.5 ${scanningId === row.fileId ? 'animate-pulse' : ''}`} />
                      {scanningId === row.fileId ? 'กำลังสแกน...' : rec ? 'สแกนตรวจใหม่' : 'สแกนด้วย AI'}
                    </button>
                  )}

                  {rec && !row.isNewOrModified && st === 'unmatched' && (
                    <button
                      type="button"
                      onClick={() =>
                        onCreateExpenseFromPdf({
                          fileId: row.fileId,
                          fileName: row.fileName,
                          webViewLink: row.webViewLink,
                          sizeBytes: row.sizeBytes,
                          vendorName: rec.vendorName || '',
                          vendorTaxId: rec.vendorTaxId || '',
                          vendorAddress: rec.vendorAddress || '',
                          vendorEntityType: rec.vendorEntityType || 'unknown',
                          receiptDate: rec.receiptDate || '',
                          description: rec.description || '',
                          subtotal: Number(rec.subtotal) || 0,
                          vatRate: Number(rec.vatRate) || 0,
                          vatAmount: Number(rec.vatAmount) || 0,
                          whtRate: Number(rec.whtRate) || 0,
                          totalAmount: Number(rec.totalAmount) || 0,
                          taxInvoiceNo: rec.taxInvoiceNo,
                        })
                      }
                      className="btn btn-sm btn-success text-xs inline-flex items-center gap-1 fw-semibold"
                    >
                      <FilePlus2 className="w-3.5 h-3.5" />
                      สร้างรายจ่ายจาก PDF
                    </button>
                  )}

                  {rec && (
                    <button
                      type="button"
                      onClick={() => void handleRemoveRecord(row)}
                      className="btn btn-sm btn-outline-danger text-xs inline-flex items-center gap-1"
                      title="ลบเฉพาะประวัติการจับคู่ (ไม่ลบไฟล์ใน Drive)"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>

              {/* Duplicate Warning Banner */}
              {dupInfo && (
                <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-900 space-y-0.5">
                  <div className="font-bold flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-rose-700" />
                    ตรวจพบเลขที่ใบกำกับภาษีซ้ำ: {dupInfo.rawNo}
                  </div>
                  {dupInfo.otherFiles.length > 0 && (
                    <div>
                      ซ้ำกับไฟล์ PDF อื่น:{' '}
                      <strong>{dupInfo.otherFiles.map((x) => x.fileName).join(', ')}</strong>
                    </div>
                  )}
                  {dupInfo.matchingExpenses.length > 0 && (
                    <div>
                      พบเลขเดียวกันในรายจ่ายอื่น:{' '}
                      <strong>
                        {dupInfo.matchingExpenses
                          .map((x) => `${x.supplierName} (${formatShortDate(x.paymentDate)})`)
                          .join(', ')}
                      </strong>
                    </div>
                  )}
                </div>
              )}

              {/* Extracted Details & Comparison */}
              {rec && !row.isNewOrModified && (
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-2.5 text-xs pt-2 border-t border-slate-100">
                  {/* Left: PDF Extracted Summary */}
                  <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 space-y-1">
                    <div className="font-bold text-slate-800">
                      ข้อมูลจากใบกำกับภาษี PDF{' '}
                      {st === 'scan_error' ? (
                        <span className="text-rose-700 font-semibold">(ยังอ่านข้อมูลไม่สำเร็จ)</span>
                      ) : rec.isFullTaxInvoice ? (
                        <span className="text-emerald-700 font-semibold">(เต็มรูปแบบ ✓)</span>
                      ) : (
                        <span className="text-amber-700 font-semibold">(ไม่ครบองค์ประกอบเต็มรูป)</span>
                      )}
                    </div>
                    <div className="text-slate-700">
                      ร้านค้า: <strong>{rec.vendorName || '-'}</strong>
                      {rec.vendorTaxId ? ` (Tax ID: ${rec.vendorTaxId})` : ' (ไม่พบ Tax ID)'}
                    </div>
                    <div className="text-slate-600">
                      วันที่:{' '}
                      <span className="font-mono-num">
                        {rec.receiptDate ? formatShortDate(rec.receiptDate) : '-'}
                      </span>{' '}
                      · รายการ: {rec.description || '-'}
                    </div>
                    <div className="font-mono-num text-slate-800">
                      ก่อน VAT ฿{formatTHB(rec.subtotal || 0)} · VAT ({rec.vatRate || 0}%) ฿
                      {formatTHB(rec.vatAmount || 0)} · รวม <strong>฿{formatTHB(rec.totalAmount || 0)}</strong>
                    </div>
                    {rec.buyerName || rec.buyerTaxId ? (
                      <div className="text-[11px] text-slate-600">
                        ผู้ซื้อบนบิล: {rec.buyerName || '-'} {rec.buyerTaxId ? `(${rec.buyerTaxId})` : ''}
                      </div>
                    ) : null}
                    {st === 'scan_error' && rec.diffSummary && (
                      <div className="text-[11px] text-rose-700 font-semibold">{rec.diffSummary}</div>
                    )}
                    {st !== 'scan_error' &&
                      rec.extractedModel === 'local-pdf-parser' &&
                      rec.readabilityNote && (
                        <div className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded px-2 py-1">
                          {rec.readabilityNote}
                        </div>
                      )}
                  </div>

                  {/* Right: Matched Accounting Ledger Record */}
                  <div className="p-2.5 rounded-lg bg-indigo-50/40 border border-indigo-200 space-y-1.5">
                    <div className="font-bold text-indigo-950 flex items-center justify-between gap-2">
                      <span>รายการที่จับคู่ในฐานข้อมูลบัญชี</span>
                      {bestExp && onEditExpense && (
                        <button
                          type="button"
                          onClick={() => onEditExpense(bestExp)}
                          className="text-[11px] font-semibold text-indigo-700 hover:text-indigo-900 underline bg-transparent border-0 p-0 cursor-pointer"
                        >
                          เปิดดู/แก้ไขรายจ่าย
                        </button>
                      )}
                    </div>

                    {bestExp ? (
                      <>
                        <div className="text-slate-800">
                          {bestExp.emergencyVoucherNo ? `[${bestExp.emergencyVoucherNo}] ` : ''}
                          <strong>{bestExp.supplierName}</strong>
                          {bestExp.supplierTaxId
                            ? ` (Tax ID: ${bestExp.supplierTaxId})`
                            : ' (ยังไม่มี Tax ID)'}
                        </div>
                        <div className="text-slate-600">
                          วันที่: <span className="font-mono-num">{formatShortDate(bestExp.paymentDate)}</span> ·{' '}
                          {bestExp.description}
                        </div>
                        <div className="font-mono-num text-slate-900">
                          ยอดรวมบิล <strong>฿{formatTHB(expVb?.grossTotal || bestExp.netPaid)}</strong> · VAT
                          เคลม ฿{formatTHB(expVb?.claimableVat || 0)}
                        </div>
                        {(live?.diffSummary || rec.diffSummary) && (
                          <div className="text-[11px] text-amber-900 bg-amber-50 border border-amber-200 rounded px-2 py-1">
                            ข้อสังเกต: {live?.diffSummary || rec.diffSummary}
                          </div>
                        )}
                        {st !== 'linked' && (
                          <div className="pt-1 flex flex-wrap gap-1.5">
                            <button
                              type="button"
                              disabled={busyLink}
                              onClick={() => void handleLinkPdfToExpense(row, bestExp)}
                              className="btn btn-sm btn-primary text-xs inline-flex items-center gap-1 fw-semibold"
                            >
                              <Link2 className="w-3.5 h-3.5" />
                              {busyLink ? 'กำลังเชื่อมโยง...' : 'เชื่อมโยง PDF เข้ากับรายจ่ายนี้'}
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                onCreateExpenseFromPdf({
                                  fileId: row.fileId,
                                  fileName: row.fileName,
                                  webViewLink: row.webViewLink,
                                  sizeBytes: row.sizeBytes,
                                  vendorName: rec.vendorName || '',
                                  vendorTaxId: rec.vendorTaxId || '',
                                  vendorAddress: rec.vendorAddress || '',
                                  vendorEntityType: rec.vendorEntityType || 'unknown',
                                  receiptDate: rec.receiptDate || '',
                                  description: rec.description || '',
                                  subtotal: Number(rec.subtotal) || 0,
                                  vatRate: Number(rec.vatRate) || 0,
                                  vatAmount: Number(rec.vatAmount) || 0,
                                  whtRate: Number(rec.whtRate) || 0,
                                  totalAmount: Number(rec.totalAmount) || 0,
                                  taxInvoiceNo: rec.taxInvoiceNo,
                                })
                              }
                              className="btn btn-sm btn-outline-secondary text-xs bg-white"
                            >
                              สร้างรายการใหม่แทน
                            </button>
                          </div>
                        )}
                      </>
                    ) : (
                      <div className="text-slate-600 space-y-1">
                        <div>ยังไม่พบรายการรายจ่ายที่ตรงกันในระบบบัญชี</div>
                        {live?.buyerCheckNote && (
                          <div className="text-[11px] text-amber-800">{live.buyerCheckNote}</div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          );
        };

        if (viewMode === 'list') {
          return <div className="space-y-3">{visibleRows.map(renderPdfCard)}</div>;
        }

        return (
          <div className="space-y-4">
            {groupedByMonth.map((group) => {
              const isCollapsed = Boolean(collapsedMonths[group.monthKey]);
              return (
                <div key={group.monthKey} className="space-y-2.5">
                  <div className="px-3.5 py-2.5 rounded-xl bg-slate-100 border border-slate-200">
                    <LedgerGroupHeaderContent
                      groupBy="month"
                      title={group.title}
                      itemCount={group.items.length}
                      totalNet={group.totalAmount}
                      alerts={group.alerts}
                      collapsed={isCollapsed}
                      onToggle={() =>
                        setCollapsedMonths((prev) => ({
                          ...prev,
                          [group.monthKey]: !prev[group.monthKey],
                        }))
                      }
                    />
                  </div>
                  {!isCollapsed && <div className="space-y-3">{group.items.map(renderPdfCard)}</div>}
                </div>
              );
            })}
          </div>
        );
      })()}
    </div>
  );
};
