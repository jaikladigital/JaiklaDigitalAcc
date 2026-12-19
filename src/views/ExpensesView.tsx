import React, { useMemo, useRef, useState } from 'react';
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDocFromServer,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import {
  AlertTriangle,
  Building2,
  Camera,
  CheckCircle2,
  ClipboardCheck,
  Edit3,
  FileSpreadsheet,
  FileStack,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  Plus,
  Printer,
  Receipt,
  RotateCcw,
  ScanLine,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  X,
  ZoomIn,
} from 'lucide-react';
import {
  auth,
  db,
  ensureImageUrlWithinLimit,
  logFirestoreError,
  OperationType,
  uploadAssetFile,
} from '../firebase';
import {
  AccountingDocument,
  CompanyProfile,
  Customer,
  DriveTaxInvoiceRecord,
  EntityLegalType,
  Expense,
  FIELD_LIMITS,
  Project,
  ServiceCategory,
  Supplier,
  UrgentExpenseRequest,
  VatTreatment,
  WhtFormType,
  clampString,
  sanitizeTeamUids,
} from '../types/accounting';
import {
  formatShortDate,
  formatTHB,
  generate50TawiNumber,
  getMonthYearFromDate,
  getTodayISO,
  sanitizeDecimalInput,
} from '../utils/formatters';
import {
  closeSwal,
  confirmDeleteExpenseItem,
  showUploadLoading,
  toastError,
  toastSuccess,
} from '../utils/swal';
import { formatThaiLineBreaks } from '../utils/thaiText';
import {
  compactExpenseCreatePayload,
  diagnoseExpensePermissionFailure,
  formatFriendlyAccountingError,
  validateExpensePayloadForRules,
} from '../utils/thaiErrorMessages';
import {
  findMatchedUrgentRequestForExpense,
  safeUpdateUrgentRequestDoc,
  syncExpenseToUrgentRequest,
} from '../utils/urgentReconciliation';
import { Wht50TawiModal } from '../components/Wht50TawiModal';
import { EmergencyCashVoucherModal } from '../components/EmergencyCashVoucherModal';
import {
  MultiPageScannerModal,
  MultiPageScanResult,
} from '../components/MultiPageScannerModal';
import { ThaiDatePickerField } from '../components/ThaiDatePickerField';
import { ModalPortal } from '../components/ModalPortal';
import { ThaiText } from '../components/ThaiText';
import { sendEmergencyCashLineAlert } from '../utils/lineClient';
import {
  buildVendorCatalog,
  rememberVendorEntry,
} from '../utils/vendorMemory';
import { VendorAutocompleteInput } from '../components/VendorAutocompleteInput';
import {
  FIELD_ERROR_CLASS,
  FieldErrorText,
  scrollToFirstFieldError,
} from '../components/FieldValidationMessage';
import {
  checkOverheadReadiness,
  detectNonDeductibleVatRisk,
  ensureCompanyOverheadInfrastructure,
  suggestCategoryForExpenseText,
} from '../utils/companyOverheadSetup';
import {
  FIELD_LABELS_TH,
  scanReceiptFile,
  scanReceiptFromDataUrlOrImage,
} from '../utils/receiptOcrClient';
import {
  auditExpenseWht,
  exportPndAttachmentExcel,
  getWhtFilingDeadlines,
  validateThaiTaxId,
  WHT_INCOME_CATALOG,
} from '../utils/whtCompliance';
import {
  auditExpenseVat,
  buildMonthlyVatSummary,
  computeExpenseWithVatTreatment,
  exportVatPurchaseReportExcel,
  resolveExpenseVatBreakdown,
} from '../utils/vatCompliance';
import {
  DEFAULT_EXPENSES_GROUP_OPTIONS,
  LedgerFilterGroupBar,
  LedgerGroupAlertItem,
  LedgerGroupHeaderContent,
} from '../components/LedgerFilterGroupBar';
import {
  LedgerDateFilter,
  LedgerGroupByOption,
  LedgerSortOption,
  exportFilteredExpensesExcel,
  extractAvailableDateChoices,
  groupLedgerItems,
  inferExpenseCategoryLabel,
  matchesDateFilter,
} from '../utils/expenseGrouping';
import {
  CreateExpenseFromDrivePdfPayload,
  DriveTaxInvoicesPanel,
} from '../components/DriveTaxInvoicesPanel';

interface ExpensesViewProps {
  expenses: Expense[];
  documents?: AccountingDocument[];
  projects: Project[];
  customers: Customer[];
  suppliers: Supplier[];
  categories: ServiceCategory[];
  company: CompanyProfile;
  teamUids: string[];
  urgentRequests?: UrgentExpenseRequest[];
  driveTaxInvoices?: DriveTaxInvoiceRecord[];
  onOpenEmergencyTab?: () => void;
}

function buildExpenseGroupAlerts(
  items: Expense[],
  suppliers: Supplier[]
): LedgerGroupAlertItem[] {
  let nonDeductibleCount = 0;
  let nonDeductibleVatTotal = 0;
  let vatIssueCount = 0;
  let vatHintCount = 0;
  let whtPendingCount = 0;
  let missingReceiptCount = 0;

  for (const item of items) {
    const vb = resolveExpenseVatBreakdown(item);
    if (vb.treatment === 'non_deductible') {
      nonDeductibleCount += 1;
      nonDeductibleVatTotal += vb.nonDeductibleVat;
    }
    const vatAudit = auditExpenseVat(item);
    if (vatAudit.issues.length > 0) {
      vatIssueCount += 1;
    } else if (vatAudit.hints.length > 0 && vb.treatment === 'deductible') {
      vatHintCount += 1;
    }
    if (item.whtAmount > 0) {
      const whtAudit = auditExpenseWht(item, suppliers);
      if (!item.wht50TawiIssued || whtAudit.issues.length > 0) {
        whtPendingCount += 1;
      }
    }
    if (!item.receiptUrl && !item.scanFileUrl) {
      missingReceiptCount += 1;
    }
  }

  const alerts: LedgerGroupAlertItem[] = [];
  if (nonDeductibleCount > 0) {
    alerts.push({
      id: 'non_deductible_vat',
      label: 'VAT ต้องห้าม',
      count: nonDeductibleCount,
      amount: nonDeductibleVatTotal,
      tone: 'amber',
      title: `พบ VAT ต้องห้าม ${nonDeductibleCount} รายการ (รวม ฿${formatTHB(nonDeductibleVatTotal)} เคลม ภ.พ.30 ไม่ได้)`,
    });
  }
  if (vatIssueCount > 0) {
    alerts.push({
      id: 'vat_issues',
      label: 'VAT ต้องตรวจ',
      count: vatIssueCount,
      tone: 'rose',
      title: `พบข้อควรตรวจสอบใบกำกับภาษี/เลขผู้เสียภาษี 13 หลัก ${vatIssueCount} รายการ`,
    });
  } else if (vatHintCount > 0) {
    alerts.push({
      id: 'vat_hints',
      label: 'VAT เฝ้าระวัง',
      count: vatHintCount,
      tone: 'amber',
      title: `มีรายการเคลม VAT ที่ควรตรวจลักษณะค่าใช้จ่ายอีกครั้ง ${vatHintCount} รายการ`,
    });
  }
  if (whtPendingCount > 0) {
    alerts.push({
      id: 'wht_pending',
      label: '50 ทวิ / WHT',
      count: whtPendingCount,
      tone: 'blue',
      title: `พบรายการหัก ณ ที่จ่ายที่ยังไม่ออก 50 ทวิ หรือข้อมูลไม่ครบ ${whtPendingCount} รายการ`,
    });
  }
  if (missingReceiptCount > 0) {
    alerts.push({
      id: 'missing_receipt',
      label: 'ขาดหลักฐาน',
      count: missingReceiptCount,
      tone: 'slate',
      title: `ยังไม่มีรูปใบเสร็จ/ไฟล์สแกนแนบ ${missingReceiptCount} รายการ`,
    });
  }
  return alerts;
}

