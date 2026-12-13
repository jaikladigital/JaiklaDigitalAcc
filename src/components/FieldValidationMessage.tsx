import React from 'react';
import { AlertCircle } from 'lucide-react';

export function scrollToFirstFieldError(container?: HTMLElement | null): void {
  if (typeof document === 'undefined') return;
  window.setTimeout(() => {
    const scope: ParentNode = container || document;
    const target = scope.querySelector('[data-field-error="true"]') as HTMLElement | null;
    if (!target) return;
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const focusable = target.matches('input, select, textarea, button')
      ? target
      : (target.querySelector('input, select, textarea') as HTMLElement | null);
    if (focusable && typeof focusable.focus === 'function') {
      try {
        focusable.focus({ preventScroll: true });
      } catch {
        focusable.focus();
      }
    }
  }, 40);
}

export const FIELD_ERROR_CLASS =
  '!border-rose-500 !ring-2 !ring-rose-100 !bg-rose-50/40';

export const FieldErrorText: React.FC<{ message?: string }> = ({ message }) => {
  if (!message) return null;
  return (
    <p
      role="alert"
      className="mt-1 mb-0 text-[11.5px] font-semibold text-rose-700 flex items-start gap-1 leading-snug"
    >
      <AlertCircle className="w-3.5 h-3.5 text-rose-600 shrink-0 mt-0.5" />
      <span>{message}</span>
    </p>
  );
};
