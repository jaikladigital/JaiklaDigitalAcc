import * as XLSX from 'xlsx';
import { CompanyProfile, Expense } from '../types/accounting';
import { formatTHB } from './formatters';
import { resolveExpenseVatBreakdown } from './vatCompliance';

export type LedgerSortOption =
  | 'date_desc'
  | 'date_asc'
  | 'amount_desc'
  | 'amount_asc'
  | 'requester_asc'
  | 'vendor_asc';

export type LedgerGroupByOption =
  | 'none'
  | 'year'
  | 'month'
  | 'day'
  | 'category'
  | 'requester'
  | 'vendor'
  | 'project';

export interface LedgerDateFilter {
  year: string; // 'all' | 'YYYY'
  month: string; // 'all' | 'YYYY-MM'
  exactDate: string; // '' | 'YYYY-MM-DD'
}

export interface LedgerGroup<T> {
  key: string;
  title: string;
  subtitle?: string;
  items: T[];
  totalNet: number;
  totalBase: number;
  totalClaimableVat: number;
  totalWht: number;
  pendingCount: number;
  pendingAmount: number;
}

export interface DateChoice {
  value: string;
  label: string;
  count: number;
  year?: string;
}

const THAI_MONTHS_FULL = [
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

const THAI_MONTHS_SHORT = [
  'ม.ค.',
  'ก.พ.',
  'มี.ค.',
  'เม.ย.',
  'พ.ค.',
  'มิ.ย.',
  'ก.ค.',
  'ส.ค.',
  'ก.ย.',
  'ต.ค.',
  'พ.ย.',
  'ธ.ค.',
];

const THAI_WEEKDAYS = ['อาทิตย์', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์'];

export function extractIsoDatePart(dateStr?: string): string {
  const raw = (dateStr || '').trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  if (/^\d{4}-\d{2}$/.test(raw)) return `${raw}-01`;
  return '';
}

export function extractDateMetadata(dateStr?: string): {
  dayIso: string;
  monthKey: string;
  yearCe: string;
  yearBe: string;
  yearLabel: string;
  monthLabel: string;
  monthShortLabel: string;
  dayLabel: string;
} {
  const dayIso = extractIsoDatePart(dateStr);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayIso);
  if (!m) {
    return {
      dayIso: 'unknown',
      monthKey: 'unknown',
      yearCe: 'unknown',
      yearBe: '-',
      yearLabel: 'ไม่ระบุวันที่',
      monthLabel: 'ไม่ระบุเดือน',
      monthShortLabel: 'ไม่ระบุเดือน',
      dayLabel: dateStr?.trim() || 'ไม่ระบุวันที่',
    };
  }

  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const be = y + 543;
  const monthIdx = Math.max(0, Math.min(11, mo - 1));
  const localDate = new Date(y, monthIdx, d);
  const weekday = Number.isNaN(localDate.getTime())
    ? ''
    : THAI_WEEKDAYS[localDate.getDay()] || '';

  return {
    dayIso,
    monthKey: `${m[1]}-${m[2]}`,
    yearCe: m[1],
    yearBe: String(be),
    yearLabel: `ปี พ.ศ. ${be} (${m[1]})`,
    monthLabel: `${THAI_MONTHS_FULL[monthIdx]} ${be}`,
    monthShortLabel: `${THAI_MONTHS_SHORT[monthIdx]} ${be}`,
    dayLabel: `${weekday ? `วัน${weekday}ที่ ` : ''}${d} ${THAI_MONTHS_FULL[monthIdx]} ${be}`,
  };
}

export function extractAvailableDateChoices(dateStrings: Array<string | undefined>): {
  years: DateChoice[];
  months: DateChoice[];
} {
  const yearCounts = new Map<string, number>();
  const monthCounts = new Map<string, number>();

  for (const ds of dateStrings) {
    const meta = extractDateMetadata(ds);
    if (meta.yearCe === 'unknown') continue;
    yearCounts.set(meta.yearCe, (yearCounts.get(meta.yearCe) || 0) + 1);
    monthCounts.set(meta.monthKey, (monthCounts.get(meta.monthKey) || 0) + 1);
  }

  const years: DateChoice[] = Array.from(yearCounts.entries())
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([yearCe, count]) => ({
      value: yearCe,
      label: `ปี ${Number(yearCe) + 543} (${yearCe}) · ${count} รายการ`,
      count,
    }));

  const months: DateChoice[] = Array.from(monthCounts.entries())
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([monthKey, count]) => {
      const meta = extractDateMetadata(`${monthKey}-01`);
      return {
        value: monthKey,
        year: meta.yearCe,
        label: `${meta.monthShortLabel} · ${count} รายการ`,
        count,
      };
    });

  return { years, months };
}

