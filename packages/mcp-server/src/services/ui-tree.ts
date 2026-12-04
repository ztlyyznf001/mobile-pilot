import type { UiBounds, UiElement } from "@mobile-pilot/shared";

export interface RawUiNode {
  role: string;
  text?: string;
  label?: string;
  value?: string;
  identifier?: string;
  bounds: UiBounds;
  clickable: boolean;
  enabled: boolean;
  visible: boolean;
  focused?: boolean;
  selected?: boolean;
  scrollable?: boolean;
  depth: number;
}

const ROOT_CHROME_CONTAINERS = new Set(["application", "window"]);

const GENERIC_CONTAINERS = new Set([
  "view",
  "viewgroup",
  "framelayout",
  "linearlayout",
  "relativelayout",
  "constraintlayout",
  "coordinatorlayout",
  "other",
  "window",
  "application",
  "group",
  "layout",
]);

function simplifyRole(rawClassOrType: string): string {
  const cleaned = rawClassOrType
    .replace(/^XCUIElementType/, "")
    .replace(/^android\.(?:widget|view|webkit)\./, "")
    .replace(/^androidx\.[a-z0-9_.]+\./i, "")
    .replace(/^com\.google\.android\.material\.[a-z0-9_.]+\./i, "");
  return cleaned || "Element";
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)));
}

function parseAndroidBounds(raw?: string): UiBounds | null {
  if (!raw) return null;
  const m = raw.match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/);
  if (!m) return null;
  const x1 = Number(m[1]);
  const y1 = Number(m[2]);
  const x2 = Number(m[3]);
  const y2 = Number(m[4]);
  return { x: x1, y: y1, width: Math.max(0, x2 - x1), height: Math.max(0, y2 - y1) };
}

/**
 * Parses Android `uiautomator dump` XML into flattened RawUiNodes with depth info.
 */
export function parseAndroidUiXml(xml: string): {
  nodes: RawUiNode[];
  screenWidth?: number;
  screenHeight?: number;
} {
  const nodes: RawUiNode[] = [];
  let maxRight = 0;
  let maxBottom = 0;
  let depth = 0;

  const tagRegex = /<\/?node\b[^>]*\/?>/g;
  const attrRegex = /([a-zA-Z0-9_:-]+)="([^"]*)"/g;

  for (const match of xml.matchAll(tagRegex)) {
    const token = match[0];
    if (token.startsWith("</")) {
      depth = Math.max(0, depth - 1);
      continue;
    }
    const selfClosing = token.endsWith("/>");
    const attrs: Record<string, string> = {};
    for (const am of token.matchAll(attrRegex)) {
      if (am[1]) attrs[am[1]] = decodeXmlEntities(am[2] ?? "");
    }

    const bounds = parseAndroidBounds(attrs.bounds);
    if (bounds) {
      maxRight = Math.max(maxRight, bounds.x + bounds.width);
      maxBottom = Math.max(maxBottom, bounds.y + bounds.height);

      const text = attrs.text?.trim() || undefined;
      const label = attrs["content-desc"]?.trim() || undefined;
      const identifier = attrs["resource-id"]?.trim() || undefined;
      const clickable =
        attrs.clickable === "true" ||
        attrs["long-clickable"] === "true" ||
        attrs.checkable === "true";

      nodes.push({
        role: simplifyRole(attrs.class ?? "View"),
        text,
        label,
        identifier,
        bounds,
        clickable,
        enabled: attrs.enabled !== "false",
        visible: true,
        focused: attrs.focused === "true" || undefined,
        selected: attrs.selected === "true" || attrs.checked === "true" || undefined,
        scrollable: attrs.scrollable === "true" || undefined,
        depth,
      });
    }

    if (!selfClosing) {
      depth++;
    }
  }

  return {
    nodes,
    screenWidth: maxRight > 0 ? maxRight : undefined,
    screenHeight: maxBottom > 0 ? maxBottom : undefined,
  };
}

interface WdaJsonNode {
  type?: string;
  name?: string | null;
  label?: string | null;
  rawIdentifier?: string | null;
  value?: string | number | boolean | null;
  isEnabled?: string | boolean;
  isVisible?: string | boolean;
  isAccessible?: string | boolean;
  isFocused?: string | boolean;
  isSelected?: string | boolean;
  frame?: string;
  rect?: { x?: number; y?: number; width?: number; height?: number };
  children?: WdaJsonNode[];
}

function parseCgRectString(frame?: string): UiBounds | null {
  if (!frame) return null;
  const m = frame.match(/\{\{\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\}\s*,\s*\{\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\}\}/);
  if (!m) return null;
  return {
    x: Math.round(Number(m[1])),
    y: Math.round(Number(m[2])),
    width: Math.round(Number(m[3])),
    height: Math.round(Number(m[4])),
  };
}

