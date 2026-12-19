import React, { useMemo, useRef, useState } from 'react';
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDocFromServer,
  serverTimestamp,
  updateDoc,
} from 'firebase/firestore';
import {
  AlertCircle,
  AlertTriangle,
  Building2,
  Camera,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Edit3,
  ExternalLink,
  Eye,
  EyeOff,
  FileStack,
  FileText,
  Image as ImageIcon,
  Mail,
  MessageCircle,
  Phone,
  Plus,
  Printer,
  RotateCcw,
  ScanLine,
  Sparkles,
  Trash2,
  Upload,
  UserCheck,
  Users,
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
  CompanyProfile,
  Customer,
  EmergencyCashStatus,
  EmergencyPayerType,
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
  generateEmergencyVoucherNumber,
  getMonthYearFromDate,
  getTodayISO,
  sanitizeDecimalInput,
} from '../utils/formatters';
import { sendEmergencyCashLineAlert } from '../utils/lineClient';
import {
  FIELD_LABELS_TH,
  scanReceiptFile,
  scanReceiptFromDataUrlOrImage,
} from '../utils/receiptOcrClient';
import { validateThaiTaxId, WHT_INCOME_CATALOG } from '../utils/whtCompliance';
import {
  computeExpenseWithVatTreatment,
  resolveExpenseVatBreakdown,
} from '../utils/vatCompliance';
import {
  closeSwal,
  confirmDeleteExpenseItem,
  confirmDeleteUrgentRequest,
  showUploadLoading,
  toastError,
  toastSuccess,
} from '../utils/swal';
import { formatThaiLineBreaks } from '../utils/thaiText';
import { EmergencyCashVoucherModal } from '../components/EmergencyCashVoucherModal';
import {
  MultiPageScannerModal,
  MultiPageScanResult,
} from '../components/MultiPageScannerModal';
import { ThaiDatePickerField } from '../components/ThaiDatePickerField';
import { ModalPortal } from '../components/ModalPortal';
import { ThaiText } from '../components/ThaiText';
import { UrgentRequestEditModal } from '../components/UrgentRequestEditModal';
import { UrgentRequestImportModal } from '../components/UrgentRequestImportModal';
import { UrgentReconciliationPanel } from '../components/UrgentReconciliationPanel';
import {
  checkOverheadReadiness,
  detectNonDeductibleVatRisk,
  ensureCompanyOverheadInfrastructure,
  suggestCategoryForExpenseText,
} from '../utils/companyOverheadSetup';
import {
  compactExpenseCreatePayload,
  diagnoseExpensePermissionFailure,
  formatFriendlyAccountingError,
  validateExpensePayloadForRules,
} from '../utils/thaiErrorMessages';
import {
  findMatchedExpenseForUrgentRequest,
  findMatchedUrgentRequestForExpense,
  getEffectiveUrgentRequestStatus,
  hasBrokenExpenseLink,
  safeUpdateUrgentRequestDoc,
  syncExpenseToUrgentRequest,
} from '../utils/urgentReconciliation';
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
  DEFAULT_EMERGENCY_GROUP_OPTIONS,
  DEFAULT_URGENT_GROUP_OPTIONS,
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

interface EmergencyCashViewProps {
  expenses: Expense[];
  projects: Project[];
  customers: Customer[];
  suppliers: Supplier[];
  categories: ServiceCategory[];
  company: CompanyProfile;
  teamUids: string[];
  urgentRequests?: UrgentExpenseRequest[];
  isEmailAdmin?: boolean;
}

const STATUS_META: Record<
  EmergencyCashStatus,
  { label: string; shortLabel: string; badgeCls: string; activeBtnCls: string }
> = {
  pending_reimburse: {
    label: 'รอตรวจสอบ / เบิกคืน',
    shortLabel: 'รอตรวจ',
    badgeCls: 'bg-amber-100 text-amber-950 border-amber-400',
    activeBtnCls: 'bg-amber-500 text-white border-amber-600 shadow-xs font-bold',
  },
  approved: {
    label: 'อนุมัติจ่ายคืนแล้ว',
    shortLabel: 'อนุมัติแล้ว',
    badgeCls: 'bg-blue-100 text-blue-950 border-blue-400',
    activeBtnCls: 'bg-blue-600 text-white border-blue-700 shadow-xs font-bold',
  },
  reimbursed: {
    label: 'คืนเงินสดเรียบร้อย',
    shortLabel: 'คืนแล้ว',
    badgeCls: 'bg-emerald-50 text-emerald-900 border-emerald-300',
    activeBtnCls: 'bg-emerald-600 text-white border-emerald-700 shadow-xs font-bold',
  },
};

const HIDE_URGENT_TABLE_KEY = 'jkd_hide_urgent_inbox_table';
const HIDE_EMERGENCY_TABLE_KEY = 'jkd_hide_emergency_cash_table';

function readStoredBool(key: string): boolean {
  try {
    return typeof window !== 'undefined' && window.localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function writeStoredBool(key: string, value: boolean): void {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(key, value ? '1' : '0');
    }
  } catch {
    // ignore storage quota errors
  }
}

function getDaysSinceIsoDate(isoDate?: string): number {
  if (!isoDate || isoDate.length < 10) return 0;
  const parsed = new Date(`${isoDate.slice(0, 10)}T00:00:00`);
  if (Number.isNaN(parsed.getTime())) return 0;
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const diffDays = Math.floor((todayStart.getTime() - parsed.getTime()) / 86400000);
  return diffDays > 0 ? diffDays : 0;
}

interface ReimbursementStatusControlProps {
  status: EmergencyCashStatus;
  paymentDate?: string;
  disabled?: boolean;
  onChange: (nextStatus: EmergencyCashStatus) => void;
  compact?: boolean;
}

const ReimbursementStatusControl: React.FC<ReimbursementStatusControlProps> = ({
  status,
  paymentDate,
  disabled = false,
  onChange,
  compact = false,
}) => {
  const daysPending = status === 'reimbursed' ? 0 : getDaysSinceIsoDate(paymentDate);
  const isOverdue = status === 'pending_reimburse' && daysPending >= 3;
  const isApprovedWaiting = status === 'approved';

  const statusHeaderCls =
    status === 'pending_reimburse'
      ? 'bg-amber-100 text-amber-950 border-amber-400'
      : status === 'approved'
        ? 'bg-blue-100 text-blue-950 border-blue-400'
        : 'bg-emerald-50 text-emerald-900 border-emerald-300';

  const StatusIcon =
    status === 'pending_reimburse'
      ? AlertCircle
      : status === 'approved'
        ? Clock
        : CheckCircle2;

  const steps: Array<{ value: EmergencyCashStatus; label: string }> = [
    { value: 'pending_reimburse', label: 'รอตรวจ' },
    { value: 'approved', label: 'อนุมัติ' },
    { value: 'reimbursed', label: 'คืนแล้ว' },
  ];

  return (
    <div className={`flex flex-col gap-1.5 ${compact ? 'w-full' : 'min-w-[196px] mx-auto'}`}>
      {/* High-contrast current status readout */}
      <div
        className={`flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border text-xs font-bold ${statusHeaderCls}`}
      >
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <StatusIcon className="w-3.5 h-3.5 shrink-0" />
          <span>
            {status === 'pending_reimburse'
              ? 'รอการตรวจสอบ'
              : status === 'approved'
                ? 'อนุมัติจ่ายคืนแล้ว'
                : 'คืนเงินสดเรียบร้อย'}
          </span>
        </span>
        {isOverdue && (
          <span className="text-[10.5px] font-mono-num font-bold text-rose-800 whitespace-nowrap">
            ค้าง {daysPending} วัน
          </span>
        )}
        {isApprovedWaiting && daysPending >= 3 && (
          <span className="text-[10.5px] font-mono-num font-semibold text-blue-800 whitespace-nowrap">
            รอจ่าย {daysPending} วัน
          </span>
        )}
      </div>

      {/* 1-click 3-step segmented status selector */}
      <div
        role="group"
        aria-label="เปลี่ยนสถานะเบิกคืนเงินสด"
        className="grid grid-cols-3 gap-1 p-0.5 bg-slate-100 border border-slate-200 rounded-lg"
      >
        {steps.map((step) => {
          const active = status === step.value;
          return (
            <button
              key={step.value}
              type="button"
              disabled={disabled || active}
              aria-pressed={active}
              onClick={() => onChange(step.value)}
              className={`min-h-[30px] px-1.5 py-1 text-[11px] rounded-md border transition-colors whitespace-nowrap disabled:cursor-default ${
                active
                  ? STATUS_META[step.value].activeBtnCls
                  : 'border-transparent text-slate-600 hover:text-slate-900 hover:bg-white font-medium'
              } ${disabled && !active ? 'opacity-50' : ''}`}
            >
              {step.label}
            </button>
          );
        })}
      </div>

      {status === 'pending_reimburse' && (
        <div className="text-[10.5px] text-amber-900 text-center leading-tight">
          ยังไม่ได้เปลี่ยนสถานะ — กด “อนุมัติ” หรือ “คืนแล้ว” ได้ทันที
        </div>
      )}
    </div>
  );
};