export function matchesDateFilter(
  dateStr: string | undefined,
  filter: LedgerDateFilter
): boolean {
  const meta = extractDateMetadata(dateStr);
  if (filter.exactDate && meta.dayIso !== filter.exactDate) return false;
  if (filter.month !== 'all' && meta.monthKey !== filter.month) return false;
  if (filter.year !== 'all' && meta.yearCe !== filter.year) return false;
  return true;
}

export function inferExpenseCategoryLabel(input: {
  categoryName?: string;
  description?: string;
  vendorName?: string;
  projectName?: string;
}): string {
  const explicit = (input.categoryName || '').trim();
  if (explicit) return explicit;

  const combined = `${input.description || ''} ${input.vendorName || ''} ${input.projectName || ''}`.toLowerCase();

  if (
    /ชาร์จ|ev|elexa|ptt ev|shellrecharge|shell recharge|igreen|pea volta|น้ำมัน|เชื้อเพลิง|ทางด่วน|ค่าจอด|เดินทาง|พาหนะ|แท็กซี่|วิน|grab|bolt|bts|mrt/.test(
      combined
    )
  ) {
    return 'ค่าเดินทาง / พาหนะ / ชาร์จไฟ EV';
  }
  if (/รับรอง|อาหาร|กาแฟ|เครื่องดื่ม|เลี้ยง|ของขวัญ|เบเกอรี่|ข้าว/.test(combined)) {
    return 'ค่ารับรอง / อาหารและเครื่องดื่ม';
  }
  if (/ขนส่ง|ส่งของ|ไปรษณีย์|kerry|flash|j&t|lalamove|แมสเซนเจอร์|ค่าส่ง/.test(combined)) {
    return 'ค่าขนส่ง / ส่งเอกสาร / แมสเซนเจอร์';
  }
  if (/อุปกรณ์|วัสดุ|อะไหล่|ซ่อม|เครื่องมือ|คอมพิวเตอร์|ไอที|สาย|ปลั๊ก|ฮาร์ดแวร์/.test(combined)) {
    return 'ค่าวัสดุอุปกรณ์ / ซ่อมบำรุง / ไอที';
  }
  if (/โรงแรม|ที่พัก|ตั๋วเครื่องบิน|เวที|เครื่องเสียง|เช่า|บูธ|ไฟ|ฉาก/.test(combined)) {
    return 'ค่าที่พัก / ค่าเช่า / จัดงานอีเวนต์';
  }
  if (/สำนักงาน|เอกสาร|กระดาษ|หมึก|อินเทอร์เน็ต|ค่าไฟ|ค่าน้ำ|โทรศัพท์|ธนาคาร|ค่าธรรมเนียม|บัญชี/.test(combined)) {
    return 'ค่าใช้จ่ายสำนักงาน / สาธารณูปโภค';
  }

  return (input.projectName || '').trim() || 'ค่าใช้จ่ายทั่วไปอื่นๆ';
}

