import * as XLSX from 'xlsx';
import {
  AccountingDocument,
  CompanyProfile,
  Expense,
  VatTreatment,
} from '../types/accounting';
import { calculateExpenseAmounts } from './formatters';

export interface ExpenseVatBreakdown {
  treatment: VatTreatment;
  baseBeforeVat: number;
  claimableVat: number;
  nonDeductibleVat: number;
  accountingExpenseAmount: number;
  grossTotal: number;
  effectiveVatRate: number;
  isLegacyEstimated: boolean;
}

export interface ExpenseVatAuditResult {
  breakdown: ExpenseVatBreakdown;
  severity: 'ok' | 'warning' | 'action_needed';
  issues: string[];
  hints: string[];
  hasRiskKeyword: boolean;
}

export interface MonthlyVatSummary {
  monthYear: string;
  outputDocs: AccountingDocument[];
  outputBase: number;
  outputVat: number;
  deductibleExpenses: Expense[];
  nonDeductibleExpenses: Expense[];
  exemptExpenses: Expense[];
  inputBaseDeductible: number;
  inputVatClaimable: number;
  nonDeductibleBase: number;
  nonDeductibleVat: number;
  exemptExpenseTotal: number;
  netVatPosition: number; // + = ภาษีต้องนำส่ง ภ.พ.30, - = เครดิตภาษีซื้อยกยอด/ขอคืน
  auditIssueCount: number;
  auditWarningCount: number;
}

export interface AnnualVatSummary {
  fiscalYearCe: number;
  outputBase: number;
  outputVat: number;
  inputBaseDeductible: number;
  inputVatClaimable: number;
  nonDeductibleBase: number;
  nonDeductibleVat: number;
  netVatPosition: number;
  monthlyRows: MonthlyVatSummary[];
}

const NON_DEDUCTIBLE_RISK_PATTERN =
  /ชาร์จ|ev|elexa|pea\s*volta|ptt\s*ev|igreen|shell\s*recharge|น้ำมันเบนซิน|น้ำมันรถยนต์|รับรอง|กระเช้า|ของขวัญ|สังสรรค์|ค่าปรับ|รถยนต์นั่ง/i;

const TAX_INVOICE_NUMBER_REQUIRED_MESSAGE =
  'ไม่มีเลขประจำตัวผู้เสียภาษี 13 หลักของร้านค้า/ผู้ให้บริการ (จำเป็นสำหรับการยื่นรายงานภาษีซื้อ ภ.พ.30)';

const RISK_KEYWORD_WARNING_MESSAGE =
  'รายการนี้อาจเข้าข่ายภาษีซื้อต้องห้ามตาม ม.82/5 (เช่น ค่าชาร์จ/น้ำมันรถยนต์นั่ง หรือค่ารับรอง) โปรดตรวจสอบว่าได้ใบกำกับภาษีเต็มรูปในนามบริษัทและไม่ใช่รถยนต์นั่งไม่เกิน 10 ที่นั่ง';

const round2 = (n: number): number => Number((Number.isFinite(n) ? n : 0).toFixed(2));

/**
 * แยกโครงสร้างภาษีซื้อของค่าใช้จ่ายแต่ละรายการอย่างโปร่งใส:
 * 1) VAT ซื้อขอคืนได้ (vatAmount > 0 / treatment = 'deductible')
 * 2) VAT ต้องห้ามรวมเป็นค่าใช้จ่าย (treatment = 'non_deductible' หรือแท็กเดิม [รวม VAT ต้องห้ามเป็นค่าใช้จ่าย])
 * 3) ไม่มี VAT / ยกเว้น VAT ('none')
 */
