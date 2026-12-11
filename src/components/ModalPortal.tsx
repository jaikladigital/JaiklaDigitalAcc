import React, { useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';

const activeScrollLocks = new Set<string>();
const activePrintModals = new Set<string>();
const modalEscapeStack: Array<{ id: string; onClose?: () => void }> = [];

function syncBodyState() {
  if (typeof document === 'undefined') return;
  if (activeScrollLocks.size > 0) {
    document.body.style.overflow = 'hidden';
  } else {
    document.body.style.overflow = '';
  }

  if (activePrintModals.size > 0) {
    document.body.classList.add('jkd-print-modal-open');
  } else {
    document.body.classList.remove('jkd-print-modal-open');
  }
}

interface ModalPortalProps {
  children: React.ReactNode;
  onClose?: () => void;
  zIndex?: number;
  variant?: 'dialog' | 'lightbox' | 'printable';
  closeOnBackdropClick?: boolean;
  backdropClassName?: string;
}

export const ModalPortal: React.FC<ModalPortalProps> = ({
  children,
  onClose,
  zIndex = 50,
  variant = 'dialog',
  closeOnBackdropClick = true,
  backdropClassName,
}) => {
  const modalId = useId();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    activeScrollLocks.add(modalId);
    if (variant === 'printable') {
      activePrintModals.add(modalId);
    }

    const stackEntry = {
      id: modalId,
      onClose: () => onCloseRef.current?.(),
    };
    modalEscapeStack.push(stackEntry);
    syncBodyState();

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const top = modalEscapeStack[modalEscapeStack.length - 1];
      if (top && top.id === modalId && onCloseRef.current) {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      activeScrollLocks.delete(modalId);
      activePrintModals.delete(modalId);
      const idx = modalEscapeStack.findIndex((item) => item.id === modalId);
      if (idx !== -1) modalEscapeStack.splice(idx, 1);
      syncBodyState();
    };
  }, [modalId, variant]);

  if (typeof document === 'undefined') return null;

  const defaultBackdropClass =
    variant === 'printable'
      ? 'jkd-print-modal-backdrop fixed inset-0 bg-slate-900/60 backdrop-blur-xs overflow-y-auto p-3 sm:p-4 md:p-8 flex flex-col items-center'
      : variant === 'lightbox'
        ? 'fixed inset-0 bg-slate-900/80 backdrop-blur-xs flex items-center justify-center p-2.5 sm:p-4 overflow-hidden'
        : 'fixed inset-0 bg-slate-900/55 backdrop-blur-xs flex items-center justify-center p-2.5 sm:p-4 overflow-hidden';

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      style={{ zIndex }}
      className={backdropClassName || defaultBackdropClass}
      onClick={(e) => {
        if (closeOnBackdropClick && e.target === e.currentTarget && onCloseRef.current) {
          onCloseRef.current();
        }
      }}
    >
      {children}
    </div>,
    document.body
  );
};