export interface LedgerItemAccessors<T> {
  getDate: (item: T) => string;
  getTimestampMs?: (item: T) => number;
  getNetAmount: (item: T) => number;
  getBaseAmount?: (item: T) => number;
  getClaimableVat?: (item: T) => number;
  getWhtAmount?: (item: T) => number;
  getCategory: (item: T) => string;
  getRequesterKey: (item: T) => string;
  getRequesterLabel: (item: T) => string;
  getVendor: (item: T) => string;
  getProject?: (item: T) => string;
  isPending?: (item: T) => boolean;
}

export function sortLedgerItems<T>(
  items: T[],
  sortBy: LedgerSortOption,
  accessors: LedgerItemAccessors<T>
): T[] {
  const copy = [...items];
  copy.sort((a, b) => {
    const dayA = extractIsoDatePart(accessors.getDate(a)) || '0000-00-00';
    const dayB = extractIsoDatePart(accessors.getDate(b)) || '0000-00-00';

    if (sortBy === 'date_desc') {
      const cmp = dayB.localeCompare(dayA);
      if (cmp !== 0) return cmp;
      return (accessors.getTimestampMs?.(b) || 0) - (accessors.getTimestampMs?.(a) || 0);
    }
    if (sortBy === 'date_asc') {
      const cmp = dayA.localeCompare(dayB);
      if (cmp !== 0) return cmp;
      return (accessors.getTimestampMs?.(a) || 0) - (accessors.getTimestampMs?.(b) || 0);
    }
    if (sortBy === 'amount_desc') {
      const diff = accessors.getNetAmount(b) - accessors.getNetAmount(a);
      return diff !== 0 ? diff : dayB.localeCompare(dayA);
    }
    if (sortBy === 'amount_asc') {
      const diff = accessors.getNetAmount(a) - accessors.getNetAmount(b);
      return diff !== 0 ? diff : dayB.localeCompare(dayA);
    }
    if (sortBy === 'requester_asc') {
      const cmp = accessors
        .getRequesterLabel(a)
        .localeCompare(accessors.getRequesterLabel(b), 'th');
      return cmp !== 0 ? cmp : dayB.localeCompare(dayA);
    }
    if (sortBy === 'vendor_asc') {
      const cmp = accessors.getVendor(a).localeCompare(accessors.getVendor(b), 'th');
      return cmp !== 0 ? cmp : dayB.localeCompare(dayA);
    }
    return 0;
  });
  return copy;
}

