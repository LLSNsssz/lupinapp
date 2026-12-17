import fs from "node:fs";
import path from "node:path";
import type { ReadingPositionRecord } from "./types/sticky-desktop";

// Per-episode reading positions, kept in a small JSON file next to the other runtime data.
const MAX_RECORDS = 400;
const WRITE_DELAY_MS = 1200;
const MAX_URL_LENGTH = 2048;
const MAX_TITLE_LENGTH = 120;
const MAX_EPISODE_LENGTH = 40;
const MAX_QUOTE_LENGTH = 80;
const TRACKING_PARAM_PATTERN = /^(utm_|fbclid$|gclid$|_ga$|ref$|referrer$)/i;

type StoredRecord = ReadingPositionRecord & { key: string };

export interface ReadingPositionStore {
  get(url: string): ReadingPositionRecord | null;
  latest(): ReadingPositionRecord | null;
  set(value: unknown): ReadingPositionRecord | null;
  flush(): void;
}

export function getReadingKey(url: string): string | null {
  if (typeof url !== "string" || !url || url.length > MAX_URL_LENGTH) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:" && parsed.protocol !== "file:") {
    return null;
  }

  const params = [...parsed.searchParams.entries()]
    .filter(([name]) => !TRACKING_PARAM_PATTERN.test(name))
    .sort(([left], [right]) => left.localeCompare(right));
  const search = new URLSearchParams(params).toString();
  return `${parsed.protocol}//${parsed.host.toLowerCase()}${parsed.pathname}${search ? `?${search}` : ""}`;
}

function cleanText(value: unknown, maxLength: number): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, maxLength) : "";
}

export function normalizeReadingPosition(value: unknown): ReadingPositionRecord | null {
  if (!value || typeof value !== "object") {
    return null;
  }

  const candidate = value as Partial<ReadingPositionRecord>;
  const url = typeof candidate.url === "string" ? candidate.url : "";
  const percent = Number(candidate.percent);
  if (!getReadingKey(url) || !Number.isFinite(percent)) {
    return null;
  }

  return {
    url,
    title: cleanText(candidate.title, MAX_TITLE_LENGTH),
    episode: cleanText(candidate.episode, MAX_EPISODE_LENGTH),
    percent: Math.min(100, Math.max(0, Math.round(percent))),
    quote: cleanText(candidate.quote, MAX_QUOTE_LENGTH),
    updatedAt: Date.now(),
    restored: candidate.restored === true ? true : undefined
  };
}

function isStoredRecord(value: unknown): value is StoredRecord {
  if (!value || typeof value !== "object") {
    return false;
  }

  const record = value as Partial<StoredRecord>;
  return typeof record.key === "string"
    && typeof record.url === "string"
    && typeof record.title === "string"
    && typeof record.episode === "string"
    && typeof record.quote === "string"
    && Number.isFinite(record.percent)
    && Number.isFinite(record.updatedAt);
}

export function createReadingPositionStore(filePath: string, log: (event: string, payload?: unknown) => void): ReadingPositionStore {
  let records: Map<string, StoredRecord> | null = null;
  let writeTimer: NodeJS.Timeout | null = null;

  function load(): Map<string, StoredRecord> {
    if (records) {
      return records;
    }

    records = new Map();
    try {
      if (fs.existsSync(filePath)) {
        const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
        const list = Array.isArray(parsed) ? parsed : [];
        list.filter(isStoredRecord).forEach((record) => {
          records?.set(record.key, { ...record, restored: undefined });
        });
      }
    } catch (error) {
      log("reading-positions-load-failed", { message: error instanceof Error ? error.message : String(error) });
    }
    return records;
  }

  function writeNow(): void {
    if (writeTimer) {
      clearTimeout(writeTimer);
      writeTimer = null;
    }
    if (!records) {
      return;
    }

    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const list = [...records.values()].map(({ restored: _restored, ...record }) => record);
      const temporaryPath = `${filePath}.tmp`;
      fs.writeFileSync(temporaryPath, JSON.stringify(list), "utf8");
      fs.renameSync(temporaryPath, filePath);
    } catch (error) {
      log("reading-positions-write-failed", { message: error instanceof Error ? error.message : String(error) });
    }
  }

  function scheduleWrite(): void {
    if (writeTimer) {
      clearTimeout(writeTimer);
    }
    writeTimer = setTimeout(writeNow, WRITE_DELAY_MS);
  }

  return {
    get(url: string): ReadingPositionRecord | null {
      const key = getReadingKey(url);
      if (!key) {
        return null;
      }

      const record = load().get(key);
      if (!record) {
        return null;
      }

      const { key: _key, ...value } = record;
      return value;
    },
    latest(): ReadingPositionRecord | null {
      let newest: StoredRecord | null = null;
      for (const record of load().values()) {
        newest = record;
      }
      if (!newest) {
        return null;
      }

      const { key: _key, ...value } = newest;
      return value;
    },
    set(value: unknown): ReadingPositionRecord | null {
      const record = normalizeReadingPosition(value);
      const key = record ? getReadingKey(record.url) : null;
      if (!record || !key) {
        return null;
      }

      const map = load();
      // Re-inserting keeps the Map ordered from oldest to newest update.
      map.delete(key);
      map.set(key, { ...record, restored: undefined, key });
      while (map.size > MAX_RECORDS) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        map.delete(oldest);
      }
      scheduleWrite();
      return record;
    },
    flush(): void {
      if (writeTimer) {
        writeNow();
      }
    }
  };
}
