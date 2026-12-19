import React, { useId } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowDownUp,
  Calendar,
  ChevronDown,
  ChevronRight,
  Clock,
  FileSpreadsheet,
  FolderKanban,
  Layers,
  RotateCcw,
  Search,
  Store,
  Tag,
  UserCheck,
  X,
} from 'lucide-react';
import { formatTHB } from '../utils/formatters';
import {
  DateChoice,
  LedgerDateFilter,
  LedgerGroupByOption,
  LedgerSortOption,
} from '../utils/expenseGrouping';

export interface GroupOptionConfig {
  value: LedgerGroupByOption;
  label: string;
}

export interface ExtraSelectFilter {
  id: string;
  label: string;
  value: string;
  onChange: (val: string) => void;
  options: Array<{ value: string; label: string }>;
  minWidthClass?: string;
}

interface LedgerFilterGroupBarProps {
  search: string;
  onSearchChange: (val: string) => void;
  searchPlaceholder: string;

  dateFilter: LedgerDateFilter;
  onDateFilterChange: (next: LedgerDateFilter) => void;
  availableYears: DateChoice[];
  availableMonths: DateChoice[];

  sortBy: LedgerSortOption;
  onSortByChange: (val: LedgerSortOption) => void;

  groupBy: LedgerGroupByOption;
  onGroupByChange: (val: LedgerGroupByOption) => void;
  groupOptions: GroupOptionConfig[];

  extraFilters?: ExtraSelectFilter[];

  totalRawCount: number;
  filteredCount: number;
  filteredNetTotal: number;
  pendingCount?: number;
  pendingAmount?: number;
  onPendingClick?: () => void;

  groupCount?: number;
  allCollapsed?: boolean;
  onToggleCollapseAll?: () => void;

  hasActiveFilters: boolean;
  onResetFilters: () => void;
  onExportExcel?: () => void;
  exportLabel?: string;

  compact?: boolean;
}

export const DEFAULT_URGENT_GROUP_OPTIONS: GroupOptionConfig[] = [
  { value: 'none', label: 'ไม่จัดกลุ่ม' },
  { value: 'year', label: 'ปี' },
  { value: 'month', label: 'เดือน' },
  { value: 'day', label: 'วัน' },
  { value: 'category', label: 'ประเภทค่าใช้จ่าย' },
  { value: 'vendor', label: 'ร้านค้าเดียวกัน' },
  { value: 'requester', label: 'ผู้ส่งเรื่องคนเดียวกัน' },
];

export const DEFAULT_EMERGENCY_GROUP_OPTIONS: GroupOptionConfig[] = [
  { value: 'none', label: 'ไม่จัดกลุ่ม' },
  { value: 'year', label: 'ปี' },
  { value: 'month', label: 'เดือน' },
  { value: 'day', label: 'วัน' },
  { value: 'category', label: 'ประเภทค่าใช้จ่าย' },
  { value: 'vendor', label: 'ร้านค้าเดียวกัน' },
  { value: 'requester', label: 'ผู้สำรองจ่ายคนเดียวกัน' },
];

export const DEFAULT_EXPENSES_GROUP_OPTIONS: GroupOptionConfig[] = [
  { value: 'none', label: 'ไม่จัดกลุ่ม' },
  { value: 'year', label: 'ปี' },
  { value: 'month', label: 'เดือน' },
  { value: 'day', label: 'วัน' },
  { value: 'category', label: 'ประเภทค่าใช้จ่าย' },
  { value: 'project', label: 'โปรเจกต์ / กิจกรรม' },
  { value: 'vendor', label: 'ร้านค้า / ผู้รับเงินเดียวกัน' },
];

function getBalancedFilterGridCols(count: number): string {
  if (count <= 1) return 'grid-cols-1';
  if (count === 2) return 'grid-cols-1 sm:grid-cols-2';
  if (count === 3) return 'grid-cols-1 sm:grid-cols-3';
  return 'grid-cols-1 sm:grid-cols-2 xl:grid-cols-4';
}

