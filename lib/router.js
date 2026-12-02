import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import {
  decomposeStoryboardLocally,
  decomposeStoryboardWithLLM,
  decomposeStoryboardWithCodex,
  findCodexPath
} from './storyboardParser.js';
import { generateImage, expandUserPath } from './imageGenerator.js';
import { findFfmpegPath, renderShortVideo, renderStaticShotVideo, renderStaticShotPreview } from './videoRenderer.js';
import { parseUploadedScriptFile } from './scriptFileParser.js';
import { ProjectStore } from './projectStore.js';
import {
  findDoubaoPath,
  inspectDoubaoCliHelp,
  generateVideoWithDoubaoCli
} from './doubaoVideoGenerator.js';
import { DoubaoAccountPool, prepareProfileHome } from './doubaoAccountPool.js';
import { findEdgeTtsCommand, generateEdgeTts } from './edgeTtsGenerator.js';

const execFileAsync = promisify(execFile);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.srt': 'text/plain; charset=utf-8'
};

const ALLOWED_MEDIA_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.mp4',
  '.mov',
  '.mp3',
  '.wav',
  '.m4a',
  '.srt'
]);

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

async function sendStatic(res, baseDir, relPath) {
  const fullPath = path.resolve(baseDir, relPath);
  const rootPath = path.resolve(baseDir);
  if (!fullPath.startsWith(rootPath + path.sep) && fullPath !== rootPath) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  try {
    const stat = await fs.stat(fullPath);
    if (!stat.isFile()) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    const data = await fs.readFile(fullPath);
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Content-Length': data.length
    });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end('Not Found');
  }
}

function resolveMediaPath(localPath, url, outputsDir, defaultSubdir) {
  if (localPath) return expandUserPath(localPath);
  if (url && url.startsWith('/api/media?')) {
    const mediaUrl = new URL(url, 'http://localhost');
    return expandUserPath(mediaUrl.searchParams.get('path') || '');
  }
  if (url && url.startsWith(`/outputs/${defaultSubdir}/`)) {
    return path.join(outputsDir, defaultSubdir, path.basename(url));
  }
  return '';
}

async function findFramePath(localPath, url, outputsDir) {
  const candidates = new Set([
    resolveMediaPath(localPath, '', outputsDir, 'images'),
    resolveMediaPath('', url, outputsDir, 'images')
  ]);
  for (const candidate of candidates) {
    if (candidate && (await fs.stat(candidate).catch(() => null))?.isFile()) return candidate;
  }
  return '';
}