export function resolveExpenseVatBreakdown(
  exp: Pick<
    Expense,
    | 'amount'
    | 'vatRate'
    | 'vatAmount'
    | 'description'
    | 'vatTreatment'
    | 'preVatBaseAmount'
    | 'nonDeductibleVatAmount'
  >
): ExpenseVatBreakdown {
  const amount = Math.max(0, Number(exp.amount) || 0);
  const vatAmount = Math.max(0, Number(exp.vatAmount) || 0);
  const vatRate = Math.max(0, Number(exp.vatRate) || 0);

  if (vatAmount > 0) {
    const effectiveRate = vatRate > 0 ? vatRate : 7;
    return {
      treatment: 'deductible',
      baseBeforeVat: round2(amount),
      claimableVat: round2(vatAmount),
      nonDeductibleVat: 0,
      accountingExpenseAmount: round2(amount),
      grossTotal: round2(amount + vatAmount),
      effectiveVatRate: effectiveRate,
      isLegacyEstimated: false,
    };
  }

  const hasLegacyTag = /รวม\s*VAT\s*ต้องห้าม/i.test(exp.description || '');
  if (exp.vatTreatment === 'non_deductible' || hasLegacyTag) {
    const storedBase = Math.max(0, Number(exp.preVatBaseAmount) || 0);
    const storedNonDedVat = Math.max(0, Number(exp.nonDeductibleVatAmount) || 0);

    if (storedBase > 0 && storedNonDedVat > 0) {
      return {
        treatment: 'non_deductible',
        baseBeforeVat: round2(storedBase),
        claimableVat: 0,
        nonDeductibleVat: round2(storedNonDedVat),
        accountingExpenseAmount: round2(amount),
        grossTotal: round2(amount),
        effectiveVatRate: 7,
        isLegacyEstimated: false,
      };
    }

    const estBase = round2(amount / 1.07);
    const estNonDedVat = round2(Math.max(0, amount - estBase));
    return {
      treatment: 'non_deductible',
      baseBeforeVat: estBase,
      claimableVat: 0,
      nonDeductibleVat: estNonDedVat,
      accountingExpenseAmount: round2(amount),
      grossTotal: round2(amount),
      effectiveVatRate: 7,
      isLegacyEstimated: true,
    };
  }

  return {
    treatment: 'none',
    baseBeforeVat: round2(amount),
    claimableVat: 0,
    nonDeductibleVat: 0,
    accountingExpenseAmount: round2(amount),
    grossTotal: round2(amount),
    effectiveVatRate: 0,
    isLegacyEstimated: false,
  };
}

export interface ExpenseWithVatComputation {
  preVatBaseAmount: number;
  accountingAmount: number;
  claimableVatAmount: number;
  nonDeductibleVatAmount: number;
  vatRateStored: number;
  rawVatAmount: number;
  whtAmount: number;
  netPaid: number;
  grossTotal: number;
  vatTreatment: VatTreatment;
}

/**
 * คำนวณยอดค่าใช้จ่าย + VAT (เคลมได้ / ต้องห้าม / ไม่มี VAT) + WHT ให้ตรงมาตรฐานบัญชีและ ภ.พ.30
 * - WHT คำนวณจากฐานก่อน VAT (preVatBaseAmount) เสมอแม้ VAT จะเป็นภาษีซื้อต้องห้าม
 */
export function computeExpenseWithVatTreatment(params: {
  amountMode: 'before_vat' | 'gross_total';
  rawAmount: number;
  vatTreatment: VatTreatment;
  vatRateInput: number;
  whtRate: number;
  grossIncludesWhtDeduction?: boolean;
}): ExpenseWithVatComputation {
  const effectiveVatRate =
    params.vatTreatment === 'none'
      ? 0
      : Math.max(0, Number(params.vatRateInput) || 7);

  const calc = calculateExpenseAmounts({
    mode: params.amountMode,
    inputAmount: params.rawAmount,
    vatRate: effectiveVatRate,
    whtRate: params.whtRate,
    grossIncludesWhtDeduction: params.grossIncludesWhtDeduction,
  });

  const preVatBaseAmount = round2(calc.amountBeforeVat);
  const rawVatAmount = round2(calc.vatAmount);
  const whtAmount = round2(calc.whtAmount);

  if (params.vatTreatment === 'deductible') {
    const grossTotal = round2(preVatBaseAmount + rawVatAmount);
    return {
      preVatBaseAmount,
      accountingAmount: preVatBaseAmount,
      claimableVatAmount: rawVatAmount,
      nonDeductibleVatAmount: 0,
      vatRateStored: effectiveVatRate,
      rawVatAmount,
      whtAmount,
      netPaid: round2(grossTotal - whtAmount),
      grossTotal,
      vatTreatment: 'deductible',
    };
  }

  if (params.vatTreatment === 'non_deductible') {
    const accountingAmount = round2(preVatBaseAmount + rawVatAmount);
    return {
      preVatBaseAmount,
      accountingAmount,
      claimableVatAmount: 0,
      nonDeductibleVatAmount: rawVatAmount,
      vatRateStored: 0,
      rawVatAmount,
      whtAmount,
      netPaid: round2(accountingAmount - whtAmount),
      grossTotal: accountingAmount,
      vatTreatment: 'non_deductible',
    };
  }

  return {
    preVatBaseAmount,
    accountingAmount: preVatBaseAmount,
    claimableVatAmount: 0,
    nonDeductibleVatAmount: 0,
    vatRateStored: 0,
    rawVatAmount: 0,
    whtAmount,
    netPaid: round2(preVatBaseAmount - whtAmount),
    grossTotal: preVatBaseAmount,
    vatTreatment: 'none',
  };
}

