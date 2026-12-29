import { useEffect, type RefObject } from "react";

const checks = new Set<() => boolean>();

/** Registers one source of unsent work; the returned function removes it. */
export function registerUnsentWork(hasWork: () => boolean): () => void {
  checks.add(hasWork);
  return () => { checks.delete(hasWork); };
}

/** True when any mounted form, composer, picker or unanswered send holds work a reload would lose. */
export function hasUnsentWork(): boolean {
  return [...checks].some((check) => check());
}

/** Holds off an automatic update reload while `hasWork` is true. */
export function useUnsentWork(hasWork: boolean): void {
  useEffect(() => (hasWork ? registerUnsentWork(() => true) : undefined), [hasWork]);
}

const NON_TEXT_INPUTS = new Set(["button", "checkbox", "file", "hidden", "radio", "range", "reset", "search", "submit"]);

/** Holds off an automatic update reload while an uncontrolled form has typed text. */
export function useFormUnsentWork(formRef: RefObject<HTMLFormElement | null>): void {
  useEffect(() => registerUnsentWork(() => Array.from(formRef.current?.elements ?? []).some(
    (element) => (element instanceof HTMLTextAreaElement || (element instanceof HTMLInputElement && !NON_TEXT_INPUTS.has(element.type)))
      && element.value !== element.defaultValue && element.value.trim() !== "",
  )), [formRef]);
}
