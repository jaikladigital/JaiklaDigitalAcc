import {
  clampString,
  DriveTaxInvoiceMatchStatus,
  DriveTaxInvoiceRecord,
  Expense,
  FIELD_LIMITS,
} from '../types/accounting';
import { ReceiptOcrData } from './receiptOcrClient';
import { resolveExpenseVatBreakdown } from './vatCompliance';

export const DEFAULT_TAX_INVOICE_DRIVE_FOLDER_ID = '18GueqG3OzE0hi3h4uDLD6OhO61dtPi1h';
export const DEFAULT_TAX_INVOICE_DRIVE_FOLDER_URL =
  'https://drive.google.com/drive/u/0/folders/18GueqG3OzE0hi3h4uDLD6OhO61dtPi1h';

export interface DriveFileItem {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  createdTime?: string;
  modifiedTime?: string;
  webViewLink: string;
  md5Checksum?: string;
  folderPath?: string;
}

export interface DriveApiError extends Error {
  status?: number;
  isAuthError?: boolean;
}

function createDriveError(message: string, status?: number): DriveApiError {
  const err = new Error(message) as DriveApiError;
  err.status = status;
  err.isAuthError = status === 401;
  return err;
}

/**
 * Extracts a Google Drive folder ID from a full Drive URL or raw ID.
 */
export function parseDriveFolderId(urlOrId: string): string {
  const trimmed = (urlOrId || '').trim();
  if (!trimmed) return '';
  const folderMatch = /\/folders\/([a-zA-Z0-9_-]{5,128})/.exec(trimmed);
  if (folderMatch) return folderMatch[1];
  const idParamMatch = /[?&]id=([a-zA-Z0-9_-]{5,128})/.exec(trimmed);
  if (idParamMatch) return idParamMatch[1];
  if (/^[a-zA-Z0-9_-]{10,128}$/.test(trimmed)) return trimmed;
  return '';
}

export async function fetchDriveFolderMeta(
  folderId: string,
  accessToken: string
): Promise<{ id: string; name: string; webViewLink: string }> {
  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
    folderId
  )}?fields=id,name,mimeType,webViewLink&supportsAllDrives=true`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (res.status === 401) {
    throw createDriveError('สิทธิ์การเชื่อมต่อ Google Drive หมดอายุ กรุณากดเชื่อมต่อใหม่', 401);
  }
  if (res.status === 403) {
    throw createDriveError(
      'บัญชี Google ที่เข้าสู่ระบบไม่มีสิทธิ์เข้าถึงโฟลเดอร์นี้ กรุณาตรวจสอบว่าแชร์โฟลเดอร์ให้บัญชีนี้แล้ว',
      403
    );
  }
  if (res.status === 404) {
    throw createDriveError('ไม่พบโฟลเดอร์ Google Drive ตามลิงก์ที่ระบุ', 404);
  }
  if (!res.ok) {
    throw createDriveError(`ไม่สามารถอ่านข้อมูลโฟลเดอร์ Google Drive ได้ (HTTP ${res.status})`, res.status);
  }

  const data = (await res.json()) as {
    id?: string;
    name?: string;
    mimeType?: string;
    webViewLink?: string;
  };
  return {
    id: data.id || folderId,
    name: data.name || 'โฟลเดอร์ใบกำกับภาษี',
    webViewLink:
      data.webViewLink || `https://drive.google.com/drive/u/0/folders/${encodeURIComponent(folderId)}`,
  };
}