/**
 * ตรวจสอบความถูกต้องของภาษีซื้อ (Compliance Audit) สำหรับรายการค่าใช้จ่าย
 */
export function auditExpenseVat(
  exp: Expense
): ExpenseVatAuditResult {
  const breakdown = resolveExpenseVatBreakdown(exp);
  const issues: string[] = [];
  const hints: string[] = [];
  const combinedText = `${exp.categoryName || ''} ${exp.eventName || ''} ${exp.description || ''} ${exp.supplierName || ''}`;
  const hasRiskKeyword = NON_DEDUCTIBLE_RISK_PATTERN.test(combinedText);
  const cleanTaxId = (exp.supplierTaxId || '').replace(/\D/g, '');

  if (breakdown.treatment === 'deductible') {
    if (cleanTaxId.length !== 13) {
      issues.push(TAX_INVOICE_NUMBER_REQUIRED_MESSAGE);
    }
    if (hasRiskKeyword) {
      hints.push(RISK_KEYWORD_WARNING_MESSAGE);
    }
    if (breakdown.effectiveVatRate > 0) {
      const expectedVat = round2((breakdown.baseBeforeVat * breakdown.effectiveVatRate) / 100);
      if (Math.abs(expectedVat - breakdown.claimableVat) > 1.5) {
        hints.push(
          `ยอด VAT ซื้อ (฿${breakdown.claimableVat.toFixed(2)}) ต่างจากฐานภาษี × ${breakdown.effectiveVatRate}% (฿${expectedVat.toFixed(2)})`
        );
      }
    }
  } else if (breakdown.treatment === 'non_deductible') {
    if (breakdown.isLegacyEstimated) {
      hints.push(
        'ระบบคำนวณแยก VAT ต้องห้ามโดยประมาณจากยอดรวมเดิม (7/107) — สามารถกดแก้ไขเพื่อยืนยันตัวเลขจริงจากใบเสร็จได้'
      );
    }
  }

  const severity: ExpenseVatAuditResult['severity'] =
    issues.length > 0 ? 'action_needed' : hints.length > 0 ? 'warning' : 'ok';

  return {
    breakdown,
    severity,
    issues,
    hints,
    hasRiskKeyword,
  };
}

/**
 * รวมรายการเอกสารขายสำหรับคำนวณ VAT ขาย (หักลบ INV ที่มี REC อ้างอิงแล้วเพื่อไม่ให้นับซ้ำ)
 */
export function getActiveRevenueDocuments(
  documents: AccountingDocument[]
): AccountingDocument[] {
  const invIdsWithReceipt = new Set(
    documents
      .filter((d) => d.type === 'REC' && d.refDocId && d.status !== 'cancelled')
      .map((d) => d.refDocId)
  );
  return documents.filter((d) => {
    if (d.status === 'cancelled' || d.type === 'QT') return false;
    if (d.type === 'INV' && invIdsWithReceipt.has(d.id)) return false;
    return true;
  });
}

/**
 * สรุปข้อมูลภาษีขาย - ภาษีซื้อ (ภ.พ.30) ประจำเดือน หรือรวมทั้งหมด ('ALL')
 */
export function buildMonthlyVatSummary(
  monthYear: string | 'ALL',
  documents: AccountingDocument[],
  expenses: Expense[]
): MonthlyVatSummary {
  const activeDocs = getActiveRevenueDocuments(documents);
  const outputDocs =
    monthYear === 'ALL'
      ? activeDocs
      : activeDocs.filter((d) => (d.docDate || '').startsWith(monthYear));

  const monthExpenses =
    monthYear === 'ALL'
      ? expenses
      : expenses.filter((e) => e.monthYear === monthYear);

  let outputBase = 0;
  let outputVat = 0;
  outputDocs.forEach((d) => {
    outputBase += Number(d.subtotal) || 0;
    outputVat += Number(d.vatAmount) || 0;
  });

  const deductibleExpenses: Expense[] = [];
  const nonDeductibleExpenses: Expense[] = [];
  const exemptExpenses: Expense[] = [];
  let inputBaseDeductible = 0;
  let inputVatClaimable = 0;
  let nonDeductibleBase = 0;
  let nonDeductibleVat = 0;
  let exemptExpenseTotal = 0;
  let auditIssueCount = 0;
  let auditWarningCount = 0;

  monthExpenses.forEach((exp) => {
    const audit = auditExpenseVat(exp);
    const b = audit.breakdown;
    if (audit.severity === 'action_needed') auditIssueCount += 1;
    else if (audit.severity === 'warning') auditWarningCount += 1;

    if (b.treatment === 'deductible') {
      deductibleExpenses.push(exp);
      inputBaseDeductible += b.baseBeforeVat;
      inputVatClaimable += b.claimableVat;
    } else if (b.treatment === 'non_deductible') {
      nonDeductibleExpenses.push(exp);
      nonDeductibleBase += b.baseBeforeVat;
      nonDeductibleVat += b.nonDeductibleVat;
    } else {
      exemptExpenses.push(exp);
      exemptExpenseTotal += b.accountingExpenseAmount;
    }
  });

  const cleanOutVat = round2(outputVat);
  const cleanInVat = round2(inputVatClaimable);

  return {
    monthYear,
    outputDocs,
    outputBase: round2(outputBase),
    outputVat: cleanOutVat,
    deductibleExpenses,
    nonDeductibleExpenses,
    exemptExpenses,
    inputBaseDeductible: round2(inputBaseDeductible),
    inputVatClaimable: cleanInVat,
    nonDeductibleBase: round2(nonDeductibleBase),
    nonDeductibleVat: round2(nonDeductibleVat),
    exemptExpenseTotal: round2(exemptExpenseTotal),
    netVatPosition: round2(cleanOutVat - cleanInVat),
    auditIssueCount,
    auditWarningCount,
  };
}