export const LedgerFilterGroupBar: React.FC<LedgerFilterGroupBarProps> = ({
  search,
  onSearchChange,
  searchPlaceholder,
  dateFilter,
  onDateFilterChange,
  availableYears,
  availableMonths,
  sortBy,
  onSortByChange,
  groupBy,
  onGroupByChange,
  groupOptions,
  extraFilters = [],
  totalRawCount,
  filteredCount,
  filteredNetTotal,
  pendingCount,
  pendingAmount,
  onPendingClick,
  groupCount = 0,
  allCollapsed = false,
  onToggleCollapseAll,
  hasActiveFilters,
  onResetFilters,
  onExportExcel,
  exportLabel = 'Export Excel',
  compact = false,
}) => {
  const uid = useId();
  const visibleMonths =
    dateFilter.year === 'all'
      ? availableMonths
      : availableMonths.filter((m) => m.year === dateFilter.year);

  const activeFilterCount =
    (search.trim() ? 1 : 0) +
    extraFilters.filter((ef) => ef.value !== 'all').length +
    (dateFilter.year !== 'all' ? 1 : 0) +
    (dateFilter.month !== 'all' ? 1 : 0) +
    (dateFilter.exactDate ? 1 : 0) +
    (sortBy !== 'date_desc' ? 1 : 0) +
    (groupBy !== 'none' ? 1 : 0);

  return (
    <div
      className={`rounded-xl border border-slate-200 bg-white ${
        compact ? 'p-3.5 sm:p-4' : 'p-4 sm:p-5'
      } space-y-3.5`}
    >
      {/* Row 1: Primary Search Bar + Action Buttons */}
      <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
        <div className="relative flex-1 min-w-0">
          <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            className={`w-full h-10 rounded-lg border pl-10 pr-9 text-sm text-slate-900 placeholder:text-slate-400 transition-colors focus:outline-none focus:ring-2 focus:ring-slate-900/15 focus:border-slate-900 ${
              search.trim()
                ? 'border-slate-900 bg-slate-50/60 font-medium'
                : 'border-slate-300 bg-white hover:border-slate-400'
            }`}
            placeholder={searchPlaceholder}
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            aria-label={searchPlaceholder}
          />
          {search.trim() && (
            <button
              type="button"
              onClick={() => onSearchChange('')}
              aria-label="ล้างคำค้นหา"
              title="ล้างคำค้นหา"
              className="absolute right-2 top-1/2 -translate-y-1/2 w-7 h-7 rounded-md inline-flex items-center justify-center text-slate-500 hover:text-slate-900 hover:bg-slate-200/70 transition-colors"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {hasActiveFilters && (
            <button
              type="button"
              onClick={onResetFilters}
              className="h-10 px-3.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-xs font-semibold text-slate-700 inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 transition-colors"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>ล้างตัวกรอง{activeFilterCount > 0 ? ` (${activeFilterCount})` : ''}</span>
            </button>
          )}
          {onExportExcel && filteredCount > 0 && (
            <button
              type="button"
              onClick={onExportExcel}
              className="h-10 px-3.5 rounded-lg border border-blue-200 bg-blue-50/70 hover:bg-blue-100 text-xs font-semibold text-blue-800 inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 transition-colors"
            >
              <FileSpreadsheet className="w-3.5 h-3.5" />
              <span>{exportLabel}</span>
            </button>
          )}
        </div>
      </div>

      {/* Row 2: Balanced Contextual Filter Grid (No Orphan Wrapping) */}
      {extraFilters.length > 0 && (
        <div className={`grid gap-2.5 ${getBalancedFilterGridCols(extraFilters.length)}`}>
          {extraFilters.map((ef) => {
            const isActive = ef.value !== 'all';
            return (
              <div key={ef.id} className="min-w-0 space-y-1">
                <label
                  htmlFor={ef.id}
                  className="block text-[11px] font-semibold text-slate-500 leading-none truncate"
                >
                  {ef.label}
                </label>
                <select
                  id={ef.id}
                  aria-label={ef.label}
                  className={`w-full h-9 rounded-lg border px-2.5 text-xs transition-colors focus:outline-none focus:ring-2 focus:ring-slate-900/15 focus:border-slate-900 ${
                    isActive
                      ? 'border-slate-900 bg-slate-50 text-slate-900 font-semibold'
                      : 'border-slate-200 bg-slate-50/40 text-slate-700 hover:border-slate-300 hover:bg-white'
                  }`}
                  value={ef.value}
                  onChange={(e) => ef.onChange(e.target.value)}
                >
                  {ef.options.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            );
          })}
        </div>
      )}

      {/* Row 3: Aligned 4-Column Time Range & Sort Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
        <div className="min-w-0 space-y-1">
          <label
            htmlFor={`${uid}-year`}
            className="flex items-center gap-1 text-[11px] font-semibold text-slate-500 leading-none"
          >
            <Calendar className="w-3 h-3 text-slate-400" />
            <span>ปี</span>
          </label>
          <select
            id={`${uid}-year`}
            aria-label="กรองตามปี"
            className={`w-full h-9 rounded-lg border px-2.5 text-xs font-mono-num transition-colors focus:outline-none focus:ring-2 focus:ring-slate-900/15 focus:border-slate-900 ${
              dateFilter.year !== 'all'
                ? 'border-slate-900 bg-slate-50 text-slate-900 font-semibold'
                : 'border-slate-200 bg-slate-50/40 text-slate-700 hover:border-slate-300 hover:bg-white'
            }`}
            value={dateFilter.year}
            onChange={(e) => {
              const nextYear = e.target.value;
              const monthStillValid =
                nextYear === 'all' ||
                dateFilter.month === 'all' ||
                dateFilter.month.startsWith(`${nextYear}-`);
              onDateFilterChange({
                year: nextYear,
                month: monthStillValid ? dateFilter.month : 'all',
                exactDate:
                  nextYear === 'all' || dateFilter.exactDate.startsWith(`${nextYear}-`)
                    ? dateFilter.exactDate
                    : '',
              });
            }}
          >
            <option value="all">ทุกปี ({totalRawCount})</option>
            {availableYears.map((y) => (
              <option key={y.value} value={y.value}>
                {y.label}
              </option>
            ))}
          </select>
        </div>

        <div className="min-w-0 space-y-1">
          <label
            htmlFor={`${uid}-month`}
            className="block text-[11px] font-semibold text-slate-500 leading-none"
          >
            เดือน
          </label>
          <select
            id={`${uid}-month`}
            aria-label="กรองตามเดือน"
            className={`w-full h-9 rounded-lg border px-2.5 text-xs font-mono-num transition-colors focus:outline-none focus:ring-2 focus:ring-slate-900/15 focus:border-slate-900 ${
              dateFilter.month !== 'all'
                ? 'border-slate-900 bg-slate-50 text-slate-900 font-semibold'
                : 'border-slate-200 bg-slate-50/40 text-slate-700 hover:border-slate-300 hover:bg-white'
            }`}
            value={dateFilter.month}
            onChange={(e) => {
              const nextMonth = e.target.value;
              onDateFilterChange({
                year: nextMonth !== 'all' ? nextMonth.slice(0, 4) : dateFilter.year,
                month: nextMonth,
                exactDate:
                  nextMonth === 'all' || dateFilter.exactDate.startsWith(nextMonth)
                    ? dateFilter.exactDate
                    : '',
              });
            }}
          >
            <option value="all">ทุกเดือน</option>
            {visibleMonths.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
        </div>

        <div className="min-w-0 space-y-1">
          <label
            htmlFor={`${uid}-date`}
            className="block text-[11px] font-semibold text-slate-500 leading-none"
          >
            เจาะจงวันที่
          </label>
          <div className="flex items-center gap-1.5">
            <input
              id={`${uid}-date`}
              type="date"
              aria-label="เลือกวันที่เฉพาะเจาะจง"
              title="กรองเจาะจงรายวัน"
              className={`flex-1 min-w-0 h-9 rounded-lg border px-2.5 text-xs font-mono-num transition-colors focus:outline-none focus:ring-2 focus:ring-slate-900/15 focus:border-slate-900 ${
                dateFilter.exactDate
                  ? 'border-slate-900 bg-slate-50 text-slate-900 font-semibold'
                  : 'border-slate-200 bg-slate-50/40 text-slate-700 hover:border-slate-300 hover:bg-white'
              }`}
              value={dateFilter.exactDate}
              onChange={(e) => {
                const d = e.target.value;
                onDateFilterChange({
                  year: d ? d.slice(0, 4) : dateFilter.year,
                  month: d ? d.slice(0, 7) : dateFilter.month,
                  exactDate: d,
                });
              }}
            />
            {dateFilter.exactDate && (
              <button
                type="button"
                onClick={() => onDateFilterChange({ ...dateFilter, exactDate: '' })}
                className="h-9 w-9 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-600 inline-flex items-center justify-center shrink-0 transition-colors"
                title="ล้างวันที่ที่เลือก"
                aria-label="ล้างวันที่ที่เลือก"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        <div className="min-w-0 space-y-1">
          <label
            htmlFor={`${uid}-sort`}
            className="flex items-center gap-1 text-[11px] font-semibold text-slate-500 leading-none"
          >
            <ArrowDownUp className="w-3 h-3 text-slate-400" />
            <span>เรียงลำดับ</span>
          </label>
          <select
            id={`${uid}-sort`}
            aria-label="เรียงลำดับข้อมูล"
            className={`w-full h-9 rounded-lg border px-2.5 text-xs transition-colors focus:outline-none focus:ring-2 focus:ring-slate-900/15 focus:border-slate-900 ${
              sortBy !== 'date_desc'
                ? 'border-slate-900 bg-slate-50 text-slate-900 font-semibold'
                : 'border-slate-200 bg-slate-50/40 text-slate-700 hover:border-slate-300 hover:bg-white'
            }`}
            value={sortBy}
            onChange={(e) => onSortByChange(e.target.value as LedgerSortOption)}
          >
            <option value="date_desc">วันที่ล่าสุด → เก่าสุด</option>
            <option value="date_asc">วันที่เก่าสุด → ล่าสุด</option>
            <option value="amount_desc">ยอดเงินมาก → น้อย</option>
            <option value="amount_asc">ยอดเงินน้อย → มาก</option>
            <option value="requester_asc">ชื่อผู้เบิก / ผู้ส่งเรื่อง (ก → ฮ)</option>
            <option value="vendor_asc">ชื่อร้านค้า / ผู้รับเงิน (ก → ฮ)</option>
          </select>
        </div>
      </div>

      {/* Row 4: Grouping Segmented Control + Tabular Summary Strip */}
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-2.5 pt-3 border-t border-slate-100">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-500 whitespace-nowrap shrink-0">
            <Layers className="w-3.5 h-3.5 text-slate-400" />
            จัดกลุ่ม
          </span>
          <div
            role="group"
            aria-label="เลือกรูปแบบการจัดกลุ่มรายการ"
            className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg"
          >
            {groupOptions.map((opt) => {
              const active = groupBy === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => onGroupByChange(opt.value)}
                  className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-slate-900 text-white shadow-xs font-semibold'
                      : 'text-slate-600 hover:text-slate-900 hover:bg-white/80'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs font-mono-num">
          <div className="text-slate-600 whitespace-nowrap">
            แสดง <strong className="text-slate-900">{filteredCount}</strong>
            {filteredCount !== totalRawCount ? ` / ${totalRawCount}` : ''} รายการ
            <span className="mx-1.5 text-slate-300" aria-hidden="true">
              ·
            </span>
            รวมสุทธิ <strong className="text-slate-900">฿{formatTHB(filteredNetTotal)}</strong>
          </div>

          {typeof pendingCount === 'number' && pendingCount > 0 && (
            onPendingClick ? (
              <button
                type="button"
                onClick={onPendingClick}
                className="inline-flex items-center gap-1 text-xs font-semibold text-amber-900 hover:text-amber-950 underline decoration-amber-400 underline-offset-2 whitespace-nowrap shrink-0"
              >
                <AlertCircle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                <span>
                  ค้างดำเนินการ {pendingCount} รายการ
                  {typeof pendingAmount === 'number' && pendingAmount > 0
                    ? ` (฿${formatTHB(pendingAmount)})`
                    : ''}
                </span>
              </button>
            ) : (
              <span className="inline-flex items-center gap-1 text-amber-800 font-semibold whitespace-nowrap">
                <AlertCircle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                ค้างดำเนินการ {pendingCount} รายการ
                {typeof pendingAmount === 'number' && pendingAmount > 0
                  ? ` (฿${formatTHB(pendingAmount)})`
                  : ''}
              </span>
            )
          )}

          {groupBy !== 'none' && groupCount > 1 && onToggleCollapseAll && (
            <button
              type="button"
              onClick={onToggleCollapseAll}
              className="h-8 px-2.5 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 text-xs font-medium text-slate-700 whitespace-nowrap shrink-0 inline-flex items-center gap-1 transition-colors"
            >
              {allCollapsed ? (
                <>
                  <ChevronRight className="w-3.5 h-3.5" />
                  ขยายทุกกลุ่ม ({groupCount})
                </>
              ) : (
                <>
                  <ChevronDown className="w-3.5 h-3.5" />
                  ยุบทุกกลุ่ม ({groupCount})
                </>
              )}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

export interface LedgerGroupAlertItem {
  id: string;
  label: string;
  count: number;
  amount?: number;
  tone: 'amber' | 'rose' | 'blue' | 'slate';
  title?: string;
}

interface LedgerGroupHeaderContentProps {
  groupBy: LedgerGroupByOption;
  title: string;
  itemCount: number;
  totalNet: number;
  pendingCount?: number;
  pendingAmount?: number;
  pendingLabel?: string;
  alerts?: LedgerGroupAlertItem[];
  collapsed: boolean;
  onToggle: () => void;
}

const ALERT_TONE_CLS: Record<
  LedgerGroupAlertItem['tone'],
  { wrap: string; badge: string; icon: string }
> = {
  amber: {
    wrap: 'bg-amber-50 border-amber-300 text-amber-950',
    badge: 'bg-amber-500 text-white',
    icon: 'text-amber-600',
  },
  rose: {
    wrap: 'bg-rose-50 border-rose-300 text-rose-950',
    badge: 'bg-rose-600 text-white',
    icon: 'text-rose-600',
  },
  blue: {
    wrap: 'bg-blue-50 border-blue-300 text-blue-950',
    badge: 'bg-blue-600 text-white',
    icon: 'text-blue-600',
  },
  slate: {
    wrap: 'bg-slate-200/70 border-slate-300 text-slate-800',
    badge: 'bg-slate-700 text-white',
    icon: 'text-slate-600',
  },
};

export const LedgerGroupHeaderContent: React.FC<LedgerGroupHeaderContentProps> = ({
  groupBy,
  title,
  itemCount,
  totalNet,
  pendingCount = 0,
  pendingAmount = 0,
  pendingLabel = 'รอตรวจสอบ',
  alerts = [],
  collapsed,
  onToggle,
}) => {
  const IconComp =
    groupBy === 'requester'
      ? UserCheck
      : groupBy === 'vendor'
        ? Store
        : groupBy === 'category'
          ? Tag
          : groupBy === 'project'
            ? FolderKanban
            : Calendar;

  const visibleAlerts = alerts.filter((a) => a.count > 0);

  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={!collapsed}
      className="w-full flex flex-wrap items-center justify-between gap-2 text-left py-0.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 min-w-0">
        <div className="flex items-center gap-2 min-w-0">
          {collapsed ? (
            <ChevronRight className="w-4 h-4 text-slate-600 shrink-0" />
          ) : (
            <ChevronDown className="w-4 h-4 text-slate-600 shrink-0" />
          )}
          <IconComp className="w-4 h-4 text-slate-700 shrink-0" />
          <span className="font-bold text-slate-900 text-xs sm:text-sm truncate">{title}</span>
          <span className="text-xs text-slate-500 font-mono-num whitespace-nowrap">
            · {itemCount} รายการ
          </span>
        </div>

        {pendingCount > 0 && (
          <span
            title={`${pendingLabel} ${pendingCount} รายการ${pendingAmount > 0 ? ` (฿${formatTHB(pendingAmount)})` : ''}`}
            className="inline-flex items-center gap-1.5 pl-2 pr-1 py-0.5 rounded-full border border-amber-300 bg-amber-50 text-[11px] font-semibold text-amber-950 whitespace-nowrap"
          >
            <Clock className="w-3 h-3 text-amber-600 shrink-0" />
            <span>{pendingLabel}</span>
            <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-amber-500 text-white text-[10.5px] font-bold font-mono-num leading-none">
              {pendingCount}
            </span>
          </span>
        )}

        {visibleAlerts.map((alert) => {
          const style = ALERT_TONE_CLS[alert.tone];
          const AlertIcon = alert.tone === 'blue' ? Clock : alert.tone === 'slate' ? AlertCircle : AlertTriangle;
          return (
            <span
              key={alert.id}
              title={
                alert.title ||
                `${alert.label} ${alert.count} รายการ${
                  typeof alert.amount === 'number' && alert.amount > 0
                    ? ` (฿${formatTHB(alert.amount)})`
                    : ''
                }`
              }
              className={`inline-flex items-center gap-1.5 pl-2 pr-1 py-0.5 rounded-full border text-[11px] font-semibold whitespace-nowrap ${style.wrap}`}
            >
              <AlertIcon className={`w-3 h-3 shrink-0 ${style.icon}`} />
              <span>{alert.label}</span>
              {typeof alert.amount === 'number' && alert.amount > 0 && (
                <span className="text-[10.5px] font-mono-num opacity-85">
                  ฿{formatTHB(alert.amount)}
                </span>
              )}
              <span
                className={`inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full text-[10.5px] font-bold font-mono-num leading-none ${style.badge}`}
              >
                {alert.count}
              </span>
            </span>
          );
        })}
      </div>

      <div className="text-xs sm:text-sm font-mono-num font-bold text-slate-900 whitespace-nowrap ms-auto">
        รวมกลุ่มนี้ ฿{formatTHB(totalNet)}
      </div>
    </button>
  );
};