async function listFolderChildren(
  folderId: string,
  accessToken: string,
  prefixPath: string,
  depth: number,
  collected: DriveFileItem[],
  visited: Set<string>
): Promise<void> {
  if (depth > 2 || visited.has(folderId)) return;
  visited.add(folderId);

  let pageToken = '';
  let pages = 0;
  do {
    const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
    const fields = encodeURIComponent(
      'nextPageToken,files(id,name,mimeType,size,createdTime,modifiedTime,webViewLink,md5Checksum)'
    );
    const url = `https://www.googleapis.com/drive/v3/files?q=${q}&fields=${fields}&pageSize=100&orderBy=modifiedTime%20desc&includeItemsFromAllDrives=true&supportsAllDrives=true${
      pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''
    }`;

    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (res.status === 401) {
      throw createDriveError('สิทธิ์การเชื่อมต่อ Google Drive หมดอายุ กรุณากดเชื่อมต่อใหม่', 401);
    }
    if (res.status === 403 || res.status === 404) {
      throw createDriveError(
        'ไม่สามารถอ่านรายการไฟล์ในโฟลเดอร์ได้ กรุณาตรวจสอบสิทธิ์การเข้าถึงโฟลเดอร์ใน Google Drive',
        res.status
      );
    }
    if (!res.ok) {
      throw createDriveError(`ดึงรายการไฟล์จาก Google Drive ไม่สำเร็จ (HTTP ${res.status})`, res.status);
    }

    const json = (await res.json()) as {
      nextPageToken?: string;
      files?: Array<{
        id: string;
        name: string;
        mimeType: string;
        size?: string;
        createdTime?: string;
        modifiedTime?: string;
        webViewLink?: string;
        md5Checksum?: string;
      }>;
    };

    const files = Array.isArray(json.files) ? json.files : [];
    const subfolders: Array<{ id: string; name: string }> = [];

    for (const f of files) {
      if (f.mimeType === 'application/vnd.google-apps.folder') {
        subfolders.push({ id: f.id, name: f.name });
        continue;
      }
      const lowerName = (f.name || '').toLowerCase();
      const isPdf = f.mimeType === 'application/pdf' || lowerName.endsWith('.pdf');
      if (!isPdf) continue;

      collected.push({
        id: f.id,
        name: f.name || `${f.id}.pdf`,
        mimeType: f.mimeType || 'application/pdf',
        size: Number(f.size) || 0,
        createdTime: f.createdTime,
        modifiedTime: f.modifiedTime,
        webViewLink:
          f.webViewLink || `https://drive.google.com/file/d/${encodeURIComponent(f.id)}/view`,
        md5Checksum: f.md5Checksum,
        folderPath: prefixPath || undefined,
      });
    }

    for (const sub of subfolders) {
      const nextPrefix = prefixPath ? `${prefixPath}/${sub.name}` : sub.name;
      await listFolderChildren(sub.id, accessToken, nextPrefix, depth + 1, collected, visited);
    }

    pageToken = json.nextPageToken || '';
    pages += 1;
  } while (pageToken && pages < 5);
}

/**
 * Lists all PDF files inside the target Google Drive folder (including up to 2 levels of sub-folders).
 */
export async function listDrivePdfFiles(
  folderId: string,
  accessToken: string
): Promise<DriveFileItem[]> {
  const collected: DriveFileItem[] = [];
  const visited = new Set<string>();
  await listFolderChildren(folderId, accessToken, '', 0, collected, visited);
  collected.sort((a, b) => (b.modifiedTime || '').localeCompare(a.modifiedTime || ''));
  return collected;
}

/**
 * Calls server-side proxy to download PDF bytes from Google Drive via Bearer token
 * and extract structured Thai tax invoice metadata using Gemini.
 */
export async function extractDrivePdfWithAi(
  file: Pick<DriveFileItem, 'id' | 'mimeType'>,
  accessToken: string
): Promise<{ ok: boolean; data?: ReceiptOcrData; error?: string; status?: number }> {
  try {
    const res = await fetch('/api/drive-extract-pdf', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        fileId: file.id,
        mimeType: file.mimeType || 'application/pdf',
      }),
    });

    const json = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      data?: ReceiptOcrData;
      error?: string;
    };

    if (!res.ok || !json.ok || !json.data) {
      return {
        ok: false,
        error: json.error || `สแกนไฟล์ PDF ไม่สำเร็จ (HTTP ${res.status})`,
        status: res.status,
      };
    }

    return { ok: true, data: json.data };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์สแกน PDF ได้',
    };
  }
}

export function normalizeThaiCompanyText(raw?: string): string {
  return (raw || '')
    .toLowerCase()
    .replace(/บริษัท|ห้างหุ้นส่วนจำกัด|หจก\.?|บจก\.?|จำกัด|\(มหาชน\)|co\.,?\s*ltd\.?|ltd\.?|inc\.?|สาขา\s*\d+|สำนักงานใหญ่/gi, '')
    .replace(/[\s.\-_(),/]+/g, '')
    .trim();
}

export function normalizeDigits(raw?: string): string {
  return (raw || '').replace(/\D/g, '');
}