export function computeAnnualVatSummary(
  fiscalYearCe: number,
  documents: AccountingDocument[],
  expenses: Expense[]
): AnnualVatSummary {
  const yearPrefix = String(fiscalYearCe);
  const yearDocs = documents.filter((d) => (d.docDate || '').startsWith(yearPrefix));
  const yearExpenses = expenses.filter((e) =>
    (e.monthYear || e.paymentDate || '').startsWith(yearPrefix)
  );

  const monthSet = new Set<string>();
  getActiveRevenueDocuments(yearDocs).forEach((d) => {
    if ((d.docDate || '').length >= 7) monthSet.add(d.docDate.slice(0, 7));
  });
  yearExpenses.forEach((e) => {
    const ym = e.monthYear || (e.paymentDate || '').slice(0, 7);
    if (ym.length === 7) monthSet.add(ym);
  });

  const monthlyRows = Array.from(monthSet)
    .sort()
    .map((m) => buildMonthlyVatSummary(m, yearDocs, yearExpenses));

  const overall = buildMonthlyVatSummary('ALL', yearDocs, yearExpenses);

  return {
    fiscalYearCe,
    outputBase: overall.outputBase,
    outputVat: overall.outputVat,
    inputBaseDeductible: overall.inputBaseDeductible,
    inputVatClaimable: overall.inputVatClaimable,
    nonDeductibleBase: overall.nonDeductibleBase,
    nonDeductibleVat: overall.nonDeductibleVat,
    netVatPosition: overall.netVatPosition,
    monthlyRows,
  };
}

/**
 * ส่งออกรายงานภาษีซื้อ (ภ.พ.30) + รายการ VAT ต้องห้าม + สรุปภาษีขาย-ซื้อ เป็นไฟล์ Excel
 */
