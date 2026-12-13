import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { requestApproval } from './approvals';
import { decryptSecret, Mode, MODES, settings } from './config';
import { loadInputImage, SavedImage, saveImages } from './images';
import { AgyProvider, detectAgy } from './providers/agy';
import { CodexProvider, detectCodex } from './providers/codex';
import { InputImage, Provider, ProviderError } from './providers/common';
import { CustomProvider } from './providers/custom';
import { getCachedModels, OpenRouterProvider } from './providers/openrouter';
import { Capabilities, getCapabilities, getCapabilitiesFor, KeyState, MODE_LABEL, modelSelectable } from './spec';

export type JobStatus = 'queued' | 'running' | 'done' | 'error' | 'cancelled';

export interface Job {
  id: string;
  status: JobStatus;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  prompt: string;
  mode: string;
  model: string;
  params: Record<string, any>;
  client?: string;
  progress: string;
  images: SavedImage[];
  error?: string;
  errorDetail?: string;
  costUsd?: number;
  text?: string;
  warnings?: string[];
  /** Set when an agent picked a generator other than the user's default for this request. */
  override?: { service: Mode; model?: string };
  controller: AbortController;
  done: Promise<Job>;
}

const providers: Record<string, Provider> = {
  codex: new CodexProvider(),
  agy: new AgyProvider(),
  openrouter: new OpenRouterProvider(),
  custom: new CustomProvider(),
};

function keyState(): KeyState {
  const s = settings.get();
  return { openrouter: !!decryptSecret(s.openrouter.keyEnc), custom: !!decryptSecret(s.custom.keyEnc) };
}

export function currentCapabilities(): Capabilities {
  return getCapabilities(settings.get(), keyState());
}

/** A generator an agent asked for, for one request. */
export interface ServiceTarget {
  service: string;
  model?: string;
}

/** Resolve an agent's service/model choice; `override` is true when it differs from the user's default. */
export function resolveTarget(t: ServiceTarget): { caps: Capabilities; model?: string; override: boolean } {
  const s = settings.get();
  const service = String(t.service ?? '').trim() as Mode;
  if (!MODES.includes(service)) throw new ProviderError(`未知的生成服務「${t.service}」，可用：${MODES.join(', ')}`);
  let model = typeof t.model === 'string' && t.model.trim() ? t.model.trim() : undefined;
  if (model && !modelSelectable(service)) {
    const configured = getCapabilitiesFor(service, s, keyState()).model;
    if (model !== configured) {
      throw new ProviderError(`「${MODE_LABEL[service]}」的模型由使用者在 Image Summon 設定，無法逐次指定（目前為 ${configured}）`);
    }
    model = undefined;
  }
  if (service === 'openrouter' && model === s.openrouter.model) model = undefined;
  const caps = getCapabilitiesFor(service, s, keyState(), model);
  return { caps, model, override: service !== s.mode || model !== undefined };
}

export interface GeneratorModelInfo {
  id: string;
  name?: string;
  is_default: boolean;
  parameters?: ReturnType<typeof paramsOf>;
}

export interface GeneratorInfo {
  service: Mode;
  label: string;
  provider: string;
  is_default: boolean;
  ready: boolean;
  not_ready_reason?: string;
  default_model: string;
  model_selectable: boolean;
  models: GeneratorModelInfo[];
  note?: string;
}

function paramsOf(c: Capabilities) {
  return {
    resolutions: c.resolutions,
    aspect_ratios: c.aspectRatios,
    qualities: c.qualities,
    backgrounds: c.backgrounds,
    output_formats: c.outputFormats,
    max_n: c.maxN,
    max_input_images: c.maxInputImages,
    seed: c.seed,
    defaults: c.defaults,
  };
}

