import React, { useMemo, useRef, useState } from 'react';
import { doc, updateDoc } from 'firebase/firestore';
import {
  AlertCircle,
  ArrowRightCircle,
  Calculator,
  Camera,
  CheckCircle2,
  FileCheck2,
  Image as ImageIcon,
  Mail,
  MessageCircle,
  Phone,
  RotateCcw,
  Save,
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
  db,
  ensureImageUrlWithinLimit,
  logFirestoreError,
  OperationType,
  uploadAssetFile,
} from '../firebase';
import {
  clampString,
  EmergencyPayerType,
  Expense,
  FIELD_LIMITS,
  Project,
  Supplier,
  UrgentExpenseRequest,
  UrgentRequestStatus,
  VatTreatment,
} from '../types/accounting';
import {
  calculateExpenseAmounts,
  formatTHB,
  getTodayISO,
  sanitizeDecimalInput,
} from '../utils/formatters';
import {
  ReceiptOcrData,
  scanReceiptFile,
  scanReceiptFromDataUrlOrImage,
} from '../utils/receiptOcrClient';
import {
  buildExpensePatchFromUrgentRequest,
  findMatchedExpenseForUrgentRequest,
  getEffectiveUrgentRequestStatus,
  hasBrokenExpenseLink,
  safeUpdateUrgentRequestDoc,
  syncUrgentRequestToExpense,
} from '../utils/urgentReconciliation';
import { formatFriendlyAccountingError } from '../utils/thaiErrorMessages';
import { buildVendorCatalog, rememberVendorEntry } from '../utils/vendorMemory';
import { closeSwal, showUploadLoading, toastError, toastSuccess } from '../utils/swal';
import {
  FIELD_ERROR_CLASS,
  FieldErrorText,
  scrollToFirstFieldError,
} from './FieldValidationMessage';
import { ModalPortal } from './ModalPortal';
import { ThaiDatePickerField } from './ThaiDatePickerField';
import { VendorAutocompleteInput } from './VendorAutocompleteInput';

interface UrgentRequestEditModalProps {
  request: UrgentExpenseRequest;
  expenses?: Expense[];
  projects: Project[];
  suppliers: Supplier[];
  onClose: () => void;
  onEnlargePhoto?: (url: string) => void;
  onSaved?: (updated: UrgentExpenseRequest) => void;
  onSavedAndProceedImport?: (updated: UrgentExpenseRequest) => void;
}

const STATUS_LABELS: Record<UrgentRequestStatus, { label: string; cls: string }> = {
  pending_review: {
    label: 'รอตรวจสอบ',
    cls: 'bg-amber-100 text-amber-900 border-amber-300',
  },
  approved: {
    label: 'อนุมัติแล้ว',
    cls: 'bg-blue-100 text-blue-900 border-blue-300',
  },
  imported: {
    label: 'นำเข้าบัญชีแล้ว',
    cls: 'bg-emerald-100 text-emerald-900 border-emerald-300',
  },
  rejected: {
    label: 'ปฏิเสธแล้ว',
    cls: 'bg-slate-200 text-slate-700 border-slate-300',
  },
};