export function createRequestHandler({ publicDir, outputsDir, projectFile, port }) {
  const dataDir = path.dirname(projectFile);
  const store = new ProjectStore({
    dataDir,
    legacyProjectFile: projectFile
  });
  const doubaoPool = new DoubaoAccountPool({ dataDir });
  const doubaoTasks = new Map();
  const doubaoTaskProcs = new Map();

  const recordDoubaoProgress = (taskId, { status, stage, message }) => {
    if (!taskId) return;
    const now = Date.now();
    const existing = doubaoTasks.get(taskId) || {
      taskId,
      status: 'running',
      startedAt: now,
      updatedAt: now,
      stage: 'start',
      lastMessage: '',
      logs: []
    };
    if (status) existing.status = status;
    if (stage) existing.stage = stage;
    if (message) {
      existing.lastMessage = message;
      const lastIdx = existing.logs.length - 1;
      const lastLog = existing.logs[lastIdx] || '';
      const baseOf = (s) => s.replace(/（×\d+）$/, '');
      if (baseOf(lastLog) === message) {
        const m = lastLog.match(/（×(\d+)）$/);
        const nextCount = m ? Number(m[1]) + 1 : 2;
        existing.logs[lastIdx] = `${message}（×${nextCount}）`;
      } else {
        existing.logs.push(message);
        if (existing.logs.length > 25) existing.logs.shift();
      }
    }
    existing.updatedAt = now;
    doubaoTasks.set(taskId, existing);
    for (const [k, v] of doubaoTasks.entries()) {
      if (now - v.updatedAt > 30 * 60 * 1000) {
        doubaoTasks.delete(k);
        doubaoTaskProcs.delete(k);
      }
    }
  };

  return async function handleRequest(req, res) {
    try {
      const urlObj = new URL(req.url, `http://localhost:${port}`);
      const pathname = decodeURIComponent(urlObj.pathname);

      if (req.method === 'GET' && pathname === '/api/health') {
        const [ffmpeg, codexPath, doubaoPath, edgeTts] = await Promise.all([
          findFfmpegPath(),
          findCodexPath(),
          findDoubaoPath(),
          findEdgeTtsCommand()
        ]);
        return sendJson(res, 200, {
          ok: true,
          nodeVersion: process.version,
          ffmpegAvailable: Boolean(ffmpeg),
          codexAvailable: Boolean(codexPath),
          codexPath: codexPath || '',
          doubaoAvailable: Boolean(doubaoPath),
          doubaoPath: doubaoPath || '',
          edgeTtsAvailable: Boolean(edgeTts),
          defaultOutputsDir: outputsDir
        });
      }

      if (req.method === 'POST' && pathname === '/api/pick-directory') {
        try {
          const { stdout } = await execFileAsync(
            'osascript',
            ['-e', 'POSIX path of (choose folder with prompt "选择图片与视频保存目录")'],
            { timeout: 60000 }
          );
          const selected = stdout.trim().replace(/\/+$/, '');
          return sendJson(res, 200, { ok: true, data: { path: selected } });
        } catch (err) {
          if (/User canceled|用户已取消|-128/i.test(String(err?.stderr || err?.message || ''))) {
            return sendJson(res, 200, { ok: true, data: { path: '', cancelled: true } });
          }
          return sendJson(res, 500, { ok: false, error: '无法打开系统目录选择器，请手动输入保存路径' });
        }
      }

      if (req.method === 'GET' && pathname === '/api/media') {
        const rawPath = urlObj.searchParams.get('path') || '';
        const targetPath = expandUserPath(rawPath);
        const ext = path.extname(targetPath).toLowerCase();
        if (!targetPath || !ALLOWED_MEDIA_EXTS.has(ext)) {
          res.writeHead(400);
          res.end('Invalid media path');
          return;
        }
        try {
          const stat = await fs.stat(targetPath);
          if (!stat.isFile()) {
            res.writeHead(404);
            res.end('Not Found');
            return;
          }
          const data = await fs.readFile(targetPath);
          res.writeHead(200, {
            'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
            'Content-Length': data.length,
            'Cache-Control': 'no-cache'
          });
          res.end(data);
          return;
        } catch {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
      }

      if (req.method === 'POST' && pathname === '/api/decompose') {
        const {
          storyboardPrompt,
          styleHint = '',
          extractAssets = true,
          mode = 'local',
          llmConfig = {},
          codexConfig = {}
        } = await readJsonBody(req);
        if (!storyboardPrompt || !storyboardPrompt.trim()) {
          return sendJson(res, 400, { ok: false, error: '请输入分镜提示词' });
        }
        let result;
        if (mode === 'codex') {
          result = await decomposeStoryboardWithCodex({
            storyboardPrompt,
            styleHint,
            extractAssets,
            codexConfig,
            outputsDir
          });
        } else if (mode === 'llm') {
          result = await decomposeStoryboardWithLLM({
            storyboardPrompt,
            styleHint,
            extractAssets,
            baseUrl: llmConfig.baseUrl,
            model: llmConfig.model,
            apiKey: llmConfig.apiKey
          });
        } else {
          result = decomposeStoryboardLocally(storyboardPrompt, styleHint, extractAssets);
        }
        return sendJson(res, 200, { ok: true, data: result });
      }

      if (req.method === 'POST' && pathname === '/api/parse-script-file') {
        const { filename = '', base64 = '' } = await readJsonBody(req);
        const result = await parseUploadedScriptFile({ filename, base64, outputsDir });
        return sendJson(res, 200, { ok: true, data: result });
      }

      if (req.method === 'POST' && pathname === '/api/upload-image') {
        const { filename = 'frame.png', base64 = '', saveDir = '', category = 'frames', prefix = 'shot' } =
          await readJsonBody(req);
        if (!base64 || typeof base64 !== 'string') {
          return sendJson(res, 400, { ok: false, error: '上传的图片内容为空' });
        }
        const buffer = Buffer.from(base64, 'base64');
        if (buffer.length === 0 || buffer.length > 20 * 1024 * 1024) {
          return sendJson(res, 400, { ok: false, error: '图片无效或超过 20MB 限制' });
        }
        const rawExt = path.extname(String(filename || '')).toLowerCase();
        const ext = ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(rawExt) ? rawExt : '.png';
        const safeCategory = ['assets', 'frames', 'images'].includes(category) ? category : 'frames';
        const customRoot = expandUserPath(saveDir);
        const targetDir = customRoot ? path.join(customRoot, safeCategory) : path.join(outputsDir, 'images');
        await fs.mkdir(targetDir, { recursive: true });

        const safePrefix = String(prefix || 'shot').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'shot';
        const outName = `${Date.now()}_${safePrefix}_upload_${Math.random().toString(16).slice(2, 8)}${ext}`;
        const fullPath = path.join(targetDir, outName);
        await fs.writeFile(fullPath, buffer);

        const imageUrl = customRoot
          ? `/api/media?path=${encodeURIComponent(fullPath)}`
          : `/outputs/images/${outName}`;

        return sendJson(res, 200, {
          ok: true,
          data: { filename: outName, localPath: fullPath, imageUrl }
        });
      }

      if (req.method === 'POST' && pathname === '/api/upload-video') {
        const filename = urlObj.searchParams.get('filename') || 'shot.mp4';
        const saveDir = urlObj.searchParams.get('saveDir') || '';
        const prefix = urlObj.searchParams.get('prefix') || 'shot';

        const chunks = [];
        let totalSize = 0;
        const maxBytes = 200 * 1024 * 1024;
        for await (const chunk of req) {
          totalSize += chunk.length;
          if (totalSize > maxBytes) {
            return sendJson(res, 400, { ok: false, error: '视频文件超过 200MB 限制' });
          }
          chunks.push(chunk);
        }
        const buffer = Buffer.concat(chunks);
        if (buffer.length === 0) {
          return sendJson(res, 400, { ok: false, error: '上传的视频内容为空' });
        }

        const rawExt = path.extname(String(filename || '')).toLowerCase();
        const ext = ['.mp4', '.mov'].includes(rawExt) ? rawExt : '.mp4';
        const customRoot = expandUserPath(saveDir);
        const targetDir = customRoot ? path.join(customRoot, 'videos') : path.join(outputsDir, 'videos');
        await fs.mkdir(targetDir, { recursive: true });

        const safePrefix = String(prefix || 'shot').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'shot';
        const outName = `upload_${Date.now()}_${safePrefix}_${Math.random().toString(16).slice(2, 8)}${ext}`;
        const fullPath = path.join(targetDir, outName);
        await fs.writeFile(fullPath, buffer);

        const videoUrl = customRoot
          ? `/api/media?path=${encodeURIComponent(fullPath)}`
          : `/outputs/videos/${outName}`;

        return sendJson(res, 200, {
          ok: true,
          data: { filename: outName, localPath: fullPath, videoUrl }
        });
      }

      if (req.method === 'POST' && pathname === '/api/generate-image') {
        const {
          prompt,
          imageConfig = {},
          size = '1024x1536',
          quality = 'auto',
          saveDir = '',
          category = 'images',
          prefix = 'frame'
        } = await readJsonBody(req);
        const result = await generateImage({
          prompt,
          baseUrl: imageConfig.baseUrl,
          model: imageConfig.model,
          apiKey: imageConfig.apiKey,
          size,
          quality,
          outputsDir,
          saveDir,
          category,
          prefix
        });
        return sendJson(res, 200, { ok: true, data: result });
      }

      if (req.method === 'POST' && pathname === '/api/doubao/help') {
        const { commandPath = '', subcommand = '' } = await readJsonBody(req);
        const result = await inspectDoubaoCliHelp(commandPath, subcommand);
        return sendJson(res, 200, { ok: true, data: result });
      }

      // 豆包多账号池管理接口
      if (req.method === 'GET' && pathname === '/api/doubao/accounts') {
        const pool = await doubaoPool.load();
        return sendJson(res, 200, { ok: true, data: pool });
      }

      if (req.method === 'GET' && pathname === '/api/doubao/login-status') {
        const result = await doubaoPool.getLoginStatus();
        return sendJson(res, 200, { ok: true, data: result });
      }

      if (req.method === 'POST' && pathname === '/api/doubao/accounts') {
        const body = await readJsonBody(req);
        const result = await doubaoPool.addAccount(body);
        return sendJson(res, 200, { ok: true, data: result });
      }

      if (req.method === 'POST' && pathname === '/api/doubao/accounts/auto-switch') {
        const { autoSwitch = true } = await readJsonBody(req);
        const result = await doubaoPool.setAutoSwitch(autoSwitch);
        return sendJson(res, 200, { ok: true, data: result });
      }

      if (req.method === 'POST' && pathname === '/api/doubao/accounts/reset-quota') {
        const result = await doubaoPool.resetAllQuotaFlags();
        return sendJson(res, 200, { ok: true, data: result });
      }

      const doubaoAccMatch = pathname.match(/^\/api\/doubao\/accounts\/([^/]+)(?:\/(activate|check|login))?$/);
      if (doubaoAccMatch) {
        const accId = doubaoAccMatch[1];
        const action = doubaoAccMatch[2] || '';
        if (req.method === 'DELETE' && !action) {
          const result = await doubaoPool.removeAccount(accId);
          return sendJson(res, 200, { ok: true, data: result });
        }
        if (req.method === 'POST' && action === 'activate') {
          const result = await doubaoPool.setActiveAccount(accId);
          return sendJson(res, 200, { ok: true, data: result });
        }
        if (req.method === 'POST' && action === 'check') {
          const { commandPath = '' } = await readJsonBody(req);
          const bin = await findDoubaoPath(commandPath);
          if (!bin) return sendJson(res, 400, { ok: false, error: '未找到豆包 CLI 可执行文件' });
          const result = await doubaoPool.checkAuthStatus(accId, bin);
          return sendJson(res, 200, { ok: true, data: result });
        }
        if (req.method === 'POST' && action === 'login') {
          const { commandPath = '', logoutFirst = false } = await readJsonBody(req);
          const bin = await findDoubaoPath(commandPath);
          if (!bin) return sendJson(res, 400, { ok: false, error: '未找到豆包 CLI 可执行文件' });
          const result = await doubaoPool.startQrLogin(accId, bin, { logoutFirst });
          return sendJson(res, 200, { ok: true, data: result });
        }
      }

      if (req.method === 'GET' && pathname === '/api/doubao/task-status') {
        const taskId = urlObj.searchParams.get('taskId') || '';
        const task = doubaoTasks.get(taskId);
        if (!task) {
          return sendJson(res, 200, { ok: true, data: null });
        }
        return sendJson(res, 200, {
          ok: true,
          data: {
            ...task,
            elapsedSec: Math.floor((Date.now() - task.startedAt) / 1000)
          }
        });
      }

      if (req.method === 'POST' && pathname === '/api/doubao/cancel-task') {
        const { taskId = '' } = await readJsonBody(req);
        const proc = doubaoTaskProcs.get(taskId);
        if (proc) {
          try { proc.kill('SIGTERM'); } catch {}
          doubaoTaskProcs.delete(taskId);
        }
        if (taskId) {
          recordDoubaoProgress(taskId, { status: 'error', stage: 'cancelled', message: '⏹ 已手动取消本次豆包生成任务' });
        }
        return sendJson(res, 200, { ok: true, data: { cancelled: Boolean(proc) } });
      }

      if (req.method === 'POST' && (pathname === '/api/generate-static-video' || pathname === '/api/preview-static-frame')) {
        const {
          imageLocalPath, imageUrl, staticCaption = '', durationSec = 3, cameraMotion = 'static',
          ratio = '9:16', resolution = '720p', saveDir = '', prefix = 'shot'
        } = await readJsonBody(req);
        if (typeof staticCaption !== 'string' || staticCaption.length > 200) {
          return sendJson(res, 400, { ok: false, error: '顶部文案最多可输入 200 个字符' });
        }
        const seconds = Number(durationSec);
        if (!Number.isInteger(seconds) || seconds < 1 || seconds > 15) {
          return sendJson(res, 400, { ok: false, error: '静态分镜时长须为 1 到 15 之间的整数秒' });
        }
        const localImagePath = await findFramePath(imageLocalPath, imageUrl, outputsDir);
        if (!localImagePath) {
          return sendJson(res, 400, { ok: false, error: '未找到此分镜的首帧图，请重新上传首帧图' });
        }
        const frame = { localImagePath, staticCaption, durationSec: seconds, cameraMotion, ratio, resolution };
        if (pathname === '/api/preview-static-frame') {
          const png = await renderStaticShotPreview(frame);
          res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length, 'Cache-Control': 'no-store' });
          return res.end(png);
        }
        const result = await renderStaticShotVideo({ ...frame, outputsDir, saveDir, prefix });
        return sendJson(res, 200, { ok: true, data: result });
      }

      if (req.method === 'POST' && pathname === '/api/doubao/generate-video') {
        const {
          taskId = '',
          prompt = '',
          imageLocalPath = '',
          imageUrl = '',
          doubaoConfig = {},
          saveDir = '',
          prefix = 'shot'
        } = await readJsonBody(req);

        if (taskId) {
          recordDoubaoProgress(taskId, { status: 'running', stage: 'init', message: '正在准备首帧图与豆包生成参数…' });
        }

        let resolvedImage = resolveMediaPath(imageLocalPath, imageUrl, outputsDir, 'images');
        if (resolvedImage) {
          try {
            await fs.access(resolvedImage);
          } catch {
            resolvedImage = '';
          }
        }

        const { candidates } = await doubaoPool.getCandidateOrder();
        const attemptList = candidates.length ? candidates : [{ id: 'default', name: '默认账号', homeDir: '' }];
        const exhaustedNotes = [];

        for (let i = 0; i < attemptList.length; i++) {
          const acc = attemptList[i];
          if (acc.homeDir) await prepareProfileHome(acc.homeDir);
          try {
            const result = await generateVideoWithDoubaoCli({
              prompt,
              imagePath: resolvedImage,
              model: doubaoConfig.model || 'Seedance 2.0 Mini',
              ratio: doubaoConfig.ratio || '9:16',
              resolution: doubaoConfig.resolution || 'auto',
              duration: doubaoConfig.duration || 6,
              commandPath: doubaoConfig.commandPath || '',
              argsTemplate: doubaoConfig.argsTemplate || '',
              timeoutSec: doubaoConfig.timeoutSec || 600,
              accountHome: acc.homeDir || '',
              accountName: acc.name || '',
              outputsDir,
              saveDir,
              prefix,
              onSpawn: (child) => {
                if (taskId) doubaoTaskProcs.set(taskId, child);
              },
              onProgress: (ev) => {
                if (taskId) recordDoubaoProgress(taskId, { status: 'running', stage: ev.stage, message: ev.message });
              }
            });
            if (taskId) doubaoTaskProcs.delete(taskId);
            await doubaoPool.setActiveAccount(acc.id).catch(() => {});
            await doubaoPool.markAccountStatus(acc.id, 'ready', '').catch(() => {});
            if (taskId) {
              recordDoubaoProgress(taskId, { status: 'done', stage: 'done', message: `✅ 视频生成成功：${result.filename}` });
            }
            return sendJson(res, 200, {
              ok: true,
              data: {
                ...result,
                usedAccountId: acc.id,
                usedAccountName: acc.name,
                switchedCount: i
              }
            });
          } catch (err) {
            if (err.code === 'QUOTA_EXHAUSTED') {
              await doubaoPool.markAccountStatus(acc.id, 'quota_exhausted', err.resetHint || '额度已用完');
              exhaustedNotes.push(`${acc.name}（${err.resetHint || '额度已用完'}）`);
              if (taskId) recordDoubaoProgress(taskId, { status: 'error', stage: 'quota', message: `⛔ ${err.message}` });
              console.log(`[Doubao Pool] 账号「${acc.name}」额度已用完，自动尝试下一个账号…`);
              continue;
            }
            if (err.code === 'NOT_LOGGED_IN') {
              await doubaoPool.markAccountStatus(acc.id, 'logged_out', '');
              exhaustedNotes.push(`${acc.name}（未登录）`);
              if (taskId) recordDoubaoProgress(taskId, { status: 'error', stage: 'auth', message: `⚪ ${err.message}` });
              continue;
            }
            if (taskId) recordDoubaoProgress(taskId, { status: 'error', stage: 'error', message: `❌ ${err.message}` });
            throw err;
          }
        }

        const finalErr = `所有可用豆包账号均无法生成：${exhaustedNotes.join('；')}。请点击「👥 账号池 / 扫码切号」登录其他有额度的账号。`;
        if (taskId) recordDoubaoProgress(taskId, { status: 'error', stage: 'error', message: `❌ ${finalErr}` });
        return sendJson(res, 500, {
          ok: false,
          error: finalErr
        });
      }

      if (req.method === 'POST' && pathname === '/api/tts/edge') {
        const {
          text = '',
          voice = 'zh-CN-XiaoxiaoNeural',
          rate = 0,
          pitch = 0,
          saveDir = '',
          prefix = 'voiceover'
        } = await readJsonBody(req);
        const result = await generateEdgeTts({
          text,
          voice,
          rate,
          pitch,
          outputsDir,
          saveDir,
          prefix
        });
        return sendJson(res, 200, { ok: true, data: result });
      }

      if (req.method === 'POST' && pathname === '/api/render-video') {
        const {
          shots = [],
          resolution = 'auto',
          fallbackRatio = '9:16',
          fallbackTier = '720p',
          fps = 24,
          saveDir = '',
          audioLocalPath = '',
          audioUrl = '',
          transition = 'fade',
          transitionDuration = 0.5
        } = await readJsonBody(req);
        const resolvedShots = [];
        for (const s of shots) {
          let localVideoPath = resolveMediaPath(s.videoLocalPath, s.videoUrl, outputsDir, 'videos');
          if (localVideoPath) {
            try {
              await fs.access(localVideoPath);
            } catch {
              localVideoPath = '';
            }
          }

          const localImagePath = await findFramePath(s.firstFrameLocalPath, s.firstFrameImageUrl, outputsDir);

          if (localVideoPath || localImagePath) {
            const staticFrame = !String(s.videoMotionPrompt || '').trim();
            resolvedShots.push({
              localVideoPath,
              videoSource: s.videoSource,
              localImagePath,
              durationSec: staticFrame ? s.videoDuration || s.durationSec : s.durationSec,
              staticCaption: staticFrame ? s.staticCaption || '' : '',
              cameraMotion: s.cameraMotion
            });
          }
        }
        const resolvedAudio = resolveMediaPath(audioLocalPath, audioUrl, outputsDir, 'audio');
        const result = await renderShortVideo({
          shots: resolvedShots,
          resolution,
          fallbackRatio,
          fallbackTier,
          fps,
          outputsDir,
          saveDir,
          audioLocalPath: resolvedAudio,
          transition,
          transitionDuration
        });
        return sendJson(res, 200, { ok: true, data: result });
      }

      // 工作区（文件夹 + 项目列表）
      if (req.method === 'GET' && pathname === '/api/workspace') {
        const workspace = await store.loadWorkspace();
        return sendJson(res, 200, { ok: true, data: workspace });
      }

      if (req.method === 'POST' && pathname === '/api/folders') {
        const body = await readJsonBody(req);
        const result = await store.createFolder(body);
        return sendJson(res, 200, { ok: true, data: result });
      }

      const folderMatch = pathname.match(/^\/api\/folders\/([^/]+)$/);
      if (folderMatch && req.method === 'PUT') {
        const body = await readJsonBody(req);
        const result = await store.updateFolder(folderMatch[1], body);
        return sendJson(res, 200, { ok: true, data: result });
      }
      if (folderMatch && req.method === 'DELETE') {
        const result = await store.deleteFolder(folderMatch[1]);
        return sendJson(res, 200, { ok: true, data: result });
      }

      if (req.method === 'POST' && pathname === '/api/projects') {
        const body = await readJsonBody(req);
        const result = await store.createProject(body);
        return sendJson(res, 200, { ok: true, data: result });
      }

      const projectMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
      if (projectMatch && req.method === 'PUT') {
        const body = await readJsonBody(req);
        const result = await store.updateProject(projectMatch[1], body);
        return sendJson(res, 200, { ok: true, data: result });
      }
      if (projectMatch && req.method === 'DELETE') {
        const result = await store.deleteProject(projectMatch[1]);
        return sendJson(res, 200, { ok: true, data: result });
      }

      if (req.method === 'GET' && pathname === '/api/project') {
        const ws = await store.loadWorkspace();
        return sendJson(res, 200, { ok: true, data: ws.projects[0] || null });
      }

      if (req.method === 'POST' && pathname === '/api/project') {
        const body = await readJsonBody(req);
        if (body.id) {
          const result = await store.updateProject(body.id, body);
          return sendJson(res, 200, { ok: true, data: result.project });
        }
        await fs.writeFile(projectFile, JSON.stringify(body, null, 2), 'utf8');
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'GET' && pathname.startsWith('/outputs/')) {
        return await sendStatic(res, outputsDir, pathname.slice('/outputs/'.length));
      }

      if (req.method === 'GET') {
        const target = pathname === '/' ? 'index.html' : pathname.slice(1);
        return await sendStatic(res, publicDir, target);
      }

      sendJson(res, 404, { ok: false, error: 'Not Found' });
    } catch (err) {
      console.error('[Server Error]', err);
      sendJson(res, 500, { ok: false, error: err?.message || '服务器内部错误' });
    }
  };
}
