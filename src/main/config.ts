import { app, safeStorage } from 'electron';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';

export type Mode = 'codex' | 'agy' | 'openrouter' | 'custom';
export const MODES: Mode[] = ['codex', 'agy', 'openrouter', 'custom'];
/**
 * Whether an agent may name a generator other than the user's default for one request. The agent is told (in the
 * tool description) that this is a permissioned action: only when the user tells it to, or after asking the user
 * in its own conversation. Image Summon itself never pops up a dialog for it. 'deny' refuses all such requests.
 */
export type ServiceOverridePolicy = 'allow' | 'deny';
export type CustomFormat = 'openai-images' | 'openrouter-images' | 'gemini' | 'openai-chat';

export interface GenDefaults {
  resolution?: string;
  aspect_ratio?: string;
  quality?: string;
}

export interface Settings {
  mode: Mode;
  general: {
    port: number;
    outputDir: string;
    autoStart: boolean;
    includePreview: boolean;
    previewMaxEdge: number;
    maxConcurrent: number;
    /** Agent-requested generator for a single request: allow (agent must have the user's say-so) or always refuse. */
    serviceOverride: ServiceOverridePolicy;
  };
  codex: {
    path: string; // empty = auto-detect
    model: string; // empty = codex default
    timeoutSec: number;
    extraArgs: string;
  };
  /** Google Antigravity CLI (`agy`) in headless print mode. */
  agy: {
    path: string; // empty = auto-detect
    model: string; // agent model slug (--model); empty = agy default. The image model itself is fixed by Antigravity.
    timeoutSec: number;
    extraArgs: string;
    sandbox: boolean; // pass --sandbox (terminal sandbox)
  };
  openrouter: {
    keyEnc?: string;
    keySource?: 'oauth' | 'manual';
    model: string;
    defaults: GenDefaults;
  };
  custom: {
    name: string;
    format: CustomFormat;
    baseUrl: string;
    keyEnc?: string;
    model: string;
    resolutions: string[];
    aspectRatios: string[];
    qualities: string[];
    maxN: number;
    maxInputImages: number;
    extraHeaders: string; // JSON object
    extraBody: string; // JSON object
    defaults: GenDefaults;
  };
}

export function defaultSettings(): Settings {
  return {
    mode: 'codex',
    general: {
      port: 47821,
      outputDir: path.join(app.getPath('pictures'), 'Image Summon'),
      autoStart: true,
      includePreview: true,
      previewMaxEdge: 1024,
      maxConcurrent: 3,
      serviceOverride: 'allow',
    },
    codex: { path: '', model: '', timeoutSec: 600, extraArgs: '' },
    agy: { path: '', model: '', timeoutSec: 600, extraArgs: '', sandbox: false },
    openrouter: {
      model: 'bytedance-seed/seedream-4.5',
      defaults: { resolution: '1K', aspect_ratio: '1:1' },
    },
    custom: {
      name: 'OpenAI',
      format: 'openai-images',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-image-2',
      resolutions: ['1K', '2K', '4K'],
      aspectRatios: ['1:1', '3:2', '2:3', '16:9', '9:16'],
      qualities: ['auto', 'low', 'medium', 'high'],
      maxN: 4,
      maxInputImages: 8,
      extraHeaders: '',
      extraBody: '',
      defaults: { resolution: '1K', aspect_ratio: '1:1', quality: 'auto' },
    },
  };
}

function deepMerge<T>(base: T, over: any): T {
  if (over === undefined || over === null) return base;
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return over as T;
  const out: any = { ...base };
  for (const k of Object.keys(over)) {
    const bv = (base as any)[k];
    const ov = over[k];
    out[k] = bv && typeof bv === 'object' && !Array.isArray(bv) && ov && typeof ov === 'object' && !Array.isArray(ov)
      ? deepMerge(bv, ov)
      : ov;
  }
  return out;
}

/** Bring settings written by older versions up to date. */
function migrate(s: Settings): Settings {
  const g = s.general as any;
  // 1.2.0 test builds asked with a dialog ('ask' + approvalTimeoutSec); the agent now asks in its own conversation.
  if (g.serviceOverride !== 'allow' && g.serviceOverride !== 'deny') g.serviceOverride = 'allow';
  delete g.approvalTimeoutSec;
  return s;
}

class SettingsStore extends EventEmitter {
  private data!: Settings;
  private file = '';

  load(): Settings {
    this.file = path.join(app.getPath('userData'), 'settings.json');
    let stored: any = {};
    try {
      stored = JSON.parse(stripBom(fs.readFileSync(this.file, 'utf8')));
    } catch {
      /* first run */
    }
    this.data = migrate(deepMerge(defaultSettings(), stored));
    return this.data;
  }

  get isFirstRun(): boolean {
    return !fs.existsSync(this.file);
  }

  get(): Settings {
    return this.data;
  }

  update(patch: any): Settings {
    const prev = this.data;
    this.data = deepMerge(this.data, patch);
    this.persist();
    this.emit('changed', this.data, prev);
    return this.data;
  }

  persist() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }
}

export const settings = new SettingsStore();

// ---- secrets ----
// Keys are only ever written to disk encrypted with Windows DPAPI (bound to this Windows user).
// If DPAPI is unavailable the key is kept in memory for this session only — never in plain text.
const memorySecrets = new Map<string, string>();

export function encryptSecret(plain: string): string {
  if (!plain) return '';
  if (safeStorage.isEncryptionAvailable()) return 'dpapi:' + safeStorage.encryptString(plain).toString('base64');
  const id = `mem:${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  memorySecrets.set(id, plain);
  return id;
}

export function decryptSecret(enc?: string): string {
  if (!enc) return '';
  try {
    if (enc.startsWith('dpapi:')) return safeStorage.decryptString(Buffer.from(enc.slice(6), 'base64'));
    if (enc.startsWith('mem:')) return memorySecrets.get(enc) ?? '';
  } catch {
    /* corrupted or encrypted by another Windows user */
  }
  return '';
}

export function secretStorageMode(): 'dpapi' | 'memory' {
  return safeStorage.isEncryptionAvailable() ? 'dpapi' : 'memory';
}

export function maskSecret(plain: string): string {
  if (!plain) return '';
  if (plain.length <= 10) return '••••';
  return plain.slice(0, 6) + '…' + plain.slice(-4);
}

/** Files edited in Notepad / PowerShell 5 often start with a UTF-8 BOM, which JSON.parse rejects. */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function userDataFile(name: string) {
  return path.join(app.getPath('userData'), name);
}
