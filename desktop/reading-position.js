"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.getReadingKey = getReadingKey;
exports.normalizeReadingPosition = normalizeReadingPosition;
exports.createReadingPositionStore = createReadingPositionStore;
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
// Per-episode reading positions, kept in a small JSON file next to the other runtime data.
const MAX_RECORDS = 400;
const WRITE_DELAY_MS = 1200;
const MAX_URL_LENGTH = 2048;
const MAX_TITLE_LENGTH = 120;
const MAX_EPISODE_LENGTH = 40;
const MAX_QUOTE_LENGTH = 80;
const TRACKING_PARAM_PATTERN = /^(utm_|fbclid$|gclid$|_ga$|ref$|referrer$)/i;
function getReadingKey(url) {
    if (typeof url !== "string" || !url || url.length > MAX_URL_LENGTH) {
        return null;
    }
    let parsed;
    try {
        parsed = new URL(url);
    }
    catch {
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
function cleanText(value, maxLength) {
    return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, maxLength) : "";
}
function normalizeReadingPosition(value) {
    if (!value || typeof value !== "object") {
        return null;
    }
    const candidate = value;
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
function isStoredRecord(value) {
    if (!value || typeof value !== "object") {
        return false;
    }
    const record = value;
    return typeof record.key === "string"
        && typeof record.url === "string"
        && typeof record.title === "string"
        && typeof record.episode === "string"
        && typeof record.quote === "string"
        && Number.isFinite(record.percent)
        && Number.isFinite(record.updatedAt);
}
function createReadingPositionStore(filePath, log) {
    let records = null;
    let writeTimer = null;
    function load() {
        if (records) {
            return records;
        }
        records = new Map();
        try {
            if (node_fs_1.default.existsSync(filePath)) {
                const parsed = JSON.parse(node_fs_1.default.readFileSync(filePath, "utf8"));
                const list = Array.isArray(parsed) ? parsed : [];
                list.filter(isStoredRecord).forEach((record) => {
                    records?.set(record.key, { ...record, restored: undefined });
                });
            }
        }
        catch (error) {
            log("reading-positions-load-failed", { message: error instanceof Error ? error.message : String(error) });
        }
        return records;
    }
    function writeNow() {
        if (writeTimer) {
            clearTimeout(writeTimer);
            writeTimer = null;
        }
        if (!records) {
            return;
        }
        try {
            node_fs_1.default.mkdirSync(node_path_1.default.dirname(filePath), { recursive: true });
            const list = [...records.values()].map(({ restored: _restored, ...record }) => record);
            const temporaryPath = `${filePath}.tmp`;
            node_fs_1.default.writeFileSync(temporaryPath, JSON.stringify(list), "utf8");
            node_fs_1.default.renameSync(temporaryPath, filePath);
        }
        catch (error) {
            log("reading-positions-write-failed", { message: error instanceof Error ? error.message : String(error) });
        }
    }
    function scheduleWrite() {
        if (writeTimer) {
            clearTimeout(writeTimer);
        }
        writeTimer = setTimeout(writeNow, WRITE_DELAY_MS);
    }
    return {
        get(url) {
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
        latest() {
            let newest = null;
            for (const record of load().values()) {
                newest = record;
            }
            if (!newest) {
                return null;
            }
            const { key: _key, ...value } = newest;
            return value;
        },
        set(value) {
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
        flush() {
            if (writeTimer) {
                writeNow();
            }
        }
    };
}
