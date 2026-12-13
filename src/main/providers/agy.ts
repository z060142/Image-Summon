import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { settings } from '../config';
import { pngAlphaStats } from '../png';
import { findExecutable, imagePathsInText, isShellShim, killTree, listImagesSince, runQuick, spawnCli, splitArgs } from './cli';
import { extFor, GenImage, GenRequest, GenResult, Provider, ProviderError, sniffMime } from './common';

/*
 * Google Antigravity CLI (`agy`) in headless print mode:
 *   agy -p "<prompt>" --output-format stream-json
 * (https://antigravity.google/docs/cli/headless). The agent's built-in image generation tool draws the picture;
 * the image model is chosen by Antigravity and is not selectable. `--model` only picks the agent model.
 *
 * Output is located on disk rather than trusted from stdout: older agy builds could drop print-mode stdout when
 * it is not a TTY (antigravity-cli issue #76). We look in, in order: our scratch folder, absolute paths the run
 * mentioned, the conversation's `brain/<conversation_id>` folder, then any image written under `brain/` since start.
 */

const THUMB_RE = /(thumb|thumbnail|preview|_small)/i;

/** Files already handed to a job, so concurrent jobs never pick up each other's images from the shared brain folder. */
const claimed = new Set<string>();

export function agyDataDirs(): string[] {
  const root = path.join(os.homedir(), '.gemini');
  const dirs = [path.join(root, 'antigravity-cli')];
  try {
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      if (e.isDirectory() && /^antigravity/i.test(e.name)) dirs.push(path.join(root, e.name));
    }
  } catch { /* no ~/.gemini yet */ }
  return [...new Set(dirs)].filter((d) => fs.existsSync(d));
}

