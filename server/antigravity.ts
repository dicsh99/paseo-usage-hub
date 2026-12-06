import { execFile } from "node:child_process";
import {
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { PROVIDER_META, type ProviderCard, type QuotaBar, type StatTile } from "../shared/usage";
import { fetchWithTimeout, formatCompactNumber, toneForPercent, type UsageEventRow } from "./types";

const execFileAsync = promisify(execFile);

const CACHE_TTL_MS = 2 * 60 * 1000;
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const CLOUD_CODE_BASE = "https://cloudcode-pa.googleapis.com";
const QUOTA_URL = `${CLOUD_CODE_BASE}/v1internal:retrieveUserQuotaSummary`;
const CODE_ASSIST_URL = `${CLOUD_CODE_BASE}/v1internal:loadCodeAssist`;

const CLIENT_DIRS = [
  { id: "app", label: "Antigravity App", dir: "antigravity" },
  { id: "cli", label: "Antigravity CLI", dir: "antigravity-cli" },
  { id: "acp", label: "Antigravity ACP", dir: "antigravity-acp" },
] as const;

const TIER_LABELS: Record<string, string> = {
  "free-tier": "Free tier",
  "standard-tier": "Standard tier",
  "g1-pro-tier": "Google AI Pro",
  "g1-ultra-tier": "Google AI Ultra",
};

const KNOWN_BUCKETS = [
  { id: "gemini-5h", label: "Session (5h)", group: "Gemini Models" },
  { id: "gemini-weekly", label: "Weekly", group: "Gemini Models" },
  { id: "3p-5h", label: "Session (5h)", group: "Claude & GPT" },
  { id: "3p-weekly", label: "Weekly", group: "Claude & GPT" },
] as const;

interface ProtoField {
  field: number;
  varint: number | null;
  bytes: Uint8Array | null;
}

interface AntigravityStep {
  timestampMs: number;
  uncachedInputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

interface OAuthOffset {
  offset: number;
  length: number;
}

interface OAuthOffsetCache {
  version: number;
  binaryPath: string;
  size: number;
  mtimeMs: number;
  clientIds: OAuthOffset[];
  clientSecrets: OAuthOffset[];
}

const CLIENT_ID_SUFFIX = ".apps.googleusercontent.com";
const CLIENT_SECRET_PREFIX = "GOCSPX-";
const CLIENT_ID_LOCAL_MAX = 96;
const CLIENT_SECRET_LENGTH = CLIENT_SECRET_PREFIX.length + 28;
const CLIENT_ID_RE = /^[0-9]{6,}-[a-z0-9]{10,}\.apps\.googleusercontent\.com$/;
const CLIENT_SECRET_RE = /^GOCSPX-[A-Za-z0-9_-]{28}$/;
const SCAN_OVERLAP = CLIENT_ID_LOCAL_MAX + CLIENT_ID_SUFFIX.length;

let cachedCard: { fetchedAtMs: number; card: ProviderCard } | null = null;
let memoAccessToken: { token: string; expiresAtMs: number } | null = null;
let memoOAuthClient: {
  binaryPath: string;
  size: number;
  mtimeMs: number;
  clientIds: string[];
  clientSecrets: string[];
} | null = null;

function* protoFields(bytes: Uint8Array): Generator<ProtoField> {
  let at = 0;
  while (at < bytes.length) {
    let key = 0;
    let shift = 0;
    let byte = 0x80;
    while (at < bytes.length && (byte & 0x80) !== 0) {
      byte = bytes[at++] as number;
      key |= (byte & 0x7f) << shift;
      shift += 7;
    }
    const field = key >>> 3;
    const wire = key & 7;
    if (field === 0) return;
    if (wire === 0) {
      let value = 0;
      let scale = 1;
      byte = 0x80;
      while (at < bytes.length && (byte & 0x80) !== 0) {
        byte = bytes[at++] as number;
        value += (byte & 0x7f) * scale;
        scale *= 128;
      }
      yield { field, varint: value, bytes: null };
    } else if (wire === 2) {
      let length = 0;
      let scale = 1;
      byte = 0x80;
      while (at < bytes.length && (byte & 0x80) !== 0) {
        byte = bytes[at++] as number;
        length += (byte & 0x7f) * scale;
        scale *= 128;
      }
      if (at + length > bytes.length) return;
      yield { field, varint: null, bytes: bytes.subarray(at, at + length) };
      at += length;
    } else if (wire === 1) {
      at += 8;
    } else if (wire === 5) {
      at += 4;
    } else {
      return;
    }
  }
}

function varintAt(bytes: Uint8Array, target: number): number | null {
  for (const entry of protoFields(bytes)) {
    if (entry.field === target && entry.varint !== null) return entry.varint;
  }
  return null;
}

function decodeStepUsage(bytes: Uint8Array): AntigravityStep | null {
  let timestampMs: number | null = null;
  let usage: Uint8Array | null = null;
  for (const entry of protoFields(bytes)) {
    if (entry.bytes === null) continue;
    if (entry.field === 1) {
      const sec = varintAt(entry.bytes, 1);
      if (sec !== null && sec >= 1_600_000_000 && sec <= 2_000_000_000) {
        timestampMs = sec * 1000;
      }
    } else if (entry.field === 9) {
      usage = entry.bytes;
    }
  }
  if (timestampMs === null || usage === null) return null;
  const outputTokens = varintAt(usage, 3) ?? 0;
  const part9 = varintAt(usage, 9);
  const part10 = varintAt(usage, 10);
  if ((part9 !== null || part10 !== null) && (part9 ?? 0) + (part10 ?? 0) !== outputTokens) {
    return null;
  }
  return {
    timestampMs,
    uncachedInputTokens: varintAt(usage, 2) ?? 0,
    cachedInputTokens: varintAt(usage, 5) ?? 0,
    outputTokens,
  };
}

function readLocalClientSteps(fromMs: number): Array<{ label: string; steps: AntigravityStep[] }> {
  const results: Array<{ label: string; steps: AntigravityStep[] }> = [];
  for (const client of CLIENT_DIRS) {
    const dir = join(homedir(), ".gemini", client.dir, "conversations");
    let files: string[];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith(".db"));
    } catch {
      continue;
    }

    const steps: AntigravityStep[] = [];
    for (const file of files) {
      const fullPath = join(dir, file);
      let mtimeMs: number;
      try {
        mtimeMs = statSync(fullPath).mtimeMs;
      } catch {
        continue;
      }
      if (mtimeMs < fromMs) continue;

      try {
        const db = new DatabaseSync(fullPath, { readOnly: true });
        try {
          const stmt = db.prepare(
            "select metadata from steps where metadata is not null order by idx desc",
          );
          for (const row of stmt.all()) {
            const blob = row.metadata;
            if (!(blob instanceof Uint8Array)) continue;
            const decoded = decodeStepUsage(blob);
            if (!decoded) continue;
            if (decoded.timestampMs < fromMs) break;
            steps.push(decoded);
          }
        } finally {
          db.close();
        }
      } catch {
        continue;
      }
    }

    if (steps.length > 0) {
      results.push({ label: client.label, steps });
    }
  }
  return results;
}