function asBool(val: unknown, fallback = false): boolean {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") return val === "1" || val.toLowerCase() === "true";
  return fallback;
}

const IOS_INTERACTIVE_ROLES = new Set([
  "button",
  "textfield",
  "securetextfield",
  "searchfield",
  "textview",
  "switch",
  "slider",
  "link",
  "cell",
  "tab",
  "segmentedcontrol",
  "stepper",
  "pickerwheel",
  "menuitem",
  "checkbox",
]);

/**
 * Parses iOS WebDriverAgent `/source?format=json` hierarchy into RawUiNodes.
 */
export function parseIosWdaJson(root: unknown): {
  nodes: RawUiNode[];
  screenWidth?: number;
  screenHeight?: number;
  activeApp?: string;
} {
  const nodes: RawUiNode[] = [];
  let screenWidth: number | undefined;
  let screenHeight: number | undefined;
  let activeApp: string | undefined;

  // Only unwrap outer WDA HTTP envelope `{ value: { type: ... } }`, never a node's own `value: null`
  const actualRoot =
    root &&
    typeof root === "object" &&
    !("type" in root) &&
    "value" in root &&
    (root as { value?: unknown }).value &&
    typeof (root as { value?: unknown }).value === "object"
      ? (root as { value: WdaJsonNode }).value
      : (root as WdaJsonNode);

  function walk(node: WdaJsonNode | undefined, depth: number): void {
    if (!node || typeof node !== "object") return;

    const role = simplifyRole(node.type ?? "Other");
    const parsedFrame = parseCgRectString(node.frame);
    const rect = node.rect;
    const bounds: UiBounds = rect
      ? {
          x: Math.round(Number(rect.x ?? 0)),
          y: Math.round(Number(rect.y ?? 0)),
          width: Math.round(Number(rect.width ?? 0)),
          height: Math.round(Number(rect.height ?? 0)),
        }
      : parsedFrame ?? { x: 0, y: 0, width: 0, height: 0 };

    if (role.toLowerCase() === "application") {
      if (node.name || node.label) activeApp = String(node.name ?? node.label);
      if (bounds.width > 0 && bounds.height > 0) {
        screenWidth = bounds.width;
        screenHeight = bounds.height;
      }
    }

    const visible = asBool(node.isVisible, true);
    const enabled = asBool(node.isEnabled, true);
    const label = node.label ? String(node.label).trim() : undefined;
    const name = node.name ? String(node.name).trim() : undefined;
    const rawId = node.rawIdentifier ? String(node.rawIdentifier).trim() : undefined;
    const value =
      node.value !== null && node.value !== undefined && String(node.value).trim()
        ? String(node.value).trim()
        : undefined;

    const roleLower = role.toLowerCase();
    const clickable = IOS_INTERACTIVE_ROLES.has(roleLower);

    nodes.push({
      role,
      text: label || undefined,
      label: name && name !== label ? name : undefined,
      value,
      identifier:
        rawId || (name && /^[a-zA-Z0-9_.-]+$/.test(name) ? name : undefined),
      bounds,
      clickable,
      enabled,
      visible,
      focused: asBool(node.isFocused, false) || undefined,
      selected: asBool(node.isSelected, false) || undefined,
      scrollable: roleLower === "scrollview" || roleLower === "table" || roleLower === "collectionview" || undefined,
      depth,
    });

    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        walk(child, depth + 1);
      }
    }
  }

  walk(actualRoot, 0);
  return { nodes, screenWidth, screenHeight, activeApp };
}

export interface PruneOptions {
  screenWidth?: number;
  screenHeight?: number;
  maxElements?: number;
  interactiveOnly?: boolean;
}

/**
 * Prunes raw platform UI trees into a compact, numbered list of meaningful elements
 * suitable for LLM inspection and Set-of-Mark visual grounding.
 */
