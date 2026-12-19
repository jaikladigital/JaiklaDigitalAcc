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

function isDrivePermissionError(msg?: string): boolean {
  const lower = (msg || '').toLowerCase();
  return (
    lower.includes('โฟลเดอร์') ||
    lower.includes('แชร์') ||
    lower.includes('google drive') ||
    lower.includes('drive file')
  );
}

const THAI_MONTH_MAP: Record<string, string> = {
  'ม.ค.': '01', 'มกราคม': '01', 'jan': '01', 'january': '01',
  'ก.พ.': '02', 'กุมภาพันธ์': '02', 'feb': '02', 'february': '02',
  'มี.ค.': '03', 'มีนาคม': '03', 'mar': '03', 'march': '03',
  'เม.ย.': '04', 'เมษายน': '04', 'apr': '04', 'april': '04',
  'พ.ค.': '05', 'พฤษภาคม': '05', 'may': '05',
  'มิ.ย.': '06', 'มิถุนายน': '06', 'jun': '06', 'june': '06',
  'ก.ค.': '07', 'กรกฎาคม': '07', 'jul': '07', 'july': '07',
  'ส.ค.': '08', 'สิงหาคม': '08', 'aug': '08', 'august': '08',
  'ก.ย.': '09', 'กันยายน': '09', 'sep': '09', 'sept': '09', 'september': '09',
  'ต.ค.': '10', 'ตุลาคม': '10', 'oct': '10', 'october': '10',
  'พ.ย.': '11', 'พฤศจิกายน': '11', 'nov': '11', 'november': '11',
  'ธ.ค.': '12', 'ธันวาคม': '12', 'dec': '12', 'december': '12',
};

