import type { LogEntry, LogLevel, LogSource } from "@mobile-pilot/shared";

const LEVEL_RANK: Record<LogLevel, number> = {
  verbose: 0,
  debug: 1,
  info: 2,
  warn: 3,
  error: 4,
  fatal: 5,
};

export interface LogFilterOptions {
  sinceCursor?: number;
  sinceEpochMs?: number;
  minLevel?: LogLevel;
  levels?: LogLevel[];
  sources?: LogSource[];
  tag?: string;
  process?: string;
  regex?: string;
  limit?: number;
}

export class LogRingBuffer {
  private readonly capacity: number;
  private entries: LogEntry[] = [];
  private nextId = 1;
  private droppedCount = 0;

  constructor(capacity = 5000) {
    this.capacity = Math.max(100, capacity);
  }

  push(entry: Omit<LogEntry, "id">): LogEntry {
    const full: LogEntry = {
      ...entry,
      id: this.nextId++,
    };
    if (this.entries.length >= this.capacity) {
      this.entries.shift();
      this.droppedCount++;
    }
    this.entries.push(full);
    return full;
  }

  clear(): void {
    this.entries = [];
  }

  get totalBuffered(): number {
    return this.entries.length;
  }

  get dropped(): number {
    return this.droppedCount;
  }

  get currentCursor(): number {
    return this.nextId - 1;
  }

  query(options: LogFilterOptions = {}): { entries: LogEntry[]; nextCursor: number } {
    const limit = Math.min(Math.max(options.limit ?? 80, 1), 500);
    let compiledRegex: RegExp | null = null;
    if (options.regex) {
      try {
        compiledRegex = new RegExp(options.regex, "i");
      } catch {
        // Treat invalid regex gracefully as case-insensitive literal substring
        const escaped = options.regex.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        compiledRegex = new RegExp(escaped, "i");
      }
    }

    const minRank = options.minLevel ? LEVEL_RANK[options.minLevel] : 0;
    const tagLower = options.tag?.toLowerCase();
    const procLower = options.process?.toLowerCase();

    const matched: LogEntry[] = [];
    for (const item of this.entries) {
      if (options.sinceCursor !== undefined && item.id <= options.sinceCursor) {
        continue;
      }
      if (options.sinceEpochMs !== undefined && item.epochMs < options.sinceEpochMs) {
        continue;
      }
      if (options.levels && options.levels.length > 0) {
        if (!options.levels.includes(item.level)) continue;
      } else if (LEVEL_RANK[item.level] < minRank) {
        continue;
      }
      if (options.sources && options.sources.length > 0 && !options.sources.includes(item.source)) {
        continue;
      }
      if (tagLower && !(item.tag ?? "").toLowerCase().includes(tagLower)) {
        continue;
      }
      if (procLower && !(item.process ?? "").toLowerCase().includes(procLower)) {
        continue;
      }
      if (compiledRegex) {
        const haystack = `${item.tag ?? ""} ${item.process ?? ""} ${item.message}`;
        if (!compiledRegex.test(haystack)) continue;
      }
      matched.push(item);
    }

    const sliced = matched.length > limit ? matched.slice(matched.length - limit) : matched;
    const lastId = sliced.at(-1)?.id ?? options.sinceCursor ?? this.currentCursor;
    return {
      entries: sliced,
      nextCursor: Math.max(lastId, options.sinceCursor ?? 0),
    };
  }
}