export function scanAntigravityHistory(fromMs: number): UsageEventRow[] {
  const rows: UsageEventRow[] = [];
  for (const client of readLocalClientSteps(fromMs)) {
    for (let i = 0; i < client.steps.length; i += 1) {
      const step = client.steps[i]!;
      rows.push({
        providerId: "antigravity",
        model: client.label,
        timestampMs: step.timestampMs,
        dedupKey: null,
        inputTokens: step.uncachedInputTokens,
        outputTokens: step.outputTokens,
        cachedTokens: step.cachedInputTokens,
        costUsd: null,
      });
    }
  }
  return rows;
}

async function readKeychainCredential(): Promise<{
  accessToken: string | null;
  refreshToken: string | null;
  expiresAtMs: number | null;
} | null> {
  let raw = "";
  if (process.platform === "darwin") {
    try {
      const { stdout } = await execFileAsync(
        "/usr/bin/security",
        ["find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"],
        { timeout: 3000 },
      );
      raw = stdout.trim();
    } catch {
      return null;
    }
  } else if (process.platform === "linux") {
    for (const args of [
      ["lookup", "service", "gemini", "username", "antigravity"],
      ["lookup", "service", "gemini", "account", "antigravity"],
    ]) {
      try {
        const { stdout } = await execFileAsync("secret-tool", args, { timeout: 3000 });
        if (stdout.trim()) {
          raw = stdout.trim();
          break;
        }
      } catch {
        continue;
      }
    }
  } else {
    return null;
  }

  if (!raw) return null;
  try {
    if (raw.startsWith("go-keyring-base64:")) {
      raw = Buffer.from(raw.slice("go-keyring-base64:".length), "base64").toString("utf8");
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const tokenObj =
      parsed.token && typeof parsed.token === "object"
        ? (parsed.token as Record<string, unknown>)
        : parsed;

    const accessToken =
      typeof tokenObj.access_token === "string"
        ? tokenObj.access_token
        : typeof tokenObj.accessToken === "string"
          ? tokenObj.accessToken
          : null;
    const refreshToken =
      typeof tokenObj.refresh_token === "string"
        ? tokenObj.refresh_token
        : typeof tokenObj.refreshToken === "string"
          ? tokenObj.refreshToken
          : null;

    let expiresAtMs: number | null = null;
    const expRaw = tokenObj.expiry ?? tokenObj.expires_at ?? tokenObj.expiresAt;
    if (typeof expRaw === "number" && Number.isFinite(expRaw)) {
      expiresAtMs = expRaw < 1e11 ? expRaw * 1000 : expRaw;
    } else if (typeof expRaw === "string") {
      const ms = Date.parse(expRaw);
      if (!Number.isNaN(ms)) expiresAtMs = ms;
    }

    return { accessToken, refreshToken, expiresAtMs };
  } catch {
    return null;
  }
}

async function locateAgyBinary(): Promise<string | null> {
  const candidates = [
    process.env.ANTIGRAVITY_AGY_PATH,
    join(homedir(), ".local", "bin", "agy"),
    "/usr/local/bin/agy",
    "/opt/homebrew/bin/agy",
    "/usr/bin/agy",
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  try {
    const { stdout } = await execFileAsync("which", ["agy"], { timeout: 2000 });
    const resolved = stdout.split(/\r?\n/)[0]?.trim();
    if (resolved && existsSync(resolved)) return resolved;
  } catch {
    // Not on PATH
  }
  return null;
}

function oauthOffsetCachePath(): string {
  const paseoHome = process.env.PASEO_HOME ?? join(homedir(), ".paseo");
  return join(paseoHome, "cache", "usage-hub-agy-oauth.json");
}

function readOffsets(binaryPath: string, offsets: readonly OAuthOffset[], re: RegExp): string[] | null {
  const fd = openSync(binaryPath, "r");
  try {
    const out: string[] = [];
    for (const { offset, length } of offsets) {
      if (length <= 0 || length > 256) return null;
      const buf = Buffer.allocUnsafe(length);
      if (readSync(fd, buf, 0, length, offset) !== length) return null;
      const str = buf.toString("latin1");
      if (!re.test(str)) return null;
      out.push(str);
    }
    return out.length > 0 ? out : null;
  } finally {
    closeSync(fd);
  }
}

async function scanAgyBinary(binaryPath: string): Promise<{
  clientIds: OAuthOffset[];
  clientSecrets: OAuthOffset[];
}> {
  const clientIds: OAuthOffset[] = [];
  const clientSecrets: OAuthOffset[] = [];
  const seen = new Set<string>();
  let carry: Buffer = Buffer.alloc(0);
  let consumed = 0;

  const stream = createReadStream(binaryPath, { highWaterMark: 8 * 1024 * 1024 });
  for await (const chunk of stream) {
    const buf = chunk as Buffer;
    const block = carry.length === 0 ? buf : Buffer.concat([carry, buf]);
    const baseOffset = consumed - carry.length;

    for (let at = block.indexOf(CLIENT_ID_SUFFIX, 0, "latin1"); at !== -1; ) {
      const from = Math.max(0, at - CLIENT_ID_LOCAL_MAX);
      const win = block.toString("latin1", from, at + CLIENT_ID_SUFFIX.length);
      const match = /[0-9]{6,}-[a-z0-9]{10,}\.apps\.googleusercontent\.com$/.exec(win);
      if (match) {
        const offset = baseOffset + from + match.index;
        if (!seen.has(`i${offset}`)) {
          seen.add(`i${offset}`);
          clientIds.push({ offset, length: match[0].length });
        }
      }
      at = block.indexOf(CLIENT_ID_SUFFIX, at + 1, "latin1");
    }

    for (let at = block.indexOf(CLIENT_SECRET_PREFIX, 0, "latin1"); at !== -1; ) {
      const win = block.toString("latin1", at, at + CLIENT_SECRET_LENGTH);
      if (CLIENT_SECRET_RE.test(win)) {
        const offset = baseOffset + at;
        if (!seen.has(`s${offset}`)) {
          seen.add(`s${offset}`);
          clientSecrets.push({ offset, length: CLIENT_SECRET_LENGTH });
        }
      }
      at = block.indexOf(CLIENT_SECRET_PREFIX, at + 1, "latin1");
    }

    consumed += buf.length;
    carry = block.subarray(Math.max(0, block.length - SCAN_OVERLAP));
  }

  return { clientIds, clientSecrets };
}

async function resolveOAuthClient(): Promise<{ clientIds: string[]; clientSecrets: string[] } | null> {
  const binaryPath = await locateAgyBinary();
  if (!binaryPath) return null;
  const stat = statSync(binaryPath);

  if (
    memoOAuthClient &&
    memoOAuthClient.binaryPath === binaryPath &&
    memoOAuthClient.size === stat.size &&
    memoOAuthClient.mtimeMs === stat.mtimeMs
  ) {
    return { clientIds: memoOAuthClient.clientIds, clientSecrets: memoOAuthClient.clientSecrets };
  }

  const cacheFile = oauthOffsetCachePath();
  if (existsSync(cacheFile)) {
    try {
      const parsed = JSON.parse(readFileSync(cacheFile, "utf8")) as OAuthOffsetCache;
      if (
        parsed.version === 1 &&
        parsed.binaryPath === binaryPath &&
        parsed.size === stat.size &&
        parsed.mtimeMs === stat.mtimeMs
      ) {
        const ids = readOffsets(binaryPath, parsed.clientIds, CLIENT_ID_RE);
        const secrets = readOffsets(binaryPath, parsed.clientSecrets, CLIENT_SECRET_RE);
        if (ids && secrets) {
          memoOAuthClient = {
            binaryPath,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            clientIds: ids,
            clientSecrets: secrets,
          };
          return { clientIds: ids, clientSecrets: secrets };
        }
      }
    } catch {
      // Rescan below
    }
  }

  const offsets = await scanAgyBinary(binaryPath);
  const ids = readOffsets(binaryPath, offsets.clientIds, CLIENT_ID_RE);
  const secrets = readOffsets(binaryPath, offsets.clientSecrets, CLIENT_SECRET_RE);
  if (!ids || !secrets) return null;

  try {
    mkdirSync(join(process.env.PASEO_HOME ?? join(homedir(), ".paseo"), "cache"), { recursive: true });
    const cachePayload: OAuthOffsetCache = {
      version: 1,
      binaryPath,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      clientIds: offsets.clientIds,
      clientSecrets: offsets.clientSecrets,
    };
    writeFileSync(cacheFile, JSON.stringify(cachePayload), "utf8");
  } catch {
    // Non-fatal
  }

  memoOAuthClient = {
    binaryPath,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    clientIds: ids,
    clientSecrets: secrets,
  };
  return { clientIds: ids, clientSecrets: secrets };
}

async function acquireAccessToken(): Promise<string | null> {
  if (memoAccessToken && memoAccessToken.expiresAtMs - 60_000 > Date.now()) {
    return memoAccessToken.token;
  }

  const cred = await readKeychainCredential();
  if (!cred) return null;
  if (cred.accessToken && cred.expiresAtMs && cred.expiresAtMs - 60_000 > Date.now()) {
    return cred.accessToken;
  }
  if (!cred.refreshToken) return null;

  const client = await resolveOAuthClient();
  if (!client) return null;

  for (const clientId of client.clientIds) {
    for (const clientSecret of client.clientSecrets) {
      const resp = await fetchWithTimeout(
        TOKEN_ENDPOINT,
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            refresh_token: cred.refreshToken,
            grant_type: "refresh_token",
          }).toString(),
        },
        5000,
      );
      if (!resp.ok) continue;
      const body = (await resp.json()) as { access_token?: string; expires_in?: number };
      if (body.access_token) {
        const expiresIn = Number(body.expires_in) > 0 ? Number(body.expires_in) : 3600;
        memoAccessToken = {
          token: body.access_token,
          expiresAtMs: Date.now() + expiresIn * 1000,
        };
        return body.access_token;
      }
    }
  }
  return null;
}