/** Every generator mode with its readiness and models. OpenRouter per-model parameters only when `detail` is set. */
export function listGenerators(opts: { service?: string; detail?: boolean } = {}): GeneratorInfo[] {
  const s = settings.get();
  const keys = keyState();
  const out: GeneratorInfo[] = [];
  for (const mode of MODES) {
    if (opts.service && opts.service !== mode) continue;
    const caps = getCapabilitiesFor(mode, s, keys);
    const info: GeneratorInfo = {
      service: mode,
      label: MODE_LABEL[mode],
      provider: caps.provider,
      is_default: s.mode === mode,
      ready: caps.ready,
      ...(caps.notReadyReason ? { not_ready_reason: caps.notReadyReason } : {}),
      default_model: caps.model,
      model_selectable: modelSelectable(mode),
      models: [{ id: caps.model, is_default: true, parameters: paramsOf(caps) }],
    };
    if (mode === 'codex' && !detectCodex()) { info.ready = false; info.not_ready_reason = '找不到 codex 可執行檔'; }
    if (mode === 'agy') {
      if (!detectAgy()) { info.ready = false; info.not_ready_reason = '找不到 agy 可執行檔'; }
      info.note = 'The image model is chosen by Antigravity; size/aspect are described in the prompt.';
    }
    if (mode === 'codex') info.note = 'The image model is chosen by Codex; size/aspect are described in the prompt.';
    if (mode === 'openrouter') {
      const catalogue = getCachedModels();
      info.models = catalogue.map((m) => {
        const isDef = m.id === s.openrouter.model;
        const entry: GeneratorModelInfo = { id: m.id, name: m.name, is_default: isDef };
        if (isDef || opts.detail) entry.parameters = paramsOf(getCapabilitiesFor('openrouter', s, keys, m.id));
        return entry;
      });
      if (!info.models.some((m) => m.is_default)) info.models.unshift({ id: caps.model, is_default: true, parameters: paramsOf(caps) });
      if (!opts.detail) info.note = 'Call list_image_generators with service "openrouter" to get every model\'s parameters.';
    }
    out.push(info);
  }
  return out;
}

export function validateArgs(args: any, caps: Capabilities) {
  if (!args || typeof args.prompt !== 'string' || !args.prompt.trim()) throw new ProviderError('prompt 是必填的');
  const check = (key: string, allowed: string[]) => {
    const v = args[key];
    if (v === undefined || v === null || v === '') return undefined;
    if (!allowed.length) return undefined; // silently drop params the current generator doesn't support
    if (!allowed.includes(String(v))) throw new ProviderError(`${key} 必須是以下其中之一：${allowed.join(', ')}`);
    return String(v);
  };
  const inputs: string[] = Array.isArray(args.input_images) ? args.input_images.filter((x: any) => typeof x === 'string' && x) : [];
  if (inputs.length > caps.maxInputImages) {
    throw new ProviderError(caps.maxInputImages ? `最多只能提供 ${caps.maxInputImages} 張參考圖片` : '目前的模型不支援參考圖片 / 圖片編輯');
  }
  let n = Number.isInteger(args.n) ? args.n : 1;
  n = Math.max(1, Math.min(n, caps.maxN));
  return {
    prompt: args.prompt.trim(),
    inputs,
    resolution: check('resolution', caps.resolutions) ?? caps.defaults.resolution,
    aspectRatio: check('aspect_ratio', caps.aspectRatios) ?? caps.defaults.aspect_ratio,
    quality: check('quality', caps.qualities) ?? caps.defaults.quality,
    background: check('background', caps.backgrounds),
    outputFormat: check('output_format', caps.outputFormats),
    seed: caps.seed && Number.isInteger(args.seed) ? args.seed : undefined,
    n,
    outputPath: typeof args.output_path === 'string' && args.output_path.trim() ? args.output_path.trim() : undefined,
  };
}

class JobManager extends EventEmitter {
  private jobs = new Map<string, Job>();
  private running = 0;
  private waiting: Array<() => void> = [];