export const EmergencyCashView: React.FC<EmergencyCashViewProps> = ({
  expenses,
  projects,
  customers,
  suppliers,
  categories,
  company,
  teamUids,
  urgentRequests = [],
  isEmailAdmin = false,
}) => {
  const oaId = (company.lineOaId || '@421khbew').trim() || '@421khbew';

  const [importingRequest, setImportingRequest] = useState<UrgentExpenseRequest | null>(null);
  const [editingUrgentRequest, setEditingUrgentRequest] = useState<UrgentExpenseRequest | null>(null);
  const [settingUpOverhead, setSettingUpOverhead] = useState(false);
  const [vatNonDeductible, setVatNonDeductible] = useState(false);
  const [showRichMenuGuide, setShowRichMenuGuide] = useState(false);
  const [deletingUrgentId, setDeletingUrgentId] = useState<string | null>(null);
  const [deletingExpenseId, setDeletingExpenseId] = useState<string | null>(null);
  const [updatingStatusId, setUpdatingStatusId] = useState<string | null>(null);
  const [hideUrgentTable, setHideUrgentTable] = useState<boolean>(() =>
    readStoredBool(HIDE_URGENT_TABLE_KEY)
  );
  const [hideEmergencyTable, setHideEmergencyTable] = useState<boolean>(() =>
    readStoredBool(HIDE_EMERGENCY_TABLE_KEY)
  );

  const toggleHideUrgentTable = () => {
    setHideUrgentTable((prev) => {
      const next = !prev;
      writeStoredBool(HIDE_URGENT_TABLE_KEY, next);
      return next;
    });
  };

  const toggleHideEmergencyTable = () => {
    setHideEmergencyTable((prev) => {
      const next = !prev;
      writeStoredBool(HIDE_EMERGENCY_TABLE_KEY, next);
      return next;
    });
  };

  const overheadReadiness = useMemo(
    () => checkOverheadReadiness(company, customers, projects, categories),
    [company, customers, projects, categories]
  );

  const urgentFormUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}${window.location.pathname}?mode=urgent`
      : '?mode=urgent';

  const [search, setSearch] = useState('');
  const [filterStatus, setFilterStatus] = useState<'all' | EmergencyCashStatus>('all');
  const [filterPayerType, setFilterPayerType] = useState<'all' | EmergencyPayerType>('all');
  const [filterPayerKey, setFilterPayerKey] = useState<string>('all');
  const [filterCategory, setFilterCategory] = useState<string>('all');
  const [dateFilter, setDateFilter] = useState<LedgerDateFilter>({
    year: 'all',
    month: 'all',
    exactDate: '',
  });
  const [sortBy, setSortBy] = useState<LedgerSortOption>('date_desc');
  const [groupBy, setGroupBy] = useState<LedgerGroupByOption>('none');
  const [collapsedExpenseGroups, setCollapsedExpenseGroups] = useState<Record<string, boolean>>({});

  // Urgent Requests inbox search, filters, sorting, and grouping
  const [urgentSearch, setUrgentSearch] = useState('');
  const [urgentFilterStatus, setUrgentFilterStatus] = useState<
    'all' | 'pending_review' | 'imported' | 'approved' | 'rejected'
  >('all');
  const [urgentFilterRequester, setUrgentFilterRequester] = useState<string>('all');
  const [urgentFilterCategory, setUrgentFilterCategory] = useState<string>('all');
  const [urgentDateFilter, setUrgentDateFilter] = useState<LedgerDateFilter>({
    year: 'all',
    month: 'all',
    exactDate: '',
  });
  const [urgentSortBy, setUrgentSortBy] = useState<LedgerSortOption>('date_desc');
  const [urgentGroupBy, setUrgentGroupBy] = useState<LedgerGroupByOption>('none');
  const [collapsedUrgentGroups, setCollapsedUrgentGroups] = useState<Record<string, boolean>>({});

  const [showModal, setShowModal] = useState(false);
  const [editingExpense, setEditingExpense] = useState<Expense | null>(null);
  const [voucherExpense, setVoucherExpense] = useState<Expense | null>(null);
  const [previewPhotoUrl, setPreviewPhotoUrl] = useState<string | null>(null);
  const [showScannerModal, setShowScannerModal] = useState(false);
  const [saving, setSaving] = useState(false);
  const [ocrStatus, setOcrStatus] = useState<'idle' | 'scanning' | 'success' | 'partial' | 'error'>('idle');
  const [ocrNote, setOcrNote] = useState('');
  const [ocrUnreadableFields, setOcrUnreadableFields] = useState<string[]>([]);

  // Quick Project creation if needed
  const [showQuickProjModal, setShowQuickProjModal] = useState(false);
  const [quickProjForm, setQuickProjForm] = useState({
    eventName: '',
    customerId: '',
    durationStart: getTodayISO(),
    durationEnd: getTodayISO(),
  });

  const [form, setForm] = useState({
    projectId: '',
    payerType: 'employee' as EmergencyPayerType,
    payerName: '',
    payerPhone: '',
    supplierId: '',
    supplierName: '',
    supplierTaxId: '',
    payeeEntityType: 'corporate' as EntityLegalType,
    whtIncomeCode: '40(8)_service_3',
    categoryId: '',
    categoryName: '',
    description: '',
    urgencyReason: '',
    amount: 0,
    vatRate: 0,
    whtRate: 0,
    paymentDate: getTodayISO(),
    receiptUrl: '',
    extraPhotoUrl: '',
    scanFileUrl: '',
    scanFileName: '',
    scanFileType: '',
    scanPageCount: 0,
    scanFileSizeBytes: 0,
    emergencyStatus: 'pending_reimburse' as EmergencyCashStatus,
    notifyLineOnSave: true,
  });
  const [amountInput, setAmountInput] = useState<string>('');
  const [amountMode, setAmountMode] = useState<'before_vat' | 'gross_total'>('gross_total');
  const [vatTreatment, setVatTreatment] = useState<VatTreatment>('none');
  const [grossIncludesWhtDeduction, setGrossIncludesWhtDeduction] = useState<boolean>(false);
  const formRef = useRef<HTMLFormElement>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  const vendorCatalog = useMemo(
    () => buildVendorCatalog({ suppliers, expenses, urgentRequests }),
    [suppliers, expenses, urgentRequests]
  );

  const clearFieldError = (fieldKey: string) => {
    setFieldErrors((prev) => {
      if (!prev[fieldKey]) return prev;
      const next = { ...prev };
      delete next[fieldKey];
      return next;
    });
  };

  const emergencyExpenses = useMemo(
    () => expenses.filter((e) => Boolean(e.isEmergencyCash)),
    [expenses]
  );

  const urgentDateChoices = useMemo(
    () => extractAvailableDateChoices(urgentRequests.map((r) => r.paymentDate)),
    [urgentRequests]
  );

  const urgentRequesterOptions = useMemo(() => {
    const counts = new Map<string, { label: string; count: number }>();
    for (const r of urgentRequests) {
      const name = (r.payerName || '').trim() || 'ไม่ระบุผู้ส่ง';
      const role = r.payerType === 'supplier' ? 'ซัพพลายเยอร์' : 'พนักงาน';
      const key = `${name.toLowerCase()}|${r.payerType}`;
      const prev = counts.get(key);
      counts.set(key, { label: `${name} (${role})`, count: (prev?.count || 0) + 1 });
    }
    return [
      { value: 'all', label: `ผู้ส่งเรื่องทั้งหมด (${urgentRequests.length})` },
      ...Array.from(counts.entries())
        .sort((a, b) => b[1].count - a[1].count || a[1].label.localeCompare(b[1].label, 'th'))
        .map(([value, info]) => ({ value, label: `${info.label} · ${info.count}` })),
    ];
  }, [urgentRequests]);

  const urgentCategoryOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of urgentRequests) {
      const cat = inferExpenseCategoryLabel({
        description: r.description,
        vendorName: r.vendorName,
        projectName: r.projectName,
      });
      counts.set(cat, (counts.get(cat) || 0) + 1);
    }
    return [
      { value: 'all', label: 'ทุกประเภทค่าใช้จ่าย' },
      ...Array.from(counts.entries())
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'th'))
        .map(([cat, count]) => ({ value: cat, label: `${cat} (${count})` })),
    ];
  }, [urgentRequests]);

  const filteredUrgentRequests = useMemo(() => {
    const q = urgentSearch.trim().toLowerCase();
    return urgentRequests.filter((r) => {
      const effStatus = getEffectiveUrgentRequestStatus(r, expenses);
      if (urgentFilterStatus !== 'all' && effStatus !== urgentFilterStatus) return false;
      if (urgentFilterRequester !== 'all') {
        const reqKey = `${((r.payerName || '').trim() || 'ไม่ระบุผู้ส่ง').toLowerCase()}|${r.payerType}`;
        if (reqKey !== urgentFilterRequester) return false;
      }
      if (urgentFilterCategory !== 'all') {
        const cat = inferExpenseCategoryLabel({
          description: r.description,
          vendorName: r.vendorName,
          projectName: r.projectName,
        });
        if (cat !== urgentFilterCategory) return false;
      }
      if (!matchesDateFilter(r.paymentDate, urgentDateFilter)) return false;
      if (!q) return true;
      return (
        (r.voucherNo || '').toLowerCase().includes(q) ||
        (r.payerName || '').toLowerCase().includes(q) ||
        (r.vendorName || '').toLowerCase().includes(q) ||
        (r.projectName || '').toLowerCase().includes(q) ||
        (r.description || '').toLowerCase().includes(q) ||
        (r.submitterPhone || '').toLowerCase().includes(q) ||
        (r.submitterLineId || '').toLowerCase().includes(q)
      );
    });
  }, [
    urgentRequests,
    expenses,
    urgentSearch,
    urgentFilterStatus,
    urgentFilterRequester,
    urgentFilterCategory,
    urgentDateFilter,
  ]);

  const urgentAccessors = useMemo(
    () => ({
      getDate: (r: UrgentExpenseRequest) => r.paymentDate,
      getTimestampMs: (r: UrgentExpenseRequest) =>
        r.createdAt?.toMillis ? r.createdAt.toMillis() : 0,
      getNetAmount: (r: UrgentExpenseRequest) => r.netPaid || 0,
      getBaseAmount: (r: UrgentExpenseRequest) => r.amount || 0,
      getCategory: (r: UrgentExpenseRequest) =>
        inferExpenseCategoryLabel({
          description: r.description,
          vendorName: r.vendorName,
          projectName: r.projectName,
        }),
      getRequesterKey: (r: UrgentExpenseRequest) =>
        `${((r.payerName || '').trim() || 'ไม่ระบุผู้ส่ง').toLowerCase()}|${r.payerType}`,
      getRequesterLabel: (r: UrgentExpenseRequest) =>
        `${(r.payerName || '').trim() || 'ไม่ระบุผู้ส่ง'} (${r.payerType === 'supplier' ? 'ซัพพลายเยอร์' : 'พนักงาน'})`,
      getVendor: (r: UrgentExpenseRequest) =>
        (r.vendorName || '').trim() || (r.payerName || '').trim() || 'ไม่ระบุร้านค้า',
      getProject: (r: UrgentExpenseRequest) => r.projectName || 'ทั่วไป',
      isPending: (r: UrgentExpenseRequest) =>
        getEffectiveUrgentRequestStatus(r, expenses) === 'pending_review',
    }),
    [expenses]
  );

  const groupedUrgentRequests = useMemo(
    () => groupLedgerItems(filteredUrgentRequests, urgentGroupBy, urgentSortBy, urgentAccessors),
    [filteredUrgentRequests, urgentGroupBy, urgentSortBy, urgentAccessors]
  );

  const urgentFilteredNetTotal = useMemo(
    () => filteredUrgentRequests.reduce((sum, r) => sum + (r.netPaid || 0), 0),
    [filteredUrgentRequests]
  );

  const urgentFilteredPending = useMemo(() => {
    let count = 0;
    let amount = 0;
    for (const r of filteredUrgentRequests) {
      if (getEffectiveUrgentRequestStatus(r, expenses) === 'pending_review') {
        count += 1;
        amount += r.netPaid || 0;
      }
    }
    return { count, amount };
  }, [filteredUrgentRequests, expenses]);

  const urgentHasActiveFilters =
    Boolean(urgentSearch.trim()) ||
    urgentFilterStatus !== 'all' ||
    urgentFilterRequester !== 'all' ||
    urgentFilterCategory !== 'all' ||
    urgentDateFilter.year !== 'all' ||
    urgentDateFilter.month !== 'all' ||
    Boolean(urgentDateFilter.exactDate) ||
    urgentGroupBy !== 'none' ||
    urgentSortBy !== 'date_desc';

  const resetUrgentFilters = () => {
    setUrgentSearch('');
    setUrgentFilterStatus('all');
    setUrgentFilterRequester('all');
    setUrgentFilterCategory('all');
    setUrgentDateFilter({ year: 'all', month: 'all', exactDate: '' });
    setUrgentSortBy('date_desc');
    setUrgentGroupBy('none');
    setCollapsedUrgentGroups({});
  };

  const expenseDateChoices = useMemo(
    () => extractAvailableDateChoices(emergencyExpenses.map((e) => e.paymentDate)),
    [emergencyExpenses]
  );

  const expensePayerOptions = useMemo(() => {
    const counts = new Map<string, { label: string; count: number }>();
    for (const e of emergencyExpenses) {
      const name = (e.payerName || e.supplierName || '').trim() || 'ไม่ระบุผู้สำรองจ่าย';
      const role = e.payerType === 'supplier' ? 'ซัพพลายเยอร์' : 'พนักงาน';
      const key = `${name.toLowerCase()}|${e.payerType || 'employee'}`;
      const prev = counts.get(key);
      counts.set(key, { label: `${name} (${role})`, count: (prev?.count || 0) + 1 });
    }
    return [
      { value: 'all', label: `ผู้สำรองจ่ายรายคน (ทั้งหมด ${emergencyExpenses.length})` },
      ...Array.from(counts.entries())
        .sort((a, b) => b[1].count - a[1].count || a[1].label.localeCompare(b[1].label, 'th'))
        .map(([value, info]) => ({ value, label: `${info.label} · ${info.count}` })),
    ];
  }, [emergencyExpenses]);

  const expenseCategoryOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const e of emergencyExpenses) {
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
  }, [emergencyExpenses]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return emergencyExpenses.filter((e) => {
      const st = e.emergencyStatus || 'pending_reimburse';
      if (filterStatus !== 'all' && st !== filterStatus) return false;
      if (filterPayerType !== 'all' && (e.payerType || 'employee') !== filterPayerType) return false;
      if (filterPayerKey !== 'all') {
        const key = `${((e.payerName || e.supplierName || '').trim() || 'ไม่ระบุผู้สำรองจ่าย').toLowerCase()}|${e.payerType || 'employee'}`;
        if (key !== filterPayerKey) return false;
      }
      if (filterCategory !== 'all') {
        const cat = inferExpenseCategoryLabel({
          categoryName: e.categoryName,
          description: e.description,
          vendorName: e.supplierName,
          projectName: e.eventName,
        });
        if (cat !== filterCategory) return false;
      }
      if (!matchesDateFilter(e.paymentDate, dateFilter)) return false;
      if (!q) return true;
      return (
        (e.emergencyVoucherNo || '').toLowerCase().includes(q) ||
        (e.payerName || '').toLowerCase().includes(q) ||
        e.supplierName.toLowerCase().includes(q) ||
        e.eventName.toLowerCase().includes(q) ||
        e.description.toLowerCase().includes(q) ||
        (e.categoryName || '').toLowerCase().includes(q)
      );
    });
  }, [
    emergencyExpenses,
    search,
    filterStatus,
    filterPayerType,
    filterPayerKey,
    filterCategory,
    dateFilter,
  ]);

  const expenseAccessors = useMemo(
    () => ({
      getDate: (e: Expense) => e.paymentDate,
      getTimestampMs: (e: Expense) => (e.createdAt?.toMillis ? e.createdAt.toMillis() : 0),
      getNetAmount: (e: Expense) => e.netPaid || 0,
      getBaseAmount: (e: Expense) => e.amount || 0,
      getCategory: (e: Expense) =>
        inferExpenseCategoryLabel({
          categoryName: e.categoryName,
          description: e.description,
          vendorName: e.supplierName,
          projectName: e.eventName,
        }),
      getRequesterKey: (e: Expense) =>
        `${((e.payerName || e.supplierName || '').trim() || 'ไม่ระบุผู้สำรองจ่าย').toLowerCase()}|${e.payerType || 'employee'}`,
      getRequesterLabel: (e: Expense) =>
        `${(e.payerName || e.supplierName || '').trim() || 'ไม่ระบุผู้สำรองจ่าย'} (${e.payerType === 'supplier' ? 'ซัพพลายเยอร์' : 'พนักงาน'})`,
      getVendor: (e: Expense) => (e.supplierName || '').trim() || 'ไม่ระบุร้านค้า',
      getProject: (e: Expense) => e.eventName || 'ทั่วไป',
      isPending: (e: Expense) => (e.emergencyStatus || 'pending_reimburse') !== 'reimbursed',
    }),
    []
  );

  const groupedEmergencyExpenses = useMemo(
    () => groupLedgerItems(filtered, groupBy, sortBy, expenseAccessors),
    [filtered, groupBy, sortBy, expenseAccessors]
  );

  const sortedFlatExpenses = useMemo(
    () => groupedEmergencyExpenses.flatMap((g) => g.items),
    [groupedEmergencyExpenses]
  );

  const filteredNetTotal = useMemo(
    () => filtered.reduce((sum, e) => sum + (e.netPaid || 0), 0),
    [filtered]
  );

  const filteredPendingReimburse = useMemo(() => {
    let count = 0;
    let amount = 0;
    for (const e of filtered) {
      if ((e.emergencyStatus || 'pending_reimburse') !== 'reimbursed') {
        count += 1;
        amount += e.netPaid || 0;
      }
    }
    return { count, amount };
  }, [filtered]);

  const expenseHasActiveFilters =
    Boolean(search.trim()) ||
    filterStatus !== 'all' ||
    filterPayerType !== 'all' ||
    filterPayerKey !== 'all' ||
    filterCategory !== 'all' ||
    dateFilter.year !== 'all' ||
    dateFilter.month !== 'all' ||
    Boolean(dateFilter.exactDate) ||
    groupBy !== 'none' ||
    sortBy !== 'date_desc';

  const resetExpenseFilters = () => {
    setSearch('');
    setFilterStatus('all');
    setFilterPayerType('all');
    setFilterPayerKey('all');
    setFilterCategory('all');
    setDateFilter({ year: 'all', month: 'all', exactDate: '' });
    setSortBy('date_desc');
    setGroupBy('none');
    setCollapsedExpenseGroups({});
  };

  const stats = useMemo(() => {
    return emergencyExpenses.reduce(
      (acc, e) => {
        const st = e.emergencyStatus || 'pending_reimburse';
        if (st === 'pending_reimburse') {
          acc.pendingCount += 1;
          acc.pendingAmount += e.netPaid;
        } else if (st === 'approved') {
          acc.approvedCount += 1;
          acc.approvedAmount += e.netPaid;
        } else {
          acc.reimbursedCount += 1;
          acc.reimbursedAmount += e.netPaid;
        }
        if (!e.receiptUrl && !e.scanFileUrl) {
          acc.missingReceiptCount += 1;
        }
        acc.totalAmount += e.netPaid;
        return acc;
      },
      {
        pendingCount: 0,
        pendingAmount: 0,
        approvedCount: 0,
        approvedAmount: 0,
        reimbursedCount: 0,
        reimbursedAmount: 0,
        missingReceiptCount: 0,
        totalAmount: 0,
      }
    );
  }, [emergencyExpenses]);

  const urgentAlertStats = useMemo(() => {
    let pendingReviewCount = 0;
    let pendingReviewAmount = 0;
    let brokenLinkCount = 0;
    let missingReceiptCount = 0;
    for (const r of urgentRequests) {
      const eff = getEffectiveUrgentRequestStatus(r, expenses);
      if (eff === 'pending_review') {
        pendingReviewCount += 1;
        pendingReviewAmount += r.netPaid || 0;
      }
      if (expenses.length > 0 && hasBrokenExpenseLink(r, expenses)) {
        brokenLinkCount += 1;
      }
      if (!r.receiptUrl) {
        missingReceiptCount += 1;
      }
    }
    return {
      pendingReviewCount,
      pendingReviewAmount,
      brokenLinkCount,
      missingReceiptCount,
      totalUnresolved: pendingReviewCount + brokenLinkCount,
    };
  }, [urgentRequests, expenses]);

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

  const openCreateModal = () => {
    if (projects.length === 0) {
      if (customers.length === 0) {
        toastError('กรุณาสร้างข้อมูลลูกค้าก่อน', 'ไปที่เมนู "ลูกค้าและวิเคราะห์" เพื่อเพิ่มลูกค้าอย่างน้อย 1 ราย');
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

    setEditingExpense(null);
    setForm({
      projectId: projects[0].id,
      payerType: 'employee',
      payerName: auth.currentUser?.displayName || '',
      payerPhone: '',
      supplierId: '',
      supplierName: '',
      supplierTaxId: '',
      payeeEntityType: 'corporate',
      whtIncomeCode: '40(8)_service_3',
      categoryId: categories[0]?.id || '',
      categoryName: categories[0]?.name || '',
      description: '',
      urgencyReason: '',
      amount: 0,
      vatRate: 0,
      whtRate: 0,
      paymentDate: getTodayISO(),
      receiptUrl: '',
      extraPhotoUrl: '',
      scanFileUrl: '',
      scanFileName: '',
      scanFileType: '',
      scanPageCount: 0,
      scanFileSizeBytes: 0,
      emergencyStatus: 'pending_reimburse',
      notifyLineOnSave: true,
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

  const openEditModal = (exp: Expense) => {
    const breakdown = resolveExpenseVatBreakdown(exp);
    const seedInput =
      breakdown.treatment === 'non_deductible' ? breakdown.grossTotal : breakdown.baseBeforeVat;
    setEditingExpense(exp);
    setForm({
      projectId: exp.projectId,
      payerType: exp.payerType || 'employee',
      payerName: exp.payerName || exp.supplierName,
      payerPhone: exp.payerPhone || '',
      supplierId: exp.supplierId || '',
      supplierName: exp.supplierName,
      supplierTaxId: exp.supplierTaxId || '',
      payeeEntityType: exp.payeeEntityType || 'corporate',
      whtIncomeCode: exp.whtIncomeCode || '40(8)_service_3',
      categoryId: exp.categoryId || '',
      categoryName: exp.categoryName || '',
      description: exp.description,
      urgencyReason: exp.urgencyReason || '',
      amount: seedInput,
      vatRate: breakdown.effectiveVatRate,
      whtRate: exp.whtRate,
      paymentDate: exp.paymentDate,
      receiptUrl: exp.receiptUrl || '',
      extraPhotoUrl: exp.extraPhotoUrl || '',
      scanFileUrl: exp.scanFileUrl || '',
      scanFileName: exp.scanFileName || '',
      scanFileType: exp.scanFileType || '',
      scanPageCount: exp.scanPageCount || 0,
      scanFileSizeBytes: exp.scanFileSizeBytes || 0,
      emergencyStatus: exp.emergencyStatus || 'pending_reimburse',
      notifyLineOnSave: false,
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
      setEditingExpense(null);
      setForm((prev) => ({
        ...prev,
        projectId: refDoc.id,
        payerName: auth.currentUser?.displayName || '',
      }));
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
    setForm((prev) => ({
      ...prev,
      supplierId: sup.id,
      supplierName: sup.name,
      supplierTaxId: sup.taxId || '',
      payeeEntityType: sup.entityType || 'corporate',
      categoryId: sup.categoryId,
      categoryName: sup.categoryName || cat?.name || '',
      payerName: prev.payerType === 'supplier' ? sup.name : prev.payerName,
      payerPhone: prev.payerType === 'supplier' && sup.phone ? sup.phone : prev.payerPhone,
    }));
  };

  const applyOcrDataToForm = (res: Awaited<ReturnType<typeof scanReceiptFile>>) => {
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
      applyOcrDataToForm(result.ocrResult);
    }
    toastSuccess(`แนบเอกสารสแกน ${result.scanPageCount} หน้าแล้ว`);
  };

  const handlePhotoUpload = async (
    targetField: 'receiptUrl' | 'extraPhotoUrl',
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const targetProjectId = form.projectId || 'emergency';
    showUploadLoading(
      targetField === 'receiptUrl' ? 'กำลังอัปโหลดและสแกนข้อมูลจากรูปใบเสร็จ...' : 'กำลังอัปโหลดรูปภาพหน้างาน...'
    );
    try {
      const urlPromise = uploadAssetFile(
        `emergency_cash/${targetProjectId}/${Date.now()}_${file.name}`,
        file
      );
      if (targetField === 'receiptUrl') {
        setOcrStatus('scanning');
        setOcrNote('กำลังอ่านข้อความและยอดเงินจากรูปใบเสร็จด้วย AI...');
        const [url, ocrRes] = await Promise.all([urlPromise, scanReceiptFile(file)]);
        const { url: safeReceiptUrl } = await ensureImageUrlWithinLimit(url, 42000, 640, 0.64);
        setForm((prev) => ({ ...prev, receiptUrl: safeReceiptUrl }));
        closeSwal();
        applyOcrDataToForm(ocrRes);
        toastSuccess('แนบรูปใบเสร็จและดึงข้อมูลเบื้องต้นแล้ว');
      } else {
        const url = await urlPromise;
        const { url: safeExtraUrl } = await ensureImageUrlWithinLimit(url, 42000, 640, 0.64);
        setForm((prev) => ({ ...prev, [targetField]: safeExtraUrl }));
        closeSwal();
        toastSuccess('แนบรูปภาพหน้างานเรียบร้อยแล้ว');
      }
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
    applyOcrDataToForm(res);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const uid = auth.currentUser?.uid;
    if (!uid) return;

    const proj = projects.find((p) => p.id === form.projectId);
    const payerName = clampString(form.payerName, FIELD_LIMITS.companyName);
    const vendorName = clampString(form.supplierName || form.payerName, FIELD_LIMITS.companyName);
    const description = clampString(form.description, FIELD_LIMITS.description);

    const nextErrors: Record<string, string> = {};
    if (!proj) {
      nextErrors.projectId = 'กรุณาเลือกโปรเจกต์ / ศูนย์ต้นทุน (Event Name)';
    }
    if (!form.paymentDate || form.paymentDate.trim().length < 8) {
      nextErrors.paymentDate = 'กรุณาระบุวันที่ออกเงินสดจ่าย';
    }
    if (!payerName) {
      nextErrors.payerName = 'กรุณากรอกชื่อผู้สำรองเงินสดจ่ายล่วงหน้า';
    }
    if (!description) {
      nextErrors.description = 'กรุณากรอกรายละเอียดค่าใช้จ่ายฉุกเฉิน';
    }
    if ((Number(form.amount) || 0) <= 0) {
      nextErrors.amount = 'กรุณาระบุจำนวนเงินสดที่จ่ายจริงมากกว่า 0 บาท';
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

    setSaving(true);
    const activeTeam = sanitizeTeamUids(uid, teamUids);

    let projectExistsInDb: boolean | undefined = undefined;
    let lastAttemptedPayload: Record<string, unknown> | null = null;

    try {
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

      const [{ url: safeReceiptUrl }, { url: safeExtraPhotoUrl }] = await Promise.all([
        ensureImageUrlWithinLimit(form.receiptUrl, 42000, 640, 0.64),
        ensureImageUrlWithinLimit(form.extraPhotoUrl, 42000, 640, 0.64),
      ]);

      const voucherNo =
        editingExpense?.emergencyVoucherNo ||
        generateEmergencyVoucherNumber(expenses, form.paymentDate);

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

      const payloadData = {
        projectId: proj.id,
        eventName: clampString(proj.eventName, FIELD_LIMITS.eventName),
        supplierId: clampString(form.supplierId, 120),
        supplierName: vendorName,
        supplierTaxId: clampString(form.supplierTaxId, FIELD_LIMITS.taxId),
        supplierAddress: '',
        payeeEntityType: form.payeeEntityType,
        whtFormType: resolvedFormType,
        whtIncomeCode: clampString(form.whtIncomeCode, 60),
        categoryId: clampString(form.categoryId, 120),
        categoryName: clampString(form.categoryName || 'ค่าใช้จ่ายเงินสดฉุกเฉิน', 150),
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
        incomeType50Tawi: clampString(
          WHT_INCOME_CATALOG.find((c) => c.code === form.whtIncomeCode)?.labelTh ||
            'ค่าใช้จ่ายเงินสดฉุกเฉิน / สำรองจ่าย',
          200
        ),
        isEmergencyCash: true,
        emergencyVoucherNo: clampString(voucherNo, 60),
        payerType: form.payerType,
        payerName,
        payerPhone: clampString(form.payerPhone, FIELD_LIMITS.phone),
        urgencyReason: clampString(form.urgencyReason, 500),
        emergencyStatus: form.emergencyStatus,
        lineNotifiedAt: clampString(editingExpense?.lineNotifiedAt || '', 50),
        lineNotifyChannel: clampString(editingExpense?.lineNotifyChannel || '', 50),
        teamUids: activeTeam,
        updatedAt: serverTimestamp(),
      };

      const createPayload = compactExpenseCreatePayload({
        ...payloadData,
        createdBy: uid,
        createdAt: serverTimestamp(),
      });
      const createOrUpdatePayload = editingExpense
        ? {
            ...payloadData,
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

      let savedExpense: Expense;

      const performExpenseWrite = async (): Promise<Expense> => {
        if (editingExpense) {
          await updateDoc(doc(db, 'expenses', editingExpense.id), payloadData);
          return {
            ...editingExpense,
            ...payloadData,
          } as Expense;
        }
        const refDoc = await addDoc(collection(db, 'expenses'), {
          ...createPayload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        return {
          id: refDoc.id,
          ...payloadData,
          createdBy: uid,
        } as Expense;
      };

      try {
        savedExpense = await performExpenseWrite();
      } catch (writeErr) {
        const errCode = (writeErr as { code?: string })?.code || '';
        const errMsg = writeErr instanceof Error ? writeErr.message : String(writeErr || '');
        if (
          (errCode === 'permission-denied' || errMsg.toLowerCase().includes('permission')) &&
          auth.currentUser
        ) {
          try {
            await auth.currentUser.getIdToken(true);
            savedExpense = await performExpenseWrite();
          } catch (retryErr) {
            throw retryErr;
          }
        } else {
          throw writeErr;
        }
      }

      let syncedUrgentBack = false;
      let syncBackWarning = '';
      if (editingExpense && isEmailAdmin) {
        const linkedUrgent = findMatchedUrgentRequestForExpense(savedExpense, urgentRequests);
        if (linkedUrgent) {
          try {
            await syncExpenseToUrgentRequest(savedExpense, linkedUrgent);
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
          `อัปเดตใบเบิก ${voucherNo} แล้ว แต่ยังซิงก์กลับไปคำขอเบิกด่วนไม่สำเร็จ`,
          syncBackWarning
        );
      } else {
        toastSuccess(
          editingExpense
            ? syncedUrgentBack
              ? `อัปเดตใบเบิก ${voucherNo} และซิงก์ข้อมูลคำขอเบิกด่วนให้ตรงกันเรียบร้อย`
              : `อัปเดตใบเบิกเงินสดฉุกเฉิน ${voucherNo} เรียบร้อย`
            : `บันทึกเอกสาร ${voucherNo} เข้าสู่ระบบแล้ว`
        );
      }

      rememberVendorEntry({
        name: vendorName,
        taxId: form.supplierTaxId,
        entityType: form.payeeEntityType,
        categoryId: form.categoryId,
        categoryName: form.categoryName,
        supplierId: form.supplierId,
      });

      setShowModal(false);

      if (form.notifyLineOnSave) {
        await sendEmergencyCashLineAlert(savedExpense, company, {
          onOpenVoucherPrint: (exp) => setVoucherExpense(exp),
        });
      }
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
        actionLabel: editingExpense ? 'บันทึกการแก้ไขใบเบิกเงินสด' : 'บันทึกใบเบิกเงินสดฉุกเฉิน',
        targetCollection: 'expenses',
        projectExistsInDb: diagResult.projectExistsOnServer ?? projectExistsInDb,
        diagnosticDetail: diagResult.diagnosticDetail,
      });
      toastError(friendly.title, friendly.message);
    } finally {
      setSaving(false);
    }
  };

  const handleStatusChange = async (exp: Expense, nextStatus: EmergencyCashStatus) => {
    if (updatingStatusId === exp.id) return;
    setUpdatingStatusId(exp.id);
    try {
      await updateDoc(doc(db, 'expenses', exp.id), {
        emergencyStatus: nextStatus,
        updatedAt: serverTimestamp(),
      });
      toastSuccess(`อัปเดตสถานะ ${exp.emergencyVoucherNo || ''} เป็น "${STATUS_META[nextStatus].label}"`);
    } catch (error) {
      logFirestoreError(error, OperationType.UPDATE, `expenses/${exp.id}`);
      const friendly = formatFriendlyAccountingError(error, {
        actionLabel: 'อัปเดตสถานะการเบิกจ่าย',
        targetCollection: 'expenses',
      });
      toastError(friendly.title, friendly.message);
    } finally {
      setUpdatingStatusId(null);
    }
  };

  const handleDelete = async (exp: Expense) => {
    if (deletingExpenseId) return;
    const linkedUrgent = urgentRequests.find(
      (r) =>
        (r.importedExpenseId || '').trim() === exp.id ||
        (exp.emergencyVoucherNo &&
          r.voucherNo.trim().toUpperCase() === exp.emergencyVoucherNo.trim().toUpperCase())
    );
    const ok = await confirmDeleteExpenseItem({
      badgeText: exp.emergencyVoucherNo || `ECV-${exp.id.slice(0, 6).toUpperCase()}`,
      title: exp.description || exp.eventName || 'รายการเบิกเงินสดฉุกเฉิน',
      subtitle: `${exp.payerName || exp.supplierName} · ${formatShortDate(exp.paymentDate)}`,
      amountText: `฿${formatTHB(exp.netPaid)}`,
      extraNote: linkedUrgent
        ? `พบคำขอเบิกด่วนต้นทาง (${linkedUrgent.voucherNo}) ผูกอยู่กับรายจ่ายนี้ — เมื่อลบแล้วระบบจะปรับสถานะคำขอดังกล่าวกลับเป็น "รอตรวจสอบ" เพื่อความถูกต้อง 2 ฝั่ง`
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
      toastSuccess(`ลบรายการ ${exp.emergencyVoucherNo || ''} เรียบร้อยแล้ว`);
    } catch (error) {
      logFirestoreError(error, OperationType.DELETE, `expenses/${exp.id}`);
      const friendly = formatFriendlyAccountingError(error, {
        actionLabel: 'ลบรายการเงินสดฉุกเฉิน',
        targetCollection: 'expenses',
      });
      toastError(friendly.title, friendly.message);
    } finally {
      setDeletingExpenseId(null);
    }
  };

  const handleCopyNoLoginUrl = async () => {
    const url = `${window.location.origin}${window.location.pathname}?mode=urgent`;
    try {
      await navigator.clipboard.writeText(url);
      toastSuccess(
        'คัดลอกลิงก์แจ้งเบิกด่วน (ไม่ต้องเข้าสู่ระบบ) เรียบร้อย',
        'ส่งลิงก์นี้ให้พนักงานหรือซัพพลายเยอร์กรอกข้อมูลและแนบรูปบิลหน้างานได้ทันที'
      );
    } catch {
      toastError('ไม่สามารถคัดลอกลิงก์ได้', url);
    }
  };

  const openImportUrgentModal = (req: UrgentExpenseRequest) => {
    const latest = urgentRequests.find((r) => r.id === req.id) || req;
    const effectiveStatus = getEffectiveUrgentRequestStatus(latest, expenses);
    const matchedExpense = findMatchedExpenseForUrgentRequest(latest, expenses);

    if (effectiveStatus === 'imported') {
      if (latest.status !== 'imported' && matchedExpense) {
        void safeUpdateUrgentRequestDoc(latest.id, latest, {
          status: 'imported',
          importedExpenseId: matchedExpense.id,
        }).catch(() => {});
      }
      toastSuccess(
        `รายการ ${latest.voucherNo} ถูกนำเข้าบัญชีเรียบร้อยแล้ว`,
        matchedExpense?.emergencyVoucherNo
          ? `พบข้อมูลในระบบรายจ่ายแล้ว (${matchedExpense.emergencyVoucherNo})`
          : undefined
      );
      return;
    }
    setImportingRequest(latest);
  };

  const handleRejectUrgentRequest = async (req: UrgentExpenseRequest) => {
    try {
      await safeUpdateUrgentRequestDoc(req.id, req, {
        status: 'rejected',
      });
      toastSuccess(`ปิดคำขอ ${req.voucherNo} เรียบร้อย`);
    } catch (error) {
      logFirestoreError(error, OperationType.UPDATE, `urgent_requests/${req.id}`);
      const friendly = formatFriendlyAccountingError(error, {
        actionLabel: `ปฏิเสธคำขอ ${req.voucherNo}`,
        targetCollection: 'urgent_requests',
      });
      toastError(friendly.title, friendly.message);
    }
  };

  const handleDeleteUrgentRequest = async (req: UrgentExpenseRequest) => {
    if (deletingUrgentId) return;
    const matchedExpense = findMatchedExpenseForUrgentRequest(req, expenses);
    const decision = await confirmDeleteUrgentRequest({
      voucherNo: req.voucherNo,
      payerName: req.payerName,
      description: `${req.projectName} — ${req.description}`,
      netPaidText: `฿${formatTHB(req.netPaid)}`,
      hasLinkedExpense: Boolean(matchedExpense),
      linkedExpenseVoucher: matchedExpense?.emergencyVoucherNo,
    });
    if (decision === 'cancel') return;

    setDeletingUrgentId(req.id);
    try {
      await deleteDoc(doc(db, 'urgent_requests', req.id));
      if (decision === 'delete_both' && matchedExpense) {
        await deleteDoc(doc(db, 'expenses', matchedExpense.id));
        toastSuccess(
          `ลบคำขอ ${req.voucherNo} และรายจ่ายในบัญชีเรียบร้อย`,
          'ข้อมูลถูกนำออกจากทั้ง 2 ฝั่งแล้ว'
        );
      } else {
        toastSuccess(
          `ลบคำขอเบิกด่วน ${req.voucherNo} แล้ว`,
          matchedExpense ? 'รายการรายจ่ายในสมุดบัญชียังคงอยู่ตามเดิม' : undefined
        );
      }
    } catch (error) {
      logFirestoreError(error, OperationType.DELETE, `urgent_requests/${req.id}`);
      const friendly = formatFriendlyAccountingError(error, {
        actionLabel: `ลบคำขอ ${req.voucherNo}`,
        targetCollection: 'urgent_requests',
      });
      toastError(friendly.title, friendly.message);
    } finally {
      setDeletingUrgentId(null);
    }
  };

  return (
    <div className="space-y-5 sm:space-y-6 animate-figma-in">
      {/* Header */}
      <div className="flex flex-col items-center text-center gap-3 pb-1">
        <div className="min-w-0 max-w-2xl px-1">
          <h1 className="thai-heading thai-title-center font-bold text-slate-900 m-0">
            <ThaiText text="เบิกจ่ายเงินสดฉุกเฉิน (LINE OA)" />
          </h1>
          <p className="thai-subtitle mt-1.5 mb-0">
            <ThaiText
              text={`บันทึกการสำรองจ่ายหน้างาน แนบรูปใบเสร็จ ออกใบสำคัญจ่าย A4 และส่งแจ้งเตือน LINE OA ${oaId}`}
            />
          </p>
        </div>

        <div className="grid grid-cols-2 lg:flex lg:flex-wrap items-center justify-center gap-2 w-full lg:w-auto">
          <button
            type="button"
            onClick={handleCopyNoLoginUrl}
            className="figma-btn inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs sm:text-sm font-semibold text-blue-800 bg-blue-50 border border-blue-200 rounded-xl hover:bg-blue-100 whitespace-nowrap"
          >
            <Copy className="w-4 h-4 shrink-0" />
            คัดลอกลิงก์ส่งบิลด่วน
          </button>

          <button
            type="button"
            onClick={() => setShowRichMenuGuide((v) => !v)}
            className="figma-btn inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs sm:text-sm font-semibold text-slate-700 bg-white border border-slate-300 rounded-xl hover:bg-slate-50 whitespace-nowrap"
          >
            <ExternalLink className="w-4 h-4 shrink-0" />
            {showRichMenuGuide ? 'ซ่อนคู่มือ Rich Menu' : 'ลิงก์ตั้งค่า Rich Menu'}
          </button>

          <a
            href={`https://line.me/R/ti/p/${encodeURIComponent(oaId)}`}
            target="_blank"
            rel="noopener noreferrer"
            className="figma-btn inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs sm:text-sm font-semibold text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-xl hover:bg-emerald-100 whitespace-nowrap"
          >
            <MessageCircle className="w-4 h-4 text-emerald-600 shrink-0" />
            LINE OA {oaId}
            <ExternalLink className="w-3.5 h-3.5 opacity-70 shrink-0" />
          </a>

          <button
            type="button"
            onClick={openCreateModal}
            className="figma-btn inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs sm:text-sm font-semibold text-white bg-rose-700 rounded-xl hover:bg-rose-800 whitespace-nowrap"
          >
            <Plus className="w-4 h-4 shrink-0" />
            บันทึกเบิกเงินสดฉุกเฉิน
          </button>
        </div>
      </div>

      {showRichMenuGuide && (
        <div className="figma-card p-4 sm:p-5 border border-emerald-200 bg-emerald-50/40 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold text-slate-900 m-0">
                ลิงก์สำหรับสร้าง Rich Menu ใน LINE OA ({oaId})
              </h2>
              <p className="text-xs text-slate-600 m-0 mt-0.5">
                นำไปวางใน LINE Official Account Manager &gt; Rich Menu &gt; ประเภท Action: Link (URL)
              </p>
            </div>
            <button
              type="button"
              onClick={handleCopyNoLoginUrl}
              className="figma-btn inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg"
            >
              <Copy className="w-3.5 h-3.5" />
              คัดลอกลิงก์
            </button>
          </div>

          <div className="p-2.5 rounded-lg bg-white border border-emerald-200 font-mono-num text-xs text-slate-800 break-all select-all">
            {urgentFormUrl}
          </div>

          <div className="text-xs text-slate-700 space-y-1 leading-relaxed">
            <div>
              • <strong>การเห็นข้อมูลแอคเคาท์ LINE ของผู้ส่ง:</strong> หากผู้ใช้กดเปิดเว็บลิงก์อย่างเดียวโดยไม่เคยทักแชท ระบบแชท OA จะยังไม่แสดงห้องแชทจนกว่าผู้ส่งจะกดปุ่ม <strong>"ส่งคำขอเข้าแชท LINE OA"</strong> หลังกรอกฟอร์ม (หรือส่งข้อความ/สติ๊กเกอร์ 1 ครั้งในแชท)
            </div>
            <div>
              • <strong>ตัวเลือกอัตโนมัติ (LINE LIFF):</strong> หากต้องการให้เว็บดึงชื่อโปรไฟล์และ LINE User ID อัตโนมัติทันทีที่เปิดจาก Rich Menu ให้สร้าง LIFF App ใน LINE Developers Console แล้วนำลิงก์ด้านบนไปตั้งเป็น Endpoint URL ของ LIFF
            </div>
          </div>
        </div>
      )}

      {/* 4-Card Summary (Clickable quick-filters) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3.5">
        <button
          type="button"
          onClick={() => {
            setFilterStatus('pending_reimburse');
            setHideEmergencyTable(false);
            writeStoredBool(HIDE_EMERGENCY_TABLE_KEY, false);
          }}
          className={`figma-card p-4 text-left transition-all hover:border-amber-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 ${
            filterStatus === 'pending_reimburse' ? 'ring-2 ring-amber-400 border-amber-400 bg-amber-50/40' : ''
          }`}
        >
          <div className="flex items-center justify-between text-xs text-amber-900 font-semibold">
            <span>รอตรวจสอบ / เบิกคืนเงินสด</span>
            <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />
          </div>
          <div className="text-2xl font-bold font-mono-num text-amber-800 mt-1.5">
            ฿{formatTHB(stats.pendingAmount)}
          </div>
          <div className="text-xs text-slate-600 mt-1">
            ยังไม่เปลี่ยนสถานะ <strong className="font-mono-num text-amber-900">{stats.pendingCount}</strong> รายการ
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            setFilterStatus('approved');
            setHideEmergencyTable(false);
            writeStoredBool(HIDE_EMERGENCY_TABLE_KEY, false);
          }}
          className={`figma-card p-4 text-left transition-all hover:border-blue-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
            filterStatus === 'approved' ? 'ring-2 ring-blue-400 border-blue-400 bg-blue-50/40' : ''
          }`}
        >
          <div className="flex items-center justify-between text-xs text-blue-900 font-semibold">
            <span>อนุมัติแล้ว (รอจ่ายเงินคืน)</span>
            <UserCheck className="w-4 h-4 text-blue-700 shrink-0" />
          </div>
          <div className="text-2xl font-bold font-mono-num text-blue-700 mt-1.5">
            ฿{formatTHB(stats.approvedAmount)}
          </div>
          <div className="text-xs text-slate-600 mt-1">
            รอโอน/จ่ายคืน <strong className="font-mono-num text-blue-800">{stats.approvedCount}</strong> รายการ
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            setFilterStatus('reimbursed');
            setHideEmergencyTable(false);
            writeStoredBool(HIDE_EMERGENCY_TABLE_KEY, false);
          }}
          className={`figma-card p-4 text-left transition-all hover:border-emerald-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 ${
            filterStatus === 'reimbursed' ? 'ring-2 ring-emerald-400 border-emerald-400 bg-emerald-50/40' : ''
          }`}
        >
          <div className="flex items-center justify-between text-xs text-emerald-900 font-semibold">
            <span>คืนเงินสดเรียบร้อยแล้ว</span>
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          </div>
          <div className="text-2xl font-bold font-mono-num text-emerald-700 mt-1.5">
            ฿{formatTHB(stats.reimbursedAmount)}
          </div>
          <div className="text-xs text-slate-600 mt-1">
            ปิดยอดแล้ว <strong className="font-mono-num text-emerald-800">{stats.reimbursedCount}</strong> รายการ
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            setFilterStatus('all');
            setHideEmergencyTable(false);
            writeStoredBool(HIDE_EMERGENCY_TABLE_KEY, false);
          }}
          className={`figma-card p-4 text-left transition-all hover:border-slate-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 ${
            filterStatus === 'all' ? 'border-slate-300' : ''
          }`}
        >
          <div className="flex items-center justify-between text-xs text-slate-600 font-semibold">
            <span>รวมค่าใช้จ่ายฉุกเฉินทั้งหมด</span>
            <MessageCircle className="w-4 h-4 text-rose-600 shrink-0" />
          </div>
          <div className="text-2xl font-bold font-mono-num text-slate-900 mt-1.5">
            ฿{formatTHB(stats.totalAmount)}
          </div>
          <div className="text-xs text-slate-600 mt-1">
            ทั้งหมด <strong className="font-mono-num">{emergencyExpenses.length}</strong> เอกสาร (เชื่อมงบรายเดือนอัตโนมัติ)
          </div>
        </button>
      </div>

      {/* Two-Way Data Consistency Audit (Urgent Requests <-> Accounting Expenses) */}
      {(isEmailAdmin || urgentRequests.length > 0 || emergencyExpenses.length > 0) && (
        <UrgentReconciliationPanel
          urgentRequests={urgentRequests}
          expenses={expenses}
          onImportMissingRequest={(req) => openImportUrgentModal(req)}
          onEditUrgentRequest={(req) => setEditingUrgentRequest(req)}
          onDeleteUrgentRequest={(req) => void handleDeleteUrgentRequest(req)}
          onEditExpense={(exp) => openEditModal(exp)}
          onDeleteDuplicateExpense={(exp) => void handleDelete(exp)}
        />
      )}

      {/* Public No-Login Urgent Submissions Inbox (Admin only) */}
      {urgentRequests.length > 0 && (
        <div className="figma-card p-4 sm:p-5 space-y-3.5 border border-amber-300 bg-amber-50/25">
          {/* Collapsible Section Header with Unresolved Alert Counts */}
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm sm:text-base font-bold text-slate-900 m-0 thai-heading">
                  คำขอเบิกด่วนจากภายนอก (ส่งโดยไม่ต้องเข้าสู่ระบบ)
                </h2>
                <span className="text-xs font-mono-num text-slate-500">
                  · ทั้งหมด {urgentRequests.length} รายการ
                </span>
              </div>
              <p className="text-xs text-slate-600 mt-0.5 mb-0 thai-prose">
                ตรวจสอบข้อมูลติดต่อกลับ (LINE ID / อีเมล / เบอร์โทร) จัดกลุ่มตามวัน เดือน ปี หมวดหมู่ หรือผู้ส่งเรื่องเพื่อตรวจสอบและนำเข้าบัญชี
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {!overheadReadiness.isFullyReady && (
                <button
                  type="button"
                  disabled={settingUpOverhead}
                  onClick={() => handleSetupOverheadInfrastructure()}
                  className="h-9 px-3 rounded-lg border border-blue-200 bg-white hover:bg-blue-50 text-blue-800 inline-flex items-center gap-1.5 text-xs font-semibold whitespace-nowrap transition-colors"
                >
                  <Building2 className="w-3.5 h-3.5" />
                  {settingUpOverhead
                    ? 'กำลังตั้งค่า...'
                    : 'ตั้งค่าโปรเจกต์กลางบริษัท'}
                </button>
              )}

              {/* Live Alert Counters for Overlooked Items */}
              {urgentAlertStats.pendingReviewCount > 0 ? (
                <button
                  type="button"
                  onClick={() => {
                    setUrgentFilterStatus('pending_review');
                    setHideUrgentTable(false);
                    writeStoredBool(HIDE_URGENT_TABLE_KEY, false);
                  }}
                  className="h-9 px-3 rounded-lg border border-amber-400 bg-amber-100 hover:bg-amber-200/80 text-amber-950 text-xs font-bold font-mono-num inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
                  title="กดเพื่อกรองเฉพาะคำขอที่รอตรวจสอบ"
                >
                  <AlertCircle className="w-3.5 h-3.5 text-amber-700 shrink-0" />
                  <span>รอตรวจ {urgentAlertStats.pendingReviewCount}</span>
                </button>
              ) : (
                <span className="h-9 px-2.5 rounded-lg border border-emerald-200 bg-emerald-50 text-emerald-800 text-xs font-semibold inline-flex items-center gap-1 whitespace-nowrap">
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  <span>ตรวจครบแล้ว</span>
                </span>
              )}

              {urgentAlertStats.brokenLinkCount > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setUrgentFilterStatus('pending_review');
                    setHideUrgentTable(false);
                    writeStoredBool(HIDE_URGENT_TABLE_KEY, false);
                  }}
                  className="h-9 px-3 rounded-lg border border-rose-400 bg-rose-100 hover:bg-rose-200 text-rose-900 text-xs font-bold font-mono-num inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
                >
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  <span>ตกหล่นลิงก์ {urgentAlertStats.brokenLinkCount}</span>
                </button>
              )}

              {urgentAlertStats.missingReceiptCount > 0 && (
                <span
                  className="h-9 px-2.5 rounded-lg border border-slate-300 bg-white text-slate-700 text-xs font-semibold font-mono-num inline-flex items-center gap-1 whitespace-nowrap"
                  title="จำนวนคำขอที่ไม่ได้แนบรูปใบเสร็จ"
                >
                  <ImageIcon className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                  <span>ไม่มีรูปบิล {urgentAlertStats.missingReceiptCount}</span>
                </span>
              )}

              {/* Hide / Show Table Toggle Button */}
              <button
                type="button"
                onClick={toggleHideUrgentTable}
                aria-expanded={!hideUrgentTable}
                className={`h-9 px-3 rounded-lg border text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap transition-colors ${
                  hideUrgentTable
                    ? 'border-slate-900 bg-slate-900 text-white hover:bg-slate-800'
                    : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100'
                }`}
              >
                {hideUrgentTable ? (
                  <>
                    <Eye className="w-3.5 h-3.5 shrink-0" />
                    <span>แสดงตาราง ({filteredUrgentRequests.length})</span>
                    <ChevronDown className="w-3.5 h-3.5 shrink-0" />
                  </>
                ) : (
                  <>
                    <EyeOff className="w-3.5 h-3.5 shrink-0" />
                    <span>ซ่อนตาราง</span>
                    <ChevronUp className="w-3.5 h-3.5 shrink-0" />
                  </>
                )}
              </button>
            </div>
          </div>

          {!hideUrgentTable && (
            <>
              <LedgerFilterGroupBar
                compact
                search={urgentSearch}
                onSearchChange={setUrgentSearch}
                searchPlaceholder="ค้นหาเลขที่ URG, ชื่อผู้ส่ง, ร้านค้า, รายละเอียด, เบอร์/LINE..."
                dateFilter={urgentDateFilter}
                onDateFilterChange={setUrgentDateFilter}
                availableYears={urgentDateChoices.years}
                availableMonths={urgentDateChoices.months}
                sortBy={urgentSortBy}
                onSortByChange={setUrgentSortBy}
                groupBy={urgentGroupBy}
                onGroupByChange={(g) => {
                  setUrgentGroupBy(g);
                  setCollapsedUrgentGroups({});
                }}
                groupOptions={DEFAULT_URGENT_GROUP_OPTIONS}
                extraFilters={[
                  {
                    id: 'urgent-status',
                    label: 'สถานะคำขอเบิกด่วน',
                    value: urgentFilterStatus,
                    onChange: (val) =>
                      setUrgentFilterStatus(
                        val as 'all' | 'pending_review' | 'imported' | 'approved' | 'rejected'
                      ),
                    options: [
                      { value: 'all', label: `ทุกสถานะ (${urgentRequests.length})` },
                      {
                        value: 'pending_review',
                        label: `รอตรวจสอบ / นำเข้าบัญชี (${urgentAlertStats.pendingReviewCount})`,
                      },
                      { value: 'imported', label: 'นำเข้าบัญชีแล้ว' },
                      { value: 'approved', label: 'อนุมัติแล้ว' },
                      { value: 'rejected', label: 'ปฏิเสธแล้ว' },
                    ],
                  },
                  {
                    id: 'urgent-requester',
                    label: 'ผู้ส่งเรื่อง',
                    value: urgentFilterRequester,
                    onChange: setUrgentFilterRequester,
                    options: urgentRequesterOptions,
                  },
                  {
                    id: 'urgent-category',
                    label: 'ประเภทค่าใช้จ่าย',
                    value: urgentFilterCategory,
                    onChange: setUrgentFilterCategory,
                    options: urgentCategoryOptions,
                  },
                ]}
                totalRawCount={urgentRequests.length}
                filteredCount={filteredUrgentRequests.length}
                filteredNetTotal={urgentFilteredNetTotal}
                pendingCount={urgentFilteredPending.count}
                pendingAmount={urgentFilteredPending.amount}
                onPendingClick={() => setUrgentFilterStatus('pending_review')}
                groupCount={groupedUrgentRequests.length}
                allCollapsed={
                  urgentGroupBy !== 'none' &&
                  groupedUrgentRequests.length > 0 &&
                  groupedUrgentRequests.every((g) => Boolean(collapsedUrgentGroups[g.key]))
                }
                onToggleCollapseAll={() => {
                  const allCurCollapsed = groupedUrgentRequests.every((g) =>
                    Boolean(collapsedUrgentGroups[g.key])
                  );
                  const next: Record<string, boolean> = {};
                  if (!allCurCollapsed) {
                    for (const g of groupedUrgentRequests) next[g.key] = true;
                  }
                  setCollapsedUrgentGroups(next);
                }}
                hasActiveFilters={urgentHasActiveFilters}
                onResetFilters={resetUrgentFilters}
              />

          {/* Mobile Urgent Request Cards */}
          <div className="md:hidden space-y-3">
            {filteredUrgentRequests.length === 0 ? (
              <div className="bg-white border border-amber-200 rounded-xl py-8 px-4 text-center space-y-2">
                <div className="text-sm text-slate-600">ไม่พบคำขอเบิกด่วนตามเงื่อนไขที่กรอง</div>
                <button
                  type="button"
                  onClick={resetUrgentFilters}
                  className="btn btn-sm btn-outline-secondary inline-flex items-center gap-1"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  ล้างตัวกรอง
                </button>
              </div>
            ) : (
              groupedUrgentRequests.map((group) => {
                const isCollapsed =
                  urgentGroupBy !== 'none' && Boolean(collapsedUrgentGroups[group.key]);
                const urgentGroupAlerts: LedgerGroupAlertItem[] = (() => {
                  let broken = 0;
                  let missingPic = 0;
                  for (const item of group.items) {
                    if (expenses.length > 0 && hasBrokenExpenseLink(item, expenses)) broken += 1;
                    if (!item.receiptUrl) missingPic += 1;
                  }
                  const list: LedgerGroupAlertItem[] = [];
                  if (broken > 0) {
                    list.push({ id: 'broken_link', label: 'ลิงก์บัญชีขาด', count: broken, tone: 'rose' });
                  }
                  if (missingPic > 0) {
                    list.push({ id: 'missing_pic', label: 'ไม่มีรูปบิล', count: missingPic, tone: 'slate' });
                  }
                  return list;
                })();
                return (
                  <div key={group.key} className="space-y-2.5">
                    {urgentGroupBy !== 'none' && (
                      <div className="bg-amber-100/80 border border-amber-200 rounded-xl px-3.5 py-2.5">
                        <LedgerGroupHeaderContent
                          groupBy={urgentGroupBy}
                          title={group.title}
                          itemCount={group.items.length}
                          totalNet={group.totalNet}
                          pendingCount={group.pendingCount}
                          pendingAmount={group.pendingAmount}
                          pendingLabel="รอตรวจ"
                          alerts={urgentGroupAlerts}
                          collapsed={isCollapsed}
                          onToggle={() =>
                            setCollapsedUrgentGroups((prev) => ({
                              ...prev,
                              [group.key]: !prev[group.key],
                            }))
                          }
                        />
                      </div>
                    )}
                    {!isCollapsed &&
                      group.items.map((req) => {
                        const effectiveStatus = getEffectiveUrgentRequestStatus(req, expenses);
                        const matchedExpense = findMatchedExpenseForUrgentRequest(req, expenses);
                        const isBrokenLink =
                          expenses.length > 0 && hasBrokenExpenseLink(req, expenses);
                        const inferredCat = inferExpenseCategoryLabel({
                          description: req.description,
                          vendorName: req.vendorName,
                          projectName: req.projectName,
                        });
                        return (
                          <div
                            key={req.id}
                            className="bg-white border border-amber-200 rounded-xl p-3.5 space-y-2.5 text-xs"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div>
                                <div className="font-mono-num font-bold text-rose-700">
                                  {req.voucherNo}
                                </div>
                                <div className="text-slate-500 font-mono-num">
                                  {formatShortDate(req.paymentDate)}
                                </div>
                              </div>
                              <div className="text-end font-mono-num">
                                <div className="text-slate-500">ยอดสุทธิ</div>
                                <div className="text-base font-bold text-slate-900">
                                  ฿{formatTHB(req.netPaid)}
                                </div>
                              </div>
                            </div>

                            <div>
                              <div className="font-semibold text-sm text-slate-900">
                                {req.payerName}{' '}
                                <span className="text-xs font-normal text-slate-500">
                                  ({req.payerType === 'supplier' ? 'ซัพพลายเยอร์' : 'พนักงาน'})
                                </span>
                              </div>
                              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-1">
                                {req.submitterLineId && (
                                  <span className="text-emerald-800 font-mono-num font-semibold inline-flex items-center gap-1">
                                    <MessageCircle className="w-3 h-3" />
                                    {req.submitterLineId}
                                  </span>
                                )}
                                {req.submitterPhone && (
                                  <a
                                    href={`tel:${req.submitterPhone}`}
                                    className="text-blue-700 font-mono-num inline-flex items-center gap-1 hover:underline"
                                  >
                                    <Phone className="w-3 h-3" />
                                    {req.submitterPhone}
                                  </a>
                                )}
                                {req.submitterEmail && (
                                  <a
                                    href={`mailto:${req.submitterEmail}`}
                                    className="text-slate-600 inline-flex items-center gap-1 hover:underline break-all"
                                  >
                                    <Mail className="w-3 h-3 shrink-0" />
                                    {req.submitterEmail}
                                  </a>
                                )}
                              </div>
                            </div>

                            <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-100 space-y-0.5">
                              <div className="font-semibold text-slate-800 thai-prose">
                                {req.projectName}
                              </div>
                              <div className="text-[11px] text-slate-500">
                                ประเภท: {inferredCat}
                              </div>
                              {req.vendorName && (
                                <div className="text-[11px] text-slate-700 thai-prose">
                                  ร้านค้า/ปลายทาง:{' '}
                                  <span className="font-medium">{req.vendorName}</span>
                                  {req.vendorTaxId ? ` (${req.vendorTaxId})` : ''}
                                </div>
                              )}
                              <div className="text-slate-600 thai-prose">{req.description}</div>
                              {req.urgencyReason && (
                                <div className="text-[11px] text-rose-700 thai-prose">
                                  เร่งด่วน: {req.urgencyReason}
                                </div>
                              )}
                              {req.reviewNotes && (
                                <div className="text-[11px] text-blue-800 bg-blue-50 border border-blue-200 rounded px-2 py-0.5 mt-1 thai-prose">
                                  แก้ไขโดยบัญชี: {req.reviewNotes}
                                </div>
                              )}
                              {isBrokenLink && (
                                <div className="text-[11px] text-rose-800 bg-rose-50 border border-rose-200 rounded px-2 py-0.5 mt-1 thai-prose font-semibold">
                                  สถานะเดิมค้างว่านำเข้าแล้ว แต่ไม่พบข้อมูลในบัญชีรายจ่าย (แนะนำนำเข้าใหม่)
                                </div>
                              )}
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5 pt-1">
                              {req.receiptUrl && (
                                <button
                                  type="button"
                                  onClick={() => setPreviewPhotoUrl(req.receiptUrl!)}
                                  className="btn btn-sm btn-outline-secondary inline-flex items-center gap-1 whitespace-nowrap"
                                >
                                  <ImageIcon className="w-3.5 h-3.5" />
                                  ดูบิล
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => setEditingUrgentRequest(req)}
                                className="btn btn-sm btn-outline-primary inline-flex items-center gap-1 whitespace-nowrap"
                              >
                                <Edit3 className="w-3.5 h-3.5" />
                                แก้ไข
                              </button>
                              {effectiveStatus === 'pending_review' ? (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => openImportUrgentModal(req)}
                                    className="btn btn-sm btn-success fw-semibold flex-1 whitespace-nowrap"
                                  >
                                    {isBrokenLink ? 'นำเข้าบัญชีใหม่และอนุมัติ' : 'นำเข้าบัญชีและอนุมัติ'}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleRejectUrgentRequest(req)}
                                    className="btn btn-sm btn-outline-secondary whitespace-nowrap"
                                  >
                                    ปฏิเสธ
                                  </button>
                                  <button
                                    type="button"
                                    disabled={deletingUrgentId === req.id}
                                    onClick={() => void handleDeleteUrgentRequest(req)}
                                    aria-label={`ลบคำขอ ${req.voucherNo}`}
                                    className="btn btn-sm btn-outline-danger inline-flex items-center gap-1 whitespace-nowrap font-medium disabled:opacity-50"
                                  >
                                    <Trash2 className="w-3.5 h-3.5 shrink-0" />
                                    <span>{deletingUrgentId === req.id ? 'กำลังลบ...' : 'ลบ'}</span>
                                  </button>
                                </>
                              ) : (
                                <div className="ms-auto inline-flex items-center gap-2">
                                  <span
                                    className={`font-semibold ${
                                      effectiveStatus === 'imported' ||
                                      effectiveStatus === 'approved'
                                        ? 'text-emerald-700'
                                        : 'text-slate-500'
                                    }`}
                                    title={
                                      matchedExpense
                                        ? `เชื่อมกับรายจ่าย ${matchedExpense.emergencyVoucherNo || matchedExpense.id}`
                                        : undefined
                                    }
                                  >
                                    {effectiveStatus === 'imported'
                                      ? 'นำเข้าบัญชีแล้ว ✓'
                                      : effectiveStatus === 'rejected'
                                        ? 'ปฏิเสธแล้ว'
                                        : 'อนุมัติแล้ว'}
                                  </span>
                                  <button
                                    type="button"
                                    disabled={deletingUrgentId === req.id}
                                    onClick={() => void handleDeleteUrgentRequest(req)}
                                    aria-label={`ลบคำขอ ${req.voucherNo}`}
                                    className="btn btn-sm btn-outline-danger inline-flex items-center gap-1 whitespace-nowrap font-medium disabled:opacity-50"
                                  >
                                    <Trash2 className="w-3.5 h-3.5 shrink-0" />
                                    <span>{deletingUrgentId === req.id ? 'กำลังลบ...' : 'ลบ'}</span>
                                  </button>
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      })}
                  </div>
                );
              })
            )}
          </div>

          {/* Tablet & Desktop Table */}
          <div className="hidden md:block table-responsive">
            <table className="table table-sm align-middle mb-0 text-xs sm:text-sm bg-white rounded-lg overflow-hidden">
              <thead className="table-light">
                <tr>
                  <th>รหัสอ้างอิง / วันที่</th>
                  <th>ผู้ส่งเรื่องและช่องทางติดต่อกลับ</th>
                  <th>งาน / ประเภท / รายละเอียด</th>
                  <th className="text-end font-mono-num">ยอดสุทธิ</th>
                  <th className="text-center">หลักฐาน</th>
                  <th className="text-end">
                    <div className="inline-flex items-center justify-end gap-2">
                      <span>จัดการ / นำเข้าบัญชี</span>
                      <button
                        type="button"
                        onClick={toggleHideUrgentTable}
                        title="ซ่อนรายการตารางนี้"
                        className="px-2 py-0.5 rounded border border-slate-300 bg-white hover:bg-slate-100 text-[11px] font-semibold text-slate-700 inline-flex items-center gap-1 whitespace-nowrap"
                      >
                        <EyeOff className="w-3 h-3" />
                        ซ่อน
                      </button>
                    </div>
                  </th>
                </tr>
              </thead>
              <tbody>
                {filteredUrgentRequests.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="text-center py-10 text-slate-500">
                      <div className="space-y-2">
                        <div>ไม่พบคำขอเบิกด่วนตามเงื่อนไขที่กรอง</div>
                        <button
                          type="button"
                          onClick={resetUrgentFilters}
                          className="btn btn-sm btn-outline-secondary inline-flex items-center gap-1"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          ล้างตัวกรอง
                        </button>
                      </div>
                    </td>
                  </tr>
                ) : (
                  groupedUrgentRequests.map((group) => {
                    const isCollapsed =
                      urgentGroupBy !== 'none' && Boolean(collapsedUrgentGroups[group.key]);
                    const urgentGroupAlerts: LedgerGroupAlertItem[] = (() => {
                      let broken = 0;
                      let missingPic = 0;
                      for (const item of group.items) {
                        if (expenses.length > 0 && hasBrokenExpenseLink(item, expenses)) broken += 1;
                        if (!item.receiptUrl) missingPic += 1;
                      }
                      const list: LedgerGroupAlertItem[] = [];
                      if (broken > 0) {
                        list.push({ id: 'broken_link', label: 'ลิงก์บัญชีขาด', count: broken, tone: 'rose' });
                      }
                      if (missingPic > 0) {
                        list.push({ id: 'missing_pic', label: 'ไม่มีรูปบิล', count: missingPic, tone: 'slate' });
                      }
                      return list;
                    })();
                    return (
                      <React.Fragment key={group.key}>
                        {urgentGroupBy !== 'none' && (
                          <tr className="bg-amber-100/60 border-y border-amber-200">
                            <td colSpan={6} className="px-3 py-2">
                              <LedgerGroupHeaderContent
                                groupBy={urgentGroupBy}
                                title={group.title}
                                itemCount={group.items.length}
                                totalNet={group.totalNet}
                                pendingCount={group.pendingCount}
                                pendingAmount={group.pendingAmount}
                                pendingLabel="รอตรวจ"
                                alerts={urgentGroupAlerts}
                                collapsed={isCollapsed}
                                onToggle={() =>
                                  setCollapsedUrgentGroups((prev) => ({
                                    ...prev,
                                    [group.key]: !prev[group.key],
                                  }))
                                }
                              />
                            </td>
                          </tr>
                        )}
                        {!isCollapsed &&
                          group.items.map((req) => {
                            const effectiveStatus = getEffectiveUrgentRequestStatus(req, expenses);
                            const matchedExpense = findMatchedExpenseForUrgentRequest(
                              req,
                              expenses
                            );
                            const isBrokenLink =
                              expenses.length > 0 && hasBrokenExpenseLink(req, expenses);
                            const inferredCat = inferExpenseCategoryLabel({
                              description: req.description,
                              vendorName: req.vendorName,
                              projectName: req.projectName,
                            });
                            return (
                              <tr key={req.id}>
                                <td>
                                  <div className="font-mono-num font-bold text-rose-700 text-xs">
                                    {req.voucherNo}
                                  </div>
                                  <div className="text-xs text-slate-500 font-mono-num">
                                    {formatShortDate(req.paymentDate)}
                                  </div>
                                </td>
                                <td>
                                  <div className="font-semibold text-slate-900">
                                    {req.payerName}{' '}
                                    <span className="text-xs text-slate-500">
                                      ({req.payerType === 'supplier' ? 'ซัพพลายเยอร์' : 'พนักงาน'})
                                    </span>
                                  </div>
                                  <div className="flex flex-wrap items-center gap-2 text-xs mt-0.5">
                                    {req.submitterLineId && (
                                      <span className="text-emerald-800 font-mono-num font-semibold inline-flex items-center gap-1">
                                        <MessageCircle className="w-3 h-3" />
                                        {req.submitterLineId}
                                      </span>
                                    )}
                                    {req.submitterPhone && (
                                      <a
                                        href={`tel:${req.submitterPhone}`}
                                        className="text-blue-700 font-mono-num inline-flex items-center gap-1 hover:underline"
                                      >
                                        <Phone className="w-3 h-3" />
                                        {req.submitterPhone}
                                      </a>
                                    )}
                                    {req.submitterEmail && (
                                      <a
                                        href={`mailto:${req.submitterEmail}`}
                                        className="text-slate-600 inline-flex items-center gap-1 hover:underline"
                                      >
                                        <Mail className="w-3 h-3" />
                                        {req.submitterEmail}
                                      </a>
                                    )}
                                  </div>
                                </td>
                                <td>
                                  <div className="font-semibold text-slate-800">
                                    {req.projectName}
                                  </div>
                                  <div className="text-[11px] text-slate-500">{inferredCat}</div>
                                  {req.vendorName && (
                                    <div className="text-[11.5px] text-slate-700">
                                      ร้านค้า: <span className="font-medium">{req.vendorName}</span>
                                      {req.vendorTaxId ? ` (${req.vendorTaxId})` : ''}
                                    </div>
                                  )}
                                  <div className="text-xs text-slate-600">{req.description}</div>
                                  {req.urgencyReason && (
                                    <div className="text-[11px] text-rose-700">
                                      เร่งด่วน: {req.urgencyReason}
                                    </div>
                                  )}
                                  {req.reviewNotes && (
                                    <div className="inline-block text-[11px] text-blue-800 bg-blue-50 border border-blue-200 rounded px-1.5 py-0.5 mt-0.5">
                                      แก้ไขโดยบัญชี: {req.reviewNotes}
                                    </div>
                                  )}
                                  {isBrokenLink && (
                                    <div className="inline-block text-[11px] text-rose-800 bg-rose-50 border border-rose-200 rounded px-1.5 py-0.5 mt-0.5 font-semibold">
                                      ไม่พบข้อมูลในรายจ่ายบัญชี (แนะนำนำเข้าใหม่)
                                    </div>
                                  )}
                                </td>
                                <td className="text-end font-mono-num font-bold text-slate-900">
                                  ฿{formatTHB(req.netPaid)}
                                </td>
                                <td className="text-center">
                                  {req.receiptUrl ? (
                                    <button
                                      type="button"
                                      onClick={() => setPreviewPhotoUrl(req.receiptUrl!)}
                                      className="btn btn-sm btn-outline-secondary inline-flex items-center gap-1 whitespace-nowrap"
                                    >
                                      <ImageIcon className="w-3.5 h-3.5" />
                                      ดูบิล
                                    </button>
                                  ) : (
                                    <span className="text-xs text-slate-400">ไม่มีรูป</span>
                                  )}
                                </td>
                                <td className="text-end">
                                  {effectiveStatus === 'pending_review' ? (
                                    <div className="inline-flex items-center gap-1.5">
                                      <button
                                        type="button"
                                        onClick={() => setEditingUrgentRequest(req)}
                                        className="btn btn-sm btn-outline-primary inline-flex items-center gap-1 whitespace-nowrap"
                                        title="แก้ไขข้อมูลที่ผู้ส่งพิมพ์ผิด"
                                      >
                                        <Edit3 className="w-3.5 h-3.5" />
                                        แก้ไข
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => openImportUrgentModal(req)}
                                        className="btn btn-sm btn-success fw-semibold whitespace-nowrap"
                                      >
                                        {isBrokenLink ? 'นำเข้าบัญชีใหม่' : 'นำเข้าบัญชีและอนุมัติ'}
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => handleRejectUrgentRequest(req)}
                                        className="btn btn-sm btn-outline-secondary whitespace-nowrap"
                                      >
                                        ปฏิเสธ
                                      </button>
                                      <button
                                        type="button"
                                        disabled={deletingUrgentId === req.id}
                                        onClick={() => void handleDeleteUrgentRequest(req)}
                                        aria-label={`ลบคำขอ ${req.voucherNo}`}
                                        className="btn btn-sm btn-outline-danger inline-flex items-center gap-1 whitespace-nowrap font-medium disabled:opacity-50"
                                      >
                                        <Trash2 className="w-3.5 h-3.5 shrink-0" />
                                        <span>{deletingUrgentId === req.id ? 'กำลังลบ...' : 'ลบ'}</span>
                                      </button>
                                    </div>
                                  ) : (
                                    <div className="inline-flex items-center gap-1.5">
                                      <span
                                        className={`text-xs font-semibold me-1 ${
                                          effectiveStatus === 'imported' ||
                                          effectiveStatus === 'approved'
                                            ? 'text-emerald-700'
                                            : 'text-slate-500'
                                        }`}
                                        title={
                                          matchedExpense
                                            ? `เชื่อมกับรายจ่าย ${matchedExpense.emergencyVoucherNo || matchedExpense.id}`
                                            : undefined
                                        }
                                      >
                                        {effectiveStatus === 'imported'
                                          ? 'นำเข้าบัญชีแล้ว ✓'
                                          : effectiveStatus === 'rejected'
                                            ? 'ปฏิเสธแล้ว'
                                            : 'อนุมัติแล้ว'}
                                      </span>
                                      <button
                                        type="button"
                                        onClick={() => setEditingUrgentRequest(req)}
                                        className="btn btn-sm btn-outline-primary inline-flex items-center gap-1 whitespace-nowrap"
                                      >
                                        <Edit3 className="w-3.5 h-3.5" />
                                        แก้ไข
                                      </button>
                                      <button
                                        type="button"
                                        disabled={deletingUrgentId === req.id}
                                        onClick={() => void handleDeleteUrgentRequest(req)}
                                        aria-label={`ลบคำขอ ${req.voucherNo}`}
                                        className="btn btn-sm btn-outline-danger inline-flex items-center gap-1 whitespace-nowrap font-medium disabled:opacity-50"
                                      >
                                        <Trash2 className="w-3.5 h-3.5 shrink-0" />
                                        <span>{deletingUrgentId === req.id ? 'กำลังลบ...' : 'ลบ'}</span>
                                      </button>
                                    </div>
                                  )}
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
            </>
          )}
        </div>
      )}

      {/* Emergency Cash Ledger Filters, Date Range (Year/Month/Day), Sort, Grouping & Export */}
      <LedgerFilterGroupBar
        search={search}
        onSearchChange={setSearch}
        searchPlaceholder="ค้นหาเลขที่ ECV, ชื่อผู้สำรองจ่าย, ร้านค้า, โปรเจกต์, หมวดหมู่..."
        dateFilter={dateFilter}
        onDateFilterChange={setDateFilter}
        availableYears={expenseDateChoices.years}
        availableMonths={expenseDateChoices.months}
        sortBy={sortBy}
        onSortByChange={setSortBy}
        groupBy={groupBy}
        onGroupByChange={(g) => {
          setGroupBy(g);
          setCollapsedExpenseGroups({});
        }}
        groupOptions={DEFAULT_EMERGENCY_GROUP_OPTIONS}
        extraFilters={[
          {
            id: 'emergency-payer-type',
            label: 'ประเภทผู้สำรองจ่าย',
            value: filterPayerType,
            onChange: (val) => setFilterPayerType(val as 'all' | EmergencyPayerType),
            minWidthClass: 'lg:min-w-[155px]',
            options: [
              { value: 'all', label: 'ผู้สำรองจ่ายทั้งหมด' },
              { value: 'employee', label: 'พนักงานบริษัท' },
              { value: 'supplier', label: 'ซัพพลายเยอร์' },
            ],
          },
          {
            id: 'emergency-payer-key',
            label: 'ผู้สำรองจ่ายรายคน',
            value: filterPayerKey,
            onChange: setFilterPayerKey,
            minWidthClass: 'lg:min-w-[205px]',
            options: expensePayerOptions,
          },
          {
            id: 'emergency-category',
            label: 'ประเภทค่าใช้จ่าย',
            value: filterCategory,
            onChange: setFilterCategory,
            minWidthClass: 'lg:min-w-[195px]',
            options: expenseCategoryOptions,
          },
          {
            id: 'emergency-status',
            label: 'สถานะเบิกคืน',
            value: filterStatus,
            onChange: (val) => setFilterStatus(val as 'all' | EmergencyCashStatus),
            minWidthClass: 'lg:min-w-[175px]',
            options: [
              { value: 'all', label: `ทุกสถานะการเบิกคืน (${emergencyExpenses.length})` },
              {
                value: 'pending_reimburse',
                label: `รอตรวจสอบ / เบิกคืน (${stats.pendingCount})`,
              },
              {
                value: 'approved',
                label: `อนุมัติจ่ายคืนแล้ว (${stats.approvedCount})`,
              },
              {
                value: 'reimbursed',
                label: `คืนเงินสดเรียบร้อย (${stats.reimbursedCount})`,
              },
            ],
          },
        ]}
        totalRawCount={emergencyExpenses.length}
        filteredCount={filtered.length}
        filteredNetTotal={filteredNetTotal}
        pendingCount={filteredPendingReimburse.count}
        pendingAmount={filteredPendingReimburse.amount}
        onPendingClick={() => {
          setFilterStatus('pending_reimburse');
          setHideEmergencyTable(false);
          writeStoredBool(HIDE_EMERGENCY_TABLE_KEY, false);
        }}
        groupCount={groupedEmergencyExpenses.length}
        allCollapsed={
          groupBy !== 'none' &&
          groupedEmergencyExpenses.length > 0 &&
          groupedEmergencyExpenses.every((g) => Boolean(collapsedExpenseGroups[g.key]))
        }
        onToggleCollapseAll={() => {
          const allCurCollapsed = groupedEmergencyExpenses.every((g) =>
            Boolean(collapsedExpenseGroups[g.key])
          );
          const next: Record<string, boolean> = {};
          if (!allCurCollapsed) {
            for (const g of groupedEmergencyExpenses) next[g.key] = true;
          }
          setCollapsedExpenseGroups(next);
        }}
        hasActiveFilters={expenseHasActiveFilters}
        onResetFilters={resetExpenseFilters}
        onExportExcel={() =>
          exportFilteredExpensesExcel(sortedFlatExpenses, company, {
            filePrefix: 'Jaikla_Emergency_Cash',
            sheetName: 'Emergency Cash',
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

      {/* Emergency Cash List (Mobile Cards + Tablet/Desktop Table) */}
      <div className="figma-card overflow-hidden">
        {/* Table Control Header Bar with Hide/Show & Overlooked Item Alerts */}
        <div className="px-4 py-3 bg-slate-50 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <h2 className="text-sm font-bold text-slate-900 m-0 thai-heading">
              รายการเบิกจ่ายเงินสดฉุกเฉิน
            </h2>
            <span className="text-xs font-mono-num text-slate-500">
              · แสดง {filtered.length} / {emergencyExpenses.length} รายการ · ฿{formatTHB(filteredNetTotal)}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {stats.pendingCount > 0 ? (
              <button
                type="button"
                onClick={() => {
                  setFilterStatus('pending_reimburse');
                  setHideEmergencyTable(false);
                  writeStoredBool(HIDE_EMERGENCY_TABLE_KEY, false);
                }}
                className="h-8 px-2.5 rounded-lg border border-amber-400 bg-amber-100 hover:bg-amber-200 text-amber-950 text-xs font-bold font-mono-num inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
                title="กดเพื่อดูรายการที่ยังรอตรวจสอบ / ยังไม่ได้เปลี่ยนสถานะ"
              >
                <AlertCircle className="w-3.5 h-3.5 text-amber-700 shrink-0" />
                <span>รอตรวจ {stats.pendingCount} (฿{formatTHB(stats.pendingAmount)})</span>
              </button>
            ) : (
              <span className="h-8 px-2.5 rounded-lg border border-emerald-200 bg-emerald-50 text-emerald-800 text-xs font-semibold inline-flex items-center gap-1 whitespace-nowrap">
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                <span>เปลี่ยนสถานะครบแล้ว</span>
              </span>
            )}

            {stats.approvedCount > 0 && (
              <button
                type="button"
                onClick={() => {
                  setFilterStatus('approved');
                  setHideEmergencyTable(false);
                  writeStoredBool(HIDE_EMERGENCY_TABLE_KEY, false);
                }}
                className="h-8 px-2.5 rounded-lg border border-blue-300 bg-blue-100 hover:bg-blue-200/80 text-blue-950 text-xs font-bold font-mono-num inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
                title="กดเพื่อดูรายการที่อนุมัติแล้วแต่รอคืนเงินสด"
              >
                <Clock className="w-3.5 h-3.5 shrink-0" />
                <span>รอคืนเงิน {stats.approvedCount} (฿{formatTHB(stats.approvedAmount)})</span>
              </button>
            )}

            {stats.missingReceiptCount > 0 && (
              <span
                className="h-8 px-2.5 rounded-lg border border-slate-300 bg-white text-slate-700 text-xs font-semibold font-mono-num inline-flex items-center gap-1 whitespace-nowrap"
                title="รายการที่ยังไม่มีรูปหลักฐาน/สแกนใบเสร็จ"
              >
                <ImageIcon className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                <span>ขาดหลักฐาน {stats.missingReceiptCount}</span>
              </span>
            )}

            <button
              type="button"
              onClick={toggleHideEmergencyTable}
              aria-expanded={!hideEmergencyTable}
              className={`h-8 px-3 rounded-lg border text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap transition-colors ${
                hideEmergencyTable
                  ? 'border-slate-900 bg-slate-900 text-white hover:bg-slate-800'
                  : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100'
              }`}
            >
              {hideEmergencyTable ? (
                <>
                  <Eye className="w-3.5 h-3.5 shrink-0" />
                  <span>แสดงรายการ ({filtered.length})</span>
                  <ChevronDown className="w-3.5 h-3.5 shrink-0" />
                </>
              ) : (
                <>
                  <EyeOff className="w-3.5 h-3.5 shrink-0" />
                  <span>ซ่อนรายการ</span>
                  <ChevronUp className="w-3.5 h-3.5 shrink-0" />
                </>
              )}
            </button>
          </div>
        </div>

        {!hideEmergencyTable && (
        <>
        {/* Mobile Cards */}
        <div className="md:hidden divide-y divide-slate-200">
          {filtered.length === 0 ? (
            <div className="text-center py-10 px-4 text-sm text-slate-500 space-y-2.5">
              <div>
                {emergencyExpenses.length === 0
                  ? 'ยังไม่มีรายการค่าใช้จ่ายเงินสดฉุกเฉิน — กดปุ่ม “บันทึกเบิกเงินสดฉุกเฉิน” เพื่อเริ่มต้น'
                  : 'ไม่พบรายการเบิกจ่ายฉุกเฉินตามเงื่อนไขที่กรอง'}
              </div>
              {expenseHasActiveFilters && (
                <button
                  type="button"
                  onClick={resetExpenseFilters}
                  className="btn btn-sm btn-outline-secondary inline-flex items-center gap-1"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  ล้างตัวกรอง
                </button>
              )}
            </div>
          ) : (
            groupedEmergencyExpenses.map((group) => {
              const isCollapsed =
                groupBy !== 'none' && Boolean(collapsedExpenseGroups[group.key]);
              const expGroupAlerts: LedgerGroupAlertItem[] = (() => {
                let nonDed = 0;
                let nonDedAmt = 0;
                let missingPic = 0;
                for (const item of group.items) {
                  const vb = resolveExpenseVatBreakdown(item);
                  if (vb.treatment === 'non_deductible') {
                    nonDed += 1;
                    nonDedAmt += vb.nonDeductibleVat;
                  }
                  if (!item.receiptUrl && !item.scanFileUrl) missingPic += 1;
                }
                const list: LedgerGroupAlertItem[] = [];
                if (nonDed > 0) {
                  list.push({
                    id: 'non_deductible_vat',
                    label: 'VAT ต้องห้าม',
                    count: nonDed,
                    amount: nonDedAmt,
                    tone: 'amber',
                  });
                }
                if (missingPic > 0) {
                  list.push({ id: 'missing_pic', label: 'ขาดหลักฐาน', count: missingPic, tone: 'slate' });
                }
                return list;
              })();
              return (
                <React.Fragment key={group.key}>
                  {groupBy !== 'none' && (
                    <div className="bg-slate-100/90 px-4 py-2.5">
                      <LedgerGroupHeaderContent
                        groupBy={groupBy}
                        title={group.title}
                        itemCount={group.items.length}
                        totalNet={group.totalNet}
                        pendingCount={group.pendingCount}
                        pendingAmount={group.pendingAmount}
                        pendingLabel="รอจ่ายคืน"
                        alerts={expGroupAlerts}
                        collapsed={isCollapsed}
                        onToggle={() =>
                          setCollapsedExpenseGroups((prev) => ({
                            ...prev,
                            [group.key]: !prev[group.key],
                          }))
                        }
                      />
                    </div>
                  )}
                  {!isCollapsed &&
                    group.items.map((exp) => {
                      const status = exp.emergencyStatus || 'pending_reimburse';
                      const isSupplier = exp.payerType === 'supplier';
                      const photoCount = (exp.receiptUrl ? 1 : 0) + (exp.extraPhotoUrl ? 1 : 0);
                      const inferredCat = inferExpenseCategoryLabel({
                        categoryName: exp.categoryName,
                        description: exp.description,
                        vendorName: exp.supplierName,
                        projectName: exp.eventName,
                      });

                      return (
                        <div
                          key={exp.id}
                          className={`p-4 space-y-3 text-xs ${
                            status === 'pending_reimburse'
                              ? 'bg-amber-50/50'
                              : status === 'approved'
                                ? 'bg-blue-50/30'
                                : 'bg-white'
                          }`}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div>
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-mono-num font-bold text-rose-700">
                                  {exp.emergencyVoucherNo || `ECV-${exp.id.slice(0, 6).toUpperCase()}`}
                                </span>
                                <span
                                  className={`px-1.5 py-0.5 rounded border text-[10.5px] font-semibold ${
                                    isSupplier
                                      ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                                      : 'bg-sky-50 text-sky-700 border-sky-200'
                                  }`}
                                >
                                  {isSupplier ? 'ซัพพลายเยอร์' : 'พนักงาน'}
                                </span>
                              </div>
                              <div className="text-slate-500 font-mono-num mt-0.5">
                                {formatShortDate(exp.paymentDate)}
                              </div>
                            </div>
                            <div className="text-end font-mono-num shrink-0">
                              <div className="text-slate-500">ยอดเบิกคืน</div>
                              <div className="text-base font-bold text-slate-900">
                                ฿{formatTHB(exp.netPaid)}
                              </div>
                              {(() => {
                                const vb = resolveExpenseVatBreakdown(exp);
                                if (vb.treatment === 'deductible') {
                                  return (
                                    <div className="text-[10.5px] text-emerald-700 font-semibold">
                                      VAT เคลม: +฿{formatTHB(vb.claimableVat)}
                                    </div>
                                  );
                                }
                                if (vb.treatment === 'non_deductible') {
                                  return (
                                    <div className="text-[10.5px] text-amber-800">
                                      ฐาน ฿{formatTHB(vb.baseBeforeVat)} + VAT ต้องห้าม ฿
                                      {formatTHB(vb.nonDeductibleVat)}
                                    </div>
                                  );
                                }
                                return null;
                              })()}
                            </div>
                          </div>

                          <div>
                            <div className="font-semibold text-sm text-slate-900 thai-prose">
                              {formatThaiLineBreaks(exp.payerName || exp.supplierName)}
                              {exp.payerPhone ? ` · ${exp.payerPhone}` : ''}
                            </div>
                            <div className="text-[11px] text-slate-500 mt-0.5">
                              หมวดหมู่: {inferredCat}
                            </div>
                            <div className="font-medium text-slate-800 thai-prose mt-0.5">
                              {formatThaiLineBreaks(exp.eventName)}
                            </div>
                            <div className="text-slate-600 thai-prose">
                              {formatThaiLineBreaks(exp.description)}
                            </div>
                            {exp.urgencyReason && (
                              <div className="text-[11px] text-rose-700 mt-0.5 thai-prose">
                                เหตุผลฉุกเฉิน: {formatThaiLineBreaks(exp.urgencyReason)}
                              </div>
                            )}
                          </div>

                          <div>
                            <ReimbursementStatusControl
                              compact
                              status={status}
                              paymentDate={exp.paymentDate}
                              disabled={updatingStatusId === exp.id}
                              onChange={(nextStatus) => handleStatusChange(exp, nextStatus)}
                            />
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5 pt-1">
                            {(photoCount > 0 || exp.scanFileUrl) && exp.receiptUrl && (
                              <button
                                type="button"
                                onClick={() => setPreviewPhotoUrl(exp.receiptUrl!)}
                                className="btn btn-sm btn-outline-secondary inline-flex items-center gap-1"
                              >
                                <ImageIcon className="w-3.5 h-3.5" />
                                {exp.scanPageCount && exp.scanPageCount > 1
                                  ? `สแกน (${exp.scanPageCount} หน้า)`
                                  : 'ดูใบเสร็จ'}
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => setVoucherExpense(exp)}
                              className="btn btn-sm btn-outline-primary inline-flex items-center gap-1"
                            >
                              <Printer className="w-3.5 h-3.5" />
                              ใบเบิก A4
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                sendEmergencyCashLineAlert(exp, company, {
                                  onOpenVoucherPrint: (target) => setVoucherExpense(target),
                                })
                              }
                              className="btn btn-sm text-white inline-flex items-center gap-1"
                              style={{ backgroundColor: '#06C755' }}
                            >
                              <MessageCircle className="w-3.5 h-3.5" />
                              {exp.lineNotifiedAt ? 'LINE ซ้ำ' : 'แจ้ง LINE'}
                            </button>
                            <div className="ms-auto flex items-center gap-1.5">
                              {(status !== 'reimbursed' || isEmailAdmin) && (
                                <button
                                  type="button"
                                  onClick={() => openEditModal(exp)}
                                  className="btn btn-sm btn-light border"
                                  title="แก้ไขรายการ"
                                >
                                  <Edit3 className="w-3.5 h-3.5" />
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={deletingExpenseId === exp.id}
                                onClick={() => void handleDelete(exp)}
                                aria-label={`ลบรายการ ${exp.emergencyVoucherNo || exp.id}`}
                                className="btn btn-sm btn-outline-danger inline-flex items-center gap-1 whitespace-nowrap font-medium disabled:opacity-50"
                              >
                                <Trash2 className="w-3.5 h-3.5 shrink-0" />
                                <span>{deletingExpenseId === exp.id ? 'กำลังลบ...' : 'ลบ'}</span>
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

        <div className="hidden md:block table-responsive">
          <table className="table table-hover align-middle mb-0 text-sm">
            <thead className="table-light">
              <tr>
                <th className="px-4 py-3">เลขที่เอกสาร / วันที่</th>
                <th className="px-4 py-3">ผู้สำรองจ่ายเงินสด</th>
                <th className="px-4 py-3">โปรเจกต์ / หมวดหมู่ / รายละเอียด</th>
                <th className="px-4 py-3 text-end">ยอดเบิกคืนสุทธิ</th>
                <th className="px-4 py-3 text-center">รูปหลักฐาน</th>
                <th className="px-4 py-3 text-center">
                  <div className="inline-flex items-center justify-center gap-1.5">
                    <span>สถานะเบิกคืน</span>
                    {stats.pendingCount > 0 && (
                      <span className="px-1.5 py-0.5 rounded bg-amber-100 border border-amber-400 text-amber-950 font-mono-num text-[10.5px] font-bold">
                        {stats.pendingCount}
                      </span>
                    )}
                  </div>
                </th>
                <th className="px-4 py-3 text-end">
                  <div className="inline-flex items-center justify-end gap-2">
                    <span>เอกสาร A4 / แจ้งเตือน LINE</span>
                    <button
                      type="button"
                      onClick={toggleHideEmergencyTable}
                      title="ซ่อนรายการตารางนี้"
                      className="px-2 py-0.5 rounded border border-slate-300 bg-white hover:bg-slate-100 text-[11px] font-semibold text-slate-700 inline-flex items-center gap-1 whitespace-nowrap"
                    >
                      <EyeOff className="w-3 h-3" />
                      ซ่อน
                    </button>
                  </div>
                </th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={7} className="text-center py-12 text-slate-500">
                    <div className="space-y-2.5">
                      <div>
                        {emergencyExpenses.length === 0
                          ? 'ยังไม่มีรายการค่าใช้จ่ายเงินสดฉุกเฉิน — กดปุ่ม “บันทึกเบิกเงินสดฉุกเฉิน” เพื่อเริ่มต้น'
                          : 'ไม่พบรายการเบิกจ่ายฉุกเฉินตามเงื่อนไขที่กรอง'}
                      </div>
                      {expenseHasActiveFilters && (
                        <button
                          type="button"
                          onClick={resetExpenseFilters}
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
                groupedEmergencyExpenses.map((group) => {
                  const isCollapsed =
                    groupBy !== 'none' && Boolean(collapsedExpenseGroups[group.key]);
                  const expGroupAlerts: LedgerGroupAlertItem[] = (() => {
                    let nonDed = 0;
                    let nonDedAmt = 0;
                    let missingPic = 0;
                    for (const item of group.items) {
                      const vb = resolveExpenseVatBreakdown(item);
                      if (vb.treatment === 'non_deductible') {
                        nonDed += 1;
                        nonDedAmt += vb.nonDeductibleVat;
                      }
                      if (!item.receiptUrl && !item.scanFileUrl) missingPic += 1;
                    }
                    const list: LedgerGroupAlertItem[] = [];
                    if (nonDed > 0) {
                      list.push({
                        id: 'non_deductible_vat',
                        label: 'VAT ต้องห้าม',
                        count: nonDed,
                        amount: nonDedAmt,
                        tone: 'amber',
                      });
                    }
                    if (missingPic > 0) {
                      list.push({ id: 'missing_pic', label: 'ขาดหลักฐาน', count: missingPic, tone: 'slate' });
                    }
                    return list;
                  })();
                  return (
                    <React.Fragment key={group.key}>
                      {groupBy !== 'none' && (
                        <tr className="bg-slate-100/90 border-y border-slate-200">
                          <td colSpan={7} className="px-4 py-2.5">
                            <LedgerGroupHeaderContent
                              groupBy={groupBy}
                              title={group.title}
                              itemCount={group.items.length}
                              totalNet={group.totalNet}
                              pendingCount={group.pendingCount}
                              pendingAmount={group.pendingAmount}
                              pendingLabel="รอจ่ายคืน"
                              alerts={expGroupAlerts}
                              collapsed={isCollapsed}
                              onToggle={() =>
                                setCollapsedExpenseGroups((prev) => ({
                                  ...prev,
                                  [group.key]: !prev[group.key],
                                }))
                              }
                            />
                          </td>
                        </tr>
                      )}
                      {!isCollapsed &&
                        group.items.map((exp) => {
                          const status = exp.emergencyStatus || 'pending_reimburse';
                          const isSupplier = exp.payerType === 'supplier';
                          const photoCount =
                            (exp.receiptUrl ? 1 : 0) + (exp.extraPhotoUrl ? 1 : 0);
                          const inferredCat = inferExpenseCategoryLabel({
                            categoryName: exp.categoryName,
                            description: exp.description,
                            vendorName: exp.supplierName,
                            projectName: exp.eventName,
                          });

                          return (
                            <tr
                              key={exp.id}
                              className={
                                status === 'pending_reimburse'
                                  ? 'bg-amber-50/45 hover:bg-amber-50/80 transition-colors'
                                  : status === 'approved'
                                    ? 'bg-blue-50/25 hover:bg-blue-50/55 transition-colors'
                                    : undefined
                              }
                            >
                              <td className="px-4 py-3">
                                <div className="font-mono-num font-bold text-rose-700 text-xs">
                                  {exp.emergencyVoucherNo || `ECV-${exp.id.slice(0, 6).toUpperCase()}`}
                                </div>
                                <div className="text-xs text-slate-500 font-mono-num">
                                  {formatShortDate(exp.paymentDate)}
                                </div>
                              </td>

                              <td className="px-4 py-3 wrap-cell">
                                <div className="inline-flex items-center gap-1.5 text-xs font-semibold mb-0.5">
                                  <span
                                    className={`px-2 py-0.5 rounded border ${
                                      isSupplier
                                        ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                                        : 'bg-sky-50 text-sky-700 border-sky-200'
                                    }`}
                                  >
                                    {isSupplier ? 'ซัพพลายเยอร์' : 'พนักงาน'}
                                  </span>
                                </div>
                                <div className="font-semibold text-slate-900 thai-prose">
                                  {formatThaiLineBreaks(exp.payerName || exp.supplierName)}
                                </div>
                                {exp.payerPhone && (
                                  <div className="text-xs text-slate-500 font-mono-num">
                                    โทร: {exp.payerPhone}
                                  </div>
                                )}
                              </td>

                              <td className="px-4 py-3 wrap-cell">
                                <div className="font-semibold text-slate-900 thai-prose">
                                  {formatThaiLineBreaks(exp.eventName)}
                                </div>
                                <div className="text-[11px] text-slate-500">{inferredCat}</div>
                                {exp.supplierName &&
                                  exp.supplierName !== exp.payerName && (
                                    <div className="text-[11.5px] text-slate-700 thai-prose">
                                      ร้านค้า: {formatThaiLineBreaks(exp.supplierName)}
                                    </div>
                                  )}
                                <div className="text-xs text-slate-700 thai-prose">
                                  {formatThaiLineBreaks(exp.description)}
                                </div>
                                {exp.urgencyReason && (
                                  <div className="text-[11.5px] text-rose-700 mt-0.5 thai-prose">
                                    เหตุผลฉุกเฉิน: {formatThaiLineBreaks(exp.urgencyReason)}
                                  </div>
                                )}
                              </td>

                              <td className="px-4 py-3 text-end font-mono-num">
                                <div className="font-bold text-slate-900">
                                  ฿{formatTHB(exp.netPaid)}
                                </div>
                                {(() => {
                                  const vb = resolveExpenseVatBreakdown(exp);
                                  if (vb.treatment === 'deductible') {
                                    return (
                                      <div className="text-[11px] text-emerald-700">
                                        ฐาน ฿{formatTHB(vb.baseBeforeVat)} + VAT ฿
                                        {formatTHB(vb.claimableVat)}
                                      </div>
                                    );
                                  }
                                  if (vb.treatment === 'non_deductible') {
                                    return (
                                      <div className="text-[11px] text-amber-800">
                                        ฐาน ฿{formatTHB(vb.baseBeforeVat)} + VAT ต้องห้าม ฿
                                        {formatTHB(vb.nonDeductibleVat)}
                                      </div>
                                    );
                                  }
                                  if (exp.whtAmount > 0) {
                                    return (
                                      <div className="text-[11px] text-slate-500">
                                        ฐาน ฿{formatTHB(exp.amount)}
                                      </div>
                                    );
                                  }
                                  return null;
                                })()}
                              </td>

                              <td className="px-4 py-3 text-center">
                                {photoCount > 0 || exp.scanFileUrl ? (
                                  <div className="inline-flex flex-col gap-1 items-center">
                                    {exp.receiptUrl && (
                                      <button
                                        type="button"
                                        onClick={() => setPreviewPhotoUrl(exp.receiptUrl!)}
                                        className="btn btn-sm btn-outline-secondary inline-flex items-center gap-1 whitespace-nowrap"
                                      >
                                        <ImageIcon className="w-3.5 h-3.5" />
                                        {exp.scanPageCount && exp.scanPageCount > 1
                                          ? `ดูสแกน (${exp.scanPageCount} หน้า)`
                                          : 'ดูใบเสร็จ'}
                                      </button>
                                    )}
                                    {exp.scanFileUrl && (
                                      <a
                                        href={exp.scanFileUrl}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="text-[11px] font-semibold text-blue-700 hover:underline"
                                      >
                                        เปิดไฟล์สแกนต้นฉบับ
                                      </a>
                                    )}
                                    {exp.extraPhotoUrl && (
                                      <button
                                        type="button"
                                        onClick={() => setPreviewPhotoUrl(exp.extraPhotoUrl!)}
                                        className="btn btn-sm btn-link text-decoration-none p-0 text-[11px]"
                                      >
                                        + รูปหน้างาน
                                      </button>
                                    )}
                                  </div>
                                ) : (
                                  <span className="text-xs text-slate-400">ไม่มีรูป</span>
                                )}
                              </td>

                              <td className="px-4 py-3 text-center">
                                <ReimbursementStatusControl
                                  status={status}
                                  paymentDate={exp.paymentDate}
                                  disabled={updatingStatusId === exp.id}
                                  onChange={(nextStatus) => handleStatusChange(exp, nextStatus)}
                                />
                              </td>

                              <td className="px-4 py-3 text-end">
                                <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() => setVoucherExpense(exp)}
                                    className="btn btn-sm btn-outline-primary inline-flex items-center gap-1 whitespace-nowrap"
                                    title="พิมพ์ใบเบิกจ่ายเงินสดฉุกเฉิน A4"
                                  >
                                    <Printer className="w-3.5 h-3.5" />
                                    ใบเบิก A4
                                  </button>

                                  <button
                                    type="button"
                                    onClick={() =>
                                      sendEmergencyCashLineAlert(exp, company, {
                                        onOpenVoucherPrint: (target) => setVoucherExpense(target),
                                      })
                                    }
                                    className="btn btn-sm text-white inline-flex items-center gap-1 whitespace-nowrap"
                                    style={{ backgroundColor: '#06C755' }}
                                    title={`ส่งแจ้งเตือนไปที่ LINE ${oaId}`}
                                  >
                                    <MessageCircle className="w-3.5 h-3.5" />
                                    {exp.lineNotifiedAt ? 'ส่ง LINE ซ้ำ' : 'แจ้ง LINE'}
                                  </button>

                                  {(status !== 'reimbursed' || isEmailAdmin) && (
                                    <button
                                      type="button"
                                      onClick={() => openEditModal(exp)}
                                      className="btn btn-sm btn-light border"
                                      title="แก้ไขรายการ"
                                    >
                                      <Edit3 className="w-3.5 h-3.5" />
                                    </button>
                                  )}

                                  <button
                                    type="button"
                                    disabled={deletingExpenseId === exp.id}
                                    onClick={() => void handleDelete(exp)}
                                    aria-label={`ลบรายการ ${exp.emergencyVoucherNo || exp.id}`}
                                    className="btn btn-sm btn-outline-danger inline-flex items-center gap-1 whitespace-nowrap font-medium disabled:opacity-50"
                                  >
                                    <Trash2 className="w-3.5 h-3.5 shrink-0" />
                                    <span>{deletingExpenseId === exp.id ? 'กำลังลบ...' : 'ลบ'}</span>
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
        </>
        )}
      </div>

      {/* Create / Edit Emergency Cash Modal */}
      {showModal && (
        <ModalPortal zIndex={50} onClose={() => setShowModal(false)}>
          <div
            className="bg-white border border-slate-200 rounded-2xl w-full max-w-3xl shadow-2xl animate-figma-modal overflow-hidden max-h-[94dvh] flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 sm:px-5 py-3.5 border-b border-slate-200 flex items-center justify-between gap-2 bg-rose-50/70 shrink-0">
              <div className="min-w-0">
                <h3 className="text-sm sm:text-base font-bold text-slate-900 m-0 thai-heading truncate">
                  {editingExpense
                    ? `แก้ไขใบเบิกเงินสดฉุกเฉิน (${editingExpense.emergencyVoucherNo || ''})`
                    : 'บันทึกค่าใช้จ่ายเงินสดฉุกเฉินและสแกนใบเสร็จ'}
                </h3>
                <div className="text-xs text-slate-500 mt-0.5 line-clamp-1">
                  แนบ/เปลี่ยนรูปใบเสร็จเพื่อดึงข้อมูลอัตโนมัติ พร้อมแจ้ง LINE OA {oaId}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowModal(false)}
                aria-label="ปิดหน้าต่าง"
                className="btn btn-sm btn-light border shrink-0 min-h-[38px] min-w-[38px] inline-flex items-center justify-center"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form
              id="emergency-edit-form"
              ref={formRef}
              noValidate
              onSubmit={handleSave}
              className="p-4 sm:p-5 overflow-y-auto overscroll-contain flex-1 min-h-0"
            >
              <div className="row g-3">
                {/* Camera / Photo Upload + AI Receipt OCR Section */}
                <div className="col-12">
                  <div className="border border-blue-200 bg-blue-50/40 rounded-xl p-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
                      <div className="flex items-center gap-1.5 text-xs font-bold text-blue-900">
                        <Sparkles className="w-4 h-4 text-blue-700" />
                        ขั้นตอนที่ 1 (แนะนำ): ถ่ายรูป/อัปโหลดใบเสร็จ เพื่อดึงข้อมูลลงแบบฟอร์มอัตโนมัติ
                      </div>
                      {form.receiptUrl && (
                        <button
                          type="button"
                          disabled={ocrStatus === 'scanning'}
                          onClick={handleRescanReceipt}
                          className="btn btn-sm btn-outline-primary inline-flex items-center gap-1 text-xs"
                        >
                          <ScanLine className="w-3.5 h-3.5" />
                          {ocrStatus === 'scanning' ? 'กำลังสแกน...' : 'สแกนรูปใบเสร็จอีกครั้ง'}
                        </button>
                      )}
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      {/* Receipt Photo */}
                      <div className="border border-slate-200 rounded-lg p-3 bg-white">
                        <div className="text-xs font-bold text-slate-700 mb-2">
                          1. รูปใบเสร็จ / บิลเงินสด (สแกนข้อมูลอัตโนมัติ)
                        </div>
                        {form.receiptUrl ? (
                          <div className="space-y-2">
                            <div
                              className="rounded border border-slate-200 bg-slate-50 overflow-hidden cursor-pointer"
                              onClick={() => setPreviewPhotoUrl(form.receiptUrl)}
                            >
                              <img
                                src={form.receiptUrl}
                                alt="ตัวอย่างใบเสร็จ"
                                referrerPolicy="no-referrer"
                                className="w-full h-32 object-contain"
                              />
                            </div>
                            <div className="grid grid-cols-3 gap-1.5">
                              <button
                                type="button"
                                onClick={() => setPreviewPhotoUrl(form.receiptUrl)}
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
                                  onChange={(e) => handlePhotoUpload('receiptUrl', e)}
                                />
                              </label>
                              <button
                                type="button"
                                onClick={() => {
                                  setForm((prev) => ({ ...prev, receiptUrl: '' }));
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
                          <div className="flex flex-wrap gap-2">
                            <label className="btn btn-sm btn-primary flex-1 inline-flex items-center justify-center gap-1 cursor-pointer mb-0">
                              <Camera className="w-3.5 h-3.5" />
                              ถ่ายรูปใบเสร็จ
                              <input
                                type="file"
                                accept="image/*"
                                capture="environment"
                                className="hidden"
                                onChange={(e) => handlePhotoUpload('receiptUrl', e)}
                              />
                            </label>
                            <label className="btn btn-sm btn-outline-secondary flex-1 inline-flex items-center justify-center gap-1 cursor-pointer mb-0">
                              <Upload className="w-3.5 h-3.5" />
                              เลือกรูป
                              <input
                                type="file"
                                accept="image/*"
                                className="hidden"
                                onChange={(e) => handlePhotoUpload('receiptUrl', e)}
                              />
                            </label>
                            <button
                              type="button"
                              onClick={() => setShowScannerModal(true)}
                              className="btn btn-sm btn-outline-primary w-full inline-flex items-center justify-center gap-1.5"
                            >
                              <FileStack className="w-3.5 h-3.5" />
                              สแกนเอกสาร PDF / TIFF / หลายหน้า
                            </button>
                          </div>
                        )}
                      </div>

                      {/* Extra Evidence Photo */}
                      <div className="border border-slate-200 rounded-lg p-3 bg-white">
                        <div className="text-xs font-bold text-slate-700 mb-2">
                          2. รูปภาพหน้างาน / สินค้า / สลิป (ถ้ามี)
                        </div>
                        {form.extraPhotoUrl ? (
                          <div className="space-y-2">
                            <div
                              className="rounded border border-slate-200 bg-slate-50 overflow-hidden cursor-pointer"
                              onClick={() => setPreviewPhotoUrl(form.extraPhotoUrl)}
                            >
                              <img
                                src={form.extraPhotoUrl}
                                alt="ตัวอย่างภาพหน้างาน"
                                referrerPolicy="no-referrer"
                                className="w-full h-32 object-contain"
                              />
                            </div>
                            <div className="grid grid-cols-3 gap-1.5">
                              <button
                                type="button"
                                onClick={() => setPreviewPhotoUrl(form.extraPhotoUrl)}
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
                                  onChange={(e) => handlePhotoUpload('extraPhotoUrl', e)}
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
                          <div className="flex flex-wrap gap-2">
                            <label className="btn btn-sm btn-outline-primary flex-1 inline-flex items-center justify-center gap-1 cursor-pointer mb-0">
                              <Camera className="w-3.5 h-3.5" />
                              ถ่ายรูปหน้างาน
                              <input
                                type="file"
                                accept="image/*"
                                capture="environment"
                                className="hidden"
                                onChange={(e) => handlePhotoUpload('extraPhotoUrl', e)}
                              />
                            </label>
                            <label className="btn btn-sm btn-outline-secondary flex-1 inline-flex items-center justify-center gap-1 cursor-pointer mb-0">
                              <Upload className="w-3.5 h-3.5" />
                              เลือกรูป
                              <input
                                type="file"
                                accept="image/*"
                                className="hidden"
                                onChange={(e) => handlePhotoUpload('extraPhotoUrl', e)}
                              />
                            </label>
                          </div>
                        )}
                      </div>
                    </div>

                    {/* OCR Feedback Banner */}
                    {ocrStatus !== 'idle' && (
                      <div
                        className={`mt-2.5 p-2.5 rounded-lg border text-xs ${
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

                {/* Payer Type Toggle */}
                <div className="col-12">
                  <label className="form-label">ผู้ที่สำรองเงินสดจ่ายล่วงหน้า *</label>
                  <div className="grid grid-cols-2 gap-2.5">
                    <button
                      type="button"
                      onClick={() =>
                        setForm((prev) => ({
                          ...prev,
                          payerType: 'employee',
                          payerName: prev.payerName || auth.currentUser?.displayName || '',
                        }))
                      }
                      className={`p-3 rounded-lg border text-left flex items-center gap-2.5 transition-colors ${
                        form.payerType === 'employee'
                          ? 'bg-slate-900 text-white border-slate-900'
                          : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                      }`}
                    >
                      <Users className="w-4 h-4 shrink-0" />
                      <div>
                        <div className="text-sm font-bold leading-tight">พนักงานบริษัท</div>
                        <div
                          className={`text-[11px] ${
                            form.payerType === 'employee' ? 'text-slate-300' : 'text-slate-500'
                          }`}
                        >
                          Staff / ทีมงานหน้างาน
                        </div>
                      </div>
                    </button>

                    <button
                      type="button"
                      onClick={() => setForm((prev) => ({ ...prev, payerType: 'supplier' }))}
                      className={`p-3 rounded-lg border text-left flex items-center gap-2.5 transition-colors ${
                        form.payerType === 'supplier'
                          ? 'bg-slate-900 text-white border-slate-900'
                          : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                      }`}
                    >
                      <UserCheck className="w-4 h-4 shrink-0" />
                      <div>
                        <div className="text-sm font-bold leading-tight">ซัพพลายเยอร์</div>
                        <div
                          className={`text-[11px] ${
                            form.payerType === 'supplier' ? 'text-slate-300' : 'text-slate-500'
                          }`}
                        >
                          Supplier สำรองจ่ายแทน
                        </div>
                      </div>
                    </button>
                  </div>
                </div>

                {/* Project & Payment Date */}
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
                        วันที่ออกเงินสดจ่าย (ว/ด/ป) *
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

                {/* Expense Category Selector */}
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
                      });
                    }}
                  >
                    {categories.length === 0 && (
                      <option value="">ค่าใช้จ่ายเงินสดฉุกเฉิน</option>
                    )}
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>

                {/* Optional supplier quick-pick */}
                {form.payerType === 'supplier' && (
                  <div className="col-12">
                    <label className="form-label">เลือกซัพพลายเยอร์จากฐานข้อมูล (Auto-fill)</label>
                    <select
                      className="form-select"
                      value={form.supplierId}
                      onChange={(e) => handleSelectSupplier(e.target.value)}
                    >
                      <option value="">-- กรอกชื่อซัพพลายเยอร์เอง / เลือกจากฐานข้อมูล --</option>
                      {suppliers.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name} ({s.categoryName || 'ทั่วไป'})
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div
                  className="col-md-6"
                  data-field-error={fieldErrors.payerName ? 'true' : undefined}
                >
                  <label className="form-label">
                    {form.payerType === 'supplier'
                      ? 'ชื่อซัพพลายเยอร์ผู้สำรองจ่าย *'
                      : 'ชื่อ-นามสกุล พนักงานผู้สำรองจ่าย *'}
                  </label>
                  <input
                    type="text"
                    className={`form-control ${fieldErrors.payerName ? FIELD_ERROR_CLASS : ''}`}
                    required
                    value={form.payerName}
                    onChange={(e) => {
                      clearFieldError('payerName');
                      setForm({ ...form, payerName: e.target.value });
                    }}
                    placeholder={
                      form.payerType === 'supplier'
                        ? 'เช่น บริษัท เอวี โปรดักชัน จำกัด'
                        : 'เช่น นายสมชาย ใจกล้า'
                    }
                  />
                  <FieldErrorText message={fieldErrors.payerName} />
                </div>
                <div className="col-md-6">
                  <label className="form-label">เบอร์ติดต่อผู้ขอเบิกคืน</label>
                  <input
                    type="text"
                    className="form-control font-mono-num"
                    value={form.payerPhone}
                    onChange={(e) => setForm({ ...form, payerPhone: e.target.value })}
                    placeholder="08x-xxx-xxxx"
                  />
                </div>

                <div className="col-md-6">
                  <label className="form-label">
                    ร้านค้า / ผู้รับเงินปลายทาง
                    {ocrUnreadableFields.includes('vendorName') && (
                      <span className="text-amber-700 ms-1">(พิมพ์เพิ่ม)</span>
                    )}
                  </label>
                  <VendorAutocompleteInput
                    value={form.supplierName}
                    onChange={(nextVal) => setForm({ ...form, supplierName: nextVal })}
                    onSelectVendor={(vendor) => {
                      const matchedCat = vendor.categoryId
                        ? categories.find((c) => c.id === vendor.categoryId)
                        : vendor.categoryName
                          ? categories.find((c) => c.name === vendor.categoryName)
                          : undefined;
                      setForm((prev) => ({
                        ...prev,
                        supplierName: vendor.name,
                        supplierTaxId: vendor.taxId || prev.supplierTaxId,
                        payeeEntityType: vendor.entityType || prev.payeeEntityType,
                        supplierId: vendor.supplierId || prev.supplierId,
                        categoryId: matchedCat?.id || prev.categoryId,
                        categoryName: matchedCat?.name || vendor.categoryName || prev.categoryName,
                      }));
                    }}
                    catalog={vendorCatalog}
                    descriptionContext={form.description}
                    amountContext={calcResult.grossTotal}
                    placeholder="เช่น ร้านวัสดุก่อสร้าง / ปั๊มน้ำมัน / ค่าวิน"
                    className={`form-control ${
                      ocrUnreadableFields.includes('vendorName')
                        ? 'border-amber-400 bg-amber-50/40'
                        : ''
                    }`}
                  />
                </div>
                <div className="col-md-5">
                  <label className="form-label">
                    เลขประจำตัวผู้เสียภาษี / บัตรประชาชน (ถ้ามี)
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
                </div>

                <div className="col-md-4">
                  <label className="form-label">ประเภทผู้รับเงิน (หัก ณ ที่จ่าย)</label>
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

                <div className="col-md-8">
                  <label className="form-label">ประเภทเงินได้ตามมาตรา 40 (กรณีมีหัก ณ ที่จ่าย)</label>
                  <select
                    className="form-select"
                    value={form.whtIncomeCode}
                    onChange={(e) => {
                      const cat = WHT_INCOME_CATALOG.find((c) => c.code === e.target.value);
                      setForm((prev) => ({
                        ...prev,
                        whtIncomeCode: e.target.value,
                        whtRate:
                          prev.whtRate > 0 && cat ? cat.defaultRate : prev.whtRate,
                      }));
                    }}
                  >
                    {WHT_INCOME_CATALOG.map((c) => (
                      <option key={c.code} value={c.code}>
                        {c.labelTh} ({c.defaultRate}%)
                      </option>
                    ))}
                  </select>
                </div>

                <div
                  className="col-12"
                  data-field-error={fieldErrors.description ? 'true' : undefined}
                >
                  <label className="form-label">
                    รายละเอียดค่าใช้จ่ายฉุกเฉิน *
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
                    placeholder="เช่น ซื้อปลั๊กพ่วง สายสัญญาณ HDMI และอุปกรณ์หน้างานเร่งด่วน"
                  />
                  <FieldErrorText message={fieldErrors.description} />
                </div>

                <div className="col-12">
                  <label className="form-label">เหตุผลความจำเป็นเร่งด่วน (แสดงบนใบเบิกและ LINE)</label>
                  <input
                    type="text"
                    className="form-control"
                    value={form.urgencyReason}
                    onChange={(e) => setForm({ ...form, urgencyReason: e.target.value })}
                    placeholder="เช่น อุปกรณ์หน้างานชำรุดก่อนเริ่มงาน 1 ชั่วโมง ต้องซื้อทดแทนทันที"
                  />
                </div>

                {/* Amount & VAT Treatment Calculator */}
                <div className="col-12">
                  <div className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/70 space-y-3">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <span className="text-xs font-bold text-slate-900">
                        การกรอกยอดเงินและสิทธิ์ภาษีซื้อ (VAT)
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
                          ยอดเต็มตามบิล (แยก ÷ 1.07)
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
                          ยอดก่อน VAT
                        </button>
                      </div>
                    </div>

                    <div className="row g-2">
                      <div
                        className="col-md-5"
                        data-field-error={fieldErrors.amount ? 'true' : undefined}
                      >
                        <label className="form-label text-xs mb-1">
                          {amountMode === 'gross_total'
                            ? 'ยอดเต็มตามบิล / จ่ายจริง *'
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
                      <div className="col-6 col-md-3">
                        <label className="form-label text-xs mb-1">VAT (%)</label>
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
                        คำแนะนำภาษีซื้อ: รายการนี้เข้าข่าย <strong>VAT ต้องห้าม (ม.82/5)</strong> แนะนำเลือก &ldquo;VAT ต้องห้าม (รวมจ่าย)&rdquo;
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
                        <span className="text-[11px] text-slate-500 block">ลงบัญชี / WHT</span>
                        <strong className="text-slate-900">
                          ฿{formatTHB(effectiveExpenseAmount)} / -฿{formatTHB(computedWht)}
                        </strong>
                      </div>
                      <div>
                        <span className="text-[11px] text-rose-700 font-semibold block">เบิกคืนสุทธิ</span>
                        <strong className="text-rose-700 text-sm">฿{formatTHB(computedNetPaid)}</strong>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Notify LINE OA Checkbox */}
                <div className="col-12">
                  <label className="flex items-center gap-2.5 p-3 rounded-lg border border-emerald-200 bg-emerald-50/60 cursor-pointer">
                    <input
                      type="checkbox"
                      className="form-check-input mt-0"
                      checked={form.notifyLineOnSave}
                      onChange={(e) => setForm({ ...form, notifyLineOnSave: e.target.checked })}
                    />
                    <span className="text-xs sm:text-sm font-semibold text-emerald-900">
                      ส่งแจ้งเตือนค่าใช้จ่ายฉุกเฉิน + รูปภาพไปยัง LINE OA{' '}
                      <span className="font-mono-num font-bold">{oaId}</span> ทันทีหลังบันทึก
                    </span>
                  </label>
                </div>
              </div>
            </form>

            {/* Sticky Footer */}
            <div className="px-4 sm:px-5 py-3 border-t border-slate-200 bg-slate-50/95 flex flex-wrap items-center justify-between gap-2 shrink-0">
              <div className="hidden sm:block text-xs text-slate-600 font-mono-num">
                เบิกคืนสุทธิ: <strong className="text-rose-700 text-sm">฿{formatTHB(computedNetPaid)}</strong>
              </div>
              <div className="flex items-center justify-end gap-2 ms-auto w-full sm:w-auto">
                <button
                  type="button"
                  onClick={() => setShowModal(false)}
                  className="btn btn-light border text-xs sm:text-sm"
                >
                  ยกเลิก
                </button>
                <button
                  type="submit"
                  form="emergency-edit-form"
                  disabled={saving}
                  className="btn btn-danger px-4 fw-semibold text-xs sm:text-sm inline-flex items-center gap-1.5"
                >
                  <FileText className="w-4 h-4" />
                  {saving
                    ? 'กำลังบันทึก...'
                    : editingExpense
                      ? 'บันทึกการแก้ไข'
                      : 'บันทึกเอกสารเบิกจ่ายฉุกเฉิน'}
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
            className="bg-white border border-slate-200 rounded-2xl w-full max-w-md shadow-xl animate-figma-modal overflow-hidden max-h-[92dvh] flex flex-col"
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
              id="quick-proj-emergency-form"
              onSubmit={handleQuickProjectCreate}
              className="p-4 sm:p-5 space-y-3 overflow-y-auto overscroll-contain flex-1 min-h-0"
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
                  placeholder="เช่น งานอีเวนต์ฉุกเฉิน"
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
                form="quick-proj-emergency-form"
                className="btn btn-primary px-4 fw-semibold text-xs sm:text-sm"
              >
                บันทึกโปรเจกต์
              </button>
            </div>
          </div>
        </ModalPortal>
      )}

      {/* Photo Lightbox */}
      {previewPhotoUrl && (
        <ModalPortal
          zIndex={70}
          variant="lightbox"
          onClose={() => setPreviewPhotoUrl(null)}
        >
          <div
            className="bg-white rounded-2xl p-3 sm:p-4 max-w-2xl w-full shadow-2xl animate-figma-modal max-h-[92dvh] flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex justify-between items-center mb-2 shrink-0">
              <span className="text-sm font-bold text-slate-900">
                หลักฐานรูปภาพค่าใช้จ่ายเงินสดฉุกเฉิน
              </span>
              <button
                type="button"
                onClick={() => setPreviewPhotoUrl(null)}
                className="btn btn-sm btn-light border"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 min-h-0 overflow-auto flex items-center justify-center bg-slate-50 rounded-lg">
              <img
                src={previewPhotoUrl}
                alt="หลักฐานค่าใช้จ่ายฉุกเฉิน"
                referrerPolicy="no-referrer"
                className="w-full max-h-[75dvh] object-contain rounded-lg"
              />
            </div>
          </div>
        </ModalPortal>
      )}

      {/* A4 Emergency Cash Voucher Modal */}
      {voucherExpense && (
        <EmergencyCashVoucherModal
          expense={voucherExpense}
          company={company}
          onClose={() => setVoucherExpense(null)}
          onNotifyLine={(exp) =>
            sendEmergencyCashLineAlert(exp, company, {
              onOpenVoucherPrint: (target) => setVoucherExpense(target),
            })
          }
        />
      )}

      {/* Multi-Page Scanner Modal (PDF / TIFF / Large Batch Images) */}
      {showScannerModal && (
        <MultiPageScannerModal
          storageFolderPrefix={`emergency_cash/${form.projectId || 'emergency'}`}
          title="สแกนเอกสารเบิกเงินสดฉุกเฉินจากเครื่องสแกน (PDF / TIFF / หลายหน้า)"
          onComplete={handleMultiPageScanComplete}
          onClose={() => setShowScannerModal(false)}
        />
      )}

      {/* Import Public Urgent Request Modal (Cost Center, Overhead Setup, Category, VAT Compliance) */}
      {importingRequest && (
        <UrgentRequestImportModal
          request={importingRequest}
          expenses={expenses}
          company={company}
          customers={customers}
          projects={projects}
          categories={categories}
          teamUids={teamUids}
          onClose={() => setImportingRequest(null)}
          onSwitchToEdit={(target) => {
            setImportingRequest(null);
            setEditingUrgentRequest(target);
          }}
        />
      )}

      {/* Edit External Urgent Request Modal */}
      {editingUrgentRequest && (
        <UrgentRequestEditModal
          request={editingUrgentRequest}
          expenses={expenses}
          projects={projects}
          suppliers={suppliers}
          onClose={() => setEditingUrgentRequest(null)}
          onEnlargePhoto={(url) => setPreviewPhotoUrl(url)}
          onSavedAndProceedImport={(updatedReq) => openImportUrgentModal(updatedReq)}
        />
      )}
    </div>
  );
};