function roundMoney(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function parseMoneyNumber(raw?: string): number {
  if (!raw) return 0;
  const cleaned = raw.replace(/[,฿\s]/g, '');
  const n = Number(cleaned);
  return Number.isFinite(n) && n > 0 ? roundMoney(n) : 0;
}

function normalizeYearCe(rawYear: number): number {
  if (rawYear > 2400) return rawYear - 543;
  if (rawYear < 100) return rawYear >= 60 ? rawYear + 1957 : rawYear + 2000;
  return rawYear;
}

function toIsoDate(year: number, month: number, day: number): string {
  const y = normalizeYearCe(year);
  if (y < 2000 || y > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return '';
  return `${y}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function hasUsableBrowserPdfText(text: string): boolean {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact.length < 100) return false;
  const replacementCount = (compact.match(/\uFFFD/g) || []).length;
  const puaCount = (compact.match(/[\uE000-\uF8FF]/g) || []).length;
  if (replacementCount >= 3 || puaCount >= 4) return false;
  return /(ภาษี|vat|invoice|receipt|total|amount|tax|บาท|รวม|เลขที่|บริษัท|จำกัด|การไฟฟ้า)/i.test(
    compact
  );
}

async function loadPdfJsInBrowser() {
  const pdfjsLib = await import('pdfjs-dist');
  if (!pdfjsLib.GlobalWorkerOptions.workerSrc) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
      'pdfjs-dist/build/pdf.worker.min.mjs',
      import.meta.url
    ).toString();
  }
  return pdfjsLib;
}

async function extractPdfTextInBrowser(
  pdfBytes: ArrayBuffer
): Promise<{ text: string; pageCount: number; usable: boolean }> {
  try {
    const pdfjsLib = await loadPdfJsInBrowser();
    const loadingTask = pdfjsLib.getDocument({ data: pdfBytes.slice(0) });
    const pdfDoc = await loadingTask.promise;
    const totalPages = pdfDoc.numPages || 1;
    const maxPages = Math.min(totalPages, 8);
    const chunks: string[] = [];

    for (let pageNum = 1; pageNum <= maxPages; pageNum++) {
      const page = await pdfDoc.getPage(pageNum);
      const content = await page.getTextContent();
      const lines = new Map<number, Array<{ x: number; str: string }>>();

      for (const rawItem of content.items as Array<{
        str?: string;
        transform?: number[];
      }>) {
        if (!rawItem || typeof rawItem.str !== 'string') continue;
        const s = rawItem.str.trim();
        if (!s) continue;
        const x = Array.isArray(rawItem.transform) ? rawItem.transform[4] || 0 : 0;
        const y = Array.isArray(rawItem.transform) ? rawItem.transform[5] || 0 : 0;
        const bucketY = Math.round(y / 3) * 3;
        const bucket = lines.get(bucketY) || [];
        bucket.push({ x, str: s });
        lines.set(bucketY, bucket);
      }

      const orderedLines = Array.from(lines.entries())
        .sort((a, b) => b[0] - a[0])
        .map(([, items]) =>
          items
            .sort((a, b) => a.x - b.x)
            .map((i) => i.str)
            .join(' ')
        );
      if (orderedLines.length > 0) {
        chunks.push(`--- PAGE ${pageNum} ---\n${orderedLines.join('\n')}`);
      }
    }

    await loadingTask.destroy().catch(() => {});
    const fullText = chunks.join('\n\n').slice(0, 18000);
    return {
      text: fullText,
      pageCount: totalPages,
      usable: hasUsableBrowserPdfText(fullText),
    };
  } catch {
    return { text: '', pageCount: 1, usable: false };
  }
}

async function renderPdfPagesInBrowser(
  pdfBytes: ArrayBuffer
): Promise<Array<{ dataUrl: string; mimeType: string; pageNumber: number }>> {
  try {
    const pdfjsLib = await loadPdfJsInBrowser();
    const loadingTask = pdfjsLib.getDocument({ data: pdfBytes.slice(0) });
    const pdfDoc = await loadingTask.promise;
    const maxPages = Math.min(pdfDoc.numPages || 1, 4);
    const pages: Array<{ dataUrl: string; mimeType: string; pageNumber: number }> = [];

    for (let pageNum = 1; pageNum <= maxPages; pageNum++) {
      const page = await pdfDoc.getPage(pageNum);
      const baseViewport = page.getViewport({ scale: 1 });
      const maxDim = 1400;
      const scale = Math.min(2, maxDim / Math.max(baseViewport.width || 1, baseViewport.height || 1));
      const viewport = page.getViewport({ scale });

      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));
      const ctx = canvas.getContext('2d');
      if (!ctx) continue;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      await page.render({ canvas, canvasContext: ctx, viewport }).promise;
      pages.push({
        dataUrl: canvas.toDataURL('image/jpeg', 0.8),
        mimeType: 'image/jpeg',
        pageNumber: pageNum,
      });
    }

    await loadingTask.destroy().catch(() => {});
    return pages;
  } catch {
    return [];
  }
}

/**
 * Deterministic Tier-3 fallback parser for Thai digital e-Tax PDFs (e.g. EGAT, utilities, corporate PDFs)
 * when both server-side Drive extraction and AI OCR endpoints are temporarily unavailable.
 */
function parseThaiTaxInvoiceTextLocally(
  rawText: string,
  fileName: string,
  pageCount: number,
  companyTaxId?: string
): ReceiptOcrData | null {
  const cleanCompanyTaxId = normalizeDigits(companyTaxId || '0105562067888');
  const text = rawText.replace(/\r/g, '');
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  // 1. Collect all 13-digit Thai Tax IDs (allowing dashes/spaces)
  const taxMatches = text.match(/(?<!\d)\d[\d\s-]{11,18}\d(?!\d)/g) || [];
  const taxIds: string[] = [];
  for (const m of taxMatches) {
    const digits = m.replace(/\D/g, '');
    if (digits.length === 13 && !taxIds.includes(digits)) {
      taxIds.push(digits);
    }
  }

  let buyerTaxId = '';
  let vendorTaxId = '';
  if (taxIds.includes(cleanCompanyTaxId)) {
    buyerTaxId = cleanCompanyTaxId;
    vendorTaxId = taxIds.find((id) => id !== cleanCompanyTaxId) || '';
  } else if (taxIds.length >= 2) {
    vendorTaxId = taxIds[0];
    buyerTaxId = taxIds[1];
  } else if (taxIds.length === 1) {
    vendorTaxId = taxIds[0];
  }

  // 2. Buyer name
  const mentionsJaikla = /ใจกล้า|jaikla/i.test(text);
  const buyerName = mentionsJaikla ? 'บริษัท ใจกล้า ดิจิตอล จำกัด' : '';

  // 3. Vendor name (known issuers first, then corporate lines excluding buyer)
  let vendorName = '';
  let vendorEntityType: 'corporate' | 'individual' | 'unknown' = 'unknown';
  if (/การไฟฟ้าฝ่ายผลิตแห่งประเทศไทย|\bEGAT\b|กฟผ\./i.test(text) || /^EGAT_/i.test(fileName)) {
    vendorName = 'การไฟฟ้าฝ่ายผลิตแห่งประเทศไทย';
    vendorEntityType = 'corporate';
  } else if (/การไฟฟ้านครหลวง|\bMEA\b/i.test(text)) {
    vendorName = 'การไฟฟ้านครหลวง';
    vendorEntityType = 'corporate';
  } else if (/การไฟฟ้าส่วนภูมิภาค|\bPEA\b/i.test(text)) {
    vendorName = 'การไฟฟ้าส่วนภูมิภาค';
    vendorEntityType = 'corporate';
  } else if (/การประปานครหลวง|\bMWA\b/i.test(text)) {
    vendorName = 'การประปานครหลวง';
    vendorEntityType = 'corporate';
  } else if (/การประปาส่วนภูมิภาค|\bPWA\b/i.test(text)) {
    vendorName = 'การประปาส่วนภูมิภาค';
    vendorEntityType = 'corporate';
  } else {
    for (const line of lines.slice(0, 25)) {
      if (/ใจกล้า|jaikla/i.test(line)) continue;
      if (/(บริษัท|บมจ\.?|ห้างหุ้นส่วนจำกัด|หจก\.?|จำกัด\s*\(มหาชน\)|co\.?,?\s*ltd)/i.test(line)) {
        vendorName = line.replace(/^(ผู้ขาย|ชื่อผู้ประกอบการ|seller|vendor)\s*[:：]?\s*/i, '').slice(0, 140);
        vendorEntityType = 'corporate';
        break;
      }
    }
  }

  // 4. Tax Invoice Number
  let taxInvoiceNo = '';
  const invPatterns = [
    /(?:เลขที่ใบกำกับภาษี|เลขที่ใบกำกับ|เลขที่เอกสาร|tax\s*invoice\s*(?:no\.?|number|#)|invoice\s*(?:no\.?|number|#)|receipt\s*(?:no\.?|#))\s*[:：.]?\s*([A-Z0-9][A-Z0-9\-/]{4,35})/i,
    /(?:เลขที่|no\.)\s*[:：]?\s*([0-9]{4,}[A-Z0-9\-/]*)/i,
  ];
  for (const pat of invPatterns) {
    const m = pat.exec(text);
    if (m?.[1] && !/^(page|of|date|branch|tax|id)/i.test(m[1])) {
      taxInvoiceNo = m[1].trim();
      break;
    }
  }
  if (!taxInvoiceNo) {
    const fnMatch = /^EGAT_([A-Za-z0-9-]{6,32})\.pdf$/i.exec(fileName);
    if (fnMatch?.[1]) taxInvoiceNo = fnMatch[1];
  }

  // 5. Receipt date (prefer date near วันที่ / Date label, fallback to first valid date)
  let receiptDate = '';
  const isoMatch = /\b(20\d{2})-(\d{2})-(\d{2})\b/.exec(text);
  const extractDateFromStr = (segment: string): string => {
    const dmy = /\b(\d{1,2})\s*[/-]\s*(\d{1,2})\s*[/-]\s*(\d{2,4})\b/.exec(segment);
    if (dmy) {
      return toIsoDate(Number(dmy[3]), Number(dmy[2]), Number(dmy[1]));
    }
    const thai =
      /(\d{1,2})\s*(ม\.ค\.|มกราคม|ก\.พ\.|กุมภาพันธ์|มี\.ค\.|มีนาคม|เม\.ย\.|เมษายน|พ\.ค\.|พฤษภาคม|มิ\.ย\.|มิถุนายน|ก\.ค\.|กรกฎาคม|ส\.ค\.|สิงหาคม|ก\.ย\.|กันยายน|ต\.ค\.|ตุลาคม|พ\.ย\.|พฤศจิกายน|ธ\.ค\.|ธันวาคม|jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec|january|february|march|april|june|july|august|september|october|november|december)\.?\s*(\d{2,4})/i.exec(
        segment
      );
    if (thai) {
      const mStr = THAI_MONTH_MAP[thai[2].toLowerCase()];
      if (mStr) return toIsoDate(Number(thai[3]), Number(mStr), Number(thai[1]));
    }
    return '';
  };

  for (const line of lines) {
    if (/(วันที่|ออกให้ ณ|date)/i.test(line)) {
      const d = extractDateFromStr(line);
      if (d) {
        receiptDate = d;
        break;
      }
    }
  }
  if (!receiptDate) receiptDate = extractDateFromStr(text);
  if (!receiptDate && isoMatch) {
    receiptDate = toIsoDate(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
  }

  // 6. Currency totals (subtotal, VAT, grand total)
  const moneyToken = '([0-9]{1,3}(?:,[0-9]{3})*\\.[0-9]{2}|[0-9]+\\.[0-9]{2})';
  const findAmountByLabels = (labels: RegExp): number => {
    const candidates: number[] = [];
    for (const line of lines) {
      if (!labels.test(line)) continue;
      const re = new RegExp(moneyToken, 'g');
      const matches = line.match(re);
      if (matches && matches.length > 0) {
        const val = parseMoneyNumber(matches[matches.length - 1]);
        if (val > 0) candidates.push(val);
      }
    }
    return candidates.length > 0 ? candidates[candidates.length - 1] : 0;
  };

  let totalAmount = findAmountByLabels(
    /(รวมเงินทั้งสิ้น|จำนวนเงินรวมทั้งสิ้น|ยอดรวมสุทธิ|ยอดชำระสุทธิ|รวมสุทธิ|grand\s*total|total\s*amount|net\s*total|amount\s*due|จำนวนเงินที่ต้องชำระ)/i
  );
  let vatAmount = findAmountByLabels(
    /(ภาษีมูลค่าเพิ่ม|value\s*added\s*tax|\bvat\s*7\s*%|\bvat\s*\(7%\))/i
  );
  let subtotal = findAmountByLabels(
    /(รวมมูลค่าสินค้า|มูลค่าสินค้า\/บริการ|มูลค่าก่อนภาษี|ราคาก่อนภาษี|รวมเป็นเงิน|sub\s*total|amount\s*before\s*vat|total\s*before\s*tax)/i
  );

  // If grand total not labeled specifically, pick largest plausible money amount from bottom lines
  if (totalAmount === 0) {
    const allMoney: number[] = [];
    const re = new RegExp(moneyToken, 'g');
    for (const m of text.matchAll(re)) {
      const val = parseMoneyNumber(m[1]);
      if (val > 0 && val < 50_000_000) allMoney.push(val);
    }
    if (allMoney.length > 0) {
      totalAmount = Math.max(...allMoney);
    }
  }

  const mentionsVat7 = /(vat\s*7|7\s*%|ภาษีมูลค่าเพิ่ม\s*7)/i.test(text);
  if (totalAmount > 0 && vatAmount > 0 && subtotal === 0) {
    const diff = roundMoney(totalAmount - vatAmount);
    if (diff > 0) subtotal = diff;
  } else if (totalAmount > 0 && subtotal > 0 && vatAmount === 0 && totalAmount > subtotal) {
    vatAmount = roundMoney(totalAmount - subtotal);
  } else if (subtotal > 0 && vatAmount > 0 && totalAmount === 0) {
    totalAmount = roundMoney(subtotal + vatAmount);
  } else if (totalAmount > 0 && vatAmount === 0 && mentionsVat7) {
    vatAmount = roundMoney(totalAmount - totalAmount / 1.07);
    subtotal = roundMoney(totalAmount - vatAmount);
  }

  const vatRate =
    vatAmount > 0 && (mentionsVat7 || (subtotal > 0 && Math.abs(vatAmount / subtotal - 0.07) < 0.015))
      ? 7
      : vatAmount > 0
        ? 7
        : 0;

  if (totalAmount <= 0 && !vendorTaxId && !taxInvoiceNo) {
    return null;
  }

  const mentionsTaxInvoice = /ใบกำกับภาษี|tax\s*invoice/i.test(text);
  const isFullTaxInvoice = Boolean(
    mentionsTaxInvoice && taxInvoiceNo && (vendorTaxId || vendorName) && (buyerTaxId || buyerName)
  );

  const unreadableFields: string[] = [];
  if (!vendorName) unreadableFields.push('vendorName');
  if (!vendorTaxId) unreadableFields.push('vendorTaxId');
  if (!receiptDate) unreadableFields.push('receiptDate');
  if (totalAmount <= 0) unreadableFields.push('amount');

  const description = vendorName.includes('การไฟฟ้า')
    ? `ค่าไฟฟ้า / บริการ (${vendorName})${taxInvoiceNo ? ` เลขที่ ${taxInvoiceNo}` : ''}`
    : taxInvoiceNo
      ? `ใบกำกับภาษีเลขที่ ${taxInvoiceNo}`
      : `เอกสารภาษีจาก ${fileName}`;

  return {
    readable: totalAmount > 0 || Boolean(vendorTaxId),
    readabilityNote:
      'อ่านข้อมูลโดยตรงจากข้อความในไฟล์ PDF (โหมดสำรองอัตโนมัติ โปรดตรวจทานก่อนเชื่อมโยง)',
    vendorName,
    vendorTaxId,
    vendorEntityType,
    vendorAddress: '',
    receiptDate,
    documentCategory: vendorName.includes('การไฟฟ้า') ? 'ค่าสาธารณูปโภค' : 'ค่าใช้จ่ายทั่วไป',
    description: clampString(description, 200),
    subtotal,
    vatRate,
    vatAmount,
    whtRate: 0,
    totalAmount,
    pageCountScanned: pageCount,
    pageSummary: `สกัดข้อความในเบราว์เซอร์ ${pageCount} หน้า (โหมดสำรอง)`,
    unreadableFields,
    isFullTaxInvoice,
    taxInvoiceNo,
    buyerName,
    buyerTaxId,
    extractMode: 'text',
    extractedModel: 'local-pdf-parser',
  };
}

/**
 * 3-tier resilient PDF tax invoice extractor:
 * 1) Server proxy `POST /api/drive-extract-pdf` (Express or Vercel Serverless)
 * 2) Browser Google Drive download + `pdfjs-dist` text/canvas → `POST /api/extract-receipt`
 * 3) Zero-AI local deterministic Thai e-Tax PDF text parser fallback
 */
export async function extractDrivePdfWithAi(
  file: Pick<DriveFileItem, 'id' | 'mimeType'> & { name?: string },
  accessToken: string,
  companyTaxId?: string
): Promise<{ ok: boolean; data?: ReceiptOcrData; error?: string; status?: number }> {
  let tier1Error = '';
  let tier1Status: number | undefined;

  // --- Tier 1: Server-side Drive PDF Extraction ---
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

    if (res.ok && json.ok && json.data) {
      return { ok: true, data: json.data };
    }

    tier1Status = res.status;
    tier1Error = json.error || `สแกนไฟล์ PDF ไม่สำเร็จ (HTTP ${res.status})`;

    // Do not retry real auth/validation/size errors or explicit Drive folder permission errors
    if (res.status === 401 || res.status === 400 || res.status === 413) {
      return { ok: false, error: tier1Error, status: res.status };
    }
    if (res.status === 403 && isDrivePermissionError(tier1Error)) {
      return { ok: false, error: tier1Error, status: res.status };
    }
  } catch (err) {
    tier1Error =
      err instanceof Error ? err.message : 'ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์สแกน PDF ได้';
  }

  // --- Tier 2: Browser Direct Drive Download + pdfjs-dist → /api/extract-receipt ---
  let pdfBytes: ArrayBuffer | null = null;
  try {
    const dlUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
      file.id
    )}?alt=media&supportsAllDrives=true`;
    const dlRes = await fetch(dlUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (dlRes.status === 401) {
      return {
        ok: false,
        status: 401,
        error: 'สิทธิ์การเชื่อมต่อ Google Drive หมดอายุ กรุณากดเชื่อมต่อใหม่',
      };
    }
    if (dlRes.status === 403 || dlRes.status === 404) {
      return {
        ok: false,
        status: dlRes.status,
        error: 'ไม่สามารถดาวน์โหลดไฟล์ PDF จาก Google Drive ได้ กรุณาตรวจสอบสิทธิ์การเข้าถึงไฟล์',
      };
    }
    if (!dlRes.ok) {
      return {
        ok: false,
        status: tier1Status || dlRes.status,
        error: tier1Error || `ดาวน์โหลดไฟล์จาก Google Drive ไม่สำเร็จ (HTTP ${dlRes.status})`,
      };
    }

    const buf = await dlRes.arrayBuffer();
    if (buf.byteLength === 0) {
      return { ok: false, status: 400, error: 'ไฟล์ PDF ว่างเปล่า ไม่สามารถอ่านได้' };
    }
    if (buf.byteLength > 18 * 1024 * 1024) {
      return {
        ok: false,
        status: 413,
        error: 'ไฟล์ PDF มีขนาดใหญ่เกิน 18 MB ไม่สามารถสแกนอัตโนมัติได้',
      };
    }
    pdfBytes = buf;
  } catch {
    return {
      ok: false,
      status: tier1Status,
      error: tier1Error || 'ไม่สามารถดาวน์โหลดไฟล์ PDF เพื่อสแกนสำรองได้',
    };
  }

  const textResult = await extractPdfTextInBrowser(pdfBytes);

  // 2a. If embedded digital text is usable, send compact text payload to /api/extract-receipt
  if (textResult.usable) {
    try {
      const extRes = await fetch('/api/extract-receipt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rawText: textResult.text,
          pageCount: textResult.pageCount,
        }),
      });
      const extJson = (await extRes.json().catch(() => ({}))) as {
        ok?: boolean;
        data?: ReceiptOcrData;
        error?: string;
      };
      if (extRes.ok && extJson.ok && extJson.data) {
        return { ok: true, data: extJson.data };
      }
    } catch {
      // Fall through to Tier 3 local parser
    }

    // --- Tier 3: Zero-AI Local Deterministic Thai e-Tax PDF Parser ---
    const localParsed = parseThaiTaxInvoiceTextLocally(
      textResult.text,
      file.name || `${file.id}.pdf`,
      textResult.pageCount,
      companyTaxId
    );
    if (localParsed) {
      return { ok: true, data: localParsed };
    }
  }

  // 2b. Image-based scanned PDF fallback: render pages to JPEG and send to /api/extract-receipt
  const renderedPages = await renderPdfPagesInBrowser(pdfBytes);
  if (renderedPages.length > 0) {
    try {
      const extRes = await fetch('/api/extract-receipt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pages: renderedPages }),
      });
      const extJson = (await extRes.json().catch(() => ({}))) as {
        ok?: boolean;
        data?: ReceiptOcrData;
        error?: string;
      };
      if (extRes.ok && extJson.ok && extJson.data) {
        return { ok: true, data: extJson.data };
      }
      return {
        ok: false,
        status: extRes.status,
        error: extJson.error || tier1Error || `สแกนไฟล์ PDF ไม่สำเร็จ (HTTP ${extRes.status})`,
      };
    } catch (err) {
      return {
        ok: false,
        status: tier1Status,
        error:
          tier1Error ||
          (err instanceof Error ? err.message : 'ไม่สามารถเชื่อมต่อบริการสแกน OCR สำรองได้'),
      };
    }
  }

  return {
    ok: false,
    status: tier1Status,
    error: tier1Error || 'ไม่สามารถอ่านข้อมูลจากไฟล์ PDF นี้ได้ กรุณาลองใหม่อีกครั้ง',
  };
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