  list(): Job[] {
    return [...this.jobs.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  get(id: string) {
    return this.jobs.get(id);
  }

  get activeCount() {
    return [...this.jobs.values()].filter((j) => j.status === 'queued' || j.status === 'running').length;
  }

  cancel(id: string) {
    const j = this.jobs.get(id);
    if (j && (j.status === 'queued' || j.status === 'running')) j.controller.abort(new Error('cancelled'));
  }

  /**
   * Queue a generation. With `target`, the agent asked for a specific generator for this one request: when it
   * differs from the user's default, the job first waits for the user's approval (or is refused by policy).
   */
  submit(rawArgs: any, client?: string, target?: ServiceTarget): Job {
    const s = settings.get();
    const resolved = target ? resolveTarget(target) : { caps: currentCapabilities(), model: undefined, override: false };
    const caps = resolved.caps;
    if (!caps.ready) throw new ProviderError(`${resolved.override ? `「${caps.modeLabel}」` : '生成器'}尚未就緒：${caps.notReadyReason}`);
    if (resolved.override && s.general.serviceOverride === 'deny') {
      throw new ProviderError(`使用者已設定不允許 agent 指定生成服務；請改用 generate_image（目前預設：${MODE_LABEL[s.mode]}）`);
    }
    const a = validateArgs(rawArgs, caps);
    const controller = new AbortController();
    const job: Job = {
      id: randomUUID(),
      status: 'queued',
      createdAt: Date.now(),
      prompt: a.prompt,
      mode: caps.mode,
      model: caps.model,
      params: { resolution: a.resolution, aspect_ratio: a.aspectRatio, quality: a.quality, background: a.background, n: a.n, inputs: a.inputs.length },
      client,
      progress: resolved.override ? '等待使用者允許' : '排隊中',
      images: [],
      ...(resolved.override ? { override: { service: caps.mode, ...(resolved.model ? { model: resolved.model } : {}) } } : {}),
      controller,
      done: undefined as any,
    };
    this.jobs.set(job.id, job);
    this.trim();
    job.done = this.run(job, a, caps.mode, resolved.model);
    this.emit('changed');
    return job;
  }

  private async run(job: Job, a: ReturnType<typeof validateArgs>, mode: Mode, model?: string): Promise<Job> {
    const s = settings.get();
    let acquired = false;
    try {
      if (job.override) await this.approve(job);
      await this.acquire(s.general.maxConcurrent);
      acquired = true;
      if (job.controller.signal.aborted) throw new ProviderError('已取消');
      job.status = 'running';
      job.startedAt = Date.now();
      job.progress = '準備中';
      this.emit('changed');
      const inputImages: InputImage[] = [];
      for (const ref of a.inputs) inputImages.push(await loadInputImage(ref, job.controller.signal));
      const provider = providers[mode];
      const result = await provider.generate({
        prompt: a.prompt,
        inputImages,
        resolution: a.resolution,
        aspectRatio: a.aspectRatio,
        quality: a.quality,
        background: a.background,
        outputFormat: a.outputFormat,
        n: a.n,
        seed: a.seed,
        model,
        signal: job.controller.signal,
        onProgress: (m) => { job.progress = m; this.emit('progress', job); },
      });
      job.model = result.model;
      job.costUsd = result.costUsd;
      job.text = result.text;
      job.warnings = result.warnings?.length ? result.warnings : undefined;
      job.images = saveImages(result.images, s.general.outputDir, a.prompt, a.outputPath);
      job.status = 'done';
      job.progress = '完成';
    } catch (e: any) {
      job.status = job.controller.signal.aborted ? 'cancelled' : 'error';
      job.error = e?.message ?? String(e);
      job.errorDetail = e?.detail;
      job.progress = job.status === 'cancelled' ? '已取消' : '失敗';
    } finally {
      job.finishedAt = Date.now();
      if (acquired) this.release();
      this.emit('changed');
      this.emit('finished', job);
    }
    return job;
  }

  /** Wait for the user to allow an agent-chosen generator for this one job. Throws when not allowed. */
  private async approve(job: Job) {
    const s = settings.get();
    const o = job.override!;
    const label = MODE_LABEL[o.service];
    job.progress = '等待使用者在 Image Summon 中允許';
    this.emit('progress', job);
    this.emit('changed');
    const outcome = await requestApproval({
      jobId: job.id,
      client: job.client,
      service: o.service,
      serviceLabel: label,
      model: job.model,
      defaultLabel: `${MODE_LABEL[s.mode]} · ${currentCapabilities().model}`,
      prompt: job.prompt,
    }, { signal: job.controller.signal, timeoutMs: Math.max(10, s.general.approvalTimeoutSec) * 1000 });
    if (outcome === 'approved') { job.progress = '已獲允許，排隊中'; this.emit('progress', job); return; }
    const why: Record<string, string> = {
      denied: '使用者拒絕了這次指定生成服務的請求',
      timeout: `使用者沒有在 ${s.general.approvalTimeoutSec} 秒內回應，已視為拒絕`,
      cancelled: '已取消',
      unavailable: '目前無法向使用者詢問（Image Summon 介面尚未就緒）',
    };
    throw new ProviderError(`${why[outcome]}（${label} · ${job.model}）。可改用 generate_image 以使用者的預設生成器生成。`);
  }

  private acquire(max: number): Promise<void> {
    if (this.running < Math.max(1, max)) { this.running++; return Promise.resolve(); }
    return new Promise((resolve) => this.waiting.push(() => { this.running++; resolve(); }));
  }

  private release() {
    this.running--;
    const next = this.waiting.shift();
    if (next) next();
  }

  private trim() {
    const all = this.list();
    for (const j of all.slice(200)) if (j.status !== 'queued' && j.status !== 'running') this.jobs.delete(j.id);
  }
}

export const jobs = new JobManager();

export function publicJob(j: Job) {
  return {
    job_id: j.id,
    status: j.status,
    mode: j.mode,
    model: j.model,
    ...(j.override ? { requested_service: true } : {}),
    images: j.images,
    progress: j.progress,
    ...(j.error ? { error: j.error } : {}),
    ...(j.warnings ? { warnings: j.warnings } : {}),
    ...(j.costUsd !== undefined ? { cost_usd: j.costUsd } : {}),
  };
}