export function exportVatPurchaseReportExcel(
  periodLabel: string,
  expenses: Expense[],
  documents: AccountingDocument[],
  company: CompanyProfile
): void {
  const wb = XLSX.utils.book_new();
  const isSingleMonth = /^\d{4}-\d{2}$/.test(periodLabel);
  const isSingleYear = /^\d{4}$/.test(periodLabel);
  const scopedDocs = isSingleYear
    ? documents.filter((d) => (d.docDate || '').startsWith(periodLabel))
    : documents;
  const scopedExpenses = isSingleYear
    ? expenses.filter((e) => (e.monthYear || e.paymentDate || '').startsWith(periodLabel))
    : expenses;
  const summary = buildMonthlyVatSummary(
    isSingleMonth ? periodLabel : 'ALL',
    scopedDocs,
    scopedExpenses
  );

  const inputVatRows = summary.deductibleExpenses.map((e, idx) => {
    const audit = auditExpenseVat(e);
    const b = audit.breakdown;
    return {
      'ลำดับ': idx + 1,
      'วัน/เดือน/ปี': e.paymentDate,
      'เลขที่อ้างอิง / ใบเบิก': e.emergencyVoucherNo || e.wht50TawiNo || e.id.slice(0, 8),
      'ชื่อผู้ขายสินค้า/ผู้ให้บริการ': e.supplierName,
      'เลขประจำตัวผู้เสียภาษี (13 หลัก)': e.supplierTaxId || 'ไม่ระบุ',
      'รายละเอียด': e.description,
      'มูลค่าสินค้า/บริการ (ก่อน VAT)': b.baseBeforeVat,
      'จำนวนเงินภาษีมูลค่าเพิ่ม (7%)': b.claimableVat,
      'รวมทั้งสิ้น': b.grossTotal,
      'สถานะตรวจสอบ ภ.พ.30':
        audit.issues.length > 0
          ? audit.issues.join(' | ')
          : audit.hints.length > 0
            ? audit.hints.join(' | ')
            : 'พร้อมยื่น ภ.พ.30',
    };
  });

  const nonDeductibleRows = summary.nonDeductibleExpenses.map((e, idx) => {
    const b = resolveExpenseVatBreakdown(e);
    return {
      'ลำดับ': idx + 1,
      'วัน/เดือน/ปี': e.paymentDate,
      'เลขที่อ้างอิง': e.emergencyVoucherNo || e.id.slice(0, 8),
      'ชื่อผู้ขายสินค้า/ร้านค้า': e.supplierName,
      'โปรเจกต์ / Event': e.eventName,
      'รายละเอียด': e.description,
      'ฐานมูลค่าก่อน VAT': b.baseBeforeVat,
      'VAT ต้องห้าม (ม.82/5)': b.nonDeductibleVat,
      'รวมเป็นค่าใช้จ่ายลงบัญชี': b.accountingExpenseAmount,
      'แหล่งที่มาตัวเลข': b.isLegacyEstimated ? 'คำนวณแยก 7/107 จากยอดรวมเดิม' : 'บันทึกแยกชัดเจน',
    };
  });

  const monthKeys = new Set<string>();
  summary.outputDocs.forEach((d) => {
    if ((d.docDate || '').length >= 7) monthKeys.add(d.docDate.slice(0, 7));
  });
  (isSingleMonth
    ? scopedExpenses.filter((e) => e.monthYear === periodLabel)
    : scopedExpenses
  ).forEach((e) => {
    if (e.monthYear) monthKeys.add(e.monthYear);
  });

  const pp30SummaryRows = Array.from(monthKeys)
    .sort()
    .map((m) => {
      const mSum = buildMonthlyVatSummary(m, scopedDocs, scopedExpenses);
      return {
        'เดือนภาษี (YYYY-MM)': m,
        'บริษัทผู้ประกอบการ': company.companyNameTh,
        'ฐานภาษีขาย (ก่อน VAT)': mSum.outputBase,
        'ภาษีขาย (Output VAT)': mSum.outputVat,
        'ฐานภาษีซื้อเคลมได้': mSum.inputBaseDeductible,
        'ภาษีซื้อเคลมได้ (Input VAT)': mSum.inputVatClaimable,
        'ผลต่าง ภ.พ.30 (+ต้องนำส่ง / -เครดิตยกยอด)': mSum.netVatPosition,
        'สถานะ ภ.พ.30':
          mSum.netVatPosition > 0
            ? `ต้องยื่นชำระเพิ่ม ฿${mSum.netVatPosition.toFixed(2)}`
            : mSum.netVatPosition < 0
              ? `มีเครดิตภาษีซื้อยกไป/ขอคืน ฿${Math.abs(mSum.netVatPosition).toFixed(2)}`
              : 'ไม่มีภาษีต้องชำระ (0.00)',
        'VAT ต้องห้าม (รวมค่าใช้จ่ายแล้ว)': mSum.nonDeductibleVat,
      };
    });

  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.json_to_sheet(
      inputVatRows.length > 0
        ? inputVatRows
        : [
            {
              'หมายเหตุ': 'ไม่มีรายการภาษีซื้อที่ขอคืนได้ (Deductible Input VAT) ในช่วงเวลาที่เลือก',
            },
          ]
    ),
    'รายงานภาษีซื้อ (ภ.พ.30)'
  );
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.json_to_sheet(
      nonDeductibleRows.length > 0
        ? nonDeductibleRows
        : [{ 'หมายเหตุ': 'ไม่มีรายการภาษีซื้อต้องห้ามในช่วงเวลาที่เลือก' }]
    ),
    'VAT ต้องห้าม (รวมค่าใช้จ่าย)'
  );
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.json_to_sheet(
      pp30SummaryRows.length > 0
        ? pp30SummaryRows
        : [{ 'หมายเหตุ': 'ไม่มีข้อมูลภาษีขายและภาษีซื้อในช่วงเวลาที่เลือก' }]
    ),
    'สรุป ภ.พ.30 รายเดือน'
  );

  XLSX.writeFile(wb, `Jaikla_InputVAT_PP30_${periodLabel}.xlsx`);
}