/** Find agy: explicit setting → the installer's default location → PATH. */
export function detectAgy(): string | null {
  const extra: string[] = [];
  if (process.env.LOCALAPPDATA) extra.push(path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'));
  if (process.platform !== 'win32') extra.push(path.join(os.homedir(), '.local', 'bin', 'agy'));
  return findExecutable(settings.get().agy.path, ['agy'], extra);
}

export async function agyStatus(): Promise<{ found: boolean; path?: string; ok: boolean; detail?: string }> {
  const exe = detectAgy();
  if (!exe) return { found: false, ok: false };
  // There is no `agy --version` / login-status command; `agy models` needs a signed-in profile, so it doubles as one.
  const r = await runQuick(exe, ['models'], 30_000);
  const needsLogin = /authentication required|not (signed|logged) in|please (sign|log) in/i.test(r.out);
  return { found: true, path: exe, ok: r.code === 0 && !needsLogin, detail: r.out.slice(0, 1500) };
}

export class AgyProvider implements Provider {
  id = 'agy';

  async generate(req: GenRequest): Promise<GenResult> {
    const cfg = settings.get().agy;
    const exe = detectAgy();
    if (!exe) throw new ProviderError('找不到 agy 可執行檔，請安裝 Antigravity CLI 或在設定頁指定路徑');

    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'image-summon-agy-'));
    // Reference images are copied into the workspace so agy can open them without reaching outside it.
    const refs: string[] = req.inputImages.map((img, i) => {
      const p = path.join(work, `ref-${i + 1}.${extFor(img.mime) === 'bin' ? 'png' : extFor(img.mime)}`);
      fs.writeFileSync(p, img.data);
      return p;
    });

    const n = Math.max(1, req.n);
    const prompt = [
      'Use your built-in image generation tool to create the image described below. Do not plan, ask questions or wait for confirmation.',
      `Image description: ${req.prompt}`,
      '',
      n > 1 ? `Generate ${n} separate images (one image generation call per image).` : 'Generate exactly one image.',
      refs.length ? `Use these reference image(s) as input: ${refs.join(', ')}` : '',
      ...backgroundInstructions(req.background),
      `If you can, save the generated image file(s) into this folder: ${work}`,
      'Do not run shell commands or modify any other files. When finished, reply with the absolute path(s) of the generated image file(s).',
    ].filter(Boolean).join('\n');

    const args: string[] = [];
    if (isShellShim(exe)) {
      // .cmd shims go through cmd.exe: never put user text on that command line — hand it over in a file.
      fs.writeFileSync(path.join(work, 'request.md'), prompt, 'utf8');
      args.push('-p', `Read the file request.md in ${work} and follow its instructions exactly.`);
    } else {
      args.push('-p', prompt);
    }
    args.push('--output-format', 'stream-json', '--add-dir', work);
    if (cfg.model.trim()) args.push('--model', cfg.model.trim());
    if (cfg.sandbox) args.push('--sandbox');
    if (cfg.extraArgs.trim()) args.push(...splitArgs(cfg.extraArgs));

    const started = Date.now() - 2000;
    req.onProgress('Antigravity 啟動中');

    const run = await new Promise<{ conversationId?: string; status?: string; response: string; error?: string; log: string; seen: string; code: number | null }>((resolve, reject) => {
      const child = spawnCli(exe, args, { cwd: work });
      let conversationId: string | undefined;
      let status: string | undefined;
      let error: string | undefined;
      let response = '';
      let buf = '';
      let log = '';
      let seen = ''; // text that may mention output paths (tool info, deltas)
      const timeout = setTimeout(() => { killTree(child); reject(new ProviderError(`Antigravity 逾時（${cfg.timeoutSec}s）`, undefined, log.slice(-3000))); }, cfg.timeoutSec * 1000);
      const onAbort = () => { killTree(child); reject(new ProviderError('已取消')); };
      req.signal.addEventListener('abort', onAbort, { once: true });

      const handle = (ev: any) => {
        if (typeof ev.conversation_id === 'string') conversationId = ev.conversation_id;
        switch (ev.event) {
          case 'init': req.onProgress('Antigravity 正在處理'); break;
          case 'step_update':
            if (ev.tool_name) {
              req.onProgress(/image/i.test(ev.tool_name) ? 'Antigravity 正在生成圖片' : `Antigravity：${ev.tool_name}`);
            }
            if (ev.tool_info !== undefined) seen += '\n' + JSON.stringify(ev.tool_info);
            if (ev.subagent_info !== undefined) seen += '\n' + JSON.stringify(ev.subagent_info);
            if (typeof ev.text_delta === 'string') seen += ev.text_delta;
            break;
          case 'result':
            status = ev.status;
            if (typeof ev.response === 'string') response = ev.response;
            if (ev.error) error = typeof ev.error === 'string' ? ev.error : JSON.stringify(ev.error);
            break;
        }
      };

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        buf += chunk;
        log += chunk;
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith('{')) continue;
          try { handle(JSON.parse(line)); } catch { /* not json */ }
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d: string) => { log += d; });
      child.on('error', (e) => { clearTimeout(timeout); reject(new ProviderError('無法啟動 agy：' + e.message)); });
      child.on('close', (code) => {
        clearTimeout(timeout);
        req.signal.removeEventListener('abort', onAbort);
        if (req.signal.aborted) return;
        if (buf.trim().startsWith('{')) { try { handle(JSON.parse(buf.trim())); } catch { /* ignore */ } }
        if (code !== 0 && code !== null) log += `\n[agy exit code ${code}]`;
        resolve({ conversationId, status, response, error, log, seen, code });
      });
      // Close stdin right away: agy may otherwise wait on an open pipe (antigravity-cli issue #76).
      child.stdin.end();
    });

    const notThumb = (p: string) => !THUMB_RE.test(path.basename(p)) && !refs.includes(p) && !claimed.has(p);
    let files = listImagesSince(work, 0, 2, notThumb);
    if (!files.length) {
      files = imagePathsInText(`${run.seen}\n${run.response}\n${run.log}`)
        .filter((p) => notThumb(p) && !p.startsWith(work))
        .filter((p) => { try { return fs.statSync(p).mtimeMs >= started; } catch { return false; } });
    }
    const brains = agyDataDirs().map((d) => path.join(d, 'brain'));
    if (!files.length && run.conversationId) {
      for (const b of brains) files.push(...listImagesSince(path.join(b, run.conversationId), started, 4, notThumb));
    }
    // Last resort, only when the run gave us nothing to go on (no stream output) and didn't report a failure.
    const failed = (run.status && run.status !== 'SUCCESS') || (run.code !== 0 && run.code !== null);
    if (!files.length && !run.conversationId && !failed) for (const b of brains) files.push(...listImagesSince(b, started, 5, notThumb));
    files = [...new Set(files)].slice(-n);

    let images: GenImage[] = [];
    try {
      images = files.map((f) => {
        const data = fs.readFileSync(f);
        return { data, mime: sniffMime(data) };
      });
    } finally {
      try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    for (const f of files) claimed.add(f);
    if (claimed.size > 2000) for (const f of [...claimed].slice(0, 1000)) claimed.delete(f);

    if (!images.length) {
      const why = run.error || (run.status && run.status !== 'SUCCESS' ? `狀態 ${run.status}` : '');
      throw new ProviderError(
        `agy 執行完成但找不到生成的圖片${why ? `（${why}）` : ''}`,
        undefined,
        (run.response + '\n' + run.log).slice(-3000),
      );
    }

    const warnings = req.background === 'transparent' ? transparencyWarnings(images) : [];
    const model = cfg.model.trim() ? `antigravity imagegen (agent ${cfg.model.trim()})` : 'antigravity imagegen';
    return { images, model, text: run.response, warnings };
  }
}

function backgroundInstructions(background?: string): string[] {
  if (background === 'transparent') {
    return [
      'Transparent background required: ask the image generation tool for a 100% true transparent alpha background and keep',
      'the alpha channel in a PNG. Render only the isolated subject: no backdrop, floor, scene, frame or vignette.',
      'Never fake transparency with a checkerboard pattern, a green screen, white or any solid colour.',
    ];
  }
  if (background === 'opaque') return ['Use a fully opaque background (no transparency).'];
  return [];
}

function transparencyWarnings(images: GenImage[]): string[] {
  const warnings: string[] = [];
  images.forEach((img, i) => {
    const label = images.length > 1 ? `第 ${i + 1} 張` : '圖片';
    if (img.mime !== 'image/png') { warnings.push(`${label}不是 PNG（${img.mime}），沒有透明背景。`); return; }
    const st = pngAlphaStats(img.data);
    if (!st) return;
    if (!st.hasAlphaChannel) warnings.push(`${label}沒有 alpha 通道（Antigravity 回傳了不透明的圖）。請在提示詞中只描述主體、不要描述背景後重試。`);
    else if (st.transparent === 0 && (st.partial ?? 0) === 0) warnings.push(`${label}有 alpha 通道但沒有任何透明像素，背景可能沒有被去除。`);
  });
  return warnings;
}
