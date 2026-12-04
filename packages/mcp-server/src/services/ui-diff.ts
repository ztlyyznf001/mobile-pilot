import crypto from "node:crypto";
import type { UiDiff, UiElement } from "@mobile-pilot/shared";

const SPINNER_ROLE_REGEX = /(?:activityindicator|progressbar|spinner|progressindicator)/i;
const SPINNER_TEXT_REGEX = /^(?:loading\.{0,3}|加载中\.{0,3}|请稍候\.{0,3}|正在加载\.{0,3}|refreshing\.{0,3})$/i;

function quantize(n: number, step = 4): number {
  return Math.round(n / step) * step;
}

/**
 * Computes a jitter-tolerant layout fingerprint for UI idle detection.
 */
export function computeUiFingerprint(
  elements: UiElement[],
  currentScreen?: string,
): string {
  const parts = [
    `screen:${currentScreen ?? ""}`,
    ...elements.map(
      (e) =>
        `${e.role}|${e.identifier ?? ""}|${e.text ?? ""}|${e.label ?? ""}|${e.value ?? ""}|` +
        `${quantize(e.bounds.x)},${quantize(e.bounds.y)},${quantize(e.bounds.width)}x${quantize(e.bounds.height)}`,
    ),
  ];
  return crypto.createHash("sha1").update(parts.join("\n")).digest("hex").slice(0, 16);
}

/**
 * Detects visible loading spinners / progress indicators that imply the UI is still loading.
 */
export function detectLoadingSpinners(elements: UiElement[]): string[] {
  const spinners: string[] = [];
  for (const el of elements) {
    if (SPINNER_ROLE_REGEX.test(el.role)) {
      spinners.push(`#${el.id} [${el.role}]`);
      continue;
    }
    const txt = (el.text ?? el.label ?? "").trim();
    if (txt && SPINNER_TEXT_REGEX.test(txt)) {
      spinners.push(`#${el.id} "${txt}"`);
    }
  }
  return spinners;
}

function stableElementKey(el: UiElement): string {
  if (el.identifier) return `id:${el.role}:${el.identifier}`;
  const content = (el.text ?? el.label ?? "").trim();
  if (content) return `txt:${el.role}:${content.slice(0, 48)}`;
  return `pos:${el.role}:${quantize(el.bounds.x, 12)},${quantize(el.bounds.y, 12)},${quantize(el.bounds.width, 12)}x${quantize(el.bounds.height, 12)}`;
}

/**
 * Computes a semantic before/after UI diff so an agent sees exactly what appeared,
 * disappeared, or changed value after executing an action.
 */
export function diffUiSnapshots(
  before: { currentScreen?: string; elements: UiElement[] },
  after: { currentScreen?: string; elements: UiElement[] },
): UiDiff {
  const beforeMap = new Map<string, UiElement>();
  const afterMap = new Map<string, UiElement>();

  for (const el of before.elements) {
    const k = stableElementKey(el);
    if (!beforeMap.has(k)) beforeMap.set(k, el);
  }
  for (const el of after.elements) {
    const k = stableElementKey(el);
    if (!afterMap.has(k)) afterMap.set(k, el);
  }

  const added: UiElement[] = [];
  const removed: UiElement[] = [];
  const changed: UiDiff["changed"] = [];

  for (const [k, afterEl] of afterMap.entries()) {
    const prevEl = beforeMap.get(k);
    if (!prevEl) {
      added.push(afterEl);
    } else if (
      (prevEl.text ?? "") !== (afterEl.text ?? "") ||
      (prevEl.value ?? "") !== (afterEl.value ?? "")
    ) {
      changed.push({
        id: afterEl.id,
        role: afterEl.role,
        beforeText: prevEl.text,
        afterText: afterEl.text,
        beforeValue: prevEl.value,
        afterValue: afterEl.value,
      });
    }
  }

  for (const [k, prevEl] of beforeMap.entries()) {
    if (!afterMap.has(k)) {
      removed.push(prevEl);
    }
  }

  const screenChanged = Boolean(
    before.currentScreen && after.currentScreen && before.currentScreen !== after.currentScreen,
  );

  const summaryParts: string[] = [];
  if (screenChanged) {
    summaryParts.push(`Screen changed: ${before.currentScreen} -> ${after.currentScreen}`);
  }
  summaryParts.push(`+${added.length} added, -${removed.length} removed, ~${changed.length} changed`);
  if (added.length > 0) {
    const sample = added
      .slice(0, 5)
      .map((e) => `#${e.id}[${e.role}]"${(e.text ?? e.label ?? e.identifier ?? "").slice(0, 24)}"`)
      .join(", ");
    summaryParts.push(`New: ${sample}`);
  }

  return {
    screenChanged,
    previousScreen: before.currentScreen,
    currentScreen: after.currentScreen,
    added: added.slice(0, 25),
    removed: removed.slice(0, 25),
    changed: changed.slice(0, 20),
    summary: summaryParts.join(" | "),
  };
}