async function fetchTierAndPools(accessToken: string): Promise<{
  tier: string | null;
  bars: QuotaBar[];
}> {
  const headers = {
    "content-type": "application/json",
    accept: "application/json",
    authorization: `Bearer ${accessToken}`,
    "user-agent": "antigravity",
  };

  const [quotaResp, tierResp] = await Promise.allSettled([
    fetchWithTimeout(
      QUOTA_URL,
      {
        method: "POST",
        headers,
        body: "{}",
      },
      5000,
    ),
    fetchWithTimeout(
      CODE_ASSIST_URL,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ metadata: { pluginType: "GEMINI" } }),
      },
      3000,
    ),
  ]);

  let tier: string | null = null;
  if (tierResp.status === "fulfilled" && tierResp.value.ok) {
    try {
      const doc = (await tierResp.value.json()) as {
        g1Tier?: string;
        paidTier?: { id?: string };
        currentTier?: { id?: string };
      };
      const rawId = doc.g1Tier ?? doc.paidTier?.id ?? doc.currentTier?.id ?? null;
      if (rawId) tier = TIER_LABELS[rawId] ?? rawId;
    } catch {
      tier = null;
    }
  }

  const bars: QuotaBar[] = [];
  if (quotaResp.status === "fulfilled" && quotaResp.value.ok) {
    try {
      const doc = (await quotaResp.value.json()) as {
        groups?: Array<{
          displayName?: string;
          buckets?: Array<{
            bucketId?: string;
            remainingFraction?: number;
            resetTime?: string;
          }>;
        }>;
      };
      const byId = new Map<string, { remaining?: number; resetTime?: string }>();
      for (const group of doc.groups ?? []) {
        for (const bucket of group.buckets ?? []) {
          if (bucket.bucketId && !byId.has(bucket.bucketId)) {
            byId.set(bucket.bucketId, {
              remaining: bucket.remainingFraction,
              resetTime: bucket.resetTime,
            });
          }
        }
      }

      for (const known of KNOWN_BUCKETS) {
        const found = byId.get(known.id);
        const usedPercent =
          typeof found?.remaining === "number" && Number.isFinite(found.remaining)
            ? Math.round(Math.min(100, Math.max(0, (1 - found.remaining) * 100)) * 10) / 10
            : null;
        bars.push({
          id: known.id,
          label: known.label,
          group: known.group,
          percent: usedPercent,
          usedText: usedPercent !== null ? `${usedPercent}%` : null,
          limitText: null,
          remainingText: usedPercent !== null ? `${Math.round(100 - usedPercent)}% left` : null,
          resetsAt: found?.resetTime ?? null,
          tone: toneForPercent(usedPercent),
        });
      }
    } catch {
      // Leave bars empty
    }
  }

  return { tier, bars };
}