export function groupLedgerItems<T>(
  items: T[],
  groupBy: LedgerGroupByOption,
  sortBy: LedgerSortOption,
  accessors: LedgerItemAccessors<T>
): LedgerGroup<T>[] {
  const sorted = sortLedgerItems(items, sortBy, accessors);

  if (groupBy === 'none') {
    return [
      {
        key: '__all__',
        title: 'ทั้งหมด',
        items: sorted,
        totalNet: sorted.reduce((s, x) => s + accessors.getNetAmount(x), 0),
        totalBase: sorted.reduce(
          (s, x) => s + (accessors.getBaseAmount ? accessors.getBaseAmount(x) : accessors.getNetAmount(x)),
          0
        ),
        totalClaimableVat: sorted.reduce((s, x) => s + (accessors.getClaimableVat?.(x) || 0), 0),
        totalWht: sorted.reduce((s, x) => s + (accessors.getWhtAmount?.(x) || 0), 0),
        pendingCount: sorted.reduce((s, x) => s + (accessors.isPending?.(x) ? 1 : 0), 0),
        pendingAmount: sorted.reduce(
          (s, x) => s + (accessors.isPending?.(x) ? accessors.getNetAmount(x) : 0),
          0
        ),
      },
    ];
  }

  const groupMap = new Map<string, LedgerGroup<T>>();

  for (const item of sorted) {
    const meta = extractDateMetadata(accessors.getDate(item));
    let key = 'other';
    let title = 'อื่นๆ';
    let subtitle: string | undefined;

    if (groupBy === 'year') {
      key = meta.yearCe;
      title = meta.yearLabel;
    } else if (groupBy === 'month') {
      key = meta.monthKey;
      title = meta.monthLabel;
    } else if (groupBy === 'day') {
      key = meta.dayIso;
      title = meta.dayLabel;
    } else if (groupBy === 'category') {
      const cat = (accessors.getCategory(item) || '').trim() || 'ไม่ระบุประเภทค่าใช้จ่าย';
      key = `cat:${cat.toLowerCase()}`;
      title = cat;
      subtitle = 'จัดกลุ่มตามประเภทค่าใช้จ่าย';
    } else if (groupBy === 'requester') {
      const reqKey = (accessors.getRequesterKey(item) || '').trim().toLowerCase() || 'unknown';
      const reqLabel = (accessors.getRequesterLabel(item) || '').trim() || 'ไม่ระบุผู้ทำรายการ';
      key = `req:${reqKey}`;
      title = reqLabel;
      subtitle = 'รวมยอดตามผู้ทำเรื่องเบิก / ผู้สำรองจ่าย';
    } else if (groupBy === 'vendor') {
      const vend = (accessors.getVendor(item) || '').trim() || 'ไม่ระบุร้านค้า';
      key = `vendor:${vend.toLowerCase()}`;
      title = vend;
      subtitle = 'รวมยอดตามร้านค้า / ผู้รับเงิน';
    } else if (groupBy === 'project') {
      const proj = (accessors.getProject?.(item) || '').trim() || 'ค่าใช้จ่ายทั่วไป';
      key = `proj:${proj.toLowerCase()}`;
      title = proj;
      subtitle = 'รวมยอดตามโปรเจกต์ / ศูนย์ต้นทุน';
    }

    const existing = groupMap.get(key);
    const net = accessors.getNetAmount(item);
    const base = accessors.getBaseAmount ? accessors.getBaseAmount(item) : net;
    const vat = accessors.getClaimableVat?.(item) || 0;
    const wht = accessors.getWhtAmount?.(item) || 0;
    const isPend = Boolean(accessors.isPending?.(item));

    if (existing) {
      existing.items.push(item);
      existing.totalNet += net;
      existing.totalBase += base;
      existing.totalClaimableVat += vat;
      existing.totalWht += wht;
      if (isPend) {
        existing.pendingCount += 1;
        existing.pendingAmount += net;
      }
    } else {
      groupMap.set(key, {
        key,
        title,
        subtitle,
        items: [item],
        totalNet: net,
        totalBase: base,
        totalClaimableVat: vat,
        totalWht: wht,
        pendingCount: isPend ? 1 : 0,
        pendingAmount: isPend ? net : 0,
      });
    }
  }

  const groups = Array.from(groupMap.values());

  // Order groups meaningfully
  if (groupBy === 'year' || groupBy === 'month' || groupBy === 'day') {
    groups.sort((a, b) =>
      sortBy === 'date_asc' ? a.key.localeCompare(b.key) : b.key.localeCompare(a.key)
    );
  } else if (sortBy === 'amount_desc') {
    groups.sort((a, b) => b.totalNet - a.totalNet);
  } else if (sortBy === 'amount_asc') {
    groups.sort((a, b) => a.totalNet - b.totalNet);
  } else if (sortBy === 'requester_asc' || sortBy === 'vendor_asc') {
    groups.sort((a, b) => a.title.localeCompare(b.title, 'th'));
  } else {
    // Default for non-date groups when sorted by date: show group with most recent activity or highest net first
    groups.sort((a, b) => {
      const aTop = extractIsoDatePart(accessors.getDate(a.items[0])) || '';
      const bTop = extractIsoDatePart(accessors.getDate(b.items[0])) || '';
      const dateCmp = sortBy === 'date_asc' ? aTop.localeCompare(bTop) : bTop.localeCompare(aTop);
      return dateCmp !== 0 ? dateCmp : b.totalNet - a.totalNet;
    });
  }

  return groups;
}