export function pruneUiTree(
  rawNodes: RawUiNode[],
  options: PruneOptions = {},
): { elements: UiElement[]; compactTree: string } {
  const maxElements = Math.min(Math.max(options.maxElements ?? 100, 10), 250);
  const sw = options.screenWidth;
  const sh = options.screenHeight;

  const kept: RawUiNode[] = [];

  for (const node of rawNodes) {
    if (!node.visible) continue;
    if (node.bounds.width <= 1 || node.bounds.height <= 1) continue;

    // Filter completely off-screen nodes when screen bounds are known
    if (sw && sh) {
      if (
        node.bounds.x + node.bounds.width <= 0 ||
        node.bounds.y + node.bounds.height <= 0 ||
        node.bounds.x >= sw ||
        node.bounds.y >= sh
      ) {
        continue;
      }
    }

    const roleLower = node.role.toLowerCase();
    if (ROOT_CHROME_CONTAINERS.has(roleLower)) continue;

    const hasContent = Boolean(node.text || node.label || node.value || node.identifier);
    const isGeneric = GENERIC_CONTAINERS.has(roleLower);

    if (options.interactiveOnly) {
      if (!node.clickable && !node.scrollable) continue;
    } else {
      if (isGeneric && !node.clickable && !node.scrollable && !hasContent) continue;
      if (!node.clickable && !hasContent) continue;
    }

    kept.push(node);
  }

  // Deduplicate identical-bounds overlays, preferring interactive/deeper labeled nodes
  const byBounds = new Map<string, RawUiNode>();
  for (const node of kept) {
    const key = `${node.bounds.x},${node.bounds.y},${node.bounds.width},${node.bounds.height}`;
    const prev = byBounds.get(key);
    if (!prev) {
      byBounds.set(key, node);
      continue;
    }
    const prevScore =
      (prev.clickable ? 4 : 0) + (prev.text || prev.label ? 2 : 0) + (prev.identifier ? 1 : 0);
    const currScore =
      (node.clickable ? 4 : 0) + (node.text || node.label ? 2 : 0) + (node.identifier ? 1 : 0);
    if (currScore > prevScore || (currScore === prevScore && node.depth > prev.depth)) {
      byBounds.set(key, node);
    }
  }

  // Prioritize clickable/interactive first if we must trim to maxElements, then preserve reading order (top-to-bottom, left-to-right)
  let deduped = Array.from(byBounds.values());
  if (deduped.length > maxElements) {
    const interactive = deduped.filter((n) => n.clickable || n.scrollable);
    const passive = deduped.filter((n) => !n.clickable && !n.scrollable);
    deduped = [...interactive, ...passive].slice(0, maxElements);
  }

  deduped.sort((a, b) => {
    const dy = Math.round(a.bounds.y / 12) - Math.round(b.bounds.y / 12);
    if (dy !== 0) return dy;
    return a.bounds.x - b.bounds.x;
  });

  const elements: UiElement[] = deduped.map((node, idx) => ({
    id: idx + 1,
    role: node.role,
    text: node.text,
    label: node.label,
    value: node.value,
    identifier: node.identifier,
    bounds: node.bounds,
    center: {
      x: Math.round(node.bounds.x + node.bounds.width / 2),
      y: Math.round(node.bounds.y + node.bounds.height / 2),
    },
    clickable: node.clickable,
    enabled: node.enabled,
    focused: node.focused,
    selected: node.selected,
    depth: node.depth,
  }));

  const compactLines = elements.map((el) => {
    const parts: string[] = [`#${el.id}`, `[${el.role}]`];
    const display = el.text ?? el.label;
    if (display) parts.push(`"${display.replace(/\s+/g, " ").slice(0, 60)}"`);
    if (el.value && el.value !== display) parts.push(`val="${el.value.slice(0, 40)}"`);
    if (el.identifier) parts.push(`id=${el.identifier}`);
    parts.push(`@(${el.bounds.x},${el.bounds.y},${el.bounds.width}x${el.bounds.height})`);
    const flags: string[] = [];
    if (el.clickable) flags.push("clickable");
    if (!el.enabled) flags.push("disabled");
    if (el.focused) flags.push("focused");
    if (el.selected) flags.push("selected");
    if (flags.length) parts.push(flags.join(","));
    return parts.join(" ");
  });

  return {
    elements,
    compactTree: compactLines.join("\n"),
  };
}

export interface CachedUiSession {
  deviceId: string;
  timestamp: number;
  screenWidth?: number;
  screenHeight?: number;
  elements: UiElement[];
}

export class UiSessionStore {
  private readonly cache = new Map<string, CachedUiSession>();

  set(deviceId: string, session: Omit<CachedUiSession, "deviceId" | "timestamp">): void {
    this.cache.set(deviceId, {
      deviceId,
      timestamp: Date.now(),
      ...session,
    });
  }

  get(deviceId: string): CachedUiSession | undefined {
    return this.cache.get(deviceId);
  }

  findElement(
    deviceId: string,
    query: { targetId?: number; text?: string; identifier?: string },
  ): UiElement | undefined {
    const session = this.cache.get(deviceId);
    if (!session) return undefined;

    if (query.targetId !== undefined) {
      return session.elements.find((e) => e.id === query.targetId);
    }
    if (query.identifier) {
      const idLower = query.identifier.toLowerCase();
      return session.elements.find((e) => (e.identifier ?? "").toLowerCase().includes(idLower));
    }
    if (query.text) {
      const tLower = query.text.toLowerCase();
      // Exact match first, then substring
      return (
        session.elements.find(
          (e) =>
            (e.text ?? "").toLowerCase() === tLower || (e.label ?? "").toLowerCase() === tLower,
        ) ??
        session.elements.find(
          (e) =>
            (e.text ?? "").toLowerCase().includes(tLower) ||
            (e.label ?? "").toLowerCase().includes(tLower),
        )
      );
    }
    return undefined;
  }
}