export async function fetchAntigravityCard(force = false): Promise<ProviderCard | null> {
  if (!force && cachedCard && Date.now() - cachedCard.fetchedAtMs < CACHE_TTL_MS) {
    return cachedCard.card;
  }

  const now = new Date();
  const nowMs = now.getTime();
  const startOfDayMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const fiveHoursAgoMs = nowMs - FIVE_HOURS_MS;
  const fromMs = Math.min(startOfDayMs, fiveHoursAgoMs);

  const clientData = readLocalClientSteps(fromMs);
  let req5h = 0;
  let tok5h = 0;
  let reqToday = 0;
  let tokToday = 0;

  for (const client of clientData) {
    for (const step of client.steps) {
      const total = step.uncachedInputTokens + step.cachedInputTokens + step.outputTokens;
      if (step.timestampMs >= fiveHoursAgoMs) {
        req5h += 1;
        tok5h += total;
      }
      if (step.timestampMs >= startOfDayMs) {
        reqToday += 1;
        tokToday += total;
      }
    }
  }

  let tier: string | null = null;
  let bars: QuotaBar[] = [];
  let hasCred = false;

  try {
    const token = await acquireAccessToken();
    if (token) {
      hasCred = true;
      const remote = await fetchTierAndPools(token);
      tier = remote.tier;
      bars = remote.bars;
    }
  } catch {
    // Still show local stats if present
  }

  if (!hasCred && clientData.length === 0) return null;

  const stats: StatTile[] = [
    {
      label: "Last 5h",
      value: `${formatCompactNumber(req5h)} reqs`,
      subtext: `${formatCompactNumber(tok5h)} tokens`,
    },
    {
      label: "Today",
      value: `${formatCompactNumber(reqToday)} reqs`,
      subtext: `${formatCompactNumber(tokToday)} tokens`,
    },
  ];

  const card: ProviderCard = {
    id: "antigravity",
    name: PROVIDER_META.antigravity.label,
    accentColor: PROVIDER_META.antigravity.color,
    planLabel: tier,
    status: "ok",
    error: null,
    heroValue: formatCompactNumber(tokToday),
    heroSubtext: `tokens today · ${reqToday} reqs`,
    bars,
    stats,
    updatedAt: now.toISOString(),
  };

  cachedCard = { fetchedAtMs: Date.now(), card };
  return card;
}