function dayDiffAbs(isoA?: string, isoB?: string): number | null {
  if (!isoA || !isoB) return null;
  const a = new Date(isoA.slice(0, 10));
  const b = new Date(isoB.slice(0, 10));
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return null;
  return Math.round(Math.abs(a.getTime() - b.getTime()) / (1000 * 60 * 60 * 24));
}

export interface TaxInvoiceMatchCandidate {
  expense: Expense;
  score: number; // 0-100
  reasons: string[];
  diffs: string[];
}

export interface TaxInvoiceReconciliationResult {
  status: DriveTaxInvoiceMatchStatus;
  bestExpense?: Expense;
  confidence: number;
  candidates: TaxInvoiceMatchCandidate[];
  diffSummary: string;
  buyerCheckOk: boolean;
  buyerCheckNote: string;
}

/**
 * Matches extracted PDF tax-invoice fields against the official Firestore `expenses` ledger.
 */
export function matchTaxInvoiceToExpenses(
  extracted: {
    vendorName?: string;
    vendorTaxId?: string;
    buyerName?: string;
    buyerTaxId?: string;
    receiptDate?: string;
    totalAmount?: number;
    subtotal?: number;
    vatAmount?: number;
    isFullTaxInvoice?: boolean;
  },
  driveFileId: string,
  expenses: Expense[],
  companyTaxId?: string
): TaxInvoiceReconciliationResult {
  const cleanCompanyTaxId = normalizeDigits(companyTaxId || '0105562067888');
  const cleanBuyerTaxId = normalizeDigits(extracted.buyerTaxId);
  const cleanBuyerName = (extracted.buyerName || '').trim();
  const buyerMentionsJaikla = /ใจกล้า|jaikla/i.test(cleanBuyerName);

  let buyerCheckOk = false;
  let buyerCheckNote = '';
  if (cleanBuyerTaxId && cleanCompanyTaxId && cleanBuyerTaxId === cleanCompanyTaxId) {
    buyerCheckOk = true;
    buyerCheckNote = `เลขผู้เสียภาษีผู้ซื้อตรงบริษัท (${cleanCompanyTaxId})`;
  } else if (cleanBuyerTaxId && cleanCompanyTaxId && cleanBuyerTaxId !== cleanCompanyTaxId) {
    buyerCheckOk = false;
    buyerCheckNote = `เลขผู้เสียภาษีผู้ซื้อบน PDF (${cleanBuyerTaxId}) ไม่ตรงกับบริษัท (${cleanCompanyTaxId})`;
  } else if (buyerMentionsJaikla) {
    buyerCheckOk = true;
    buyerCheckNote = 'ระบุชื่อผู้ซื้อเป็นบริษัท ใจกล้า ดิจิตอล จำกัด (ไม่พบเลข Tax ID ผู้ซื้อ)';
  } else {
    buyerCheckOk = false;
    buyerCheckNote = 'ไม่พบชื่อ/เลขผู้เสียภาษีผู้ซื้อบนเอกสาร โปรดตรวจสอบก่อนเคลม ภ.พ.30';
  }

  // 1. Already linked via scanFileUrl containing this Drive file ID
  const alreadyLinked = expenses.find(
    (e) =>
      (e.scanFileUrl || '').includes(driveFileId) ||
      (e.receiptUrl || '').includes(driveFileId)
  );

  const pdfTotal = Math.max(0, Number(extracted.totalAmount) || 0);
  const pdfVendorTax = normalizeDigits(extracted.vendorTaxId);
  const pdfVendorNorm = normalizeThaiCompanyText(extracted.vendorName);
  const pdfDate = (extracted.receiptDate || '').slice(0, 10);

  const scored: TaxInvoiceMatchCandidate[] = [];

  for (const exp of expenses) {
    const vb = resolveExpenseVatBreakdown(exp);
    const expGross = vb.grossTotal > 0 ? vb.grossTotal : Math.max(0, Number(exp.netPaid) || 0);
    const expVendorNorm = normalizeThaiCompanyText(exp.supplierName);
    const expVendorTax = normalizeDigits(exp.supplierTaxId);
    const expDate = (exp.paymentDate || '').slice(0, 10);

    let score = 0;
    const reasons: string[] = [];
    const diffs: string[] = [];

    if (alreadyLinked && alreadyLinked.id === exp.id) {
      score += 100;
      reasons.push('เชื่อมโยงไฟล์ PDF นี้อยู่แล้ว');
    }

    // Amount check (up to 45 pts)
    if (pdfTotal > 0 && expGross > 0) {
      const diff = Math.abs(pdfTotal - expGross);
      if (diff <= 0.05) {
        score += 45;
        reasons.push(`ยอดเงินตรงกัน (฿${pdfTotal.toFixed(2)})`);
      } else if (diff <= 1.0) {
        score += 36;
        reasons.push('ยอดเงินใกล้เคียง (ต่าง ≤ ฿1.00)');
        diffs.push(`ยอดเงิน: PDF ฿${pdfTotal.toFixed(2)} ≠ บัญชี ฿${expGross.toFixed(2)}`);
      } else if (diff <= 5.0) {
        score += 18;
        diffs.push(`ยอดเงินต่างกัน: PDF ฿${pdfTotal.toFixed(2)} ≠ บัญชี ฿${expGross.toFixed(2)}`);
      }
    }

    // Date check (up to 25 pts)
    const days = dayDiffAbs(pdfDate, expDate);
    if (days !== null) {
      if (days === 0) {
        score += 25;
        reasons.push(`วันที่ตรงกัน (${pdfDate})`);
      } else if (days <= 3) {
        score += 16;
        reasons.push(`วันที่ห่าง ${days} วัน`);
        diffs.push(`วันที่: PDF ${pdfDate} ≠ บัญชี ${expDate}`);
      } else if (days <= 7) {
        score += 8;
        diffs.push(`วันที่ต่างกัน ${days} วัน (PDF ${pdfDate} ≠ บัญชี ${expDate})`);
      }
    }

    // Vendor Tax ID (up to 20 pts)
    if (pdfVendorTax && expVendorTax) {
      if (pdfVendorTax === expVendorTax) {
        score += 20;
        reasons.push('เลขผู้เสียภาษีร้านค้าตรงกัน');
      } else {
        diffs.push(`เลขผู้เสียภาษีร้านค้า: PDF ${pdfVendorTax} ≠ บัญชี ${expVendorTax}`);
      }
    } else if (pdfVendorTax && !expVendorTax) {
      diffs.push(`ฝั่งบัญชียังไม่มีเลขผู้เสียภาษีร้านค้า (PDF มี ${pdfVendorTax})`);
    }

    // Vendor name fuzzy match (up to 20 pts)
    if (pdfVendorNorm && expVendorNorm) {
      if (
        pdfVendorNorm === expVendorNorm ||
        pdfVendorNorm.includes(expVendorNorm) ||
        expVendorNorm.includes(pdfVendorNorm)
      ) {
        score += 20;
        reasons.push('ชื่อร้านค้าตรงกัน');
      } else {
        // Check token overlap (>= 3 chars)
        const overlap =
          pdfVendorNorm.length >= 4 &&
          expVendorNorm.length >= 4 &&
          (pdfVendorNorm.slice(0, 4) === expVendorNorm.slice(0, 4));
        if (overlap) {
          score += 10;
          reasons.push('ชื่อร้านค้าคล้ายกัน');
        }
      }
    }

    if (score >= 30 || (alreadyLinked && alreadyLinked.id === exp.id)) {
      scored.push({
        expense: exp,
        score: Math.min(100, score),
        reasons,
        diffs,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  const topCandidates = scored.slice(0, 5);
  const best = topCandidates[0];

  if (alreadyLinked) {
    const linkedCand = topCandidates.find((c) => c.expense.id === alreadyLinked.id);
    const diffs = linkedCand?.diffs || [];
    return {
      status: 'linked',
      bestExpense: alreadyLinked,
      confidence: 100,
      candidates: topCandidates,
      diffSummary: diffs.join(' · '),
      buyerCheckOk,
      buyerCheckNote,
    };
  }

  if (!best || best.score < 35) {
    return {
      status: 'unmatched',
      confidence: best?.score || 0,
      candidates: topCandidates,
      diffSummary: buyerCheckOk ? '' : buyerCheckNote,
      buyerCheckOk,
      buyerCheckNote,
    };
  }

  const hasAmountOrTaxDiff = best.diffs.some(
    (d) => d.includes('ยอดเงินต่างกัน') || d.includes('เลขผู้เสียภาษีร้านค้า: PDF')
  );
  let status: DriveTaxInvoiceMatchStatus;
  if (hasAmountOrTaxDiff) {
    status = 'mismatch_warning';
  } else if (best.score >= 70 && !best.diffs.some((d) => d.startsWith('ยอดเงิน'))) {
    status = 'exact_match';
  } else {
    status = 'partial_match';
  }

  return {
    status,
    bestExpense: best.expense,
    confidence: best.score,
    candidates: topCandidates,
    diffSummary: best.diffs.join(' · '),
    buyerCheckOk,
    buyerCheckNote,
  };
}

/**
 * Builds a Firestore-rules-compliant payload for `/drive_tax_invoices/{fileId}`.
 */
export function buildDriveTaxInvoicePayload(params: {
  file: DriveFileItem;
  folderId: string;
  extracted?: ReceiptOcrData;
  match?: TaxInvoiceReconciliationResult;
  errorMessage?: string;
  createdBy: string;
  teamUids: string[];
}): Omit<DriveTaxInvoiceRecord, 'id' | 'createdAt' | 'updatedAt'> {
  const { file, folderId, extracted, match, errorMessage, createdBy, teamUids } = params;
  const baseStatus: DriveTaxInvoiceMatchStatus = errorMessage
    ? 'scan_error'
    : match?.status || 'unmatched';

  return {
    folderId: clampString(folderId, 128),
    fileName: clampString(file.name, 250) || 'tax-invoice.pdf',
    mimeType: clampString(file.mimeType || 'application/pdf', 100),
    sizeBytes: Math.max(0, Number(file.size) || 0),
    webViewLink: clampString(file.webViewLink, 2000),
    md5Checksum: clampString(file.md5Checksum || '', 128),
    modifiedTime: clampString(file.modifiedTime || '', 60),
    isFullTaxInvoice: Boolean(extracted?.isFullTaxInvoice),
    taxInvoiceNo: clampString(extracted?.taxInvoiceNo || '', 100),
    vendorName: clampString(extracted?.vendorName || '', FIELD_LIMITS.companyName),
    vendorTaxId: clampString(extracted?.vendorTaxId || '', FIELD_LIMITS.taxId),
    vendorEntityType: extracted?.vendorEntityType || 'unknown',
    vendorAddress: clampString(extracted?.vendorAddress || '', FIELD_LIMITS.address),
    buyerName: clampString(extracted?.buyerName || '', FIELD_LIMITS.companyName),
    buyerTaxId: clampString(extracted?.buyerTaxId || '', FIELD_LIMITS.taxId),
    buyerCheckOk: Boolean(match?.buyerCheckOk),
    receiptDate: clampString(extracted?.receiptDate || '', 30),
    description: clampString(extracted?.description || '', FIELD_LIMITS.description),
    subtotal: Math.max(0, Number(extracted?.subtotal) || 0),
    vatRate: Math.min(30, Math.max(0, Number(extracted?.vatRate) || 0)),
    vatAmount: Math.max(0, Number(extracted?.vatAmount) || 0),
    whtRate: Math.min(30, Math.max(0, Number(extracted?.whtRate) || 0)),
    totalAmount: Math.max(0, Number(extracted?.totalAmount) || 0),
    matchStatus: baseStatus,
    matchedExpenseId: clampString(match?.bestExpense?.id || '', 128),
    matchConfidence: Math.min(100, Math.max(0, Math.round(match?.confidence || 0))),
    diffSummary: clampString(errorMessage || match?.diffSummary || '', 800),
    readabilityNote: clampString(extracted?.readabilityNote || '', 500),
    ...(extracted?.extractMode === 'text' || extracted?.extractMode === 'vision'
      ? { extractMode: extracted.extractMode }
      : {}),
    ...(extracted?.extractedModel
      ? { extractedModel: clampString(extracted.extractedModel, 80) }
      : {}),
    createdBy: clampString(createdBy, 128),
    teamUids,
  };
}

export function normalizeTaxInvoiceNo(raw?: string): string {
  return (raw || '')
    .toUpperCase()
    .replace(/[\s.\-_/#]+/g, '')
    .trim();
}

export interface DuplicateTaxInvoiceInfo {
  normalizedNo: string;
  rawNo: string;
  otherFiles: Array<{ fileId: string; fileName: string }>;
  matchingExpenses: Array<{ expenseId: string; supplierName: string; paymentDate: string }>;
}

/**
 * Detects duplicate tax invoice numbers across scanned Drive PDFs and existing expense descriptions.
 */
export function findDuplicateTaxInvoiceMap(
  records: DriveTaxInvoiceRecord[],
  expenses: Expense[]
): Map<string, DuplicateTaxInvoiceInfo> {
  const byNormNo = new Map<string, DriveTaxInvoiceRecord[]>();

  for (const r of records) {
    if (r.matchStatus === 'scan_error') continue;
    const norm = normalizeTaxInvoiceNo(r.taxInvoiceNo);
    if (norm.length < 4) continue;
    const bucket = byNormNo.get(norm) || [];
    bucket.push(r);
    byNormNo.set(norm, bucket);
  }

  const normalizedExpenseDescs = expenses.map((e) => ({
    expense: e,
    normText: normalizeTaxInvoiceNo(`${e.description || ''} ${e.emergencyVoucherNo || ''}`),
  }));

  const dupMap = new Map<string, DuplicateTaxInvoiceInfo>();

  for (const [norm, recs] of byNormNo.entries()) {
    for (const current of recs) {
      const otherFiles = recs
        .filter((x) => x.id !== current.id)
        .map((x) => ({ fileId: x.id, fileName: x.fileName }));

      // Check if this invoice number appears in an expense description OTHER than the expense already linked to this PDF
      const matchingExpenses = normalizedExpenseDescs
        .filter((item) => {
          const isLinkedToCurrent =
            (current.matchedExpenseId && item.expense.id === current.matchedExpenseId) ||
            (item.expense.scanFileUrl || '').includes(current.id) ||
            (item.expense.receiptUrl || '').includes(current.id);
          if (isLinkedToCurrent) return false;
          return norm.length >= 6 && item.normText.includes(norm);
        })
        .map((item) => ({
          expenseId: item.expense.id,
          supplierName: item.expense.supplierName,
          paymentDate: item.expense.paymentDate,
        }));

      if (otherFiles.length > 0 || matchingExpenses.length > 0) {
        dupMap.set(current.id, {
          normalizedNo: norm,
          rawNo: current.taxInvoiceNo || norm,
          otherFiles,
          matchingExpenses,
        });
      }
    }
  }

  return dupMap;
}

/**
 * Returns true when a scanned PDF row is safe for 1-click batch auto-linking.
 */
export function isAutoLinkEligible(params: {
  fileId: string;
  isNewOrModified: boolean;
  record?: DriveTaxInvoiceRecord;
  liveMatch?: TaxInvoiceReconciliationResult;
  hasDuplicate: boolean;
}): boolean {
  const { fileId, isNewOrModified, record, liveMatch, hasDuplicate } = params;
  if (isNewOrModified || !record || !liveMatch?.bestExpense) return false;
  if (record.matchStatus === 'linked' || record.matchStatus === 'scan_error') return false;
  if (liveMatch.status !== 'exact_match') return false;
  if (liveMatch.confidence < 85) return false;
  if (!liveMatch.buyerCheckOk) return false;
  if (record.isFullTaxInvoice === false) return false;
  if (hasDuplicate) return false;

  const targetScanUrl = liveMatch.bestExpense.scanFileUrl || '';
  if (targetScanUrl.includes('drive.google.com') && !targetScanUrl.includes(fileId)) {
    return false;
  }
  return true;
}

const THAI_MONTH_NAMES = [
  'มกราคม',
  'กุมภาพันธ์',
  'มีนาคม',
  'เมษายน',
  'พฤษภาคม',
  'มิถุนายน',
  'กรกฎาคม',
  'สิงหาคม',
  'กันยายน',
  'ตุลาคม',
  'พฤศจิกายน',
  'ธันวาคม',
];

export function getDriveInvoiceMonthKey(
  record?: DriveTaxInvoiceRecord,
  modifiedTime?: string
): string {
  const dateStr = (record?.receiptDate || modifiedTime || '').slice(0, 7);
  if (/^\d{4}-\d{2}$/.test(dateStr)) return dateStr;
  return 'unknown';
}

export function formatThaiMonthYear(monthKey: string): string {
  if (!/^\d{4}-\d{2}$/.test(monthKey)) return 'ไม่ระบุเดือน';
  const [yStr, mStr] = monthKey.split('-');
  const yearCe = Number(yStr);
  const monthIdx = Number(mStr) - 1;
  if (!Number.isFinite(yearCe) || monthIdx < 0 || monthIdx > 11) return monthKey;
  return `${THAI_MONTH_NAMES[monthIdx]} ${yearCe + 543}`;
}