export const UrgentRequestEditModal: React.FC<UrgentRequestEditModalProps> = ({
  request,
  expenses = [],
  projects,
  suppliers,
  onClose,
  onEnlargePhoto,
  onSaved,
  onSavedAndProceedImport,
}) => {
  const matchedExpense = useMemo(
    () => findMatchedExpenseForUrgentRequest(request, expenses),
    [request, expenses]
  );
  const effectiveStatus = useMemo(
    () => getEffectiveUrgentRequestStatus(request, expenses),
    [request, expenses]
  );
  const isAlreadyImported = effectiveStatus === 'imported';
  const isMissingInExpenses = useMemo(
    () => expenses.length > 0 && hasBrokenExpenseLink(request, expenses),
    [request, expenses]
  );
  const linkedExpenseId = matchedExpense?.id || (request.importedExpenseId || '').trim();

  const [payerType, setPayerType] = useState<EmergencyPayerType>(request.payerType || 'employee');
  const [payerName, setPayerName] = useState(request.payerName || '');
  const [submitterPhone, setSubmitterPhone] = useState(request.submitterPhone || '');
  const [submitterLineId, setSubmitterLineId] = useState(request.submitterLineId || '');
  const [submitterEmail, setSubmitterEmail] = useState(request.submitterEmail || '');

  const [projectName, setProjectName] = useState(request.projectName || '');
  const [paymentDate, setPaymentDate] = useState(request.paymentDate || getTodayISO());
  const [vendorName, setVendorName] = useState(request.vendorName || '');
  const [vendorTaxId, setVendorTaxId] = useState(request.vendorTaxId || '');
  const [description, setDescription] = useState(request.description || '');
  const [urgencyReason, setUrgencyReason] = useState(request.urgencyReason || '');
  const [reviewNotes, setReviewNotes] = useState(request.reviewNotes || '');
  const [status, setStatus] = useState<UrgentRequestStatus>(effectiveStatus);

  // Evidence photos editable state
  const [receiptUrl, setReceiptUrl] = useState<string>(request.receiptUrl || '');
  const [extraPhotoUrl, setExtraPhotoUrl] = useState<string>(request.extraPhotoUrl || '');
  const [uploadingPhoto, setUploadingPhoto] = useState<'receiptUrl' | 'extraPhotoUrl' | null>(null);
  const [ocrScanning, setOcrScanning] = useState(false);
  const [lastOcrData, setLastOcrData] = useState<ReceiptOcrData | null>(null);
  const [ocrMessage, setOcrMessage] = useState<string>('');
  const [syncDataToImported, setSyncDataToImported] = useState<boolean>(true);

  const [amountMode, setAmountMode] = useState<'before_vat' | 'gross_total'>('before_vat');
  const [amountInput, setAmountInput] = useState<string>(
    Number(request.amount) > 0 ? String(Number(request.amount)) : ''
  );
  const [rawAmountValue, setRawAmountValue] = useState<number>(
    Math.max(0, Number(request.amount) || 0)
  );
  const [vatRate, setVatRate] = useState<number>(
    Math.min(30, Math.max(0, Number(request.vatRate) || 0))
  );
  const [vatTreatment, setVatTreatment] = useState<VatTreatment>(
    request.vatTreatment ||
      matchedExpense?.vatTreatment ||
      ((Number(request.vatAmount) || 0) > 0 || (Number(request.vatRate) || 0) > 0
        ? 'deductible'
        : 'none')
  );
  const [vatManuallyTouched, setVatManuallyTouched] = useState<boolean>(false);
  const [whtRate, setWhtRate] = useState<number>(
    Math.min(30, Math.max(0, Number(request.whtRate) || 0))
  );
  const [grossIncludesWhtDeduction, setGrossIncludesWhtDeduction] = useState<boolean>(false);

  const [activePhotoTab, setActivePhotoTab] = useState<'receipt' | 'extra'>(
    request.receiptUrl ? 'receipt' : request.extraPhotoUrl ? 'extra' : 'receipt'
  );
  const [saving, setSaving] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const [fieldErrors, setFieldErrors] = useState<{
    payerName?: string;
    contact?: string;
    projectName?: string;
    paymentDate?: string;
    description?: string;
    amount?: string;
  }>({});

  const vendorCatalog = useMemo(
    () => buildVendorCatalog({ suppliers, expenses }),
    [suppliers, expenses]
  );

  const calculated = useMemo(
    () =>
      calculateExpenseAmounts({
        mode: amountMode,
        inputAmount: rawAmountValue,
        vatRate,
        whtRate,
        grossIncludesWhtDeduction,
      }),
    [amountMode, rawAmountValue, vatRate, whtRate, grossIncludesWhtDeduction]
  );

  const handleSwitchAmountMode = (nextMode: 'before_vat' | 'gross_total') => {
    if (nextMode === amountMode) return;
    if (nextMode === 'gross_total') {
      const currentGross = Number((calculated.amountBeforeVat + calculated.vatAmount).toFixed(2));
      setAmountMode('gross_total');
      setRawAmountValue(currentGross);
      setAmountInput(currentGross > 0 ? String(currentGross) : '');
    } else {
      const currentBase = calculated.amountBeforeVat;
      setAmountMode('before_vat');
      setRawAmountValue(currentBase);
      setAmountInput(currentBase > 0 ? String(currentBase) : '');
    }
  };

  const handlePickSupplier = (supplierId: string) => {
    const sup = suppliers.find((s) => s.id === supplierId);
    if (!sup) return;
    setVendorName(sup.name);
    if (sup.taxId) {
      setVendorTaxId(sup.taxId);
    }
  };

  const applyOcrValues = (data: ReceiptOcrData, overwriteExisting: boolean) => {
    if (data.vendorName && (overwriteExisting || !vendorName.trim())) {
      setVendorName(data.vendorName);
    }
    if (data.vendorTaxId && (overwriteExisting || !vendorTaxId.trim())) {
      setVendorTaxId(data.vendorTaxId);
    }
    if (data.receiptDate && (overwriteExisting || !paymentDate.trim())) {
      setPaymentDate(data.receiptDate);
    }
    if (data.description && (overwriteExisting || !description.trim())) {
      setDescription(data.description);
    }
    const baseAmt =
      data.subtotal > 0
        ? data.subtotal
        : data.totalAmount > 0
          ? Number((data.totalAmount - (data.vatAmount || 0)).toFixed(2))
          : 0;
    if (baseAmt > 0 && (overwriteExisting || rawAmountValue <= 0)) {
      setAmountMode('before_vat');
      setRawAmountValue(baseAmt);
      setAmountInput(String(baseAmt));
    }
    if (data.vatRate > 0 && (overwriteExisting || vatRate <= 0)) {
      setVatRate(data.vatRate);
      if (vatTreatment === 'none') setVatTreatment('deductible');
      setVatManuallyTouched(true);
    }
    if (data.whtRate > 0 && (overwriteExisting || whtRate <= 0)) {
      setWhtRate(data.whtRate);
    }
  };

  const handleUploadEvidencePhoto = async (
    targetField: 'receiptUrl' | 'extraPhotoUrl',
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadingPhoto(targetField);
    showUploadLoading(
      targetField === 'receiptUrl'
        ? 'กำลังอัปโหลดรูปใบเสร็จ / หลักฐาน...'
        : 'กำลังอัปโหลดรูปภาพหน้างาน...'
    );
    try {
      const uploadedUrl = await uploadAssetFile(
        `urgent_requests/${request.voucherNo}/${targetField}_${Date.now()}_${file.name}`,
        file
      );
      const { url: safeUrl } = await ensureImageUrlWithinLimit(uploadedUrl, 42000, 640, 0.64);
      if (targetField === 'receiptUrl') {
        setReceiptUrl(safeUrl);
        setActivePhotoTab('receipt');
      } else {
        setExtraPhotoUrl(safeUrl);
        setActivePhotoTab('extra');
      }
      closeSwal();
      toastSuccess(
        targetField === 'receiptUrl'
          ? 'แนบรูปใบเสร็จ / หลักฐานเรียบร้อย'
          : 'แนบรูปภาพหน้างานเรียบร้อย'
      );

      if (targetField === 'receiptUrl' && file.type.startsWith('image/')) {
        setOcrScanning(true);
        setOcrMessage('กำลังอ่านข้อความจากรูปใบเสร็จด้วย AI...');
        const ocrRes = await scanReceiptFile(file);
        setOcrScanning(false);
        if (ocrRes.ok && ocrRes.data) {
          setLastOcrData(ocrRes.data);
          applyOcrValues(ocrRes.data, false);
          setOcrMessage(
            ocrRes.data.vendorName || ocrRes.data.totalAmount > 0
              ? `อ่านข้อมูลจากรูปแล้ว (${ocrRes.data.vendorName || 'ร้านค้า'} · ฿${formatTHB(ocrRes.data.totalAmount || ocrRes.data.subtotal)})`
              : 'สแกนรูปเรียบร้อย — ตรวจสอบข้อมูลในฟอร์มด้านล่าง'
          );
        } else {
          setLastOcrData(null);
          setOcrMessage('แนบรูปเรียบร้อย (ไม่สามารถอ่านข้อความอัตโนมัติได้ สามารถพิมพ์แก้ไขเองได้ทันที)');
        }
      }
    } catch (error) {
      closeSwal();
      toastError(
        'อัปโหลดรูปไม่สำเร็จ',
        error instanceof Error ? error.message : 'กรุณาลองใหม่อีกครั้ง'
      );
    } finally {
      setUploadingPhoto(null);
      e.target.value = '';
    }
  };

  const handleScanExistingReceipt = async () => {
    const targetUrl = activePhotoTab === 'receipt' ? receiptUrl : extraPhotoUrl;
    if (!targetUrl) return;
    setOcrScanning(true);
    setOcrMessage('กำลังอ่านข้อความและยอดเงินจากรูปด้วย AI...');
    try {
      const ocrRes = await scanReceiptFromDataUrlOrImage(targetUrl);
      if (ocrRes.ok && ocrRes.data) {
        setLastOcrData(ocrRes.data);
        applyOcrValues(ocrRes.data, false);
        setOcrMessage(
          `อ่านข้อมูลสำเร็จ: ${ocrRes.data.vendorName || '-'} · รวม ฿${formatTHB(ocrRes.data.totalAmount || ocrRes.data.subtotal)}`
        );
      } else {
        setLastOcrData(null);
        setOcrMessage(ocrRes.error || 'ไม่สามารถอ่านข้อความจากรูปภาพนี้ได้');
      }
    } finally {
      setOcrScanning(false);
    }
  };

  const persistEdits = async (andProceedImport: boolean) => {
    const cleanPayerName = clampString(payerName, FIELD_LIMITS.companyName);
    const cleanPhone = clampString(submitterPhone, FIELD_LIMITS.phone);
    const cleanLineId = clampString(submitterLineId, 100);
    const cleanEmail = clampString(submitterEmail, FIELD_LIMITS.email);
    const cleanProjectName = clampString(projectName, FIELD_LIMITS.eventName);
    const cleanVendorName = clampString(vendorName, FIELD_LIMITS.companyName);
    const cleanVendorTaxId = clampString(vendorTaxId, FIELD_LIMITS.taxId);
    const cleanDescription = clampString(description, FIELD_LIMITS.description);
    const cleanUrgencyReason = clampString(urgencyReason, 500);
    const cleanReviewNotes = clampString(reviewNotes, 500);
    const cleanPaymentDate = clampString(paymentDate, 30);

    const validationErrors: {
      payerName?: string;
      contact?: string;
      projectName?: string;
      paymentDate?: string;
      description?: string;
      amount?: string;
    } = {};

    if (!cleanPayerName) {
      validationErrors.payerName = 'กรุณากรอกชื่อผู้ส่งเรื่อง / ผู้สำรองจ่าย';
    }

    const hasValidContact =
      cleanLineId.length >= 1 || cleanEmail.length >= 3 || cleanPhone.length >= 6;
    if (!hasValidContact) {
      validationErrors.contact =
        'กรุณาระบุช่องทางติดต่อกลับอย่างน้อย 1 ช่องทาง (เบอร์โทร ≥ 6 หลัก, LINE ID หรืออีเมล)';
    }

    if (!cleanProjectName) {
      validationErrors.projectName = 'กรุณากรอกชื่องาน / โปรเจกต์ / Event';
    }

    if (cleanPaymentDate.length < 8) {
      validationErrors.paymentDate = 'วันที่จ่ายเงินสดไม่ถูกต้อง กรุณาเลือก ว/ด/ป';
    }

    if (!cleanDescription) {
      validationErrors.description = 'กรุณากรอกรายละเอียดค่าใช้จ่าย';
    }

    if (
      !Number.isFinite(calculated.amountBeforeVat) ||
      calculated.amountBeforeVat <= 0 ||
      calculated.amountBeforeVat > 50000000 ||
      !Number.isFinite(calculated.netPaid) ||
      calculated.netPaid < 0 ||
      calculated.netPaid > 50000000
    ) {
      validationErrors.amount =
        'กรุณาระบุจำนวนเงินให้ถูกต้อง (มากกว่า 0 และไม่เกิน 50,000,000 บาท)';
    }

    if (Object.keys(validationErrors).length > 0) {
      setFieldErrors(validationErrors);
      scrollToFirstFieldError(formRef.current);
      toastError(
        'กรุณากรอกข้อมูลในช่องที่แจ้งเตือนสีแดงให้ครบถ้วน',
        Object.values(validationErrors)[0]
      );
      return;
    }
    setFieldErrors({});

    const safeVatRate =
      vatTreatment === 'none' ? 0 : Math.min(30, Math.max(0, Number(vatRate) || 0));
    const safeWhtRate = Math.min(30, Math.max(0, Number(whtRate) || 0));
    const resolvedTreatment: VatTreatment =
      safeVatRate <= 0 || calculated.vatAmount <= 0 ? 'none' : vatTreatment;

    setSaving(true);
    try {
      const [receiptRes, extraRes] = await Promise.all([
        ensureImageUrlWithinLimit(receiptUrl, 42000, 640, 0.64),
        ensureImageUrlWithinLimit(extraPhotoUrl, 42000, 640, 0.64),
      ]);
      const safeReceiptUrl = receiptRes.url;
      const safeExtraPhotoUrl = extraRes.url;
      if (receiptRes.reencoded) setReceiptUrl(safeReceiptUrl);
      if (extraRes.reencoded) setExtraPhotoUrl(safeExtraPhotoUrl);

      const nextStatus: UrgentRequestStatus = isAlreadyImported ? 'imported' : status;
      const editableFields = {
        payerType,
        payerName: cleanPayerName,
        submitterPhone: cleanPhone,
        submitterLineId: cleanLineId,
        submitterEmail: cleanEmail,
        projectName: cleanProjectName,
        vendorName: cleanVendorName,
        vendorTaxId: cleanVendorTaxId,
        description: cleanDescription,
        urgencyReason: cleanUrgencyReason,
        reviewNotes: cleanReviewNotes,
        receiptUrl: safeReceiptUrl,
        extraPhotoUrl: safeExtraPhotoUrl,
        amount: calculated.amountBeforeVat,
        vatRate: safeVatRate,
        vatAmount: calculated.vatAmount,
        vatTreatment: resolvedTreatment,
        whtRate: safeWhtRate,
        whtAmount: calculated.whtAmount,
        netPaid: calculated.netPaid,
        paymentDate: cleanPaymentDate,
        status: nextStatus,
        ...(linkedExpenseId ? { importedExpenseId: linkedExpenseId } : {}),
      };

      await safeUpdateUrgentRequestDoc(request.id, request, {
        ...editableFields,
        ...(linkedExpenseId || request.importedExpenseId
          ? { importedExpenseId: linkedExpenseId || request.importedExpenseId }
          : {}),
      });

      const updatedRequest: UrgentExpenseRequest = {
        ...request,
        payerType,
        payerName: cleanPayerName,
        submitterPhone: cleanPhone,
        submitterLineId: cleanLineId,
        submitterEmail: cleanEmail,
        projectName: cleanProjectName,
        vendorName: cleanVendorName,
        vendorTaxId: cleanVendorTaxId,
        description: cleanDescription,
        urgencyReason: cleanUrgencyReason,
        reviewNotes: cleanReviewNotes,
        receiptUrl: safeReceiptUrl,
        extraPhotoUrl: safeExtraPhotoUrl,
        amount: calculated.amountBeforeVat,
        vatRate: safeVatRate,
        vatAmount: calculated.vatAmount,
        vatTreatment: resolvedTreatment,
        whtRate: safeWhtRate,
        whtAmount: calculated.whtAmount,
        netPaid: calculated.netPaid,
        paymentDate: cleanPaymentDate,
        status: nextStatus,
        ...(linkedExpenseId ? { importedExpenseId: linkedExpenseId } : {}),
      };

      let syncedToExpense = false;
      let syncWarningMessage = '';
      if (isAlreadyImported && linkedExpenseId && syncDataToImported) {
        try {
          if (matchedExpense) {
            await syncUrgentRequestToExpense(updatedRequest, matchedExpense, {
              includePhotos: true,
              preserveExistingNonDeductibleVat: !vatManuallyTouched,
            });
          } else {
            const fallbackPatch = buildExpensePatchFromUrgentRequest(updatedRequest, undefined, {
              includePhotos: true,
              preserveExistingNonDeductibleVat: !vatManuallyTouched,
            });
            await updateDoc(doc(db, 'expenses', linkedExpenseId), fallbackPatch);
          }
          syncedToExpense = true;
        } catch (syncErr) {
          logFirestoreError(syncErr, OperationType.UPDATE, `expenses/${linkedExpenseId}`);
          const friendlySync = formatFriendlyAccountingError(syncErr, {
            actionLabel: 'ซิงก์ข้อมูลไปยังบัญชีรายจ่าย',
            targetCollection: 'expenses',
          });
          syncWarningMessage = friendlySync.message;
        }
      }

      rememberVendorEntry({
        name: cleanVendorName,
        taxId: cleanVendorTaxId,
      });

      if (andProceedImport && !isAlreadyImported && onSavedAndProceedImport) {
        toastSuccess(
          `บันทึกการแก้ไขคำขอ ${request.voucherNo} แล้ว`,
          'กรุณาตรวจสอบหมวดบัญชีและกดปุ่ม “ยืนยันนำเข้าบัญชีและอนุมัติ” ด้านล่าง'
        );
        onClose();
        onSavedAndProceedImport(updatedRequest);
      } else {
        if (syncWarningMessage) {
          toastError(
            `อัปเดตคำขอ ${request.voucherNo} แล้ว แต่ยังซิงก์ไปฝั่งรายจ่ายไม่สำเร็จ`,
            syncWarningMessage
          );
        } else {
          toastSuccess(
            syncedToExpense
              ? `อัปเดตคำขอ ${request.voucherNo} และซิงก์ข้อมูลไปฝั่งรายจ่ายเรียบร้อย`
              : `อัปเดตข้อมูลคำขอ ${request.voucherNo} เรียบร้อย`
          );
        }
        if (onSaved) onSaved(updatedRequest);
        onClose();
      }
    } catch (error) {
      logFirestoreError(error, OperationType.UPDATE, `urgent_requests/${request.id}`);
      const friendly = formatFriendlyAccountingError(error, {
        actionLabel: 'บันทึกข้อมูลคำขอเบิกด่วน',
        targetCollection: 'urgent_requests',
      });
      toastError(friendly.title, friendly.message);
    } finally {
      setSaving(false);
    }
  };

  const activePhotoUrl = activePhotoTab === 'receipt' ? receiptUrl : extraPhotoUrl;
  const activeFieldKey: 'receiptUrl' | 'extraPhotoUrl' =
    activePhotoTab === 'receipt' ? 'receiptUrl' : 'extraPhotoUrl';
  const statusMeta = STATUS_LABELS[status];

  return (
    <ModalPortal zIndex={50} onClose={onClose}>
      <div
        className="bg-white border border-slate-200 rounded-2xl w-full max-w-5xl shadow-2xl animate-figma-modal overflow-hidden max-h-[94dvh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Sticky Header */}
        <div className="px-4 sm:px-6 py-3 border-b border-slate-200 bg-amber-50/80 flex items-center justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
              <h3 className="text-sm sm:text-base font-bold text-slate-900 m-0 thai-heading">
                ตรวจสอบและแก้ไขข้อมูลคำขอเบิกด่วน
              </h3>
              <span className="font-mono-num text-xs font-bold px-2 py-0.5 rounded bg-rose-100 text-rose-800 border border-rose-200">
                {request.voucherNo}
              </span>
              <span className={`text-[11px] font-semibold px-2 py-0.5 rounded border ${statusMeta.cls}`}>
                {statusMeta.label}
              </span>
            </div>
            <p className="text-xs text-slate-600 m-0 mt-0.5 thai-prose line-clamp-1">
              อัปโหลด/เปรียบเทียบรูปหลักฐาน และแก้คำผิดจากผู้ส่งก่อนนำเข้าบัญชี
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="ปิดหน้าต่าง"
            className="btn btn-sm btn-light border shrink-0 min-h-[38px] min-w-[38px] inline-flex items-center justify-center"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Middle Body */}
        <form
          id="urgent-request-edit-form"
          ref={formRef}
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void persistEdits(false);
          }}
          className="overflow-y-auto overscroll-contain p-3.5 sm:p-5 flex-1 min-h-0"
        >
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 sm:gap-5">
            {/* Left Column: Evidence Upload, Preview & Original Snapshot */}
            <div className="lg:col-span-5 space-y-2.5">
              <div className="border border-slate-200 rounded-xl bg-slate-50/70 p-3 space-y-2.5 lg:sticky lg:top-0">
                {/* Header & Photo Slot Switcher */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-bold text-slate-800 inline-flex items-center gap-1.5">
                    <ImageIcon className="w-4 h-4 text-rose-700" />
                    รูปหลักฐานค่าใช้จ่าย
                  </span>
                  <div className="inline-flex rounded-lg bg-slate-200/80 p-0.5 text-[11px] font-semibold">
                    <button
                      type="button"
                      onClick={() => setActivePhotoTab('receipt')}
                      className={`px-2 py-1 rounded-md border-0 cursor-pointer transition-colors ${
                        activePhotoTab === 'receipt'
                          ? 'bg-white text-slate-900 shadow-xs'
                          : 'bg-transparent text-slate-600'
                      }`}
                    >
                      ใบเสร็จ / สลิป {receiptUrl ? '✓' : ''}
                    </button>
                    <button
                      type="button"
                      onClick={() => setActivePhotoTab('extra')}
                      className={`px-2 py-1 rounded-md border-0 cursor-pointer transition-colors ${
                        activePhotoTab === 'extra'
                          ? 'bg-white text-slate-900 shadow-xs'
                          : 'bg-transparent text-slate-600'
                      }`}
                    >
                      รูปหน้างาน {extraPhotoUrl ? '✓' : ''}
                    </button>
                  </div>
                </div>

                {/* Active Photo Slot Preview or Compact Upload Controls */}
                {activePhotoUrl ? (
                  <div className="space-y-2">
                    <div
                      className="relative rounded-lg overflow-hidden border border-slate-200 bg-white group cursor-pointer"
                      onClick={() => onEnlargePhoto?.(activePhotoUrl)}
                    >
                      <img
                        src={activePhotoUrl}
                        alt={activePhotoTab === 'receipt' ? 'หลักฐานใบเสร็จ/สลิป' : 'รูปหน้างาน'}
                        referrerPolicy="no-referrer"
                        className="w-full max-h-[190px] sm:max-h-[240px] lg:max-h-[340px] object-contain mx-auto bg-slate-50"
                      />
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-2 gap-1.5">
                      {onEnlargePhoto && (
                        <button
                          type="button"
                          onClick={() => onEnlargePhoto(activePhotoUrl)}
                          className="btn btn-sm btn-outline-secondary inline-flex items-center justify-center gap-1 text-xs"
                        >
                          <ZoomIn className="w-3.5 h-3.5" />
                          ดูรูปขยาย
                        </button>
                      )}
                      <label className="btn btn-sm btn-outline-primary inline-flex items-center justify-center gap-1 text-xs cursor-pointer mb-0">
                        <Upload className="w-3.5 h-3.5" />
                        {uploadingPhoto === activeFieldKey ? 'กำลังอัป...' : 'เปลี่ยนรูป'}
                        <input
                          type="file"
                          accept="image/*"
                          className="hidden"
                          disabled={uploadingPhoto !== null}
                          onChange={(e) => void handleUploadEvidencePhoto(activeFieldKey, e)}
                        />
                      </label>
                      {activePhotoTab === 'receipt' && (
                        <button
                          type="button"
                          disabled={ocrScanning}
                          onClick={() => void handleScanExistingReceipt()}
                          className="btn btn-sm btn-outline-dark inline-flex items-center justify-center gap-1 text-xs"
                        >
                          <ScanLine className="w-3.5 h-3.5" />
                          {ocrScanning ? 'กำลังอ่าน...' : 'สแกน AI อ่านบิล'}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          if (activePhotoTab === 'receipt') setReceiptUrl('');
                          else setExtraPhotoUrl('');
                        }}
                        className="btn btn-sm btn-outline-danger inline-flex items-center justify-center gap-1 text-xs"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        ลบรูปนี้
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="p-3 border border-dashed border-slate-300 rounded-lg bg-white space-y-2">
                    <div className="text-xs text-slate-600 text-center">
                      {activePhotoTab === 'receipt'
                        ? 'ยังไม่มีรูปใบเสร็จ/สลิป — แนบหลักฐานเพิ่มเติมได้ที่นี่'
                        : 'ยังไม่มีรูปหน้างาน — ถ่ายหรืออัปโหลดภาพเพิ่มเติมได้'}
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <label className="btn btn-sm btn-primary inline-flex items-center justify-center gap-1.5 text-xs cursor-pointer mb-0">
                        <Camera className="w-3.5 h-3.5" />
                        {uploadingPhoto === activeFieldKey ? 'กำลังอัป...' : 'ถ่ายรูป'}
                        <input
                          type="file"
                          accept="image/*"
                          capture="environment"
                          className="hidden"
                          disabled={uploadingPhoto !== null}
                          onChange={(e) => void handleUploadEvidencePhoto(activeFieldKey, e)}
                        />
                      </label>
                      <label className="btn btn-sm btn-outline-secondary inline-flex items-center justify-center gap-1.5 text-xs cursor-pointer mb-0 bg-white">
                        <Upload className="w-3.5 h-3.5" />
                        อัปโหลดรูป
                        <input
                          type="file"
                          accept="image/*"
                          className="hidden"
                          disabled={uploadingPhoto !== null}
                          onChange={(e) => void handleUploadEvidencePhoto(activeFieldKey, e)}
                        />
                      </label>
                    </div>
                  </div>
                )}

                {ocrMessage && (
                  <div className="p-2 rounded-lg bg-blue-50 border border-blue-200 text-[11px] text-blue-900 space-y-1.5">
                    <div className="flex items-start gap-1.5">
                      <Sparkles className="w-3.5 h-3.5 text-blue-700 shrink-0 mt-0.5" />
                      <span>{ocrMessage}</span>
                    </div>
                    {lastOcrData && (
                      <button
                        type="button"
                        onClick={() => {
                          applyOcrValues(lastOcrData, true);
                          toastSuccess('นำค่าที่ AI อ่านได้แทนที่ในฟอร์มแล้ว');
                        }}
                        className="btn btn-sm btn-primary py-0.5 px-2 text-[11px]"
                      >
                        นำข้อมูลจากรูปนี้ไปแทนที่ในฟอร์มทั้งหมด
                      </button>
                    )}
                  </div>
                )}

                {/* Compact Original Submitted Summary Snapshot */}
                <div className="p-2.5 rounded-lg bg-white border border-slate-200 text-[11px] text-slate-600">
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <span className="font-bold text-slate-800">ยอดเดิมที่ส่งมาจากต้นทาง</span>
                    <span className="font-mono-num font-bold text-slate-900">
                      สุทธิ ฿{formatTHB(request.netPaid)}
                    </span>
                  </div>
                  <div className="grid grid-cols-3 gap-1.5 font-mono-num text-[10.5px] text-slate-600 pt-1 border-t border-slate-100">
                    <div>ก่อน VAT: ฿{formatTHB(request.amount)}</div>
                    <div>
                      VAT ({request.vatRate}%): ฿{formatTHB(request.vatAmount)}
                    </div>
                    <div className="text-end">
                      WHT ({request.whtRate}%): -฿{formatTHB(request.whtAmount)}
                    </div>
                  </div>
                </div>

                {isAlreadyImported && (
                  <div className="p-2.5 rounded-lg bg-blue-50 border border-blue-200 text-[11px] text-blue-900 leading-relaxed space-y-1.5">
                    <div className="flex items-start gap-1.5">
                      <AlertCircle className="w-3.5 h-3.5 text-blue-700 shrink-0 mt-0.5" />
                      <span>
                        คำขอนี้ถูกนำเข้าเป็นรายการบัญชีแล้ว เมื่อกดบันทึก ระบบจะอัปเดตข้อมูลล่าสุดให้ตรงกันทั้ง 2 ฝั่ง (คำขอเบิกด่วน ↔ บัญชีรายจ่าย) โดยอัตโนมัติ
                      </span>
                    </div>
                    {linkedExpenseId && (
                      <label className="flex items-center gap-1.5 font-semibold cursor-pointer text-blue-950">
                        <input
                          type="checkbox"
                          className="form-check-input mt-0"
                          checked={syncDataToImported}
                          onChange={(e) => setSyncDataToImported(e.target.checked)}
                        />
                        <span>อัปเดตชื่อร้านค้า รายละเอียด วันที่ ยอดเงิน และรูปหลักฐานไปฝั่งบัญชีรายจ่ายทันที</span>
                      </label>
                    )}
                  </div>
                )}

                {!isAlreadyImported && isMissingInExpenses && (
                  <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-300 text-[11px] text-amber-950 leading-relaxed flex items-start gap-1.5">
                    <AlertCircle className="w-3.5 h-3.5 text-amber-700 shrink-0 mt-0.5" />
                    <span>
                      คำขอนี้เคยมีสถานะระบุว่านำเข้าแล้ว แต่ตรวจไม่พบข้อมูลในระบบรายจ่ายบัญชี กดปุ่ม &ldquo;บันทึกและนำเข้าบัญชี&rdquo; เพื่อลงบัญชีให้ถูกต้อง
                    </span>
                  </div>
                )}
              </div>
            </div>

            {/* Right Column: Editable Form Fields */}
            <div className="lg:col-span-7 space-y-3.5">
              {/* Section 1: Submitter & Contact */}
              <div className="p-3.5 rounded-xl border border-slate-200 bg-white space-y-3">
                <div className="text-xs font-bold text-slate-900 tracking-wide">
                  1. ผู้ส่งเรื่องและช่องทางติดต่อกลับ
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setPayerType('employee')}
                    className={`p-2 rounded-lg border text-left flex items-center gap-2 transition-colors cursor-pointer ${
                      payerType === 'employee'
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                    }`}
                  >
                    <Users className="w-4 h-4 shrink-0" />
                    <span className="text-xs sm:text-sm font-bold">พนักงานบริษัท</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setPayerType('supplier')}
                    className={`p-2 rounded-lg border text-left flex items-center gap-2 transition-colors cursor-pointer ${
                      payerType === 'supplier'
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                    }`}
                  >
                    <UserCheck className="w-4 h-4 shrink-0" />
                    <span className="text-xs sm:text-sm font-bold">ซัพพลายเยอร์</span>
                  </button>
                </div>

                <div className="row g-2">
                  <div className="col-sm-6" data-field-error={fieldErrors.payerName ? 'true' : undefined}>
                    <label className="form-label text-xs mb-1">
                      {payerType === 'supplier' ? 'ชื่อซัพพลายเยอร์ / บริษัท *' : 'ชื่อ-นามสกุล ผู้ส่งเรื่อง *'}
                    </label>
                    <input
                      type="text"
                      className={`form-control form-control-sm text-sm ${fieldErrors.payerName ? FIELD_ERROR_CLASS : ''}`}
                      required
                      value={payerName}
                      onChange={(e) => {
                        setPayerName(e.target.value);
                        setFieldErrors((prev) => ({ ...prev, payerName: undefined }));
                      }}
                    />
                    <FieldErrorText message={fieldErrors.payerName} />
                  </div>
                  <div className="col-sm-6" data-field-error={fieldErrors.contact ? 'true' : undefined}>
                    <label className="form-label text-xs mb-1 inline-flex items-center gap-1">
                      <Phone className="w-3 h-3 text-blue-700" />
                      เบอร์โทรติดต่อกลับ
                    </label>
                    <input
                      type="text"
                      className={`form-control form-control-sm font-mono-num text-sm ${fieldErrors.contact ? FIELD_ERROR_CLASS : ''}`}
                      value={submitterPhone}
                      onChange={(e) => {
                        setSubmitterPhone(e.target.value);
                        setFieldErrors((prev) => ({ ...prev, contact: undefined }));
                      }}
                      placeholder="08x-xxx-xxxx"
                    />
                    <FieldErrorText message={fieldErrors.contact} />
                  </div>
                  <div className="col-sm-6">
                    <label className="form-label text-xs mb-1 inline-flex items-center gap-1">
                      <MessageCircle className="w-3 h-3 text-emerald-600" />
                      LINE ID
                    </label>
                    <input
                      type="text"
                      className={`form-control form-control-sm font-mono-num text-sm ${fieldErrors.contact ? FIELD_ERROR_CLASS : ''}`}
                      value={submitterLineId}
                      onChange={(e) => {
                        setSubmitterLineId(e.target.value);
                        setFieldErrors((prev) => ({ ...prev, contact: undefined }));
                      }}
                    />
                  </div>
                  <div className="col-sm-6">
                    <label className="form-label text-xs mb-1 inline-flex items-center gap-1">
                      <Mail className="w-3 h-3 text-slate-600" />
                      อีเมล
                    </label>
                    <input
                      type="email"
                      className={`form-control form-control-sm text-sm ${fieldErrors.contact ? FIELD_ERROR_CLASS : ''}`}
                      value={submitterEmail}
                      onChange={(e) => {
                        setSubmitterEmail(e.target.value);
                        setFieldErrors((prev) => ({ ...prev, contact: undefined }));
                      }}
                    />
                  </div>
                </div>
              </div>

              {/* Section 2: Project, Date, Vendor & Description */}
              <div className="p-3.5 rounded-xl border border-slate-200 bg-white space-y-3">
                <div className="text-xs font-bold text-slate-900 tracking-wide">
                  2. ชื่องาน, วันที่, ร้านค้า และรายละเอียดค่าใช้จ่าย
                </div>

                <div className="row g-2">
                  <div className="col-12" data-field-error={fieldErrors.projectName ? 'true' : undefined}>
                    <label className="form-label text-xs mb-1">ชื่องาน / โปรเจกต์ / Event *</label>
                    <input
                      type="text"
                      className={`form-control form-control-sm text-sm ${fieldErrors.projectName ? FIELD_ERROR_CLASS : ''}`}
                      required
                      value={projectName}
                      onChange={(e) => {
                        setProjectName(e.target.value);
                        setFieldErrors((prev) => ({ ...prev, projectName: undefined }));
                      }}
                    />
                    <FieldErrorText message={fieldErrors.projectName} />
                    {projects.length > 0 && (
                      <div className="flex flex-wrap gap-1 mt-1.5">
                        {projects.slice(0, 5).map((p) => (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() => {
                              setProjectName(p.eventName);
                              setFieldErrors((prev) => ({ ...prev, projectName: undefined }));
                            }}
                            className={`px-2 py-0.5 rounded border text-[11px] font-medium cursor-pointer transition-colors ${
                              projectName.trim() === p.eventName
                                ? 'bg-teal-700 text-white border-teal-700'
                                : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                            }`}
                          >
                            {p.eventName}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="col-12" data-field-error={fieldErrors.paymentDate ? 'true' : undefined}>
                    <ThaiDatePickerField
                      label="วันที่จ่ายเงินสด (ว/ด/ป) *"
                      value={paymentDate}
                      onChange={(next) => {
                        setPaymentDate(next);
                        setFieldErrors((prev) => ({ ...prev, paymentDate: undefined }));
                      }}
                      highlighted={Boolean(fieldErrors.paymentDate)}
                    />
                    <FieldErrorText message={fieldErrors.paymentDate} />
                  </div>

                  {suppliers.length > 0 && (
                    <div className="col-12">
                      <label className="form-label text-xs mb-1">
                        ดึงชื่อร้านค้า / เลขผู้เสียภาษีจากฐานข้อมูลซัพพลายเยอร์ (ตัวช่วยแก้คำผิด)
                      </label>
                      <select
                        className="form-select form-select-sm text-xs"
                        value=""
                        onChange={(e) => {
                          if (e.target.value) handlePickSupplier(e.target.value);
                        }}
                      >
                        <option value="">-- เลือกซัพพลายเยอร์เพื่อเติมชื่อและ Tax ID อัตโนมัติ --</option>
                        {suppliers.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name} {s.taxId ? `(${s.taxId})` : ''}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  <div className="col-md-7">
                    <label className="form-label text-xs mb-1">ร้านค้า / ผู้รับเงินปลายทาง (จดจำและแนะนำด้วย AI)</label>
                    <VendorAutocompleteInput
                      value={vendorName}
                      onChange={setVendorName}
                      onSelectVendor={(vendor) => {
                        setVendorName(vendor.name);
                        if (vendor.taxId) setVendorTaxId(vendor.taxId);
                      }}
                      catalog={vendorCatalog}
                      descriptionContext={description}
                      amountContext={calculated.netPaid}
                      className="form-control form-control-sm text-sm"
                      placeholder="เช่น Elexa / ปั๊มน้ำมัน / ร้านวัสดุก่อสร้าง"
                    />
                  </div>
                  <div className="col-md-5">
                    <label className="form-label text-xs mb-1">เลขผู้เสียภาษีร้านค้า (ถ้ามี)</label>
                    <input
                      type="text"
                      className="form-control form-control-sm font-mono-num text-sm"
                      value={vendorTaxId}
                      onChange={(e) => setVendorTaxId(e.target.value)}
                      placeholder="13 หลัก"
                    />
                  </div>

                  <div className="col-12" data-field-error={fieldErrors.description ? 'true' : undefined}>
                    <label className="form-label text-xs mb-1">รายละเอียดค่าใช้จ่าย *</label>
                    <input
                      type="text"
                      className={`form-control form-control-sm text-sm ${fieldErrors.description ? FIELD_ERROR_CLASS : ''}`}
                      required
                      value={description}
                      onChange={(e) => {
                        setDescription(e.target.value);
                        setFieldErrors((prev) => ({ ...prev, description: undefined }));
                      }}
                    />
                    <FieldErrorText message={fieldErrors.description} />
                  </div>

                  <div className="col-12">
                    <label className="form-label text-xs mb-1">เหตุผลความจำเป็นเร่งด่วน</label>
                    <input
                      type="text"
                      className="form-control form-control-sm text-sm"
                      value={urgencyReason}
                      onChange={(e) => setUrgencyReason(e.target.value)}
                      placeholder="ระบุเหตุผลเพิ่มเติม (ถ้ามี)"
                    />
                  </div>
                </div>
              </div>

              {/* Section 3: Amount & VAT/WHT Calculator */}
              <div className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/70 space-y-2.5">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div className="text-xs font-bold text-slate-900 inline-flex items-center gap-1.5">
                    <Calculator className="w-4 h-4 text-teal-700" />
                    3. ปรับแก้จำนวนเงิน, VAT และหัก ณ ที่จ่าย
                  </div>
                  <div className="grid grid-cols-2 gap-1 p-0.5 rounded-lg bg-slate-200/80">
                    <button
                      type="button"
                      onClick={() => handleSwitchAmountMode('before_vat')}
                      className={`px-2 py-1 rounded-md text-[11px] font-semibold border-0 cursor-pointer transition-colors ${
                        amountMode === 'before_vat'
                          ? 'bg-slate-900 text-white'
                          : 'bg-transparent text-slate-700'
                      }`}
                    >
                      แก้ยอดก่อน VAT
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSwitchAmountMode('gross_total')}
                      className={`px-2 py-1 rounded-md text-[11px] font-semibold border-0 cursor-pointer transition-colors ${
                        amountMode === 'gross_total'
                          ? 'bg-teal-700 text-white'
                          : 'bg-transparent text-slate-700'
                      }`}
                    >
                      คำนวณจากยอดเต็มบิล
                    </button>
                  </div>
                </div>

                <div className="row g-2">
                  <div className="col-sm-6" data-field-error={fieldErrors.amount ? 'true' : undefined}>
                    <label className="form-label text-xs mb-1">
                      {amountMode === 'gross_total'
                        ? 'ยอดราคาเต็มตามบิล (บาท) *'
                        : 'จำนวนเงิน (ก่อน VAT) *'}
                    </label>
                    <input
                      type="text"
                      inputMode="decimal"
                      required
                      className={`form-control form-control-sm font-mono-num fw-bold text-sm ${
                        fieldErrors.amount ? FIELD_ERROR_CLASS : ''
                      }`}
                      placeholder="0.00"
                      value={amountInput}
                      onChange={(e) => {
                        const { text, value } = sanitizeDecimalInput(e.target.value);
                        setAmountInput(text);
                        setRawAmountValue(value);
                        setFieldErrors((prev) => ({ ...prev, amount: undefined }));
                      }}
                    />
                    <FieldErrorText message={fieldErrors.amount} />
                  </div>
                  <div className="col-6 col-sm-3">
                    <label className="form-label text-xs mb-1">VAT (%)</label>
                    <input
                      type="number"
                      min="0"
                      max="30"
                      step="0.5"
                      className="form-control form-control-sm font-mono-num text-sm"
                      value={vatRate}
                      onChange={(e) => {
                        const nextRate = Math.min(30, Math.max(0, Number(e.target.value) || 0));
                        setVatRate(nextRate);
                        setVatManuallyTouched(true);
                        if (nextRate <= 0) setVatTreatment('none');
                        else if (vatTreatment === 'none') setVatTreatment('deductible');
                      }}
                    />
                  </div>
                  <div className="col-6 col-sm-3">
                    <label className="form-label text-xs mb-1">หัก ณ ที่จ่าย (%)</label>
                    <input
                      type="number"
                      min="0"
                      max="30"
                      step="0.5"
                      className="form-control form-control-sm font-mono-num text-sm"
                      value={whtRate}
                      onChange={(e) =>
                        setWhtRate(Math.min(30, Math.max(0, Number(e.target.value) || 0)))
                      }
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5 pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setVatTreatment('none');
                      setVatRate(0);
                      setVatManuallyTouched(true);
                    }}
                    className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-semibold cursor-pointer text-left ${
                      vatTreatment === 'none' || vatRate <= 0
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-white text-slate-700 border-slate-300'
                    }`}
                  >
                    ไม่มี VAT (0%)
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setVatTreatment('deductible');
                      setVatManuallyTouched(true);
                      if (vatRate <= 0) setVatRate(7);
                    }}
                    className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-semibold cursor-pointer text-left ${
                      vatTreatment === 'deductible' && vatRate > 0
                        ? 'bg-emerald-700 text-white border-emerald-700'
                        : 'bg-white text-slate-700 border-slate-300'
                    }`}
                  >
                    VAT ซื้อเคลมได้ (ภ.พ.30)
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setVatTreatment('non_deductible');
                      setVatManuallyTouched(true);
                      if (vatRate <= 0) setVatRate(7);
                    }}
                    className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-semibold cursor-pointer text-left ${
                      vatTreatment === 'non_deductible' && vatRate > 0
                        ? 'bg-amber-600 text-white border-amber-600'
                        : 'bg-white text-slate-700 border-slate-300'
                    }`}
                  >
                    VAT ต้องห้าม (รวมค่าใช้จ่าย)
                  </button>
                </div>

                {amountMode === 'gross_total' && (
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          setVatManuallyTouched(true);
                          if (vatRate === 7) {
                            setVatRate(0);
                            setVatTreatment('none');
                          } else {
                            setVatRate(7);
                            if (vatTreatment === 'none') setVatTreatment('deductible');
                          }
                        }}
                        className={`px-2 py-1 rounded border text-[11px] font-semibold cursor-pointer ${
                          vatRate === 7
                            ? 'bg-teal-700 text-white border-teal-700'
                            : 'bg-white text-slate-700 border-slate-300'
                        }`}
                      >
                        {vatRate === 7 ? '✓ รวม VAT 7%' : '+ รวม VAT 7%'}
                      </button>
                      {[0, 1, 2, 3, 5].map((r) => (
                        <button
                          key={r}
                          type="button"
                          onClick={() => setWhtRate(r)}
                          className={`px-2 py-1 rounded border text-[11px] font-semibold cursor-pointer ${
                            whtRate === r
                              ? 'bg-slate-800 text-white border-slate-800'
                              : 'bg-white text-slate-700 border-slate-300'
                          }`}
                        >
                          WHT {r}%
                        </button>
                      ))}
                    </div>

                    {whtRate > 0 && (
                      <label className="flex items-center gap-1.5 text-[11px] text-slate-700 cursor-pointer">
                        <input
                          type="checkbox"
                          className="form-check-input mt-0"
                          checked={grossIncludesWhtDeduction}
                          onChange={(e) => setGrossIncludesWhtDeduction(e.target.checked)}
                        />
                        <span>ยอดที่กรอกหัก ณ ที่จ่ายออกแล้ว</span>
                      </label>
                    )}
                  </div>
                )}

                <div className="p-2.5 rounded-lg bg-white border border-slate-200 grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs font-mono-num">
                  <div>
                    <div className="text-[11px] text-slate-500">ก่อน VAT</div>
                    <div className="font-bold text-slate-900">
                      ฿{formatTHB(calculated.amountBeforeVat)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-500">
                      {vatTreatment === 'non_deductible' && calculated.vatAmount > 0
                        ? `VAT ต้องห้าม (${vatRate}%)`
                        : `VAT (${vatRate}%)`}
                    </div>
                    <div
                      className={`font-bold ${
                        vatTreatment === 'non_deductible' && calculated.vatAmount > 0
                          ? 'text-amber-700'
                          : 'text-slate-900'
                      }`}
                    >
                      +฿{formatTHB(calculated.vatAmount)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-500">WHT ({whtRate}%)</div>
                    <div className="font-bold text-slate-900">-฿{formatTHB(calculated.whtAmount)}</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-rose-700 font-semibold">เบิกคืนสุทธิ</div>
                    <div className="font-bold text-rose-700 text-sm">
                      ฿{formatTHB(calculated.netPaid)}
                    </div>
                  </div>
                </div>
              </div>

              {/* Section 4: Accounting Correction Notes & Status */}
              <div className="p-3.5 rounded-xl border border-blue-200 bg-blue-50/40 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="form-label text-xs font-bold text-blue-950 m-0 inline-flex items-center gap-1.5">
                    <FileCheck2 className="w-3.5 h-3.5 text-blue-700" />
                    หมายเหตุการปรับปรุงข้อมูลโดยฝ่ายบัญชี
                  </label>
                  <button
                    type="button"
                    onClick={() =>
                      setReviewNotes((prev) =>
                        prev.trim()
                          ? prev
                          : 'ฝ่ายบัญชีตรวจสอบและปรับแก้ข้อมูลที่พิมพ์ผิดให้ตรงตามหลักฐานบิลแล้ว'
                      )
                    }
                    className="text-[11px] font-semibold text-blue-700 hover:text-blue-900 bg-white border border-blue-200 rounded px-2 py-0.5 cursor-pointer"
                  >
                    + ใส่ข้อความมาตรฐาน
                  </button>
                </div>
                <textarea
                  rows={2}
                  maxLength={500}
                  className="form-control form-control-sm text-xs bg-white"
                  value={reviewNotes}
                  onChange={(e) => setReviewNotes(e.target.value)}
                  placeholder="บันทึกเหตุผลการปรับแก้ เช่น แก้ตัวสะกดชื่อร้านค้า / แนบรูปใบเสร็จเพิ่ม"
                />

                {request.status === 'rejected' && (
                  <label className="flex items-center gap-2 pt-1 text-xs font-semibold text-amber-900 cursor-pointer">
                    <input
                      type="checkbox"
                      className="form-check-input mt-0"
                      checked={status === 'pending_review'}
                      onChange={(e) =>
                        setStatus(e.target.checked ? 'pending_review' : 'rejected')
                      }
                    />
                    <RotateCcw className="w-3.5 h-3.5 text-amber-700 shrink-0" />
                    <span>คืนสถานะคำขอนี้กลับเป็น &ldquo;รอตรวจสอบ&rdquo; เพื่อนำเข้าบัญชี</span>
                  </label>
                )}
              </div>
            </div>
          </div>
        </form>

        {/* Sticky Footer Action Bar */}
        <div className="px-4 sm:px-6 py-3 border-t border-slate-200 bg-slate-50/95 flex flex-wrap items-center justify-between gap-2 shrink-0">
          <div className="hidden sm:block text-xs text-slate-600 font-mono-num">
            ยอดสุทธิใหม่: <strong className="text-rose-700 text-sm">฿{formatTHB(calculated.netPaid)}</strong>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 ms-auto w-full sm:w-auto">
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              className="btn btn-light border text-xs sm:text-sm"
            >
              ยกเลิก
            </button>

            <button
              type="submit"
              form="urgent-request-edit-form"
              disabled={saving}
              className="btn btn-primary px-3.5 sm:px-4 fw-semibold text-xs sm:text-sm inline-flex items-center gap-1.5"
            >
              <Save className="w-4 h-4" />
              {saving ? 'กำลังบันทึก...' : 'บันทึกการแก้ไข'}
            </button>

            {onSavedAndProceedImport && !isAlreadyImported && (
              <button
                type="button"
                disabled={saving}
                onClick={() => void persistEdits(true)}
                className="btn btn-success px-3.5 sm:px-4 fw-semibold text-xs sm:text-sm inline-flex items-center gap-1.5"
              >
                <CheckCircle2 className="w-4 h-4" />
                <span>บันทึกและนำเข้าบัญชี</span>
                <ArrowRightCircle className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>
      </div>
    </ModalPortal>
  );
};
