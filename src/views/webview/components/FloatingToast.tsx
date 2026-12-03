import { useEffect, useMemo, useRef, useState } from "react";
import type { AiProviderId, NavigatorStatusMessage } from "../../../shared/types";
import { ProviderLogo } from "./ProviderLogo";

type FloatingToastKind = NavigatorStatusMessage["kind"] | "success";
type FloatingToastPhase = "hidden" | "show" | "leaving";
type FloatingToastIcon = "auto_awesome" | "check_circle" | "crisis_alert" | "warning" | "progress_activity";

const DEFAULT_ICONS: Record<FloatingToastKind, { icon: FloatingToastIcon }> = {
  error: { icon: "crisis_alert" },
  warning: { icon: "warning" },
  success: { icon: "check_circle" },
  info: { icon: "check_circle" }
};

interface FloatingToastProps {
  onActivate?: () => void;
  placement?: "floating" | "anchored" | "corner";
  open: boolean;
  message: string;
  /** Changes when the same message is announced again, so a finished toast is shown again. */
  occurrence?: number;
  kind?: FloatingToastKind;
  title?: string;
  icon?: FloatingToastIcon;
  providerIconId?: AiProviderId;
  persist?: boolean;
  durationMs?: number;
  progress?: "running" | "done";
  actionLabel?: string;
  onAction?: () => void;
  onDismiss?: () => void;
}

const DEFAULT_DURATION_MS = 2600;
const FADE_DURATION_MS = 420;

export function FloatingToast({
  placement = "floating",
  open,
  message,
  occurrence,
  kind = "info",
  title,
  icon,
  providerIconId,
  persist = false,
  durationMs = DEFAULT_DURATION_MS,
  progress,
  actionLabel,
  onAction,
  onActivate,
  onDismiss
}: FloatingToastProps) {
  const [phase, setPhase] = useState<FloatingToastPhase>("hidden");
  const dismissedSignatureRef = useRef<string | undefined>(undefined);
  const dismissTimerRef = useRef<number | undefined>(undefined);

  const signature = useMemo(
    () => [kind, icon ?? providerIconId ?? "", title ?? "", message, progress ?? "", actionLabel ?? "", persist ? "persist" : "auto", occurrence ?? ""].join("\n"),
    [actionLabel, icon, kind, message, occurrence, persist, progress, providerIconId, title]
  );

  useEffect(() => {
    let fadeTimer: number | undefined;
    let hideTimer: number | undefined;

    if (dismissTimerRef.current !== undefined) {
      window.clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = undefined;
    }

    if (!open || !message) {
      // A numbered notice stays finished while it is closed temporarily, so it does not replay when reopened.
      if (occurrence === undefined) dismissedSignatureRef.current = undefined;
      setPhase((current) => (current === "hidden" ? "hidden" : "leaving"));
      hideTimer = window.setTimeout(() => setPhase("hidden"), FADE_DURATION_MS);
      return () => {
        if (hideTimer) {
          window.clearTimeout(hideTimer);
        }
      };
    }

    if (!persist && dismissedSignatureRef.current === signature) {
      return;
    }

    dismissedSignatureRef.current = undefined;
    setPhase("show");

    if (!persist) {
      fadeTimer = window.setTimeout(() => setPhase("leaving"), durationMs);
      hideTimer = window.setTimeout(() => {
        dismissedSignatureRef.current = signature;
        setPhase("hidden");
      }, durationMs + FADE_DURATION_MS);
    }

    return () => {
      if (fadeTimer) {
        window.clearTimeout(fadeTimer);
      }
      if (hideTimer) {
        window.clearTimeout(hideTimer);
      }
    };
  }, [durationMs, message, occurrence, open, persist, signature]);

  useEffect(() => {
    return () => {
      if (dismissTimerRef.current !== undefined) {
        window.clearTimeout(dismissTimerRef.current);
      }
    };
  }, []);

  if (phase === "hidden") {
    return null;
  }

  const resolvedIcon = icon ?? getDefaultIcon(kind);
  const progressClass = progress ? ` progress-${progress}` : "";
  const layoutClass = title ? "" : " single-line";

  const handleDismiss = () => {
    if (dismissTimerRef.current !== undefined) {
      window.clearTimeout(dismissTimerRef.current);
    }
    dismissedSignatureRef.current = signature;
    setPhase("leaving");
    dismissTimerRef.current = window.setTimeout(() => {
      dismissTimerRef.current = undefined;
      setPhase("hidden");
    }, FADE_DURATION_MS);
    onDismiss?.();
  };

  return (
    <div
      className={`floating-toast ${kind}${placement !== "floating" ? ` ${placement}` : ""}${progressClass}${layoutClass}${phase === "leaving" ? " leaving" : ""}${onActivate ? " actionable" : ""}${onDismiss ? " dismissible" : ""}`}
      role={kind === "error" ? "alert" : "status"}
      aria-live={kind === "error" ? "assertive" : "polite"}
    >
      {onActivate && <button type="button" className="floating-toast-open" aria-label={`${message}：回答を開く`} onClick={onActivate} />}
      {providerIconId
        ? <ProviderLogo providerId={providerIconId} className="floating-toast-provider-logo" />
        : <span className={`material-symbols-outlined floating-toast-icon${resolvedIcon === "progress_activity" ? " spinning" : ""}`} aria-hidden="true">{resolvedIcon}</span>}
      <div className="floating-toast-body">
        {title && <div className="floating-toast-title">{title}</div>}
        <div className={title ? "floating-toast-desc" : "floating-toast-message"}>{message}</div>
        {actionLabel && onAction && <button type="button" className="floating-toast-action" onClick={onAction}>{actionLabel}</button>}
        {progress && (
          <div className="floating-toast-progress" aria-hidden="true">
            <span />
          </div>
        )}
      </div>
      {onDismiss && (
        <button type="button" className="floating-toast-close" aria-label="通知を閉じる" onClick={handleDismiss}>
          <span aria-hidden="true">×</span>
        </button>
      )}
    </div>
  );
}

function getDefaultIcon(kind: FloatingToastKind): string {
  return DEFAULT_ICONS[kind].icon;
}