export const ExpensesView: React.FC<ExpensesViewProps> = ({
  expenses,
  documents = [],
  projects,
  customers,
  suppliers,
  categories,
  company,
  teamUids,
  urgentRequests = [],
  driveTaxInvoices = [],
  onOpenEmergencyTab,
}) => {
  const [subTab, setSubTab] = useState<'list' | 'vat_audit' | 'wht_audit' | 'drive_tax_invoices'>('list');
  const pendingDriveFileIdRef = useRef<string | null>(null);
  const [auditMonth, setAuditMonth] = useState<string>(getMonthYearFromDate(getTodayISO()));
  const [vatPeriod, setVatPeriod] = useState<string>(getMonthYearFromDate(getTodayISO()));
  const [search, setSearch] = useState('');
  const [filterProjectId, setFilterProjectId] = useState('all');
  const [filterCategory, setFilterCategory] = useState('all');
  const [filterVatTreatment, setFilterVatTreatment] = useState<'all' | VatTreatment>('all');
  const [dateFilter, setDateFilter] = useState<LedgerDateFilter>({
    year: 'all',
    month: 'all',
    exactDate: '',
  });
  const [sortBy, setSortBy] = useState<LedgerSortOption>('date_desc');
  const [groupBy, setGroupBy] = useState<LedgerGroupByOption>('none');
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [showModal, setShowModal] = useState(false);
  const [editingExpense, setEditingExpense] = useState<Expense | null>(null);
  const [showScannerModal, setShowScannerModal] = useState(false);
  const [previewReceiptUrl, setPreviewReceiptUrl] = useState<string | null>(null);
  const [selected50TawiExpense, setSelected50TawiExpense] = useState<Expense | null>(null);
  const [selectedEmergencyVoucher, setSelectedEmergencyVoucher] = useState<Expense | null>(null);
  const [ocrStatus, setOcrStatus] = useState<'idle' | 'scanning' | 'success' | 'partial' | 'error'>('idle');
  const [ocrNote, setOcrNote] = useState('');
  const [ocrUnreadableFields, setOcrUnreadableFields] = useState<string[]>([]);
  const [settingUpOverhead, setSettingUpOverhead] = useState(false);
  const [deletingExpenseId, setDeletingExpenseId] = useState<string | null>(null);
  const [vatNonDeductible, setVatNonDeductible] = useState(false);
  const [amountMode, setAmountMode] = useState<'before_vat' | 'gross_total'>('gross_total');
  const [vatTreatment, setVatTreatment] = useState<VatTreatment>('none');
  const [grossIncludesWhtDeduction, setGrossIncludesWhtDeduction] = useState<boolean>(false);
  const formRef = useRef<HTMLFormElement>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  const vendorCatalog = useMemo(
    () => buildVendorCatalog({ suppliers, expenses }),
    [suppliers, expenses]
  );

  const clearFieldError = (fieldKey: string) => {
    setFieldErrors((prev) => {
      if (!prev[fieldKey]) return prev;
      const next = { ...prev };
      delete next[fieldKey];
      return next;
    });
  };

  const overheadReadiness = useMemo(
    () => checkOverheadReadiness(company, customers, projects, categories),
    [company, customers, projects, categories]
  );

  // Quick Project modal if user has no project yet
  const [showQuickProjModal, setShowQuickProjModal] = useState(false);
  const [quickProjForm, setQuickProjForm] = useState({
    eventName: '',
    customerId: '',
    durationStart: getTodayISO(),
    durationEnd: getTodayISO(),
  });

  const [form, setForm] = useState({
    projectId: '',
    supplierId: '',
    supplierName: '',
    supplierTaxId: '',
    supplierAddress: '',
    payeeEntityType: 'corporate' as EntityLegalType,
    whtIncomeCode: '40(8)_service_3',
    categoryId: '',
    categoryName: '',
    description: '',
    amount: 0,
    vatRate: 0,
    whtRate: company.defaultWhtRate ?? 3,
    paymentDate: getTodayISO(),
    receiptUrl: '',
    extraPhotoUrl: '',
    scanFileUrl: '',
    scanFileName: '',
    scanFileType: '',
    scanPageCount: 0,
    scanFileSizeBytes: 0,
    incomeType50Tawi: 'ค่าจ้างทำของ / ค่าบริการ',
  });
  const [amountInput, setAmountInput] = useState<string>('');

  const availableExpenseDateChoices = useMemo(
    () => extractAvailableDateChoices(expenses.map((e) => e.paymentDate)),
    [expenses]
  );

  const expenseCategoryFilterOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const e of expenses) {
      const cat = inferExpenseCategoryLabel({
        categoryName: e.categoryName,
        description: e.description,
        vendorName: e.supplierName,
        projectName: e.eventName,
      });
      counts.set(cat, (counts.get(cat) || 0) + 1);
    }
    return [
      { value: 'all', label: 'ทุกประเภทค่าใช้จ่าย' },
      ...Array.from(counts.entries())
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'th'))
        .map(([cat, count]) => ({ value: cat, label: `${cat} (${count})` })),
    ];
  }, [expenses]);

  const filteredExpenses = useMemo(() => {
    const q = search.trim().toLowerCase();
    return expenses.filter((e) => {
      if (filterProjectId !== 'all' && e.projectId !== filterProjectId) return false;
      if (filterCategory !== 'all') {
        const cat = inferExpenseCategoryLabel({
          categoryName: e.categoryName,
          description: e.description,
          vendorName: e.supplierName,
          projectName: e.eventName,
        });
        if (cat !== filterCategory) return false;
      }
      if (filterVatTreatment !== 'all') {
        const vb = resolveExpenseVatBreakdown(e);
        if (vb.treatment !== filterVatTreatment) return false;
      }
      if (!matchesDateFilter(e.paymentDate, dateFilter)) return false;
      if (!q) return true;
      return (
        e.eventName.toLowerCase().includes(q) ||
        e.supplierName.toLowerCase().includes(q) ||
        (e.payerName || '').toLowerCase().includes(q) ||
        e.description.toLowerCase().includes(q) ||
        (e.categoryName || '').toLowerCase().includes(q) ||
        (e.emergencyVoucherNo || '').toLowerCase().includes(q)
      );
    });
  }, [expenses, search, filterProjectId, filterCategory, filterVatTreatment, dateFilter]);

  const expenseAccessors = useMemo(
    () => ({
      getDate: (e: Expense) => e.paymentDate,
      getTimestampMs: (e: Expense) => (e.createdAt?.toMillis ? e.createdAt.toMillis() : 0),
      getNetAmount: (e: Expense) => e.netPaid || 0,
      getBaseAmount: (e: Expense) => e.amount || 0,
      getClaimableVat: (e: Expense) => resolveExpenseVatBreakdown(e).claimableVat,
      getWhtAmount: (e: Expense) => e.whtAmount || 0,
      getCategory: (e: Expense) =>
        inferExpenseCategoryLabel({
          categoryName: e.categoryName,
          description: e.description,
          vendorName: e.supplierName,
          projectName: e.eventName,
        }),
      getRequesterKey: (e: Expense) =>
        (e.payerName || e.supplierName || '').trim().toLowerCase() || 'unknown',
      getRequesterLabel: (e: Expense) =>
        (e.payerName || e.supplierName || '').trim() || 'ไม่ระบุผู้เบิก',
      getVendor: (e: Expense) => (e.supplierName || '').trim() || 'ไม่ระบุร้านค้า / ผู้รับเงิน',
      getProject: (e: Expense) => (e.eventName || '').trim() || 'ค่าใช้จ่ายทั่วไป',
      isPending: () => false,
    }),
    []
  );

  const groupedExpenses = useMemo(
    () => groupLedgerItems(filteredExpenses, groupBy, sortBy, expenseAccessors),
    [filteredExpenses, groupBy, sortBy, expenseAccessors]
  );

  const sortedFlatExpenses = useMemo(
    () => groupedExpenses.flatMap((g) => g.items),
    [groupedExpenses]
  );

  const expensesHasActiveFilters =
    Boolean(search.trim()) ||
    filterProjectId !== 'all' ||
    filterCategory !== 'all' ||
    filterVatTreatment !== 'all' ||
    dateFilter.year !== 'all' ||
    dateFilter.month !== 'all' ||
    Boolean(dateFilter.exactDate) ||
    groupBy !== 'none' ||
    sortBy !== 'date_desc';

  const resetExpensesFilters = () => {
    setSearch('');
    setFilterProjectId('all');
    setFilterCategory('all');
    setFilterVatTreatment('all');
    setDateFilter({ year: 'all', month: 'all', exactDate: '' });
    setSortBy('date_desc');
    setGroupBy('none');
    setCollapsedGroups({});
  };

  const totals = useMemo(() => {
    return filteredExpenses.reduce(
      (acc, e) => {
        const vb = resolveExpenseVatBreakdown(e);
        return {
          preVatBase: acc.preVatBase + vb.baseBeforeVat,
          amount: acc.amount + e.amount,
          vat: acc.vat + vb.claimableVat,
          nonDeductibleVat: acc.nonDeductibleVat + vb.nonDeductibleVat,
          wht: acc.wht + e.whtAmount,
          netPaid: acc.netPaid + e.netPaid,
        };
      },
      { preVatBase: 0, amount: 0, vat: 0, nonDeductibleVat: 0, wht: 0, netPaid: 0 }
    );
  }, [filteredExpenses]);

  const calcResult = useMemo(
    () =>
      computeExpenseWithVatTreatment({
        amountMode,
        rawAmount: Number(form.amount) || 0,
        vatTreatment,
        vatRateInput: Number(form.vatRate) || 0,
        whtRate: Number(form.whtRate) || 0,
        grossIncludesWhtDeduction,
      }),
    [amountMode, form.amount, form.vatRate, form.whtRate, vatTreatment, grossIncludesWhtDeduction]
  );
  const rawVat = calcResult.rawVatAmount;
  const foldNonDeductibleVat = calcResult.vatTreatment === 'non_deductible' && rawVat > 0;
  const effectiveExpenseAmount = calcResult.accountingAmount;
  const computedVat = calcResult.claimableVatAmount;
  const computedWht = calcResult.whtAmount;
  const computedNetPaid = calcResult.netPaid;

  const handleSetupOverheadInfrastructure = async (selectInModal?: 'selling' | 'admin') => {
    const uid = auth.currentUser?.uid;
    if (!uid) return null;
    setSettingUpOverhead(true);
    try {
      const infra = await ensureCompanyOverheadInfrastructure({
        uid,
        teamUids,
        company,
        customers,
        projects,
        categories,
      });
      if (infra.createdCount > 0) {
        toastSuccess(
          'ตั้งค่าโปรเจกต์กลางและหมวดหมู่บริษัทเรียบร้อย',
          `พร้อมบันทึกค่าใช้จ่ายขาย/เดินทางพบลูกค้า และกิจกรรมสำนักงาน (${infra.createdCount} รายการ)`
        );
      } else {
        toastSuccess('โปรเจกต์กลางและหมวดหมู่บริษัทพร้อมใช้งานครบถ้วนแล้ว');
      }
      if (selectInModal) {
        const targetProjId =
          selectInModal === 'selling' ? infra.sellingProjectId : infra.adminProjectId;
        const suggestedCat = suggestCategoryForExpenseText(
          form.description || '',
          infra.createdCategories,
          selectInModal
        );
        setForm((prev) => ({
          ...prev,
          projectId: targetProjId,
          categoryId: suggestedCat?.id || prev.categoryId,
          categoryName: suggestedCat?.name || prev.categoryName,
        }));
      }
      return infra;
    } catch (error) {
      logFirestoreError(error, OperationType.CREATE, 'projects');
      const friendly = formatFriendlyAccountingError(error, {
        actionLabel: 'ตั้งค่าโปรเจกต์กลางของบริษัท',
        targetCollection: 'projects',
      });
      toastError(friendly.title, friendly.message);
      return null;
    } finally {
      setSettingUpOverhead(false);
    }
  };

  const openAddExpense = () => {
    if (projects.length === 0) {
      if (customers.length === 0) {
        toastError('กรุณาสร้างข้อมูลลูกค้าและโปรเจกต์ก่อน', 'ไปที่เมนู "ลูกค้า" เพื่อเพิ่มลูกค้าอย่างน้อย 1 ราย');
        return;
      }
      setQuickProjForm({
        eventName: '',
        customerId: customers[0].id,
        durationStart: getTodayISO(),
        durationEnd: getTodayISO(),
      });
      setShowQuickProjModal(true);
      return;
    }

    pendingDriveFileIdRef.current = null;
    setEditingExpense(null);
    setForm({
      projectId: projects[0].id,
      supplierId: '',
      supplierName: '',
      supplierTaxId: '',
      supplierAddress: '',
      payeeEntityType: 'corporate',
      whtIncomeCode: '40(8)_service_3',
      categoryId: categories[0]?.id || '',
      categoryName: categories[0]?.name || '',
      description: '',
      amount: 0,
      vatRate: 0,
      whtRate: company.defaultWhtRate ?? 3,
      paymentDate: getTodayISO(),
      receiptUrl: '',
      extraPhotoUrl: '',
      scanFileUrl: '',
      scanFileName: '',
      scanFileType: '',
      scanPageCount: 0,
      scanFileSizeBytes: 0,
      incomeType50Tawi: 'ค่าจ้างทำของ / ค่าบริการ',
    });
    setOcrStatus('idle');
    setOcrNote('');
    setOcrUnreadableFields([]);
    setAmountInput('');
    setAmountMode('gross_total');
    setVatTreatment('none');
    setVatNonDeductible(false);
    setGrossIncludesWhtDeduction(false);
    setFieldErrors({});
    setShowModal(true);
  };

  const openEditExpense = (exp: Expense) => {
    const breakdown = resolveExpenseVatBreakdown(exp);
    const seedInput =
      breakdown.treatment === 'non_deductible' ? breakdown.grossTotal : breakdown.baseBeforeVat;
    pendingDriveFileIdRef.current = null;
    setEditingExpense(exp);
    setForm({
      projectId: exp.projectId,
      supplierId: exp.supplierId || '',
      supplierName: exp.supplierName,
      supplierTaxId: exp.supplierTaxId || '',
      supplierAddress: exp.supplierAddress || '',
      payeeEntityType: exp.payeeEntityType || 'corporate',
      whtIncomeCode: exp.whtIncomeCode || '40(8)_service_3',
      categoryId: exp.categoryId || '',
      categoryName: exp.categoryName || '',
      description: exp.description,
      amount: seedInput,
      vatRate: breakdown.effectiveVatRate,
      whtRate: exp.whtRate || 0,
      paymentDate: exp.paymentDate,
      receiptUrl: exp.receiptUrl || '',
      extraPhotoUrl: exp.extraPhotoUrl || '',
      scanFileUrl: exp.scanFileUrl || '',
      scanFileName: exp.scanFileName || '',
      scanFileType: exp.scanFileType || '',
      scanPageCount: exp.scanPageCount || 0,
      scanFileSizeBytes: exp.scanFileSizeBytes || 0,
      incomeType50Tawi: exp.incomeType50Tawi || 'ค่าจ้างทำของ / ค่าบริการ',
    });
    setAmountMode(breakdown.treatment === 'non_deductible' ? 'gross_total' : 'before_vat');
    setVatTreatment(breakdown.treatment);
    setVatNonDeductible(breakdown.treatment === 'non_deductible');
    setGrossIncludesWhtDeduction(false);
    setAmountInput(seedInput > 0 ? String(seedInput) : '');
    setOcrStatus('idle');
    setOcrNote('');
    setOcrUnreadableFields([]);
    setFieldErrors({});
    setShowModal(true);
  };

  const handleCreateExpenseFromDrivePdf = (payload: CreateExpenseFromDrivePdfPayload) => {
    if (projects.length === 0) {
      if (customers.length === 0) {
        toastError('กรุณาสร้างข้อมูลลูกค้าและโปรเจกต์ก่อน', 'ไปที่เมนู "ลูกค้า" เพื่อเพิ่มลูกค้าอย่างน้อย 1 ราย');
        return;
      }
      setQuickProjForm({
        eventName: '',
        customerId: customers[0].id,
        durationStart: getTodayISO(),
        durationEnd: getTodayISO(),
      });
      setShowQuickProjModal(true);
      return;
    }

    const defaultProjectId =
      projects.find((p) => p.eventName.includes('ส่วนกลาง') || p.eventName.includes('บริษัท'))?.id ||
      projects[0].id;
    const suggestedCat = suggestCategoryForExpenseText(
      `${payload.vendorName} ${payload.description}`,
      categories
    );
    const hasVat = payload.vatRate > 0 || payload.vatAmount > 0;
    const effectiveVatRate = hasVat ? (payload.vatRate > 0 ? payload.vatRate : 7) : 0;
    const seedAmount =
      payload.subtotal > 0
        ? payload.subtotal
        : payload.totalAmount > 0 && hasVat
          ? Number((payload.totalAmount / (1 + effectiveVatRate / 100)).toFixed(2))
          : payload.totalAmount > 0
            ? payload.totalAmount
            : 0;
    const descParts = [payload.description || `ใบกำกับภาษี ${payload.fileName}`];
    if (payload.taxInvoiceNo && !descParts[0].includes(payload.taxInvoiceNo)) {
      descParts.push(`(เลขที่ใบกำกับภาษี: ${payload.taxInvoiceNo})`);
    }

    pendingDriveFileIdRef.current = payload.fileId;
    setEditingExpense(null);
    setForm({
      projectId: defaultProjectId,
      supplierId: '',
      supplierName: payload.vendorName || '',
      supplierTaxId: payload.vendorTaxId || '',
      supplierAddress: payload.vendorAddress || '',
      payeeEntityType: payload.vendorEntityType === 'individual' ? 'individual' : 'corporate',
      whtIncomeCode: payload.whtRate > 0 ? '40(8)_service_3' : 'none',
      categoryId: suggestedCat?.id || categories[0]?.id || '',
      categoryName: suggestedCat?.name || categories[0]?.name || '',
      description: descParts.join(' '),
      amount: seedAmount,
      vatRate: effectiveVatRate,
      whtRate: payload.whtRate > 0 ? payload.whtRate : 0,
      paymentDate: payload.receiptDate || getTodayISO(),
      receiptUrl: '',
      extraPhotoUrl: '',
      scanFileUrl: payload.webViewLink || '',
      scanFileName: payload.fileName || '',
      scanFileType: 'application/pdf',
      scanPageCount: 1,
      scanFileSizeBytes: payload.sizeBytes || 0,
      incomeType50Tawi: 'ค่าจ้างทำของ / ค่าบริการ',
    });
    setAmountMode(hasVat ? 'before_vat' : 'gross_total');
    setVatTreatment(hasVat ? 'deductible' : 'none');
    setVatNonDeductible(false);
    setGrossIncludesWhtDeduction(false);
    setAmountInput(seedAmount > 0 ? String(seedAmount) : '');
    setOcrStatus('success');
    setOcrNote(`ดึงข้อมูลจากใบกำกับภาษี PDF ใน Google Drive: ${payload.fileName} (โปรดตรวจสอบยอดเงินและหมวดหมู่ก่อนบันทึก)`);
    setOcrUnreadableFields([]);
    setFieldErrors({});
    setShowModal(true);
  };

  const handleQuickProjectCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const uid = auth.currentUser?.uid;
    if (!uid) return;
    const cust = customers.find((c) => c.id === quickProjForm.customerId);
    if (!cust) return;

    const activeTeam = sanitizeTeamUids(uid, teamUids);

    try {
      const refDoc = await addDoc(collection(db, 'projects'), {
        eventName: clampString(quickProjForm.eventName, FIELD_LIMITS.eventName),
        durationStart: quickProjForm.durationStart,
        durationEnd: quickProjForm.durationEnd,
        customerId: cust.id,
        customerName: cust.companyName,
        status: 'active',
        budgetLimit: 0,
        notes: '',
        createdBy: uid,
        teamUids: activeTeam,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      setShowQuickProjModal(false);
      toastSuccess('สร้างโปรเจกต์ใหม่เรียบร้อย');
      setForm((prev) => ({ ...prev, projectId: refDoc.id }));
      setShowModal(true);
    } catch (error) {
      logFirestoreError(error, OperationType.CREATE, 'projects');
      const friendly = formatFriendlyAccountingError(error, {
        actionLabel: 'สร้างโปรเจกต์ใหม่',
        targetCollection: 'projects',
      });
      toastError(friendly.title, friendly.message);
    }
  };

  const handleSelectSupplier = (supplierId: string) => {
    const sup = suppliers.find((s) => s.id === supplierId);
    if (!sup) {
      setForm((prev) => ({ ...prev, supplierId: '' }));
      return;
    }
    const cat = categories.find((c) => c.id === sup.categoryId);
    if (form.amount === 0 && sup.baseRate > 0) {
      setAmountInput(String(sup.baseRate));
    }
    setForm((prev) => ({
      ...prev,
      supplierId: sup.id,
      supplierName: sup.name,
      supplierTaxId: sup.taxId || '',
      supplierAddress: sup.address || '',
      payeeEntityType: sup.entityType || 'corporate',
      categoryId: sup.categoryId,
      categoryName: sup.categoryName || cat?.name || '',
      whtRate: cat?.defaultWhtRate ?? prev.whtRate,
      amount: prev.amount === 0 && sup.baseRate > 0 ? sup.baseRate : prev.amount,
    }));
  };

  const applyOcrToExpenseForm = (res: Awaited<ReturnType<typeof scanReceiptFile>>) => {
    if (!res.ok || !res.data) {
      setOcrStatus('error');
      setOcrNote(
        res.error || 'ไม่สามารถอ่านข้อมูลจากรูปใบเสร็จได้ กรุณาพิมพ์ข้อมูลเพิ่มเติมด้วยตนเอง'
      );
      setOcrUnreadableFields(['vendorName', 'description', 'amount']);
      return;
    }

    const d = res.data;
    const missing = new Set<string>(d.unreadableFields || []);
    if (!d.vendorName) missing.add('vendorName');
    if (!d.description) missing.add('description');
    if (d.totalAmount <= 0 && d.subtotal <= 0) missing.add('amount');
    if (!d.receiptDate) missing.add('receiptDate');

    const extractedAmount =
      d.subtotal > 0 ? d.subtotal : d.totalAmount > 0 ? Number((d.totalAmount - d.vatAmount).toFixed(2)) : 0;

    const taxCheck = validateThaiTaxId(d.vendorTaxId);
    const inferredEntity: EntityLegalType | undefined =
      d.vendorEntityType === 'individual' || d.vendorEntityType === 'corporate'
        ? d.vendorEntityType
        : taxCheck.detectedEntityType !== 'unknown'
          ? taxCheck.detectedEntityType
          : undefined;

    const nextVatRate = d.vatRate > 0 ? d.vatRate : undefined;
    if (nextVatRate && nextVatRate > 0) {
      setVatTreatment((prev) => (prev === 'none' ? 'deductible' : prev));
    }
    setAmountMode('before_vat');
    setForm((prev) => ({
      ...prev,
      supplierName: d.vendorName || prev.supplierName,
      supplierTaxId: d.vendorTaxId || prev.supplierTaxId,
      supplierAddress: d.vendorAddress || prev.supplierAddress,
      payeeEntityType: inferredEntity || prev.payeeEntityType,
      paymentDate: d.receiptDate || prev.paymentDate,
      description: d.description || prev.description,
      amount: extractedAmount > 0 ? extractedAmount : prev.amount,
      vatRate: nextVatRate ?? prev.vatRate,
      whtRate: d.whtRate > 0 ? d.whtRate : prev.whtRate,
    }));
    if (extractedAmount > 0) {
      setAmountInput(String(extractedAmount));
    }

    const missingList = Array.from(missing);
    setOcrUnreadableFields(missingList);

    if (!d.readable || missingList.length > 0) {
      setOcrStatus('partial');
      setOcrNote(
        d.readabilityNote ||
          'อ่านข้อมูลจากใบเสร็จได้บางส่วน กรุณาตรวจสอบและพิมพ์ข้อมูลเพิ่มเติมในช่องที่ไฮไลต์สีเหลือง'
      );
    } else {
      setOcrStatus('success');
      setOcrNote(
        d.pageSummary
          ? `${d.pageSummary} — ${d.readabilityNote || 'ดึงข้อมูลเรียบร้อยแล้ว'}`
          : d.readabilityNote ||
              'ดึงข้อมูลเบื้องต้นจากรูปใบเสร็จเรียบร้อยแล้ว สามารถแก้ไขหรือพิมพ์เพิ่มเติมได้ทุกช่อง'
      );
    }
  };

  const handleMultiPageScanComplete = (result: MultiPageScanResult) => {
    setForm((prev) => ({
      ...prev,
      receiptUrl: result.receiptUrl || prev.receiptUrl,
      scanFileUrl: result.scanFileUrl || '',
      scanFileName: clampString(result.scanFileName, 240),
      scanFileType: clampString(result.scanFileType, 90),
      scanPageCount: result.scanPageCount,
      scanFileSizeBytes: result.scanFileSizeBytes,
    }));
    setShowScannerModal(false);
    if (result.ocrResult) {
      applyOcrToExpenseForm(result.ocrResult);
    }
    toastSuccess(`แนบเอกสารสแกน ${result.scanPageCount} หน้าเรียบร้อยแล้ว`);
  };

  const handleReceiptUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const targetProjectId = form.projectId || 'general';
    showUploadLoading('กำลังอัปโหลดและสแกนข้อมูลจากรูปใบเสร็จ...');
    setOcrStatus('scanning');
    setOcrNote('กำลังอ่านข้อความและยอดเงินจากรูปใบเสร็จด้วย AI...');
    try {
      const [url, ocrRes] = await Promise.all([
        uploadAssetFile(`expense_receipts/${targetProjectId}/${Date.now()}_${file.name}`, file),
        scanReceiptFile(file),
      ]);
      const { url: safeReceiptUrl } = await ensureImageUrlWithinLimit(url, 42000, 640, 0.64);
      setForm((prev) => ({ ...prev, receiptUrl: safeReceiptUrl }));
      closeSwal();
      applyOcrToExpenseForm(ocrRes);
      toastSuccess('อัปโหลดใบเสร็จและดึงข้อมูลเบื้องต้นแล้ว');
    } catch (error) {
      closeSwal();
      toastError(
        'อัปโหลดใบเสร็จไม่สำเร็จ',
        error instanceof Error ? error.message : 'กรุณาลองใหม่อีกครั้ง'
      );
    } finally {
      e.target.value = '';
    }
  };

  const handleExtraPhotoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const targetProjectId = form.projectId || 'general';
    showUploadLoading('กำลังอัปโหลดรูปหลักฐานเพิ่มเติม...');
    try {
      const url = await uploadAssetFile(
        `expense_receipts/${targetProjectId}/extra_${Date.now()}_${file.name}`,
        file
      );
      const { url: safeExtraUrl } = await ensureImageUrlWithinLimit(url, 42000, 640, 0.64);
      setForm((prev) => ({ ...prev, extraPhotoUrl: safeExtraUrl }));
      closeSwal();
      toastSuccess('แนบรูปหลักฐานเพิ่มเติมเรียบร้อยแล้ว');
    } catch (error) {
      closeSwal();
      toastError(
        'อัปโหลดรูปไม่สำเร็จ',
        error instanceof Error ? error.message : 'กรุณาลองใหม่อีกครั้ง'
      );
    } finally {
      e.target.value = '';
    }
  };

  const handleRescanReceipt = async () => {
    if (!form.receiptUrl) return;
    setOcrStatus('scanning');
    setOcrNote('กำลังสแกนข้อมูลจากรูปใบเสร็จอีกครั้ง...');
    const res = await scanReceiptFromDataUrlOrImage(form.receiptUrl);
    applyOcrToExpenseForm(res);
  };

  const handleSaveExpense = async (e: React.FormEvent) => {
    e.preventDefault();
    const uid = auth.currentUser?.uid;
    if (!uid) return;

    const proj = projects.find((p) => p.id === form.projectId);
    const supplierName = clampString(form.supplierName, FIELD_LIMITS.companyName);
    const description = clampString(form.description, FIELD_LIMITS.description);
    const nextErrors: Record<string, string> = {};

    if (!proj) {
      nextErrors.projectId = 'กรุณาเลือกโปรเจกต์ / ศูนย์ต้นทุน (Event Name)';
    }
    if (!form.paymentDate || form.paymentDate.trim().length < 8) {
      nextErrors.paymentDate = 'กรุณาระบุวันที่จ่ายเงิน';
    }
    if (!supplierName) {
      nextErrors.supplierName = 'กรุณากรอกชื่อร้านค้า / ผู้รับเงิน';
    }
    if (!description) {
      nextErrors.description = 'กรุณากรอกรายละเอียดค่าใช้จ่าย';
    }
    if ((Number(form.amount) || 0) <= 0) {
      nextErrors.amount = 'กรุณาระบุจำนวนเงินมากกว่า 0 บาท';
    }

    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors);
      scrollToFirstFieldError(formRef.current);
      toastError(
        'กรุณากรอกข้อมูลในช่องที่จำเป็นให้ครบถ้วน',
        Object.values(nextErrors)[0]
      );
      return;
    }
    setFieldErrors({});
    if (!proj) return;

    const activeTeam = sanitizeTeamUids(uid, teamUids);

    const resolvedFormType: WhtFormType =
      computedWht > 0
        ? form.whtIncomeCode === '40(1)_salary'
          ? 'PND1'
          : form.payeeEntityType === 'individual'
            ? 'PND3'
            : 'PND53'
        : 'NONE';

    const baseCleanDescription = description
      .replace(/\s*\[รวม\s*VAT\s*ต้องห้ามเป็นค่าใช้จ่าย\]/gi, '')
      .trim();
    const finalDescription = foldNonDeductibleVat
      ? clampString(`${baseCleanDescription} [รวม VAT ต้องห้ามเป็นค่าใช้จ่าย]`, FIELD_LIMITS.description)
      : clampString(baseCleanDescription, FIELD_LIMITS.description);

    let projectExistsInDb: boolean | undefined = undefined;
    let lastAttemptedPayload: Record<string, unknown> | null = null;

    try {
      const [{ url: safeReceiptUrl }, { url: safeExtraPhotoUrl }] = await Promise.all([
        ensureImageUrlWithinLimit(form.receiptUrl, 42000, 640, 0.64),
        ensureImageUrlWithinLimit(form.extraPhotoUrl, 42000, 640, 0.64),
      ]);

      const payload = {
        projectId: proj.id,
        eventName: clampString(proj.eventName, FIELD_LIMITS.eventName),
        supplierId: clampString(form.supplierId, 120),
        supplierName,
        supplierTaxId: clampString(form.supplierTaxId, FIELD_LIMITS.taxId),
        supplierAddress: clampString(form.supplierAddress, FIELD_LIMITS.address),
        payeeEntityType: form.payeeEntityType,
        whtFormType: resolvedFormType,
        whtIncomeCode: clampString(form.whtIncomeCode, 60),
        categoryId: clampString(form.categoryId, 120),
        categoryName: clampString(form.categoryName, 150),
        description: finalDescription,
        amount: effectiveExpenseAmount,
        vatRate: calcResult.vatRateStored,
        vatAmount: computedVat,
        vatTreatment: calcResult.vatTreatment,
        preVatBaseAmount: calcResult.preVatBaseAmount,
        nonDeductibleVatAmount: calcResult.nonDeductibleVatAmount,
        whtRate: Number(form.whtRate) || 0,
        whtAmount: computedWht,
        netPaid: computedNetPaid,
        paymentDate: form.paymentDate,
        monthYear: getMonthYearFromDate(form.paymentDate),
        receiptUrl: safeReceiptUrl,
        extraPhotoUrl: safeExtraPhotoUrl,
        scanFileUrl: clampString(form.scanFileUrl || '', 2000),
        scanFileName: clampString(form.scanFileName, 240),
        scanFileType: clampString(form.scanFileType, 90),
        scanPageCount: Number(form.scanPageCount) || 0,
        scanFileSizeBytes: Number(form.scanFileSizeBytes) || 0,
        wht50TawiNo: editingExpense?.wht50TawiNo || '',
        wht50TawiIssued: editingExpense?.wht50TawiIssued || false,
        incomeType50Tawi: clampString(form.incomeType50Tawi, 200),
        teamUids: activeTeam,
        updatedAt: serverTimestamp(),
      };

      const createPayload = compactExpenseCreatePayload({
        ...payload,
        createdBy: uid,
        createdAt: serverTimestamp(),
      });
      const createOrUpdatePayload = editingExpense
        ? {
            ...payload,
            createdBy: editingExpense.createdBy,
          }
        : createPayload;
      lastAttemptedPayload = createOrUpdatePayload;

      const ruleCheck = validateExpensePayloadForRules(createOrUpdatePayload, {
        isUpdate: Boolean(editingExpense),
      });
      if (!ruleCheck.ok) {
        toastError(
          'ข้อมูลยังไม่ครบถ้วนตามเงื่อนไขบัญชี',
          ruleCheck.reason || 'กรุณาตรวจสอบข้อมูลและลองใหม่อีกครั้ง'
        );
        return;
      }

      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(proj.id)) {
        projectExistsInDb = false;
      } else {
        const projSnap = await getDocFromServer(doc(db, 'projects', proj.id));
        projectExistsInDb = projSnap.exists();
      }
      if (!projectExistsInDb) {
        toastError(
          'ไม่พบโปรเจกต์ปลายทางในฐานข้อมูล',
          'โปรเจกต์ที่เลือกอาจยังไม่ได้บันทึกลงฐานข้อมูลหรือถูกลบไปแล้ว กรุณาเลือกโปรเจกต์อื่นหรือกดตั้งค่าโปรเจกต์กลางใหม่'
        );
        return;
      }

      let createdExpenseId: string | null = null;
      const performExpenseWrite = async () => {
        if (editingExpense) {
          await updateDoc(doc(db, 'expenses', editingExpense.id), payload);
        } else {
          const ref = await addDoc(collection(db, 'expenses'), {
            ...createPayload,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          createdExpenseId = ref.id;
        }
      };

      try {
        await performExpenseWrite();
      } catch (writeErr) {
        const errCode = (writeErr as { code?: string })?.code || '';
        const errMsg = writeErr instanceof Error ? writeErr.message : String(writeErr || '');
        if (
          (errCode === 'permission-denied' || errMsg.toLowerCase().includes('permission')) &&
          auth.currentUser
        ) {
          try {
            await auth.currentUser.getIdToken(true);
            await performExpenseWrite();
          } catch (retryErr) {
            throw retryErr;
          }
        } else {
          throw writeErr;
        }
      }

      let syncedUrgentBack = false;
      let syncBackWarning = '';
      const isAdminUser = Boolean(
        auth.currentUser?.email === 'jaikladigital@gmail.com' && auth.currentUser?.emailVerified
      );
      if (editingExpense && isAdminUser && urgentRequests.length > 0) {
        const updatedExpenseSnapshot: Expense = {
          ...editingExpense,
          ...payload,
        } as Expense;
        const linkedUrgent = findMatchedUrgentRequestForExpense(
          updatedExpenseSnapshot,
          urgentRequests
        );
        if (linkedUrgent) {
          try {
            await syncExpenseToUrgentRequest(updatedExpenseSnapshot, linkedUrgent);
            syncedUrgentBack = true;
          } catch (syncErr) {
            logFirestoreError(syncErr, OperationType.UPDATE, `urgent_requests/${linkedUrgent.id}`);
            const friendlySync = formatFriendlyAccountingError(syncErr, {
              actionLabel: 'ซิงก์ข้อมูลกลับไปคำขอเบิกด่วน',
              targetCollection: 'urgent_requests',
            });
            syncBackWarning = friendlySync.message;
          }
        }
      }

      if (syncBackWarning) {
        toastError(
          'อัปเดตรายจ่ายแล้ว แต่ยังซิงก์กลับไปคำขอเบิกด่วนไม่สำเร็จ',
          syncBackWarning
        );
      } else {
        toastSuccess(
          editingExpense
            ? syncedUrgentBack
              ? 'อัปเดตรายจ่ายและซิงก์ข้อมูลคำขอเบิกด่วนให้ตรงกันเรียบร้อย'
              : 'อัปเดตรายการรายจ่ายและยอด VAT เรียบร้อย'
            : 'บันทึกรายจ่ายเข้าโปรเจกต์เรียบร้อย'
        );
      }
      rememberVendorEntry({
        name: supplierName,
        taxId: form.supplierTaxId,
        address: form.supplierAddress,
        entityType: form.payeeEntityType,
        categoryId: form.categoryId,
        categoryName: form.categoryName,
        supplierId: form.supplierId,
      });
      if (createdExpenseId && pendingDriveFileIdRef.current) {
        const linkedFileId = pendingDriveFileIdRef.current;
        pendingDriveFileIdRef.current = null;
        try {
          await updateDoc(doc(db, 'drive_tax_invoices', linkedFileId), {
            matchStatus: 'linked',
            matchedExpenseId: createdExpenseId,
            matchConfidence: 100,
            updatedAt: serverTimestamp(),
          });
        } catch (linkErr) {
          console.warn('Could not mark drive_tax_invoices as linked:', linkedFileId, linkErr);
        }
      }

      setEditingExpense(null);
      setShowModal(false);
    } catch (error) {
      logFirestoreError(
        error,
        editingExpense ? OperationType.UPDATE : OperationType.CREATE,
        editingExpense ? `expenses/${editingExpense.id}` : 'expenses'
      );
      const diagResult = lastAttemptedPayload
        ? await diagnoseExpensePermissionFailure(lastAttemptedPayload, {
            isUpdate: Boolean(editingExpense),
            error,
          })
        : {};
      const friendly = formatFriendlyAccountingError(error, {
        actionLabel: editingExpense ? 'บันทึกการแก้ไขรายจ่าย' : 'บันทึกรายจ่าย',
        targetCollection: 'expenses',
        projectExistsInDb: diagResult.projectExistsOnServer ?? projectExistsInDb,
        diagnosticDetail: diagResult.diagnosticDetail,
      });
      toastError(friendly.title, friendly.message);
    }
  };

  const handleOpen50Tawi = async (exp: Expense) => {
    if (!exp.wht50TawiIssued || !exp.wht50TawiNo) {
      const newNo = generate50TawiNumber(expenses);
      try {
        await updateDoc(doc(db, 'expenses', exp.id), {
          wht50TawiNo: newNo,
          wht50TawiIssued: true,
          updatedAt: serverTimestamp(),
        });
        setSelected50TawiExpense({ ...exp, wht50TawiNo: newNo, wht50TawiIssued: true });
      } catch (error) {
        logFirestoreError(error, OperationType.UPDATE, `expenses/${exp.id}`);
        const friendly = formatFriendlyAccountingError(error, {
          actionLabel: 'ออกเลขที่หนังสือรับรอง 50 ทวิ',
          targetCollection: 'expenses',
        });
        toastError(friendly.title, friendly.message);
      }
    } else {
      setSelected50TawiExpense(exp);
    }
  };

  const handleDeleteExpense = async (exp: Expense) => {
    if (deletingExpenseId) return;
    const linkedUrgent = urgentRequests.find(
      (r) =>
        (r.importedExpenseId || '').trim() === exp.id ||
        (exp.emergencyVoucherNo &&
          r.voucherNo.trim().toUpperCase() === exp.emergencyVoucherNo.trim().toUpperCase())
    );
    const ok = await confirmDeleteExpenseItem({
      badgeText: exp.emergencyVoucherNo || exp.eventName || 'EXPENSE',
      title: exp.description || exp.eventName || 'รายการรายจ่าย',
      subtitle: `${exp.supplierName} · ${formatShortDate(exp.paymentDate)}`,
      amountText: `฿${formatTHB(exp.netPaid)}`,
      extraNote: linkedUrgent
        ? `รายการนี้เชื่อมกับคำขอเบิกด่วน ${linkedUrgent.voucherNo} — หากลบออก ระบบจะปรับสถานะคำขอดังกล่าวกลับเป็น "รอตรวจสอบ" โดยอัตโนมัติ`
        : undefined,
    });
    if (!ok) return;

    setDeletingExpenseId(exp.id);
    try {
      await deleteDoc(doc(db, 'expenses', exp.id));
      if (linkedUrgent) {
        await safeUpdateUrgentRequestDoc(linkedUrgent.id, linkedUrgent, {
          status: 'pending_review',
          importedExpenseId: '',
        }).catch(() => {});
      }
      toastSuccess('ลบรายการรายจ่ายเรียบร้อยแล้ว');
    } catch (error) {
      logFirestoreError(error, OperationType.DELETE, `expenses/${exp.id}`);
      const friendly = formatFriendlyAccountingError(error, {
        actionLabel: 'ลบรายการรายจ่าย',
        targetCollection: 'expenses',
      });
      toastError(friendly.title, friendly.message);
    } finally {
      setDeletingExpenseId(null);
    }
  };

  return (
    <div className="space-y-5 sm:space-y-6 animate-figma-in">
      <div className="flex flex-col items-center text-center gap-3 pb-1">
        <div className="min-w-0 max-w-2xl px-1">
          <h1 className="thai-heading thai-title-center font-bold text-slate-900 m-0">
            <ThaiText text="บันทึกรายจ่ายและออก 50 ทวิ" />
          </h1>
          <p className="thai-subtitle mt-1.5 mb-0">
            <ThaiText text="บันทึกรายจ่ายผูกโปรเจกต์หรือค่าใช้จ่ายบริษัท พร้อมสแกนใบเสร็จอัตโนมัติและออกหนังสือรับรอง 50 ทวิ" />
          </p>
        </div>

        <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-center justify-center gap-2 w-full sm:w-auto">
          {onOpenEmergencyTab && (
            <button
              type="button"
              onClick={onOpenEmergencyTab}
              className="figma-btn col-span-2 sm:col-span-1 inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs sm:text-sm font-semibold text-rose-700 bg-rose-50 border border-rose-200 rounded-xl hover:bg-rose-100 whitespace-nowrap"
            >
              <AlertTriangle className="w-4 h-4 shrink-0" />
              เบิกจ่ายฉุกเฉิน (LINE)
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              if (customers.length === 0) {
                toastError('กรุณาเพิ่มลูกค้าก่อนสร้างโปรเจกต์');
                return;
              }
              setQuickProjForm({
                eventName: '',
                customerId: customers[0].id,
                durationStart: getTodayISO(),
                durationEnd: getTodayISO(),
              });
              setShowQuickProjModal(true);
            }}
            className="figma-btn inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs sm:text-sm font-semibold text-slate-700 bg-white border border-slate-300 rounded-xl hover:bg-slate-50 whitespace-nowrap"
          >
            <Plus className="w-4 h-4 shrink-0" />
            สร้างโปรเจกต์ใหม่
          </button>
          {!overheadReadiness.isFullyReady && (
            <button
              type="button"
              disabled={settingUpOverhead}
              onClick={() => handleSetupOverheadInfrastructure()}
              className="figma-btn col-span-2 sm:col-span-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs sm:text-sm font-semibold text-indigo-800 bg-indigo-50 border border-indigo-200 rounded-xl hover:bg-indigo-100 whitespace-nowrap"
            >
              <Building2 className="w-4 h-4 shrink-0" />
              {settingUpOverhead ? 'กำลังสร้าง...' : 'ตั้งค่าโปรเจกต์กลางบริษัท'}
            </button>
          )}
          <button
            type="button"
            onClick={openAddExpense}
            className="figma-btn inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs sm:text-sm font-semibold text-white bg-slate-900 rounded-xl hover:bg-slate-800 whitespace-nowrap"
          >
            <Receipt className="w-4 h-4 shrink-0" />
            บันทึกรายจ่ายใหม่
          </button>
        </div>
      </div>

      {/* Sub-Tab Switcher: Expenses Ledger / VAT P.P.30 Audit / WHT PND3-53 Audit / Drive PDF Tax Invoices */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 w-full">
        <button
          type="button"
          onClick={() => setSubTab('list')}
          className={`min-h-[44px] px-3.5 py-2 text-xs sm:text-sm font-semibold rounded-xl border transition-colors inline-flex items-center justify-center gap-2 whitespace-nowrap ${
            subTab === 'list'
              ? 'bg-slate-900 text-white border-slate-900 shadow-xs'
              : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
          }`}
        >
          <Receipt className="w-4 h-4 shrink-0" />
          รายการรายจ่ายทั้งหมด ({filteredExpenses.length})
        </button>
        <button
          type="button"
          onClick={() => setSubTab('vat_audit')}
          className={`min-h-[44px] px-3.5 py-2 text-xs sm:text-sm font-semibold rounded-xl border transition-colors inline-flex items-center justify-center gap-2 whitespace-nowrap ${
            subTab === 'vat_audit'
              ? 'bg-slate-900 text-white border-slate-900 shadow-xs'
              : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
          }`}
        >
          <ShieldCheck className="w-4 h-4 shrink-0" />
          ตรวจเช็ก VAT ซื้อและ ภ.พ.30
        </button>
        <button
          type="button"
          onClick={() => setSubTab('wht_audit')}
          className={`min-h-[44px] px-3.5 py-2 text-xs sm:text-sm font-semibold rounded-xl border transition-colors inline-flex items-center justify-center gap-2 whitespace-nowrap ${
            subTab === 'wht_audit'
              ? 'bg-slate-900 text-white border-slate-900 shadow-xs'
              : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
          }`}
        >
          <ClipboardCheck className="w-4 h-4 shrink-0" />
          ตรวจเช็กและยื่น ภ.ง.ด. 3 / 53
        </button>
        {(() => {
          const driveErrorCount = driveTaxInvoices.filter(
            (r) => r.matchStatus === 'scan_error'
          ).length;
          const drivePendingCount = driveTaxInvoices.filter(
            (r) => r.matchStatus !== 'linked'
          ).length;
          return (
            <button
              type="button"
              onClick={() => setSubTab('drive_tax_invoices')}
              className={`min-h-[44px] px-3.5 py-2 text-xs sm:text-sm font-semibold rounded-xl border transition-colors inline-flex items-center justify-center gap-2 whitespace-nowrap ${
                subTab === 'drive_tax_invoices'
                  ? 'bg-slate-900 text-white border-slate-900 shadow-xs'
                  : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
              }`}
            >
              <FolderOpen className="w-4 h-4 shrink-0" />
              <span>ใบกำกับภาษี PDF (Drive)</span>
              {drivePendingCount > 0 && (
                <span
                  title={
                    driveErrorCount > 0
                      ? `มีไฟล์รอตรวจ ${drivePendingCount} ไฟล์ (สแกนไม่สำเร็จ ${driveErrorCount} ไฟล์)`
                      : `มีไฟล์รอเชื่อมโยง/ตรวจสอบ ${drivePendingCount} ไฟล์`
                  }
                  className={`px-1.5 py-0.5 text-[10px] font-bold font-mono-num rounded-full leading-none ${
                    driveErrorCount > 0
                      ? subTab === 'drive_tax_invoices'
                        ? 'bg-rose-400 text-slate-950'
                        : 'bg-rose-100 text-rose-800 border border-rose-300'
                      : subTab === 'drive_tax_invoices'
                        ? 'bg-amber-400 text-slate-950'
                        : 'bg-amber-100 text-amber-800 border border-amber-300'
                  }`}
                >
                  {drivePendingCount}
                </span>
              )}
            </button>
          );
        })()}
      </div>

      {subTab === 'list' ? (
        <>
          {/* Filter, Multi-Level Date (Year/Month/Day), Sort, Grouping & Export */}
          <div className="space-y-3">
            <LedgerFilterGroupBar
              search={search}
              onSearchChange={setSearch}
              searchPlaceholder="ค้นหารายการ, ร้านค้า, ผู้เบิก, โปรเจกต์, เลขที่ ECV..."
              dateFilter={dateFilter}
              onDateFilterChange={setDateFilter}
              availableYears={availableExpenseDateChoices.years}
              availableMonths={availableExpenseDateChoices.months}
              sortBy={sortBy}
              onSortByChange={setSortBy}
              groupBy={groupBy}
              onGroupByChange={(g) => {
                setGroupBy(g);
                setCollapsedGroups({});
              }}
              groupOptions={DEFAULT_EXPENSES_GROUP_OPTIONS}
              extraFilters={[
                {
                  id: 'expense-project',
                  label: 'โปรเจกต์ / Event',
                  value: filterProjectId,
                  onChange: setFilterProjectId,
                  minWidthClass: 'lg:min-w-[195px]',
                  options: [
                    { value: 'all', label: `ทุกโปรเจกต์ / Event (${projects.length})` },
                    ...projects.map((p) => ({ value: p.id, label: p.eventName })),
                  ],
                },
                {
                  id: 'expense-category',
                  label: 'ประเภทค่าใช้จ่าย',
                  value: filterCategory,
                  onChange: setFilterCategory,
                  minWidthClass: 'lg:min-w-[195px]',
                  options: expenseCategoryFilterOptions,
                },
                {
                  id: 'expense-vat',
                  label: 'สถานะ VAT ซื้อ',
                  value: filterVatTreatment,
                  onChange: (val) => setFilterVatTreatment(val as 'all' | VatTreatment),
                  minWidthClass: 'lg:min-w-[180px]',
                  options: [
                    { value: 'all', label: 'ทุกสถานะ VAT ซื้อ' },
                    { value: 'deductible', label: 'VAT เคลมได้ (ภ.พ.30)' },
                    { value: 'non_deductible', label: 'VAT ต้องห้าม (รวมจ่าย)' },
                    { value: 'none', label: 'ไม่มี VAT (0%)' },
                  ],
                },
              ]}
              totalRawCount={expenses.length}
              filteredCount={filteredExpenses.length}
              filteredNetTotal={totals.netPaid}
              groupCount={groupedExpenses.length}
              allCollapsed={
                groupBy !== 'none' &&
                groupedExpenses.length > 0 &&
                groupedExpenses.every((g) => Boolean(collapsedGroups[g.key]))
              }
              onToggleCollapseAll={() => {
                const allCurCollapsed = groupedExpenses.every((g) =>
                  Boolean(collapsedGroups[g.key])
                );
                const next: Record<string, boolean> = {};
                if (!allCurCollapsed) {
                  for (const g of groupedExpenses) next[g.key] = true;
                }
                setCollapsedGroups(next);
              }}
              hasActiveFilters={expensesHasActiveFilters}
              onResetFilters={resetExpensesFilters}
              onExportExcel={() =>
                exportFilteredExpensesExcel(sortedFlatExpenses, company, {
                  filePrefix: 'Jaikla_Expenses',
                  sheetName: 'Expenses Ledger',
                  periodNote:
                    dateFilter.exactDate ||
                    (dateFilter.month !== 'all'
                      ? dateFilter.month
                      : dateFilter.year !== 'all'
                        ? `ปี ${dateFilter.year}`
                        : 'ทั้งหมด'),
                })
              }
            />

            {/* Tax & Accounting Summary Strip */}
            <div className="figma-card px-4 py-3 grid grid-cols-2 sm:grid-cols-3 lg:flex lg:flex-wrap items-center gap-x-5 gap-y-2 text-xs font-mono-num">
              <div>
                <span className="text-slate-500">มูลค่าก่อน VAT: </span>
                <strong className="text-slate-900">฿{formatTHB(totals.preVatBase)}</strong>
              </div>
              <div>
                <span className="text-slate-500">VAT ซื้อเคลม (ภ.พ.30): </span>
                <strong className="text-emerald-700">฿{formatTHB(totals.vat)}</strong>
              </div>
              <div>
                <span className="text-slate-500">VAT ต้องห้าม (รวมจ่ายแล้ว): </span>
                <strong className="text-amber-700">฿{formatTHB(totals.nonDeductibleVat)}</strong>
              </div>
              <div>
                <span className="text-slate-500">ค่าใช้จ่ายลงบัญชี: </span>
                <strong className="text-slate-900">฿{formatTHB(totals.amount)}</strong>
              </div>
              <div>
                <span className="text-slate-500">WHT หักไว้: </span>
                <strong className="text-amber-700">฿{formatTHB(totals.wht)}</strong>
              </div>
              <div>
                <span className="text-slate-500">จ่ายสุทธิ: </span>
                <strong className="text-rose-700">฿{formatTHB(totals.netPaid)}</strong>
              </div>
            </div>
          </div>

          {/* Expenses Table (Tablet/Desktop) & Card List (Mobile) */}
          <div className="figma-card overflow-hidden">
            {/* Mobile Card List */}
            <div className="md:hidden divide-y divide-slate-200">
              {filteredExpenses.length === 0 ? (
                <div className="text-center py-10 px-4 text-sm text-slate-500 space-y-2.5">
                  <Receipt className="w-8 h-8 mx-auto text-slate-300" />
                  <div>
                    {expenses.length === 0
                      ? 'ยังไม่มีรายการรายจ่ายโครงการ'
                      : 'ไม่พบรายการรายจ่ายตามเงื่อนไขที่กรอง'}
                  </div>
                  {expensesHasActiveFilters && (
                    <button
                      type="button"
                      onClick={resetExpensesFilters}
                      className="btn btn-sm btn-outline-secondary inline-flex items-center gap-1"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      ล้างตัวกรอง
                    </button>
                  )}
                </div>
              ) : (
                groupedExpenses.map((group) => {
                  const isCollapsed = groupBy !== 'none' && Boolean(collapsedGroups[group.key]);
                  const groupAlerts = buildExpenseGroupAlerts(group.items, suppliers);
                  return (
                    <React.Fragment key={group.key}>
                      {groupBy !== 'none' && (
                        <div className="bg-slate-100/90 px-4 py-2.5">
                          <LedgerGroupHeaderContent
                            groupBy={groupBy}
                            title={group.title}
                            itemCount={group.items.length}
                            totalNet={group.totalNet}
                            alerts={groupAlerts}
                            collapsed={isCollapsed}
                            onToggle={() =>
                              setCollapsedGroups((prev) => ({
                                ...prev,
                                [group.key]: !prev[group.key],
                              }))
                            }
                          />
                        </div>
                      )}
                      {!isCollapsed &&
                        group.items.map((e) => {
                          const audit = auditExpenseWht(e, suppliers);
                          const vb = resolveExpenseVatBreakdown(e);
                          const inferredCat = inferExpenseCategoryLabel({
                            categoryName: e.categoryName,
                            description: e.description,
                            vendorName: e.supplierName,
                            projectName: e.eventName,
                          });
                          return (
                            <div key={e.id} className="p-4 space-y-2.5">
                              <div className="flex items-start justify-between gap-2">
                                <div className="min-w-0">
                                  <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-500 font-mono-num">
                                    <span>{formatShortDate(e.paymentDate)}</span>
                                    {e.isEmergencyCash && (
                                      <span className="text-[10.5px] font-bold px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200">
                                        เงินสดฉุกเฉิน {e.emergencyVoucherNo || ''}
                                      </span>
                                    )}
                                  </div>
                                  <div className="font-semibold text-sm text-slate-900 thai-prose mt-0.5">
                                    {formatThaiLineBreaks(e.eventName)}
                                  </div>
                                  <div className="text-[11px] text-slate-500 mt-0.5">
                                    หมวดหมู่: {inferredCat}
                                  </div>
                                  <div className="text-xs text-slate-600 thai-prose">
                                    {formatThaiLineBreaks(e.description)}
                                  </div>
                                </div>
                                <div className="text-end shrink-0 font-mono-num">
                                  <div className="text-xs text-slate-500">จ่ายสุทธิ</div>
                                  <div className="text-base font-bold text-slate-900">
                                    ฿{formatTHB(e.netPaid)}
                                  </div>
                                </div>
                              </div>

                              <div className="text-xs text-slate-600 bg-slate-50 rounded-lg p-2.5 border border-slate-100 space-y-1.5">
                                <div className="font-medium text-slate-800 thai-prose">
                                  {formatThaiLineBreaks(e.supplierName)}
                                </div>
                                <div className="text-[11px] text-slate-500">
                                  {audit.entityType === 'individual' ? 'บุคคลธรรมดา' : 'นิติบุคคล'} ·{' '}
                                  {e.whtAmount > 0
                                    ? audit.formType === 'PND3'
                                      ? 'ภ.ง.ด. 3'
                                      : audit.formType === 'PND1'
                                        ? 'ภ.ง.ด. 1'
                                        : 'ภ.ง.ด. 53'
                                    : 'ไม่หัก WHT'}{' '}
                                  · Tax: {e.supplierTaxId || '-'}
                                </div>
                                <div className="grid grid-cols-3 gap-2 pt-1.5 border-t border-slate-200/70 font-mono-num text-[11px]">
                                  <div>
                                    <span className="text-slate-500 block">
                                      {vb.treatment === 'non_deductible' ? 'ฐานก่อน VAT' : 'ก่อนภาษี'}
                                    </span>
                                    <span className="font-semibold text-slate-900">
                                      ฿{formatTHB(vb.baseBeforeVat)}
                                    </span>
                                  </div>
                                  <div>
                                    <span className="text-slate-500 block">
                                      {vb.treatment === 'non_deductible'
                                        ? 'VAT ต้องห้าม'
                                        : vb.treatment === 'deductible'
                                          ? `VAT (${vb.effectiveVatRate}%)`
                                          : 'VAT'}
                                    </span>
                                    {vb.treatment === 'non_deductible' ? (
                                      <span className="font-semibold text-amber-800">
                                        +฿{formatTHB(vb.nonDeductibleVat)}
                                      </span>
                                    ) : vb.treatment === 'deductible' ? (
                                      <span className="font-semibold text-emerald-700">
                                        ฿{formatTHB(vb.claimableVat)}
                                      </span>
                                    ) : (
                                      <span className="font-semibold text-slate-500">฿0.00</span>
                                    )}
                                  </div>
                                  <div>
                                    <span className="text-slate-500 block">WHT ({e.whtRate}%)</span>
                                    <span className="font-semibold text-amber-700">
                                      -฿{formatTHB(e.whtAmount)}
                                    </span>
                                  </div>
                                </div>
                                {vb.treatment === 'non_deductible' && (
                                  <div className="text-[11px] text-amber-900 bg-amber-50 border border-amber-200 rounded px-2 py-1 font-mono-num">
                                    ลงบัญชีรวม ฿{formatTHB(e.amount)} (รวม VAT ต้องห้ามแล้ว · เคลม ภ.พ.30: ฿0.00)
                                  </div>
                                )}
                                {vb.treatment === 'deductible' && (
                                  <div className="text-[11px] text-emerald-800 bg-emerald-50 border border-emerald-200 rounded px-2 py-1 font-mono-num">
                                    เคลมภาษีซื้อ ภ.พ.30 ได้: ฿{formatTHB(vb.claimableVat)}
                                  </div>
                                )}
                              </div>

                              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  {e.receiptUrl && (
                                    <button
                                      type="button"
                                      onClick={() => setPreviewReceiptUrl(e.receiptUrl!)}
                                      className="btn btn-sm btn-outline-secondary inline-flex items-center gap-1"
                                    >
                                      <ImageIcon className="w-3.5 h-3.5" />
                                      {e.scanPageCount && e.scanPageCount > 1
                                        ? `ดูสแกน (${e.scanPageCount} หน้า)`
                                        : 'ดูรูป'}
                                    </button>
                                  )}
                                  {e.extraPhotoUrl && (
                                    <button
                                      type="button"
                                      onClick={() => setPreviewReceiptUrl(e.extraPhotoUrl!)}
                                      className="btn btn-sm btn-outline-secondary inline-flex items-center gap-1"
                                    >
                                      <ImageIcon className="w-3.5 h-3.5" />
                                      รูปเพิ่มเติม
                                    </button>
                                  )}
                                  {e.scanFileUrl && (
                                    <a
                                      href={e.scanFileUrl}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="text-xs font-semibold text-blue-700 hover:underline px-1.5"
                                    >
                                      ไฟล์สแกนต้นฉบับ
                                    </a>
                                  )}
                                  {e.isEmergencyCash && (
                                    <button
                                      type="button"
                                      onClick={() => setSelectedEmergencyVoucher(e)}
                                      className="btn btn-sm btn-outline-danger inline-flex items-center gap-1"
                                    >
                                      <Printer className="w-3.5 h-3.5" />
                                      ใบเบิกฉุกเฉิน
                                    </button>
                                  )}
                                  {e.whtAmount > 0 && (
                                    <button
                                      type="button"
                                      onClick={() => handleOpen50Tawi(e)}
                                      className="btn btn-sm btn-outline-primary inline-flex items-center gap-1"
                                    >
                                      <FileText className="w-3.5 h-3.5" />
                                      {e.wht50TawiIssued ? e.wht50TawiNo : 'ออก 50 ทวิ'}
                                    </button>
                                  )}
                                </div>
                                <div className="flex items-center gap-1.5 ms-auto">
                                  <button
                                    type="button"
                                    onClick={() => openEditExpense(e)}
                                    className="btn btn-sm btn-light border text-slate-700 inline-flex items-center gap-1"
                                    aria-label="แก้ไขรายการ"
                                  >
                                    <Edit3 className="w-3.5 h-3.5" />
                                    แก้ไข
                                  </button>
                                  <button
                                    type="button"
                                    disabled={deletingExpenseId === e.id}
                                    onClick={() => handleDeleteExpense(e)}
                                    className="btn btn-sm btn-outline-danger inline-flex items-center gap-1 whitespace-nowrap font-medium disabled:opacity-50"
                                    aria-label={`ลบรายการ ${e.description}`}
                                  >
                                    <Trash2 className="w-3.5 h-3.5 shrink-0" />
                                    <span>{deletingExpenseId === e.id ? 'กำลังลบ...' : 'ลบ'}</span>
                                  </button>
                                </div>
                              </div>
                            </div>
                          );
                        })}
                    </React.Fragment>
                  );
                })
              )}
            </div>

            {/* Tablet & Desktop Table */}
            <div className="hidden md:block table-responsive">
              <table className="table table-hover align-middle mb-0 text-sm">
                <thead className="table-light">
                  <tr>
                    <th className="px-4 py-3">วันที่จ่าย</th>
                    <th className="px-4 py-3">โปรเจกต์ / หมวดหมู่ / รายละเอียด</th>
                    <th className="px-4 py-3">ผู้รับเงิน / แบบ ภ.ง.ด.</th>
                    <th className="px-4 py-3 text-end">ยอดลงบัญชี / ฐานภาษี</th>
                    <th className="px-4 py-3 text-end">VAT / WHT</th>
                    <th className="px-4 py-3 text-end">จ่ายสุทธิ</th>
                    <th className="px-4 py-3 text-center">หลักฐาน / สแกน</th>
                    <th className="px-4 py-3 text-end">50 ทวิ / จัดการ</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredExpenses.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="text-center py-10 text-slate-500">
                        <div className="space-y-2.5">
                          <div>
                            {expenses.length === 0
                              ? 'ยังไม่มีรายการรายจ่ายโครงการ'
                              : 'ไม่พบรายการรายจ่ายตามเงื่อนไขที่กรอง'}
                          </div>
                          {expensesHasActiveFilters && (
                            <button
                              type="button"
                              onClick={resetExpensesFilters}
                              className="btn btn-sm btn-outline-secondary inline-flex items-center gap-1"
                            >
                              <RotateCcw className="w-3.5 h-3.5" />
                              ล้างตัวกรอง
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ) : (
                    groupedExpenses.map((group) => {
                      const isCollapsed = groupBy !== 'none' && Boolean(collapsedGroups[group.key]);
                      const groupAlerts = buildExpenseGroupAlerts(group.items, suppliers);
                      return (
                        <React.Fragment key={group.key}>
                          {groupBy !== 'none' && (
                            <tr className="bg-slate-100/90 border-y border-slate-200">
                              <td colSpan={8} className="px-4 py-2.5">
                                <LedgerGroupHeaderContent
                                  groupBy={groupBy}
                                  title={group.title}
                                  itemCount={group.items.length}
                                  totalNet={group.totalNet}
                                  alerts={groupAlerts}
                                  collapsed={isCollapsed}
                                  onToggle={() =>
                                    setCollapsedGroups((prev) => ({
                                      ...prev,
                                      [group.key]: !prev[group.key],
                                    }))
                                  }
                                />
                              </td>
                            </tr>
                          )}
                          {!isCollapsed &&
                            group.items.map((e) => {
                              const audit = auditExpenseWht(e, suppliers);
                              const vb = resolveExpenseVatBreakdown(e);
                              const inferredCat = inferExpenseCategoryLabel({
                                categoryName: e.categoryName,
                                description: e.description,
                                vendorName: e.supplierName,
                                projectName: e.eventName,
                              });
                              return (
                                <tr key={e.id}>
                                  <td className="px-4 py-3 font-mono-num text-xs text-slate-600">
                                    {formatShortDate(e.paymentDate)}
                                  </td>
                                  <td className="px-4 py-3 wrap-cell">
                                    <div className="font-semibold text-slate-900 thai-prose flex flex-wrap items-center gap-1.5">
                                      <span>{formatThaiLineBreaks(e.eventName)}</span>
                                      {e.isEmergencyCash && (
                                        <span className="text-[10.5px] font-bold px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200">
                                          เงินสดฉุกเฉิน {e.emergencyVoucherNo || ''}
                                        </span>
                                      )}
                                    </div>
                                    <div className="text-[11px] text-slate-500">{inferredCat}</div>
                                    <div className="text-xs text-slate-600 thai-prose">
                                      {formatThaiLineBreaks(e.description)}
                                    </div>
                                  </td>
                                  <td className="px-4 py-3 wrap-cell">
                                    <div className="text-slate-800 font-medium thai-prose">
                                      {formatThaiLineBreaks(e.supplierName)}
                                    </div>
                                    <div className="text-xs text-slate-500">
                                      {audit.entityType === 'individual' ? 'บุคคลธรรมดา' : 'นิติบุคคล'} ·{' '}
                                      {e.whtAmount > 0
                                        ? audit.formType === 'PND3'
                                          ? 'ภ.ง.ด. 3'
                                          : audit.formType === 'PND1'
                                            ? 'ภ.ง.ด. 1'
                                            : 'ภ.ง.ด. 53'
                                        : 'ไม่หัก WHT'}{' '}
                                      · Tax: {e.supplierTaxId || '-'}
                                    </div>
                                  </td>
                                  <td className="px-4 py-3 text-end font-mono-num">
                                    <div className="font-semibold text-slate-900">
                                      ฿{formatTHB(e.amount)}
                                    </div>
                                    {vb.treatment === 'non_deductible' && (
                                      <div className="text-[11px] text-slate-500">
                                        ก่อน VAT ฿{formatTHB(vb.baseBeforeVat)}
                                      </div>
                                    )}
                                  </td>
                                  <td className="px-4 py-3 text-end font-mono-num text-xs">
                                    {vb.treatment === 'deductible' ? (
                                      <div className="text-emerald-700 font-semibold">
                                        VAT เคลม: ฿{formatTHB(vb.claimableVat)}
                                      </div>
                                    ) : vb.treatment === 'non_deductible' ? (
                                      <div className="text-amber-800">
                                        VAT ต้องห้าม: ฿{formatTHB(vb.nonDeductibleVat)}
                                        <div className="text-[10.5px] text-slate-500">
                                          (เคลม ภ.พ.30: ฿0.00)
                                        </div>
                                      </div>
                                    ) : (
                                      <div className="text-slate-500">VAT: ฿0.00</div>
                                    )}
                                    <div className="text-amber-700">
                                      WHT ({e.whtRate}%): -฿{formatTHB(e.whtAmount)}
                                    </div>
                                  </td>
                                  <td className="px-4 py-3 text-end font-mono-num font-bold text-slate-900">
                                    ฿{formatTHB(e.netPaid)}
                                  </td>
                                  <td className="px-4 py-3 text-center">
                                    {e.receiptUrl || e.extraPhotoUrl || e.scanFileUrl ? (
                                      <div className="inline-flex flex-col items-center gap-1">
                                        {e.receiptUrl && (
                                          <button
                                            type="button"
                                            onClick={() => setPreviewReceiptUrl(e.receiptUrl!)}
                                            className="btn btn-sm btn-outline-secondary inline-flex items-center gap-1 whitespace-nowrap"
                                          >
                                            <ImageIcon className="w-3.5 h-3.5" />
                                            {e.scanPageCount && e.scanPageCount > 1
                                              ? `ดูสแกน (${e.scanPageCount} หน้า)`
                                              : 'ดูรูป'}
                                          </button>
                                        )}
                                        {e.extraPhotoUrl && (
                                          <button
                                            type="button"
                                            onClick={() => setPreviewReceiptUrl(e.extraPhotoUrl!)}
                                            className="btn btn-sm btn-link text-decoration-none p-0 text-[11px]"
                                          >
                                            + รูปเพิ่มเติม
                                          </button>
                                        )}
                                        {e.scanFileUrl && (
                                          <a
                                            href={e.scanFileUrl}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="text-[11px] font-semibold text-blue-700 hover:underline"
                                          >
                                            ไฟล์สแกนต้นฉบับ
                                          </a>
                                        )}
                                      </div>
                                    ) : (
                                      <span className="text-xs text-slate-400">ไม่มีรูป</span>
                                    )}
                                  </td>
                                  <td className="px-4 py-3 text-end">
                                    <div className="inline-flex items-center gap-1.5">
                                      {e.isEmergencyCash && (
                                        <button
                                          type="button"
                                          onClick={() => setSelectedEmergencyVoucher(e)}
                                          className="btn btn-sm btn-outline-danger inline-flex items-center gap-1 whitespace-nowrap"
                                        >
                                          <Printer className="w-3.5 h-3.5" />
                                          ใบเบิกฉุกเฉิน
                                        </button>
                                      )}
                                      {e.whtAmount > 0 && (
                                        <button
                                          type="button"
                                          onClick={() => handleOpen50Tawi(e)}
                                          className="btn btn-sm btn-outline-primary inline-flex items-center gap-1 whitespace-nowrap"
                                        >
                                          <FileText className="w-3.5 h-3.5" />
                                          {e.wht50TawiIssued ? e.wht50TawiNo : 'ออก 50 ทวิ'}
                                        </button>
                                      )}
                                      <button
                                        type="button"
                                        onClick={() => openEditExpense(e)}
                                        className="btn btn-sm btn-light border text-slate-700"
                                        title="แก้ไขรายจ่าย / ปรับยอด VAT"
                                      >
                                        <Edit3 className="w-3.5 h-3.5" />
                                      </button>
                                      <button
                                        type="button"
                                        disabled={deletingExpenseId === e.id}
                                        onClick={() => handleDeleteExpense(e)}
                                        className="btn btn-sm btn-outline-danger inline-flex items-center gap-1 whitespace-nowrap font-medium disabled:opacity-50"
                                        title="ลบรายการรายจ่ายนี้"
                                        aria-label={`ลบรายการ ${e.description}`}
                                      >
                                        <Trash2 className="w-3.5 h-3.5 shrink-0" />
                                        <span>{deletingExpenseId === e.id ? 'กำลังลบ...' : 'ลบ'}</span>
                                      </button>
                                    </div>
                                  </td>
                                </tr>
                              );
                            })}
                        </React.Fragment>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      ) : subTab === 'vat_audit' ? (
        /* Input VAT & P.P.30 Reconciliation View */
        (() => {
          const vatSummary = buildMonthlyVatSummary(vatPeriod, documents, expenses);
          const availableVatMonths = Array.from(
            new Set([
              getMonthYearFromDate(getTodayISO()),
              ...expenses.map((e) => e.monthYear).filter(Boolean),
              ...documents
                .filter((d) => d.status !== 'cancelled' && d.type !== 'QT' && d.docDate)
                .map((d) => d.docDate.slice(0, 7)),
            ])
          ).sort((a, b) => b.localeCompare(a));

          return (
            <div className="space-y-4">
              {/* Period Selector + Excel Export */}
              <div className="figma-card p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2.5">
                  <label className="text-xs font-bold text-slate-700 m-0 whitespace-nowrap">
                    งวดรายงานภาษีซื้อ (ภ.พ.30):
                  </label>
                  <select
                    className="form-select form-select-sm w-auto font-mono-num"
                    value={vatPeriod}
                    onChange={(e) => setVatPeriod(e.target.value)}
                  >
                    <option value="ALL">รวมทุกเดือนทั้งหมด ({expenses.length} รายการ)</option>
                    {availableVatMonths.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    exportVatPurchaseReportExcel(vatPeriod, expenses, documents, company)
                  }
                  className="btn btn-sm btn-outline-primary inline-flex items-center justify-center gap-1.5 whitespace-nowrap"
                >
                  <FileSpreadsheet className="w-4 h-4" />
                  Export รายงานภาษีซื้อ ภ.พ.30 (.xlsx)
                </button>
              </div>

              {/* 4 VAT KPI Summary Cards */}
              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3.5">
                <div className="figma-card p-4 border-t-2 border-t-blue-700">
                  <div className="text-xs font-medium text-slate-500">ภาษีขาย (Output VAT ภ.พ.30)</div>
                  <div className="text-xl font-bold font-mono-num text-blue-700 mt-1">
                    ฿{formatTHB(vatSummary.outputVat)}
                  </div>
                  <div className="text-[11px] text-slate-500 font-mono-num mt-1">
                    ฐานขาย ฿{formatTHB(vatSummary.outputBase)} ({vatSummary.outputDocs.length} เอกสาร)
                  </div>
                </div>

                <div className="figma-card p-4 border-t-2 border-t-emerald-600">
                  <div className="text-xs font-medium text-slate-500">ภาษีซื้อเคลมได้ (Input VAT ภ.พ.30)</div>
                  <div className="text-xl font-bold font-mono-num text-emerald-700 mt-1">
                    ฿{formatTHB(vatSummary.inputVatClaimable)}
                  </div>
                  <div className="text-[11px] text-slate-500 font-mono-num mt-1">
                    ฐานซื้อ ฿{formatTHB(vatSummary.inputBaseDeductible)} ({vatSummary.deductibleExpenses.length} รายการ)
                  </div>
                </div>

                <div
                  className={`figma-card p-4 border-t-2 ${
                    vatSummary.netVatPosition > 0
                      ? 'border-t-rose-600'
                      : 'border-t-teal-600'
                  }`}
                >
                  <div className="text-xs font-medium text-slate-500">
                    {vatSummary.netVatPosition > 0
                      ? 'ภ.พ.30 ต้องยื่นชำระเพิ่ม'
                      : vatSummary.netVatPosition < 0
                        ? 'ภ.พ.30 เครดิตภาษีซื้อยกยอด/ขอคืน'
                        : 'ภ.พ.30 ยอดสุทธิ'}
                  </div>
                  <div
                    className={`text-xl font-bold font-mono-num mt-1 ${
                      vatSummary.netVatPosition > 0 ? 'text-rose-700' : 'text-teal-700'
                    }`}
                  >
                    ฿{formatTHB(Math.abs(vatSummary.netVatPosition))}
                  </div>
                  <div className="text-[11px] text-slate-500 mt-1">
                    ภาษีขาย − ภาษีซื้อเคลมได้ (ยื่นภายในวันที่ 15 / 23 เดือนถัดไป)
                  </div>
                </div>

                <div className="figma-card p-4 border-t-2 border-t-amber-600">
                  <div className="text-xs font-medium text-slate-500">VAT ต้องห้าม (รวมค่าใช้จ่าย ม.82/5)</div>
                  <div className="text-xl font-bold font-mono-num text-amber-700 mt-1">
                    ฿{formatTHB(vatSummary.nonDeductibleVat)}
                  </div>
                  <div className="text-[11px] text-slate-500 font-mono-num mt-1">
                    {vatSummary.nonDeductibleExpenses.length} รายการ · ฐานก่อน VAT ฿
                    {formatTHB(vatSummary.nonDeductibleBase)}
                  </div>
                </div>
              </div>

              {/* Deductible Input VAT Table */}
              <div className="figma-card overflow-hidden">
                <div className="px-4 py-3 border-b border-slate-200 bg-emerald-50/50 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h4 className="text-sm font-bold text-slate-900 m-0">
                      1. รายงานภาษีซื้อที่ขอคืนได้ (Deductible Input VAT — ภ.พ.30)
                    </h4>
                    <div className="text-xs text-slate-600">
                      แสดงเฉพาะรายการที่มีใบกำกับภาษีซื้อขอคืนได้ ({vatSummary.deductibleExpenses.length} รายการ)
                    </div>
                  </div>
                  {vatSummary.auditIssueCount > 0 && (
                    <span className="text-xs font-semibold text-rose-700 bg-rose-50 border border-rose-200 px-2.5 py-1 rounded-lg">
                      พบ {vatSummary.auditIssueCount} รายการที่ต้องตรวจ Tax ID / เอกสาร
                    </span>
                  )}
                </div>
                <div className="table-responsive">
                  <table className="table align-middle mb-0 text-sm">
                    <thead className="table-light">
                      <tr>
                        <th className="px-4 py-2.5">วันที่ / เอกสาร</th>
                        <th className="px-4 py-2.5">ผู้ขาย / Tax ID</th>
                        <th className="px-4 py-2.5">รายละเอียด</th>
                        <th className="px-4 py-2.5 text-end">ฐานก่อน VAT</th>
                        <th className="px-4 py-2.5 text-end">VAT เคลมได้</th>
                        <th className="px-4 py-2.5">ผลตรวจความพร้อม ภ.พ.30</th>
                        <th className="px-4 py-2.5 text-end">แก้ไข</th>
                      </tr>
                    </thead>
                    <tbody>
                      {vatSummary.deductibleExpenses.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="text-center py-8 text-slate-500 text-xs">
                            ไม่มีรายการภาษีซื้อขอคืนได้ในช่วงเวลาที่เลือก
                          </td>
                        </tr>
                      ) : (
                        vatSummary.deductibleExpenses.map((exp) => {
                          const va = auditExpenseVat(exp);
                          return (
                            <tr key={exp.id}>
                              <td className="px-4 py-2.5 font-mono-num text-xs">
                                <div>{formatShortDate(exp.paymentDate)}</div>
                                <div className="text-slate-400">
                                  {exp.emergencyVoucherNo || exp.wht50TawiNo || '-'}
                                </div>
                              </td>
                              <td className="px-4 py-2.5 text-xs">
                                <div className="font-semibold text-slate-900">{exp.supplierName}</div>
                                <div className="font-mono-num text-slate-500">
                                  Tax: {exp.supplierTaxId || 'ไม่ระบุ'}
                                </div>
                              </td>
                              <td className="px-4 py-2.5 text-xs text-slate-700 wrap-cell">
                                {exp.description}
                              </td>
                              <td className="px-4 py-2.5 text-end font-mono-num text-xs">
                                ฿{formatTHB(va.breakdown.baseBeforeVat)}
                              </td>
                              <td className="px-4 py-2.5 text-end font-mono-num font-bold text-emerald-700">
                                ฿{formatTHB(va.breakdown.claimableVat)}
                              </td>
                              <td className="px-4 py-2.5 text-xs">
                                {va.issues.length === 0 && va.hints.length === 0 ? (
                                  <span className="text-emerald-700 font-semibold inline-flex items-center gap-1">
                                    <CheckCircle2 className="w-3.5 h-3.5" />
                                    พร้อมยื่น ภ.พ.30
                                  </span>
                                ) : (
                                  <div className="space-y-0.5">
                                    {va.issues.map((m, idx) => (
                                      <div key={idx} className="text-rose-700 font-semibold">
                                        • {m}
                                      </div>
                                    ))}
                                    {va.hints.map((m, idx) => (
                                      <div key={idx} className="text-amber-800">
                                        • {m}
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </td>
                              <td className="px-4 py-2.5 text-end">
                                <button
                                  type="button"
                                  onClick={() => openEditExpense(exp)}
                                  className="btn btn-sm btn-light border"
                                >
                                  <Edit3 className="w-3.5 h-3.5" />
                                </button>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Non-Deductible Input VAT Table */}
              <div className="figma-card overflow-hidden">
                <div className="px-4 py-3 border-b border-slate-200 bg-amber-50/50">
                  <h4 className="text-sm font-bold text-slate-900 m-0">
                    2. รายการภาษีซื้อต้องห้าม (รวมเข้าเป็นต้นทุน/ค่าใช้จ่ายตาม ม.82/5 — {vatSummary.nonDeductibleExpenses.length} รายการ)
                  </h4>
                  <div className="text-xs text-slate-600">
                    บิลเหล่านี้นำยอด VAT รวมเข้าเป็นค่าใช้จ่ายแล้ว (เคลม ภ.พ.30 = ฿0.00) แต่ยังแสดงแยกฐานก่อน VAT กับตัว VAT เพื่อตรวจสอบความถูกต้องย้อนหลังได้ตลอด
                  </div>
                </div>
                <div className="table-responsive">
                  <table className="table align-middle mb-0 text-sm">
                    <thead className="table-light">
                      <tr>
                        <th className="px-4 py-2.5">วันที่ / อ้างอิง</th>
                        <th className="px-4 py-2.5">ร้านค้า / กิจกรรม</th>
                        <th className="px-4 py-2.5 text-end">ฐานก่อน VAT</th>
                        <th className="px-4 py-2.5 text-end">VAT ต้องห้าม (7%)</th>
                        <th className="px-4 py-2.5 text-end">ยอดลงบัญชีรวม</th>
                        <th className="px-4 py-2.5 text-end">ปรับแก้</th>
                      </tr>
                    </thead>
                    <tbody>
                      {vatSummary.nonDeductibleExpenses.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="text-center py-8 text-slate-500 text-xs">
                            ไม่มีรายการภาษีซื้อต้องห้ามในช่วงเวลาที่เลือก
                          </td>
                        </tr>
                      ) : (
                        vatSummary.nonDeductibleExpenses.map((exp) => {
                          const vb = resolveExpenseVatBreakdown(exp);
                          return (
                            <tr key={exp.id}>
                              <td className="px-4 py-2.5 font-mono-num text-xs">
                                <div>{formatShortDate(exp.paymentDate)}</div>
                                <div className="text-slate-400">
                                  {exp.emergencyVoucherNo || '-'}
                                </div>
                              </td>
                              <td className="px-4 py-2.5 text-xs wrap-cell">
                                <div className="font-semibold text-slate-900">{exp.supplierName}</div>
                                <div className="text-slate-500">{exp.description}</div>
                              </td>
                              <td className="px-4 py-2.5 text-end font-mono-num text-xs">
                                ฿{formatTHB(vb.baseBeforeVat)}
                              </td>
                              <td className="px-4 py-2.5 text-end font-mono-num font-semibold text-amber-800 text-xs">
                                ฿{formatTHB(vb.nonDeductibleVat)}
                                {vb.isLegacyEstimated && (
                                  <span className="block text-[10px] text-slate-400">คำนวณ 7/107</span>
                                )}
                              </td>
                              <td className="px-4 py-2.5 text-end font-mono-num font-bold text-slate-900">
                                ฿{formatTHB(vb.accountingExpenseAmount)}
                              </td>
                              <td className="px-4 py-2.5 text-end">
                                <button
                                  type="button"
                                  onClick={() => openEditExpense(exp)}
                                  className="btn btn-sm btn-light border"
                                >
                                  <Edit3 className="w-3.5 h-3.5" />
                                </button>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          );
        })()
      ) : subTab === 'wht_audit' ? (
        /* WHT Revenue Department Audit & PND3 / PND53 Filing View */
        (() => {
          const monthExpenses = expenses.filter((e) => e.monthYear === auditMonth);
          const audits = monthExpenses.map((e) => auditExpenseWht(e, suppliers));
          const pnd3Items = audits.filter((a) => a.formType === 'PND3' && a.expense.whtAmount > 0);
          const pnd53Items = audits.filter((a) => a.formType === 'PND53' && a.expense.whtAmount > 0);
          const pnd3Base = pnd3Items.reduce(
            (s, a) => s + resolveExpenseVatBreakdown(a.expense).baseBeforeVat,
            0
          );
          const pnd3Tax = pnd3Items.reduce((s, a) => s + a.expense.whtAmount, 0);
          const pnd53Base = pnd53Items.reduce(
            (s, a) => s + resolveExpenseVatBreakdown(a.expense).baseBeforeVat,
            0
          );
          const pnd53Tax = pnd53Items.reduce((s, a) => s + a.expense.whtAmount, 0);
          const deadlines = getWhtFilingDeadlines(auditMonth);
          const availableMonths = Array.from(
            new Set([auditMonth, ...expenses.map((e) => e.monthYear)])
          ).sort((a, b) => b.localeCompare(a));

          return (
            <div className="space-y-4">
              {/* Month Picker + Deadlines */}
              <div className="figma-card p-3.5 sm:p-4 flex flex-col md:flex-row md:items-center justify-between gap-2.5">
                <div className="flex items-center gap-2.5">
                  <label className="text-xs font-bold text-slate-700 m-0 whitespace-nowrap">
                    เลือกงวดเดือนภาษี:
                  </label>
                  <select
                    className="form-select form-select-sm w-auto font-mono-num"
                    value={auditMonth}
                    onChange={(e) => setAuditMonth(e.target.value)}
                  >
                    {availableMonths.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="text-xs text-slate-600 flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-1 sm:gap-4">
                  <span>
                    ยื่นแบบกระดาษภายใน: <strong className="text-slate-900">{deadlines.paperDeadlineTh}</strong>
                  </span>
                  <span>
                    ยื่น e-Filing (ขยายเวลา) ภายใน:{' '}
                    <strong className="text-blue-700">{deadlines.eFilingDeadlineTh}</strong>
                  </span>
                </div>
              </div>

              {/* Separate PND3 (Individual) vs PND53 (Corporate) Summary Cards */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                {/* PND 3 */}
                <div className="figma-card p-4 sm:p-5 border-t-2 border-t-amber-600 space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2.5">
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-amber-700">
                        แบบ ภ.ง.ด. 3 (บุคคลธรรมดา / คณะบุคคล)
                      </div>
                      <h3 className="text-sm sm:text-base font-bold text-slate-900 mt-1 mb-0 thai-heading">
                        ผู้รับเงินบุคคลธรรมดา (เลขประจำตัวขึ้นต้น 1–8)
                      </h3>
                    </div>
                    <button
                      type="button"
                      disabled={pnd3Items.length === 0}
                      onClick={() => exportPndAttachmentExcel(auditMonth, 'PND3', audits, company)}
                      className="btn btn-sm btn-outline-primary inline-flex items-center justify-center gap-1.5 whitespace-nowrap w-full sm:w-auto shrink-0"
                    >
                      <FileSpreadsheet className="w-3.5 h-3.5" />
                      Export ใบแนบ ภ.ง.ด. 3
                    </button>
                  </div>
                  <div className="grid grid-cols-3 gap-2 sm:gap-3 pt-2.5 border-t border-slate-100 text-[11px] sm:text-xs">
                    <div>
                      <div className="text-slate-500">จำนวนรายการ</div>
                      <div className="text-base sm:text-lg font-bold font-mono-num text-slate-900 mt-0.5">
                        {pnd3Items.length}
                      </div>
                    </div>
                    <div>
                      <div className="text-slate-500">เงินได้ที่จ่ายรวม</div>
                      <div className="text-base sm:text-lg font-bold font-mono-num text-slate-900 mt-0.5">
                        ฿{formatTHB(pnd3Base)}
                      </div>
                    </div>
                    <div>
                      <div className="text-slate-500">ภาษีที่ต้องนำส่ง</div>
                      <div className="text-base sm:text-lg font-bold font-mono-num text-amber-700 mt-0.5">
                        ฿{formatTHB(pnd3Tax)}
                      </div>
                    </div>
                  </div>
                </div>

                {/* PND 53 */}
                <div className="figma-card p-4 sm:p-5 border-t-2 border-t-blue-700 space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2.5">
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-blue-700">
                        แบบ ภ.ง.ด. 53 (นิติบุคคล / บริษัท / หจก.)
                      </div>
                      <h3 className="text-sm sm:text-base font-bold text-slate-900 mt-1 mb-0 thai-heading">
                        ผู้รับเงินนิติบุคคล (เลขทะเบียนขึ้นต้นด้วย 0)
                      </h3>
                    </div>
                    <button
                      type="button"
                      disabled={pnd53Items.length === 0}
                      onClick={() => exportPndAttachmentExcel(auditMonth, 'PND53', audits, company)}
                      className="btn btn-sm btn-outline-primary inline-flex items-center justify-center gap-1.5 whitespace-nowrap w-full sm:w-auto shrink-0"
                    >
                      <FileSpreadsheet className="w-3.5 h-3.5" />
                      Export ใบแนบ ภ.ง.ด. 53
                    </button>
                  </div>
                  <div className="grid grid-cols-3 gap-2 sm:gap-3 pt-2.5 border-t border-slate-100 text-[11px] sm:text-xs">
                    <div>
                      <div className="text-slate-500">จำนวนรายการ</div>
                      <div className="text-base sm:text-lg font-bold font-mono-num text-slate-900 mt-0.5">
                        {pnd53Items.length}
                      </div>
                    </div>
                    <div>
                      <div className="text-slate-500">เงินได้ที่จ่ายรวม</div>
                      <div className="text-base sm:text-lg font-bold font-mono-num text-slate-900 mt-0.5">
                        ฿{formatTHB(pnd53Base)}
                      </div>
                    </div>
                    <div>
                      <div className="text-slate-500">ภาษีที่ต้องนำส่ง</div>
                      <div className="text-base sm:text-lg font-bold font-mono-num text-blue-700 mt-0.5">
                        ฿{formatTHB(pnd53Tax)}
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {/* Per-Transaction Compliance Table */}
              <div className="figma-card overflow-hidden">
                <div className="px-4 py-3 border-b border-slate-200 bg-slate-50 flex flex-col gap-1">
                  <h4 className="text-sm font-bold text-slate-900 m-0 thai-heading">
                    ผลการตรวจสอบความถูกต้องตามระเบียบกรมสรรพากร (ท.ป. 4/2528 และ ม.3 เตรส)
                  </h4>
                  <span className="text-xs text-slate-500 thai-prose">
                    แยกตรวจทั้ง Tax ID 13 หลัก (Checksum), ประเภทบุคคล/นิติบุคคล, เกณฑ์ขั้นต่ำ 1,000 บาท และการออก 50 ทวิ
                  </span>
                </div>

                {/* Mobile Audit Cards */}
                <div className="md:hidden divide-y divide-slate-200">
                  {audits.length === 0 ? (
                    <div className="text-center py-8 px-4 text-sm text-slate-500">
                      ไม่มีรายการรายจ่ายในเดือน {auditMonth}
                    </div>
                  ) : (
                    audits.map((a) => (
                      <div key={a.expense.id} className="p-4 space-y-2 text-xs">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="font-semibold text-sm text-slate-900 thai-prose">
                              {formatThaiLineBreaks(a.expense.supplierName)}
                            </div>
                            <div className="text-slate-500 font-mono-num">
                              {formatShortDate(a.expense.paymentDate)} · Tax: {a.expense.supplierTaxId || '-'}
                            </div>
                          </div>
                          <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-700 font-semibold shrink-0">
                            {a.formType === 'PND3'
                              ? 'ภ.ง.ด. 3'
                              : a.formType === 'PND53'
                                ? 'ภ.ง.ด. 53'
                                : a.formType === 'PND1'
                                  ? 'ภ.ง.ด. 1'
                                  : 'ไม่หัก WHT'}
                          </span>
                        </div>

                        <div className="grid grid-cols-2 gap-2 p-2.5 rounded-lg bg-slate-50 border border-slate-100 font-mono-num">
                          <div>
                            <span className="text-slate-500 block">ฐานเงินได้ (ก่อน VAT)</span>
                            <span className="font-semibold text-slate-900">
                              ฿{formatTHB(resolveExpenseVatBreakdown(a.expense).baseBeforeVat)}
                            </span>
                          </div>
                          <div className="text-end">
                            <span className="text-slate-500 block">ภาษีหัก (WHT)</span>
                            <span className="font-bold text-amber-700">฿{formatTHB(a.expense.whtAmount)}</span>
                          </div>
                        </div>

                        <div>
                          {a.issues.length === 0 ? (
                            <span className="inline-flex items-center gap-1 text-emerald-700 font-semibold">
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              ครบถ้วนพร้อมยื่นสรรพากร
                            </span>
                          ) : (
                            <div className="space-y-1">
                              {a.issues.map((iss, idx) => (
                                <div
                                  key={idx}
                                  className={iss.severity === 'error' ? 'text-rose-700 font-semibold' : 'text-amber-800'}
                                >
                                  • {iss.message}
                                </div>
                              ))}
                            </div>
                          )}
                        </div>

                        {a.expense.whtAmount > 0 && (
                          <div className="pt-1">
                            <button
                              type="button"
                              onClick={() => handleOpen50Tawi(a.expense)}
                              className="btn btn-sm btn-outline-primary w-full"
                            >
                              {a.expense.wht50TawiIssued ? a.expense.wht50TawiNo : 'ออก 50 ทวิ'}
                            </button>
                          </div>
                        )}
                      </div>
                    ))
                  )}
                </div>

                {/* Tablet & Desktop Table */}
                <div className="hidden md:block table-responsive">
                  <table className="table align-middle mb-0 text-sm">
                    <thead className="table-light">
                      <tr>
                        <th className="px-4 py-2.5">วันที่ / ผู้รับเงิน</th>
                        <th className="px-4 py-2.5">ประเภท / แบบยื่น</th>
                        <th className="px-4 py-2.5 text-end">ฐานเงินได้</th>
                        <th className="px-4 py-2.5 text-end">ภาษีหัก (WHT)</th>
                        <th className="px-4 py-2.5">ผลการตรวจความครบถ้วน</th>
                        <th className="px-4 py-2.5 text-end">50 ทวิ</th>
                      </tr>
                    </thead>
                    <tbody>
                      {audits.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="text-center py-8 text-slate-500">
                            ไม่มีรายการรายจ่ายในเดือน {auditMonth}
                          </td>
                        </tr>
                      ) : (
                        audits.map((a) => (
                          <tr key={a.expense.id}>
                            <td className="px-4 py-3">
                              <div className="font-semibold text-slate-900">
                                {a.expense.supplierName}
                              </div>
                              <div className="text-xs text-slate-500 font-mono-num">
                                {formatShortDate(a.expense.paymentDate)} · Tax:{' '}
                                {a.expense.supplierTaxId || '-'}
                              </div>
                            </td>
                            <td className="px-4 py-3 text-xs">
                              <div className="font-semibold text-slate-800">
                                {a.entityType === 'individual' ? 'บุคคลธรรมดา' : 'นิติบุคคล'}
                              </div>
                              <div className="text-slate-500">
                                {a.formType === 'PND3'
                                  ? 'แบบ ภ.ง.ด. 3'
                                  : a.formType === 'PND53'
                                    ? 'แบบ ภ.ง.ด. 53'
                                    : a.formType === 'PND1'
                                      ? 'แบบ ภ.ง.ด. 1'
                                      : 'ไม่มีการหัก WHT'}
                              </div>
                            </td>
                            <td className="px-4 py-3 text-end font-mono-num">
                              ฿{formatTHB(resolveExpenseVatBreakdown(a.expense).baseBeforeVat)}
                            </td>
                            <td className="px-4 py-3 text-end font-mono-num font-bold text-amber-700">
                              ฿{formatTHB(a.expense.whtAmount)}
                            </td>
                            <td className="px-4 py-3 text-xs">
                              {a.issues.length === 0 ? (
                                <span className="inline-flex items-center gap-1 text-emerald-700 font-semibold">
                                  <CheckCircle2 className="w-3.5 h-3.5" />
                                  ครบถ้วนพร้อมยื่นสรรพากร
                                </span>
                              ) : (
                                <div className="space-y-1">
                                  {a.issues.map((iss, idx) => (
                                    <div
                                      key={idx}
                                      className={
                                        iss.severity === 'error'
                                          ? 'text-rose-700 font-semibold'
                                          : 'text-amber-800'
                                      }
                                    >
                                      • {iss.message}
                                    </div>
                                  ))}
                                </div>
                              )}
                            </td>
                            <td className="px-4 py-3 text-end">
                              {a.expense.whtAmount > 0 && (
                                <button
                                  type="button"
                                  onClick={() => handleOpen50Tawi(a.expense)}
                                  className="btn btn-sm btn-outline-primary whitespace-nowrap"
                                >
                                  {a.expense.wht50TawiIssued
                                    ? a.expense.wht50TawiNo
                                    : 'ออก 50 ทวิ'}
                                </button>
                              )}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          );
        })()
      ) : (
        <DriveTaxInvoicesPanel
          expenses={expenses}
          driveRecords={driveTaxInvoices}
          company={company}
          teamUids={teamUids}
          onCreateExpenseFromPdf={handleCreateExpenseFromDrivePdf}
          onEditExpense={(exp) => {
            setSubTab('list');
            openEditExpense(exp);
          }}
        />
      )}

      {/* Add / Edit Expense Modal */}
      {showModal && (
        <ModalPortal
          zIndex={50}
          onClose={() => {
            setShowModal(false);
            setEditingExpense(null);
          }}
        >
          <div
            className="bg-white border border-slate-200 rounded-2xl w-full max-w-3xl shadow-2xl animate-figma-modal overflow-hidden max-h-[94dvh] flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 sm:px-5 py-3.5 border-b border-slate-200 flex items-center justify-between gap-2 bg-slate-50/90 shrink-0">
              <div className="min-w-0">
                <h3 className="text-sm sm:text-base font-bold text-slate-900 m-0 thai-heading truncate">
                  {editingExpense
                    ? `แก้ไขรายจ่าย ${editingExpense.emergencyVoucherNo || ''}`
                    : 'บันทึกรายจ่ายโปรเจกต์และสแกนใบเสร็จอัตโนมัติ'}
                </h3>
                <p className="text-xs text-slate-500 m-0 mt-0.5 line-clamp-1">
                  อัปโหลดหรือเปลี่ยนรูปหลักฐานใบเสร็จ สลิปโอนเงิน และปรับแก้รายละเอียดได้ทันที
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setShowModal(false);
                  setEditingExpense(null);
                }}
                aria-label="ปิดหน้าต่าง"
                className="btn btn-sm btn-light border shrink-0 min-h-[38px] min-w-[38px] inline-flex items-center justify-center"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form
              id="expense-edit-form"
              ref={formRef}
              noValidate
              onSubmit={handleSaveExpense}
              className="p-4 sm:p-5 overflow-y-auto overscroll-contain flex-1 min-h-0"
            >
              <div className="row g-3">
                {/* Receipt & Evidence Photos Upload / Preview / Replace / OCR */}
                <div className="col-12">
                  <div className="border border-blue-200 bg-blue-50/40 rounded-xl p-3 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 text-xs font-bold text-blue-900">
                        <Sparkles className="w-4 h-4 text-blue-700" />
                        รูปหลักฐานค่าใช้จ่าย (ใบเสร็จ / สลิปโอนเงิน / ภาพหน้างาน)
                      </div>
                      {form.receiptUrl && (
                        <button
                          type="button"
                          disabled={ocrStatus === 'scanning'}
                          onClick={handleRescanReceipt}
                          className="btn btn-sm btn-outline-primary inline-flex items-center gap-1 text-xs"
                        >
                          <ScanLine className="w-3.5 h-3.5" />
                          {ocrStatus === 'scanning' ? 'กำลังสแกน...' : 'สแกน AI อ่านบิล'}
                        </button>
                      )}
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      {/* Slot 1: Receipt / Tax Invoice / Slip */}
                      <div className="border border-slate-200 rounded-lg p-2.5 bg-white space-y-2">
                        <div className="flex items-center justify-between gap-1 text-xs font-bold text-slate-800">
                          <span>1. รูปใบเสร็จ / ใบกำกับภาษี</span>
                          {form.scanPageCount > 1 && (
                            <span className="text-[10.5px] font-semibold px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 border border-blue-200">
                              {form.scanPageCount} หน้า
                            </span>
                          )}
                        </div>
                        {form.receiptUrl ? (
                          <div className="space-y-2">
                            <div
                              className="rounded-md overflow-hidden border border-slate-200 bg-slate-50 cursor-pointer"
                              onClick={() => setPreviewReceiptUrl(form.receiptUrl)}
                            >
                              <img
                                src={form.receiptUrl}
                                alt="ตัวอย่างรูปใบเสร็จ"
                                referrerPolicy="no-referrer"
                                className="w-full h-28 object-contain mx-auto"
                              />
                            </div>
                            <div className="grid grid-cols-3 gap-1.5">
                              <button
                                type="button"
                                onClick={() => setPreviewReceiptUrl(form.receiptUrl)}
                                className="btn btn-sm btn-outline-secondary text-[11px] inline-flex items-center justify-center gap-1 px-1.5"
                              >
                                <ZoomIn className="w-3 h-3" />
                                ขยาย
                              </button>
                              <label className="btn btn-sm btn-outline-primary text-[11px] inline-flex items-center justify-center gap-1 px-1.5 cursor-pointer mb-0">
                                <Upload className="w-3 h-3" />
                                เปลี่ยน
                                <input
                                  type="file"
                                  accept="image/*"
                                  className="hidden"
                                  onChange={handleReceiptUpload}
                                />
                              </label>
                              <button
                                type="button"
                                onClick={() => {
                                  setForm((prev) => ({
                                    ...prev,
                                    receiptUrl: '',
                                    scanFileUrl: '',
                                    scanFileName: '',
                                    scanFileType: '',
                                    scanPageCount: 0,
                                    scanFileSizeBytes: 0,
                                  }));
                                  setOcrStatus('idle');
                                  setOcrNote('');
                                  setOcrUnreadableFields([]);
                                }}
                                className="btn btn-sm btn-outline-danger text-[11px] inline-flex items-center justify-center gap-1 px-1.5"
                              >
                                <Trash2 className="w-3 h-3" />
                                ลบ
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="flex flex-wrap gap-1.5">
                            <label className="btn btn-primary btn-sm flex-1 inline-flex items-center justify-center gap-1 text-xs cursor-pointer mb-0">
                              <Camera className="w-3.5 h-3.5" />
                              ถ่ายรูป
                              <input
                                type="file"
                                accept="image/*"
                                capture="environment"
                                className="hidden"
                                onChange={handleReceiptUpload}
                              />
                            </label>
                            <label className="btn btn-outline-secondary btn-sm flex-1 inline-flex items-center justify-center gap-1 text-xs cursor-pointer bg-white mb-0">
                              <Upload className="w-3.5 h-3.5" />
                              อัปโหลด
                              <input
                                type="file"
                                accept="image/*"
                                className="hidden"
                                onChange={handleReceiptUpload}
                              />
                            </label>
                            <button
                              type="button"
                              onClick={() => setShowScannerModal(true)}
                              className="btn btn-outline-primary btn-sm w-full inline-flex items-center justify-center gap-1 text-xs bg-white"
                            >
                              <FileStack className="w-3.5 h-3.5" />
                              สแกน PDF / TIFF / หลายหน้า
                            </button>
                          </div>
                        )}
                      </div>

                      {/* Slot 2: Extra Evidence Photo / Transfer Slip / Site Photo */}
                      <div className="border border-slate-200 rounded-lg p-2.5 bg-white space-y-2">
                        <div className="text-xs font-bold text-slate-800">
                          2. รูปหลักฐานเพิ่มเติม / สลิป / ภาพหน้างาน
                        </div>
                        {form.extraPhotoUrl ? (
                          <div className="space-y-2">
                            <div
                              className="rounded-md overflow-hidden border border-slate-200 bg-slate-50 cursor-pointer"
                              onClick={() => setPreviewReceiptUrl(form.extraPhotoUrl)}
                            >
                              <img
                                src={form.extraPhotoUrl}
                                alt="ตัวอย่างรูปหลักฐานเพิ่มเติม"
                                referrerPolicy="no-referrer"
                                className="w-full h-28 object-contain mx-auto"
                              />
                            </div>
                            <div className="grid grid-cols-3 gap-1.5">
                              <button
                                type="button"
                                onClick={() => setPreviewReceiptUrl(form.extraPhotoUrl)}
                                className="btn btn-sm btn-outline-secondary text-[11px] inline-flex items-center justify-center gap-1 px-1.5"
                              >
                                <ZoomIn className="w-3 h-3" />
                                ขยาย
                              </button>
                              <label className="btn btn-sm btn-outline-primary text-[11px] inline-flex items-center justify-center gap-1 px-1.5 cursor-pointer mb-0">
                                <Upload className="w-3 h-3" />
                                เปลี่ยน
                                <input
                                  type="file"
                                  accept="image/*"
                                  className="hidden"
                                  onChange={handleExtraPhotoUpload}
                                />
                              </label>
                              <button
                                type="button"
                                onClick={() => setForm((prev) => ({ ...prev, extraPhotoUrl: '' }))}
                                className="btn btn-sm btn-outline-danger text-[11px] inline-flex items-center justify-center gap-1 px-1.5"
                              >
                                <Trash2 className="w-3 h-3" />
                                ลบ
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="flex flex-wrap gap-1.5">
                            <label className="btn btn-outline-primary btn-sm flex-1 inline-flex items-center justify-center gap-1 text-xs cursor-pointer mb-0">
                              <Camera className="w-3.5 h-3.5" />
                              ถ่ายรูปเพิ่ม
                              <input
                                type="file"
                                accept="image/*"
                                capture="environment"
                                className="hidden"
                                onChange={handleExtraPhotoUpload}
                              />
                            </label>
                            <label className="btn btn-outline-secondary btn-sm flex-1 inline-flex items-center justify-center gap-1 text-xs cursor-pointer bg-white mb-0">
                              <Upload className="w-3.5 h-3.5" />
                              อัปโหลดรูป
                              <input
                                type="file"
                                accept="image/*"
                                className="hidden"
                                onChange={handleExtraPhotoUpload}
                              />
                            </label>
                          </div>
                        )}
                      </div>
                    </div>

                    {ocrStatus !== 'idle' && (
                      <div
                        className={`p-2.5 rounded-lg border text-xs ${
                          ocrStatus === 'scanning'
                            ? 'bg-white border-blue-200 text-blue-800'
                            : ocrStatus === 'success'
                              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                              : 'bg-amber-50 border-amber-300 text-amber-900'
                        }`}
                      >
                        <div className="font-bold">
                          {ocrStatus === 'scanning' && 'กำลังอ่านข้อมูลจากรูปใบเสร็จ...'}
                          {ocrStatus === 'success' && 'ดึงข้อมูลจากรูปใบเสร็จสำเร็จ ✓'}
                          {(ocrStatus === 'partial' || ocrStatus === 'error') &&
                            'ไม่สามารถอ่านข้อมูลบางส่วนจากรูปใบเสร็จได้ — กรุณาพิมพ์เพิ่มเติมด้วยตนเอง'}
                        </div>
                        {ocrNote && <div className="mt-0.5">{ocrNote}</div>}
                        {ocrUnreadableFields.length > 0 && (
                          <div className="mt-1 font-semibold">
                            ช่องที่แนะนำให้ตรวจสอบ/พิมพ์เพิ่มเติม:{' '}
                            {ocrUnreadableFields
                              .map((f) => FIELD_LABELS_TH[f] || f)
                              .join(', ')}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                <div
                  className="col-12 col-lg-7"
                  data-field-error={fieldErrors.projectId ? 'true' : undefined}
                >
                  <div className="flex flex-wrap items-center justify-between gap-1 mb-1">
                    <label className="form-label mb-0">โปรเจกต์ / ศูนย์ต้นทุน (Event Name) *</label>
                    {!overheadReadiness.isFullyReady && (
                      <button
                        type="button"
                        disabled={settingUpOverhead}
                        onClick={() => handleSetupOverheadInfrastructure('selling')}
                        className="text-[11px] font-semibold text-indigo-700 hover:underline inline-flex items-center gap-1"
                      >
                        <Sparkles className="w-3 h-3" />
                        {settingUpOverhead ? 'กำลังสร้าง...' : '+ สร้างโปรเจกต์กลางบริษัท'}
                      </button>
                    )}
                  </div>
                  <select
                    className={`form-select ${fieldErrors.projectId ? FIELD_ERROR_CLASS : ''}`}
                    required
                    value={form.projectId}
                    onChange={(e) => {
                      clearFieldError('projectId');
                      setForm({ ...form, projectId: e.target.value });
                    }}
                  >
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.eventName} ({p.customerName || '-'})
                      </option>
                    ))}
                  </select>
                  <FieldErrorText message={fieldErrors.projectId} />
                </div>
                <div
                  className="col-12 col-lg-5"
                  data-field-error={fieldErrors.paymentDate ? 'true' : undefined}
                >
                  <ThaiDatePickerField
                    label={
                      <>
                        วันที่จ่ายเงิน (ว/ด/ป) *
                        {ocrUnreadableFields.includes('receiptDate') && (
                          <span className="text-amber-700 ms-1">(พิมพ์เพิ่ม)</span>
                        )}
                      </>
                    }
                    value={form.paymentDate}
                    onChange={(nextIso) => {
                      clearFieldError('paymentDate');
                      setForm({ ...form, paymentDate: nextIso });
                    }}
                    highlighted={ocrUnreadableFields.includes('receiptDate') || Boolean(fieldErrors.paymentDate)}
                  />
                  <FieldErrorText message={fieldErrors.paymentDate} />
                </div>

                <div className="col-12">
                  <label className="form-label">หมวดหมู่ค่าใช้จ่าย (สำหรับลงบัญชีและงบกำไรขาดทุน)</label>
                  <select
                    className="form-select"
                    value={form.categoryId}
                    onChange={(e) => {
                      const cat = categories.find((c) => c.id === e.target.value);
                      setForm({
                        ...form,
                        categoryId: cat?.id || e.target.value,
                        categoryName: cat?.name || '',
                        whtRate: cat?.defaultWhtRate ?? form.whtRate,
                      });
                    }}
                  >
                    {categories.length === 0 && <option value="">ค่าใช้จ่ายทั่วไป</option>}
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="col-md-6">
                  <label className="form-label">เลือกซัพพลายเยอร์จากฐานข้อมูล (Auto-fill)</label>
                  <select
                    className="form-select"
                    value={form.supplierId}
                    onChange={(e) => {
                      clearFieldError('supplierName');
                      handleSelectSupplier(e.target.value);
                    }}
                  >
                    <option value="">-- กรอกเอง / เลือกซัพพลายเยอร์ --</option>
                    {suppliers.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} ({s.categoryName || 'ทั่วไป'})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="col-md-6">
                  <label className="form-label">
                    ชื่อผู้รับเงิน / ร้านค้า / ซัพพลายเยอร์ *
                    {ocrUnreadableFields.includes('vendorName') && (
                      <span className="text-amber-700 ms-1">(พิมพ์เพิ่ม)</span>
                    )}
                  </label>
                  <VendorAutocompleteInput
                    value={form.supplierName}
                    onChange={(nextVal) => {
                      clearFieldError('supplierName');
                      setForm({ ...form, supplierName: nextVal });
                    }}
                    onSelectVendor={(vendor) => {
                      clearFieldError('supplierName');
                      const matchedCat = vendor.categoryId
                        ? categories.find((c) => c.id === vendor.categoryId)
                        : vendor.categoryName
                          ? categories.find((c) => c.name === vendor.categoryName)
                          : undefined;
                      setForm((prev) => ({
                        ...prev,
                        supplierName: vendor.name,
                        supplierTaxId: vendor.taxId || prev.supplierTaxId,
                        supplierAddress: vendor.address || prev.supplierAddress,
                        payeeEntityType: vendor.entityType || prev.payeeEntityType,
                        supplierId: vendor.supplierId || prev.supplierId,
                        categoryId: matchedCat?.id || prev.categoryId,
                        categoryName: matchedCat?.name || vendor.categoryName || prev.categoryName,
                      }));
                    }}
                    catalog={vendorCatalog}
                    descriptionContext={form.description}
                    amountContext={calcResult.grossTotal}
                    placeholder="พิมพ์ชื่อร้านค้า บริษัท หรือกด AI ไกด์..."
                    className={`form-control ${
                      ocrUnreadableFields.includes('vendorName')
                        ? 'border-amber-400 bg-amber-50/40'
                        : ''
                    }`}
                    error={fieldErrors.supplierName}
                  />
                  <FieldErrorText message={fieldErrors.supplierName} />
                </div>

                <div className="col-md-5">
                  <label className="form-label">
                    Tax ID / เลขบัตรประชาชน 13 หลัก (50 ทวิ)
                    {ocrUnreadableFields.includes('vendorTaxId') && (
                      <span className="text-amber-700 ms-1">(พิมพ์เพิ่ม)</span>
                    )}
                  </label>
                  <input
                    type="text"
                    className={`form-control font-mono-num ${
                      ocrUnreadableFields.includes('vendorTaxId')
                        ? 'border-amber-400 bg-amber-50/40'
                        : ''
                    }`}
                    value={form.supplierTaxId}
                    onChange={(e) => {
                      const nextTax = e.target.value;
                      const check = validateThaiTaxId(nextTax);
                      setForm({
                        ...form,
                        supplierTaxId: nextTax,
                        payeeEntityType:
                          check.detectedEntityType !== 'unknown'
                            ? check.detectedEntityType
                            : form.payeeEntityType,
                      });
                    }}
                  />
                  {form.supplierTaxId && (
                    <div
                      className={`text-[11px] mt-1 ${
                        validateThaiTaxId(form.supplierTaxId).checksumValid
                          ? 'text-emerald-700'
                          : 'text-amber-700'
                      }`}
                    >
                      {validateThaiTaxId(form.supplierTaxId).reason}
                    </div>
                  )}
                </div>

                <div className="col-md-3">
                  <label className="form-label">สถานะทางกฎหมาย *</label>
                  <select
                    className="form-select"
                    value={form.payeeEntityType}
                    onChange={(e) =>
                      setForm({ ...form, payeeEntityType: e.target.value as EntityLegalType })
                    }
                  >
                    <option value="corporate">นิติบุคคล (ภ.ง.ด. 53)</option>
                    <option value="individual">บุคคลธรรมดา (ภ.ง.ด. 3)</option>
                  </select>
                </div>

                <div className="col-md-4">
                  <label className="form-label">ประเภทเงินได้ตาม ม.40</label>
                  <select
                    className="form-select"
                    value={form.whtIncomeCode}
                    onChange={(e) => {
                      const cat = WHT_INCOME_CATALOG.find((c) => c.code === e.target.value);
                      setForm({
                        ...form,
                        whtIncomeCode: e.target.value,
                        incomeType50Tawi: cat ? cat.labelTh : form.incomeType50Tawi,
                        whtRate: cat ? cat.defaultRate : form.whtRate,
                      });
                    }}
                  >
                    {WHT_INCOME_CATALOG.map((c) => (
                      <option key={c.code} value={c.code}>
                        {c.labelTh} ({c.defaultRate}%)
                      </option>
                    ))}
                  </select>
                </div>

                <div className="col-md-6">
                  <label className="form-label">ข้อความประเภทเงินได้บน 50 ทวิ</label>
                  <input
                    type="text"
                    className="form-control"
                    value={form.incomeType50Tawi}
                    onChange={(e) => setForm({ ...form, incomeType50Tawi: e.target.value })}
                  />
                </div>

                <div className="col-md-6">
                  <label className="form-label">ที่อยู่ผู้รับเงิน (สำหรับ 50 ทวิ / ภ.ง.ด.)</label>
                  <input
                    type="text"
                    className="form-control"
                    value={form.supplierAddress}
                    onChange={(e) => setForm({ ...form, supplierAddress: e.target.value })}
                    placeholder="เลขที่ ถนน แขวง เขต จังหวัด รหัสไปรษณีย์"
                  />
                </div>

                <div
                  className="col-12"
                  data-field-error={fieldErrors.description ? 'true' : undefined}
                >
                  <label className="form-label">
                    รายละเอียดค่าใช้จ่าย *
                    {ocrUnreadableFields.includes('description') && (
                      <span className="text-amber-700 ms-1">(กรุณาพิมพ์เพิ่มเติม)</span>
                    )}
                  </label>
                  <input
                    type="text"
                    className={`form-control ${
                      fieldErrors.description
                        ? FIELD_ERROR_CLASS
                        : ocrUnreadableFields.includes('description')
                          ? 'border-amber-400 bg-amber-50/40'
                          : ''
                    }`}
                    required
                    value={form.description}
                    onChange={(e) => {
                      clearFieldError('description');
                      setForm({ ...form, description: e.target.value });
                    }}
                    placeholder="เช่น ค่าจ้างทีมถ่ายทำวิดีโอ / ค่าเช่าอุปกรณ์ไฟ"
                  />
                  <FieldErrorText message={fieldErrors.description} />
                </div>

                {/* Amount & VAT Treatment Calculator */}
                <div className="col-12">
                  <div className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/70 space-y-3">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <span className="text-xs font-bold text-slate-900">
                        วิธีกรอกยอดเงินและการคำนวณ VAT ซื้อ
                      </span>
                      <div className="grid grid-cols-2 gap-1 p-1 rounded-lg bg-slate-200/80">
                        <button
                          type="button"
                          onClick={() => {
                            if (amountMode !== 'gross_total') {
                              const gross = calcResult.grossTotal;
                              setAmountMode('gross_total');
                              setForm((prev) => ({ ...prev, amount: gross }));
                              setAmountInput(gross > 0 ? String(gross) : '');
                            }
                          }}
                          className={`px-2.5 py-1 rounded-md text-[11px] font-semibold border-0 cursor-pointer transition-colors ${
                            amountMode === 'gross_total'
                              ? 'bg-teal-700 text-white'
                              : 'bg-transparent text-slate-700'
                          }`}
                        >
                          กรอกยอดเต็มตามบิล (แยก ÷ 1.07)
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            if (amountMode !== 'before_vat') {
                              const base = calcResult.preVatBaseAmount;
                              setAmountMode('before_vat');
                              setForm((prev) => ({ ...prev, amount: base }));
                              setAmountInput(base > 0 ? String(base) : '');
                            }
                          }}
                          className={`px-2.5 py-1 rounded-md text-[11px] font-semibold border-0 cursor-pointer transition-colors ${
                            amountMode === 'before_vat'
                              ? 'bg-slate-900 text-white'
                              : 'bg-transparent text-slate-700'
                          }`}
                        >
                          กรอกยอดก่อน VAT
                        </button>
                      </div>
                    </div>

                    <div className="row g-2">
                      <div
                        className="col-md-4"
                        data-field-error={fieldErrors.amount ? 'true' : undefined}
                      >
                        <label className="form-label text-xs mb-1">
                          {amountMode === 'gross_total'
                            ? 'ยอดรวมตามบิล (บาท) *'
                            : 'จำนวนเงิน (ก่อน VAT) *'}
                          {ocrUnreadableFields.includes('amount') && (
                            <span className="text-amber-700 ms-1">(พิมพ์เพิ่ม)</span>
                          )}
                        </label>
                        <input
                          type="text"
                          inputMode="decimal"
                          className={`form-control font-mono-num fw-bold ${
                            fieldErrors.amount
                              ? FIELD_ERROR_CLASS
                              : ocrUnreadableFields.includes('amount')
                                ? 'border-amber-400 bg-amber-50/40'
                                : ''
                          }`}
                          required
                          placeholder="0.00"
                          value={amountInput}
                          onChange={(e) => {
                            clearFieldError('amount');
                            const { text, value } = sanitizeDecimalInput(e.target.value);
                            setAmountInput(text);
                            setForm({ ...form, amount: value });
                          }}
                        />
                        <FieldErrorText message={fieldErrors.amount} />
                      </div>
                      <div className="col-6 col-md-4">
                        <label className="form-label text-xs mb-1">ภาษีมูลค่าเพิ่ม VAT (%)</label>
                        <input
                          type="number"
                          min="0"
                          max="30"
                          step="0.5"
                          className="form-control font-mono-num"
                          value={vatTreatment === 'none' ? 0 : form.vatRate || 7}
                          onChange={(e) => {
                            const nextRate = Math.min(30, Math.max(0, Number(e.target.value) || 0));
                            setForm({ ...form, vatRate: nextRate });
                            if (nextRate <= 0) {
                              setVatTreatment('none');
                              setVatNonDeductible(false);
                            } else if (vatTreatment === 'none') {
                              setVatTreatment('deductible');
                              setVatNonDeductible(false);
                            }
                          }}
                        />
                      </div>
                      <div className="col-6 col-md-4">
                        <label className="form-label text-xs mb-1">หัก ณ ที่จ่าย WHT (%)</label>
                        <input
                          type="number"
                          min="0"
                          max="30"
                          step="0.5"
                          className="form-control font-mono-num"
                          value={form.whtRate}
                          onChange={(e) => setForm({ ...form, whtRate: Number(e.target.value) })}
                        />
                      </div>
                    </div>

                    {/* 3-Way VAT Treatment Selector */}
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setVatTreatment('none');
                          setVatNonDeductible(false);
                          setForm((prev) => ({ ...prev, vatRate: 0 }));
                        }}
                        className={`p-2 rounded-lg border text-left text-xs transition-colors cursor-pointer ${
                          vatTreatment === 'none'
                            ? 'bg-slate-900 text-white border-slate-900'
                            : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                        }`}
                      >
                        <div className="font-bold">ไม่มี VAT (0%)</div>
                        <div className={`text-[10.5px] ${vatTreatment === 'none' ? 'text-slate-300' : 'text-slate-500'}`}>
                          บิลเงินสด / ผู้ขายไม่ได้จด VAT
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setVatTreatment('deductible');
                          setVatNonDeductible(false);
                          setForm((prev) => ({ ...prev, vatRate: prev.vatRate > 0 ? prev.vatRate : 7 }));
                        }}
                        className={`p-2 rounded-lg border text-left text-xs transition-colors cursor-pointer ${
                          vatTreatment === 'deductible'
                            ? 'bg-emerald-700 text-white border-emerald-700'
                            : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                        }`}
                      >
                        <div className="font-bold">VAT ซื้อเคลมได้ (ภ.พ.30)</div>
                        <div className={`text-[10.5px] ${vatTreatment === 'deductible' ? 'text-emerald-100' : 'text-slate-500'}`}>
                          ใบกำกับภาษีเต็มรูปในนามบริษัท
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setVatTreatment('non_deductible');
                          setVatNonDeductible(true);
                          setForm((prev) => ({ ...prev, vatRate: prev.vatRate > 0 ? prev.vatRate : 7 }));
                        }}
                        className={`p-2 rounded-lg border text-left text-xs transition-colors cursor-pointer ${
                          vatTreatment === 'non_deductible'
                            ? 'bg-amber-600 text-white border-amber-600'
                            : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                        }`}
                      >
                        <div className="font-bold">VAT ต้องห้าม (รวมจ่าย)</div>
                        <div className={`text-[10.5px] ${vatTreatment === 'non_deductible' ? 'text-amber-100' : 'text-slate-500'}`}>
                          ชาร์จ EV / รถนั่ง / รับรอง ม.82/5
                        </div>
                      </button>
                    </div>

                    {detectNonDeductibleVatRisk(`${form.description} ${form.supplierName}`).likelyNonDeductible && (
                      <div className="text-[11px] text-amber-900 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
                        คำแนะนำทางภาษี: รายการนี้เข้าข่าย <strong>VAT ต้องห้าม (ม.82/5)</strong> แนะนำเลือก &ldquo;VAT ต้องห้าม (รวมจ่าย)&rdquo; หรือหากมีใบกำกับภาษีเต็มรูปสำหรับรถจดทะเบียนในนามบริษัทที่ไม่ใช่รถยนต์นั่ง &le; 10 ที่นั่ง สามารถเลือก &ldquo;VAT ซื้อเคลมได้&rdquo;
                      </div>
                    )}

                    {amountMode === 'gross_total' && (Number(form.whtRate) || 0) > 0 && (
                      <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                        <input
                          type="checkbox"
                          className="form-check-input mt-0"
                          checked={grossIncludesWhtDeduction}
                          onChange={(e) => setGrossIncludesWhtDeduction(e.target.checked)}
                        />
                        <span>ยอดที่กรอกเป็นยอดจ่ายสุทธิหลังหัก ณ ที่จ่ายแล้ว</span>
                      </label>
                    )}

                    <div className="p-3 bg-white border border-slate-200 rounded-lg grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs font-mono-num">
                      <div>
                        <span className="text-[11px] text-slate-500 block">ฐานก่อน VAT</span>
                        <strong className="text-slate-900">฿{formatTHB(calcResult.preVatBaseAmount)}</strong>
                      </div>
                      <div>
                        <span className="text-[11px] text-slate-500 block">
                          {foldNonDeductibleVat ? 'VAT ต้องห้าม (รวมค่าใช้จ่าย)' : 'VAT เคลม ภ.พ.30'}
                        </span>
                        <strong className={foldNonDeductibleVat ? 'text-amber-700' : 'text-emerald-700'}>
                          ฿{formatTHB(foldNonDeductibleVat ? calcResult.nonDeductibleVatAmount : computedVat)}
                        </strong>
                      </div>
                      <div>
                        <span className="text-[11px] text-slate-500 block">
                          หัก ({form.payeeEntityType === 'individual' ? 'ภ.ง.ด. 3' : 'ภ.ง.ด. 53'})
                        </span>
                        <strong className="text-amber-700">-฿{formatTHB(computedWht)}</strong>
                      </div>
                      <div>
                        <span className="text-[11px] text-rose-700 font-semibold block">
                          จ่ายสุทธิ (ลงบัญชี ฿{formatTHB(effectiveExpenseAmount)})
                        </span>
                        <strong className="text-rose-700 text-sm">฿{formatTHB(computedNetPaid)}</strong>
                      </div>
                    </div>

                    {calcResult.preVatBaseAmount > 0 &&
                      calcResult.preVatBaseAmount < 1000 &&
                      form.whtRate > 0 && (
                        <div className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded px-2.5 py-1.5">
                          หมายเหตุ ท.ป. 4/2528 ข้อ 12 ทวิ: การจ่ายค่าบริการครั้งเดียวไม่ถึง 1,000 บาท ได้รับยกเว้นไม่ต้องหัก ณ ที่จ่าย (เว้นแต่เป็นสัญญาระยะยาวต่อเนื่อง)
                        </div>
                      )}
                  </div>
                </div>
              </div>
            </form>

            {/* Sticky Footer */}
            <div className="px-4 sm:px-5 py-3 border-t border-slate-200 bg-slate-50/95 flex flex-wrap items-center justify-between gap-2 shrink-0">
              <div className="hidden sm:block text-xs text-slate-600 font-mono-num">
                จ่ายสุทธิ: <strong className="text-rose-700 text-sm">฿{formatTHB(computedNetPaid)}</strong>
              </div>
              <div className="flex items-center justify-end gap-2 ms-auto w-full sm:w-auto">
                <button
                  type="button"
                  onClick={() => {
                    setShowModal(false);
                    setEditingExpense(null);
                  }}
                  className="btn btn-light border text-xs sm:text-sm"
                >
                  ยกเลิก
                </button>
                <button
                  type="submit"
                  form="expense-edit-form"
                  className="btn btn-primary px-4 fw-semibold text-xs sm:text-sm"
                >
                  {editingExpense ? 'บันทึกการแก้ไขรายจ่าย' : 'บันทึกรายจ่าย'}
                </button>
              </div>
            </div>
          </div>
        </ModalPortal>
      )}

      {/* Quick Project Creation Modal */}
      {showQuickProjModal && (
        <ModalPortal zIndex={55} onClose={() => setShowQuickProjModal(false)}>
          <div
            className="bg-white border border-slate-200 rounded-2xl w-full max-w-xl shadow-xl animate-figma-modal overflow-hidden max-h-[92dvh] flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between shrink-0 bg-slate-50/80">
              <h3 className="text-base font-bold text-slate-900 m-0">สร้างโปรเจกต์ / Event ใหม่</h3>
              <button
                type="button"
                onClick={() => setShowQuickProjModal(false)}
                className="btn btn-sm btn-light border"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form
              id="quick-proj-expense-form"
              onSubmit={handleQuickProjectCreate}
              className="p-4 sm:p-5 space-y-3.5 overflow-y-auto overscroll-contain flex-1 min-h-0"
            >
              <div>
                <label className="form-label">ชื่อ Event / โครงการ *</label>
                <input
                  type="text"
                  className="form-control"
                  required
                  value={quickProjForm.eventName}
                  onChange={(e) =>
                    setQuickProjForm({ ...quickProjForm, eventName: e.target.value })
                  }
                  placeholder="เช่น งานเปิดตัวสินค้า Q4 2026"
                />
              </div>
              <div>
                <label className="form-label">ลูกค้า *</label>
                <select
                  className="form-select"
                  value={quickProjForm.customerId}
                  onChange={(e) =>
                    setQuickProjForm({ ...quickProjForm, customerId: e.target.value })
                  }
                >
                  {customers.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.companyName}
                    </option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <ThaiDatePickerField
                  label="วันเริ่มงาน (ว/ด/ป)"
                  value={quickProjForm.durationStart}
                  onChange={(nextIso) =>
                    setQuickProjForm({ ...quickProjForm, durationStart: nextIso })
                  }
                />
                <ThaiDatePickerField
                  label="วันสิ้นสุด (ว/ด/ป)"
                  value={quickProjForm.durationEnd}
                  onChange={(nextIso) =>
                    setQuickProjForm({ ...quickProjForm, durationEnd: nextIso })
                  }
                />
              </div>
            </form>
            <div className="px-5 py-3 border-t border-slate-200 bg-slate-50/95 flex justify-end gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setShowQuickProjModal(false)}
                className="btn btn-light border text-xs sm:text-sm"
              >
                ยกเลิก
              </button>
              <button
                type="submit"
                form="quick-proj-expense-form"
                className="btn btn-primary px-4 fw-semibold text-xs sm:text-sm"
              >
                บันทึกโปรเจกต์
              </button>
            </div>
          </div>
        </ModalPortal>
      )}

      {/* Receipt Image Lightbox */}
      {previewReceiptUrl && (
        <ModalPortal
          zIndex={70}
          variant="lightbox"
          onClose={() => setPreviewReceiptUrl(null)}
        >
          <div
            className="bg-white rounded-2xl p-3 sm:p-4 max-w-2xl w-full shadow-2xl animate-figma-modal max-h-[92dvh] flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex justify-between items-center mb-2 shrink-0">
              <span className="text-sm font-bold text-slate-900">หลักฐานใบเสร็จ / สลิปโอนเงิน</span>
              <button
                type="button"
                onClick={() => setPreviewReceiptUrl(null)}
                className="btn btn-sm btn-light border"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 min-h-0 overflow-auto flex items-center justify-center bg-slate-50 rounded-lg">
              <img
                src={previewReceiptUrl}
                alt="ใบเสร็จค่าใช้จ่าย"
                referrerPolicy="no-referrer"
                className="w-full max-h-[75dvh] object-contain rounded-lg"
              />
            </div>
          </div>
        </ModalPortal>
      )}

      {/* 50 Tawi Print Modal */}
      {selected50TawiExpense && (
        <Wht50TawiModal
          expense={selected50TawiExpense}
          company={company}
          onClose={() => setSelected50TawiExpense(null)}
        />
      )}

      {/* Emergency Cash Voucher Modal */}
      {selectedEmergencyVoucher && (
        <EmergencyCashVoucherModal
          expense={selectedEmergencyVoucher}
          company={company}
          onClose={() => setSelectedEmergencyVoucher(null)}
          onNotifyLine={(exp) =>
            sendEmergencyCashLineAlert(exp, company, {
              onOpenVoucherPrint: (target) => setSelectedEmergencyVoucher(target),
            })
          }
        />
      )}

      {/* Multi-Page Scanner Modal (PDF / TIFF / Large Batch Images) */}
      {showScannerModal && (
        <MultiPageScannerModal
          storageFolderPrefix={`expense_receipts/${form.projectId || 'general'}`}
          title="นำเข้าและสแกนเอกสารรายจ่ายจากเครื่องสแกน (PDF / TIFF / หลายหน้า)"
          onComplete={handleMultiPageScanComplete}
          onClose={() => setShowScannerModal(false)}
        />
      )}
    </div>
  );
};