export function exportFilteredExpensesExcel(
  items: Expense[],
  company: CompanyProfile,
  options: { filePrefix: string; sheetName: string; periodNote?: string }
) {
  const wb = XLSX.utils.book_new();
  const rows = items.map((e, idx) => {
    const vb = resolveExpenseVatBreakdown(e);
    return {
      'ลำดับ': idx + 1,
      'วันที่จ่าย': e.paymentDate,
      'เดือนบัญชี': e.monthYear,
      'เลขที่อ้างอิง/ECV': e.emergencyVoucherNo || '-',
      'ผู้ทำเรื่อง/ผู้สำรองจ่าย': e.payerName || e.supplierName || '-',
      'ประเภทผู้สำรองจ่าย': e.isEmergencyCash
        ? e.payerType === 'supplier'
          ? 'ซัพพลายเยอร์'
          : 'พนักงาน'
        : '-',
      'สถานะเบิกคืน': e.isEmergencyCash
        ? e.emergencyStatus === 'reimbursed'
          ? 'คืนเงินสดแล้ว'
          : e.emergencyStatus === 'approved'
            ? 'อนุมัติจ่ายคืนแล้ว'
            : 'รอตรวจสอบ/เบิกคืน'
        : 'รายจ่ายทั่วไป',
      'ประเภทค่าใช้จ่าย': inferExpenseCategoryLabel({
        categoryName: e.categoryName,
        description: e.description,
        vendorName: e.supplierName,
        projectName: e.eventName,
      }),
      'โปรเจกต์ / กิจกรรม': e.eventName,
      'ร้านค้า / ผู้รับเงิน': e.supplierName,
      'เลขผู้เสียภาษีร้านค้า': e.supplierTaxId || '-',
      'รายละเอียด': e.description,
      'ฐานก่อน VAT': Number(vb.baseBeforeVat.toFixed(2)),
      'VAT เคลมได้ (ภ.พ.30)': Number(vb.claimableVat.toFixed(2)),
      'VAT ต้องห้าม (รวมรายจ่าย)': Number(vb.nonDeductibleVat.toFixed(2)),
      'ยอดลงบัญชี': Number(e.amount.toFixed(2)),
      'WHT หักไว้': Number(e.whtAmount.toFixed(2)),
      'จ่ายสุทธิ': Number(e.netPaid.toFixed(2)),
      'เลขที่ 50 ทวิ': e.wht50TawiNo || '-',
    };
  });

  const ws = XLSX.utils.json_to_sheet(rows);
  XLSX.utils.book_append_sheet(wb, ws, options.sheetName.slice(0, 31));

  // Summary sheet by requester & category
  const byCategory = new Map<string, { count: number; net: number }>();
  for (const e of items) {
    const cat = inferExpenseCategoryLabel({
      categoryName: e.categoryName,
      description: e.description,
      vendorName: e.supplierName,
      projectName: e.eventName,
    });
    const prev = byCategory.get(cat) || { count: 0, net: 0 };
    byCategory.set(cat, { count: prev.count + 1, net: prev.net + e.netPaid });
  }
  const summaryRows = Array.from(byCategory.entries())
    .sort((a, b) => b[1].net - a[1].net)
    .map(([category, info]) => ({
      'บริษัท': company.companyNameTh,
      'ตัวกรอง': options.periodNote || 'ตามรายการที่แสดง',
      'ประเภทค่าใช้จ่าย': category,
      'จำนวนรายการ': info.count,
      'ยอดจ่ายสุทธิรวม': Number(info.net.toFixed(2)),
      'ยอดสุทธิ (แสดงผล)': `฿${formatTHB(info.net)}`,
    }));

  if (summaryRows.length > 0) {
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(summaryRows), 'สรุปตามหมวดหมู่');
  }

  const stamp = new Date().toISOString().slice(0, 10);
  XLSX.writeFile(wb, `${options.filePrefix}_${stamp}.xlsx`);
}
