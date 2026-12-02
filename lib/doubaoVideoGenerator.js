import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { expandUserPath } from './imageGenerator.js';

const execFileAsync = promisify(execFile);

function getAugmentedEnv(customHome = '') {
  const nodeBinDir = path.dirname(process.execPath);
  const extraPaths = [nodeBinDir, '/opt/homebrew/bin', '/usr/local/bin'];
  const currentPath = process.env.PATH || '';
  const merged = [...new Set([...extraPaths, ...currentPath.split(':').filter(Boolean)])].join(':');
  const env = { ...process.env, PATH: merged };
  if (customHome) {
    env.HOME = customHome;
  }
  return env;
}

export function detectQuotaExhausted(text) {
  const str = String(text || '');
  const isQuota =
    /额度已用完|额度已耗尽|免费额度|生成额度|次数已用完|今日额度|quota\s*exceeded|rate\s*limit/i.test(str);
  if (!isQuota) return { exhausted: false, resetHint: '' };
  const resetMatch = str.match(/(?:预计|将于|恢复时间)[：:\s\*]*([^\n。；;）)]+(?:恢复|重置)?)/);
  return {
    exhausted: true,
    resetHint: resetMatch ? resetMatch[1].replace(/\*/g, '').trim().slice(0, 40) : '额度已耗尽'
  };
}

export async function findDoubaoPath(customPath = '') {
  const candidates = [];
  if (customPath && customPath.trim()) {
    candidates.push(customPath.trim());
  }
  candidates.push('/opt/homebrew/bin/doubao', '/usr/local/bin/doubao', 'doubao');

  for (const bin of [...new Set(candidates)]) {
    try {
      if (bin.startsWith('/')) {
        await fs.access(bin);
        return bin;
      }
      const { stdout } = await execFileAsync('which', [bin], { env: getAugmentedEnv(), timeout: 3000 });
      if (stdout.trim()) return stdout.trim();
    } catch {
      // continue
    }
  }
  return '';
}

export async function inspectDoubaoCliHelp(customPath = '', subcommand = '') {
  const bin = await findDoubaoPath(customPath);
  if (!bin) {
    throw new Error(`未找到豆包 CLI（${customPath || 'doubao'}），请确认已安装或填写正确路径`);
  }
  const args = subcommand ? [...splitCliArgs(subcommand), '--help'] : ['--help'];
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      env: getAugmentedEnv(),
      timeout: 15000,
      maxBuffer: 2 * 1024 * 1024
    });
    return {
      bin,
      output: (stdout || stderr || '').trim()
    };
  } catch (err) {
    const combined = `${err.stdout || ''}\n${err.stderr || ''}`.trim();
    if (combined) {
      return { bin, output: combined };
    }
    throw new Error(`执行 ${bin} --help 失败：${err.message}`);
  }
}

function splitCliArgs(raw) {
  if (!raw || !raw.trim()) return [];
  const matches = raw.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
  return matches.map((token) => token.replace(/^(['"])(.*)\1$/, '$2'));
}

function extractVideoArtifactFromOutput(text) {
  const str = String(text || '');
  const localMatch = str.match(/(\/[^\s"'<>`]+?\.(?:mp4|mov))/i);
  if (localMatch) {
    return { type: 'file', value: localMatch[1] };
  }
  const urlMatches = [...str.matchAll(/(https?:\/\/[^\s"'<>`]+)/gi)].map((m) => m[1].replace(/[),.;]+$/, ''));
  for (const url of urlMatches) {
    if (/\/member\/|subscription|pricing|login|docs\//i.test(url)) continue;
    if (/\.(?:mp4|mov)(?:\?|$)|tos-|v\d+-|video/i.test(url)) {
      return { type: 'url', value: url };
    }
  }
  return null;
}

function buildDoubaoAgentPrompt({ model, ratio, resolution, duration, imagePath, targetOutputPath, prompt }) {
  const lines = [
    '请调用你的视频生成功能生成一段短视频，并将生成的 MP4 文件保存到指定的本地路径：',
    `- 视频模型：${model}`,
    `- 画面比例：${ratio === 'auto' ? '自动' : ratio}`,
    `- 视频时长：${duration}秒`
  ];
  if (resolution) {
    lines.push(`- 视频分辨率：${resolution}`);
  }
  if (imagePath) {
    lines.push(`- 首帧参考图本地路径：${imagePath}（已预先压缩为轻量 JPG 放在当前工作目录内，请直接上传并使用该图片作为视频首帧进行图生视频）`);
  }
  lines.push(`- 目标输出 MP4 路径：${targetOutputPath}`);
  lines.push('');
  lines.push('分镜视频提示词：');
  lines.push(prompt.trim());
  lines.push('');
  lines.push('执行要求：');
  lines.push('1. 直接执行视频生成，不要向我反问确认。');
  lines.push(`2. 视频生成完成后，请将其保存或下载到：${targetOutputPath}`);
  lines.push('3. 回复最后请明确输出最终本地 MP4 的完整路径（或可下载的视频 URL）。');
  return lines.join('\n');
}

function extractTextFromJsonNode(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) {
    return node.map(extractTextFromJsonNode).filter(Boolean).join('');
  }
  if (typeof node === 'object') {
    if (typeof node.text === 'string') return node.text;
    if (typeof node.delta === 'string') return node.delta;
    if (node.delta && typeof node.delta === 'object' && typeof node.delta.text === 'string') {
      return node.delta.text;
    }
    if (node.event && typeof node.event === 'object') return extractTextFromJsonNode(node.event);
    if (typeof node.content === 'string') return node.content;
    if (Array.isArray(node.content)) return extractTextFromJsonNode(node.content);
    if (node.message) return extractTextFromJsonNode(node.message);
    if (node.result) return extractTextFromJsonNode(node.result);
    if (typeof node.output === 'string') return node.output;
  }
  return '';
}

function formatToolProgressChinese(toolName, toolInput) {
  const name = String(toolName || '').toLowerCase();
  const cmd = typeof toolInput === 'object' && toolInput ? String(toolInput.command || toolInput.cmd || '') : '';
  const inputStr = typeof toolInput === 'string' ? toolInput : JSON.stringify(toolInput || '');

  if (/sleep|poll|status|query_task|get_task|check_task/i.test(name) || /\bsleep\b|status|poll|task_id|query/i.test(cmd)) {
    return '🎬 豆包云端渲染视频中，正在等待进度…';
  }
  if (/upload/i.test(name)) {
    return '📤 正在上传首帧参考图…';
  }
  if (/video|seedance|gen_video|create_video/i.test(name)) {
    return '🎬 正在提交豆包视频生成任务…';
  }
  if (/skill/i.test(inputStr) || /^(glob|grep|read|list|search|find)$/i.test(name)) {
    return '📖 正在读取视频生成技能与配置…';
  }
  if (/^(bash|shell|exec|terminal|command)$/i.test(name)) {
    if (/\b(curl|wget)\b|download/i.test(cmd)) {
      return '⬇️ 正在下载生成的 MP4 文件…';
    }
    if (/\b(sips|ffmpeg)\b/i.test(cmd)) {
      return '🖼 正在预处理首帧参考图…';
    }
    return '⏳ 正在执行后台等待或本地命令…';
  }
  return `🛠 正在执行步骤（${toolName || 'tool'}）…`;
}

function parseDoubaoStreamLine(rawLine) {
  const line = String(rawLine || '').trim();
  if (!line) return null;
  // 过滤豆包 CLI 底层 SSE / 设备调试日志
  if (line.startsWith('[cli-chat]')) return null;

  if (line.startsWith('{') && line.endsWith('}')) {
    try {
      const obj = JSON.parse(line);
      const type = String(obj.type || '').toLowerCase();

      if ((type === 'session' || (type === 'system' && obj.subtype === 'init')) && obj.session_id) {
        return { stage: 'session', progressMsg: `🔗 已连接豆包会话（${String(obj.session_id).slice(-6)}）`, text: '' };
      }

      if (type === 'stream_event') {
        const deltaText = obj.event?.delta?.text;
        if (typeof deltaText === 'string' && deltaText) {
          return { stage: 'delta', deltaText, progressMsg: '', text: '' };
        }
        return null;
      }

      if (type === 'assistant') {
        const blocks = Array.isArray(obj.message?.content) ? obj.message.content : [];
        const toolBlock = blocks.find((b) => b?.type === 'tool_use');
        if (toolBlock) {
          return {
            stage: 'tool',
            progressMsg: formatToolProgressChinese(toolBlock.name, toolBlock.input),
            text: ''
          };
        }
        const textBlocks = blocks.filter((b) => b?.type === 'text' && b.text).map((b) => b.text).join('\n').trim();
        if (textBlocks) {
          return {
            stage: 'output',
            progressMsg: `💬 ${textBlocks.replace(/\s+/g, ' ').slice(0, 120)}`,
            text: textBlocks
          };
        }
        return null;
      }

      if (type === 'user') {
        const blocks = Array.isArray(obj.message?.content) ? obj.message.content : [];
        const rawRes = blocks.map((b) => extractTextFromJsonNode(b?.content || '')).join(' ').trim();
        if (/Uploaded\s+\d+\s+file/i.test(rawRes)) {
          return { stage: 'upload', progressMsg: '✅ 首帧参考图上传成功', text: '' };
        }
        if (/Failed to upload/i.test(rawRes)) {
          return { stage: 'upload', progressMsg: '⚠️ 首帧图上传失败，正在重试…', text: '' };
        }
        return null;
      }

      if (type === 'result') {
        const resText = extractTextFromJsonNode(obj.result || '').trim();
        return {
          stage: 'result',
          progressMsg: resText ? `📌 ${resText.replace(/\s+/g, ' ').slice(0, 120)}` : '',
          text: resText
        };
      }

      if (type.includes('error') || obj.error) {
        const errText =
          typeof obj.error === 'string'
            ? obj.error
            : obj.error?.message || obj.message || JSON.stringify(obj.error || obj);
        return {
          stage: 'error',
          progressMsg: `⚠️ ${String(errText).slice(0, 120)}`,
          text: String(errText)
        };
      }

      return null;
    } catch {
      // fall through as plain text
    }
  }
  return {
    stage: 'log',
    progressMsg: line.slice(0, 110),
    text: line
  };
}

/**
 * 将首帧参考图预先转成轻量 JPG 放入工作目录，避免豆包 CLI 上传大 PNG 或跨目录路径时多次重试失败
 */
async function stageFirstFrameInWorkspace(srcImagePath, videosDir, safePrefix) {
  if (!srcImagePath) return { stagedPath: '', cleanup: async () => {} };
  const stagedPath = path.join(videosDir, `_ref_${safePrefix}_${crypto.randomBytes(2).toString('hex')}.jpg`);
  try {
    await execFileAsync(
      '/usr/bin/sips',
      ['-s', 'format', 'jpeg', '-s', 'formatOptions', '88', srcImagePath, '--out', stagedPath],
      { timeout: 15000 }
    );
    await fs.access(stagedPath);
    return {
      stagedPath,
      cleanup: async () => {
        await fs.unlink(stagedPath).catch(() => {});
      }
    };
  } catch {
    try {
      const ext = path.extname(srcImagePath) || '.png';
      const fallbackPath = path.join(videosDir, `_ref_${safePrefix}_${crypto.randomBytes(2).toString('hex')}${ext}`);
      await fs.copyFile(srcImagePath, fallbackPath);
      return {
        stagedPath: fallbackPath,
        cleanup: async () => {
          await fs.unlink(fallbackPath).catch(() => {});
        }
      };
    } catch {
      return { stagedPath: srcImagePath, cleanup: async () => {} };
    }
  }
}

/**
 * 调用本机豆包 CLI（`doubao -C <dir> --permission-mode always_allow --output-format stream-json -p -`）生成单镜头视频
 * 支持实时进度回调 onProgress 与自动识别额度耗尽错误
 */
export async function generateVideoWithDoubaoCli({
  prompt,
  imagePath = '',
  model = 'Seedance 2.0 Mini',
  ratio = '9:16',
  resolution = 'auto',
  duration = 6,
  commandPath = '',
  argsTemplate = '',
  timeoutSec = 600,
  accountHome = '',
  accountName = '',
  outputsDir,
  saveDir = '',
  prefix = 'shot',
  onProgress = null,
  onSpawn = null
}) {
  if (!prompt || !prompt.trim()) {
    throw new Error('视频生成提示词不能为空');
  }

  const bin = await findDoubaoPath(commandPath);
  if (!bin) {
    throw new Error(`未找到豆包 CLI（${commandPath || 'doubao'}），请在「模型配置」中检查豆包 CLI 路径`);
  }

  const clampedDuration = Math.min(15, Math.max(4, Math.round(Number(duration) || 6)));
  const validRatios = new Set(['auto', '3:4', '4:3', '9:16', '16:9', '1:1', '21:9']);
  const safeRatio = validRatios.has(ratio) ? ratio : '9:16';
  const isMiniOrFast = /(?:mini|fast)/i.test(String(model || ''));
  const validRes = new Set(['480p', '720p', '1080p']);
  const safeResolution = !isMiniOrFast && validRes.has(resolution) ? resolution : '';

  const customRoot = expandUserPath(saveDir);
  const videosDir = customRoot ? path.join(customRoot, 'videos') : path.join(outputsDir, 'videos');
  await fs.mkdir(videosDir, { recursive: true });

  const safePrefix = String(prefix || 'shot').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'shot';
  const filename = `doubao_${Date.now()}_${safePrefix}_${crypto.randomBytes(3).toString('hex')}.mp4`;
  const targetOutputPath = path.join(videosDir, filename);

  const { stagedPath: effectiveImagePath, cleanup: cleanupStagedImage } = await stageFirstFrameInWorkspace(
    imagePath,
    videosDir,
    safePrefix
  );

  try {
    const agentPrompt = buildDoubaoAgentPrompt({
      model: String(model || 'Seedance 2.0 Mini').trim(),
      ratio: safeRatio,
      resolution: safeResolution,
      duration: clampedDuration,
      imagePath: effectiveImagePath,
      targetOutputPath,
      prompt
    });

    let finalArgs = [];
    let stdinPayload = null;

    if (argsTemplate && argsTemplate.trim()) {
      const rawTokens = splitCliArgs(argsTemplate.trim());
      const vars = {
        '{model}': String(model || 'Seedance 2.0 Mini').trim(),
        '{ratio}': safeRatio,
        '{resolution}': safeResolution,
        '{duration}': String(clampedDuration),
        '{duration_s}': `${clampedDuration}s`,
        '{prompt}': prompt.trim(),
        '{agent_prompt}': agentPrompt,
        '{image}': effectiveImagePath || '',
        '{output}': targetOutputPath,
        '{output_dir}': videosDir
      };
      for (let i = 0; i < rawTokens.length; i++) {
        const tok = rawTokens[i];
        const nextTok = rawTokens[i + 1];
        if (!effectiveImagePath && nextTok === '{image}' && tok.startsWith('-')) {
          i += 1;
          continue;
        }
        if (!effectiveImagePath && tok === '{image}') continue;
        if (!safeResolution && nextTok === '{resolution}' && tok.startsWith('-')) {
          i += 1;
          continue;
        }
        if (!safeResolution && tok === '{resolution}') continue;
        let replaced = tok;
        for (const [k, v] of Object.entries(vars)) {
          if (replaced.includes(k)) replaced = replaced.split(k).join(v);
        }
        finalArgs.push(replaced);
      }
      if (finalArgs.includes('-')) {
        stdinPayload = agentPrompt;
      }
    } else {
      finalArgs = ['-C', videosDir, '--permission-mode', 'always_allow', '--output-format', 'stream-json', '-p', '-'];
      stdinPayload = agentPrompt;
    }

    const maxMs = Math.min(1800, Math.max(30, Number(timeoutSec) || 600)) * 1000;
    const startedAt = Date.now();
    const emitProgress = (stage, message) => {
      if (typeof onProgress === 'function' && message) {
        onProgress({
          stage,
          message,
          elapsedSec: Math.floor((Date.now() - startedAt) / 1000)
        });
      }
    };

    emitProgress('start', `▶ 已启动豆包 CLI（${model} · ${safeRatio} · ${clampedDuration}s）…`);

    const { stdout, stderr, extractedText } = await new Promise((resolve, reject) => {
      const child = spawn(bin, finalArgs, {
        cwd: videosDir,
        env: getAugmentedEnv(accountHome),
        stdio: [stdinPayload !== null ? 'pipe' : 'ignore', 'pipe', 'pipe']
      });
      if (typeof onSpawn === 'function') onSpawn(child);

      let outBuf = '';
      let errBuf = '';
      let outLineCarry = '';
      let errLineCarry = '';
      let deltaCarry = '';
      let extractedChunks = [];
      let settled = false;

      const flushDeltaCarry = (force = false) => {
        if (!deltaCarry) return;
        const clean = deltaCarry.replace(/\s+/g, ' ').trim();
        if (force || /[\n。！？]$/.test(deltaCarry) || clean.length >= 60) {
          if (clean) {
            emitProgress('output', `💬 ${clean.slice(0, 120)}`);
          }
          deltaCarry = '';
        }
      };

      const processLines = (chunkStr, isErr) => {
        const combined = (isErr ? errLineCarry : outLineCarry) + chunkStr;
        const parts = combined.split(/\r?\n/);
        const carry = parts.pop() || '';
        if (isErr) errLineCarry = carry;
        else outLineCarry = carry;

        for (const line of parts) {
          const parsed = parseDoubaoStreamLine(line);
          if (!parsed) continue;
          if (parsed.stage === 'delta' && parsed.deltaText) {
            deltaCarry += parsed.deltaText;
            flushDeltaCarry(false);
            continue;
          }
          flushDeltaCarry(true);
          if (parsed.text) extractedChunks.push(parsed.text);
          if (parsed.progressMsg) {
            emitProgress(parsed.stage, parsed.progressMsg);
          }
        }
      };

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.kill('SIGTERM');
          const tail = (extractedChunks.join('\n') || errBuf || outBuf).trim().slice(-300);
          reject(new Error(`豆包 CLI 生成视频超时（超过 ${Math.round(maxMs / 1000)} 秒）${tail ? `：${tail}` : ''}`));
        }
      }, maxMs);

      child.stdout.on('data', (chunk) => {
        const s = chunk.toString('utf8');
        outBuf += s;
        processLines(s, false);
        if (s.trim()) console.log(`[Doubao CLI${accountName ? `:${accountName}` : ''}]`, s.trim().slice(0, 220));
      });
      child.stderr.on('data', (chunk) => {
        const s = chunk.toString('utf8');
        errBuf += s;
        processLines(s, true);
        if (s.trim()) console.log(`[Doubao CLI stderr${accountName ? `:${accountName}` : ''}]`, s.trim().slice(0, 220));
      });
      child.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`启动豆包 CLI 失败：${err.message}`));
        }
      });
      child.on('close', (code) => {
        if (outLineCarry.trim()) processLines('\n', false);
        if (errLineCarry.trim()) processLines('\n', true);
        flushDeltaCarry(true);
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const joinedExtracted = extractedChunks.join('\n').trim();
        if (code !== 0) {
          const detail = (joinedExtracted || errBuf || outBuf).trim().slice(-500);
          const quota = detectQuotaExhausted(detail);
          if (quota.exhausted) {
            const qErr = new Error(
              `账号「${accountName || '当前账号'}」豆包视频生成额度已用完${quota.resetHint ? `（${quota.resetHint}）` : ''}`
            );
            qErr.code = 'QUOTA_EXHAUSTED';
            qErr.resetHint = quota.resetHint;
            reject(qErr);
            return;
          }
          if (/未登录|login|auth/i.test(detail)) {
            const aErr = new Error(`账号「${accountName || '当前账号'}」尚未登录，请在「豆包多账号管理」扫码登录。`);
            aErr.code = 'NOT_LOGGED_IN';
            reject(aErr);
          } else {
            reject(new Error(`豆包 CLI 退出异常 (code ${code})：${detail || '无输出'}`));
          }
        } else {
          resolve({ stdout: outBuf, stderr: errBuf, extractedText: joinedExtracted });
        }
      });

      if (stdinPayload !== null && child.stdin) {
        child.stdin.write(stdinPayload, 'utf8');
        child.stdin.end();
      }
    });

    emitProgress('verify', '豆包 CLI 已返回，正在校验本地 MP4 文件…');

    const rawCombinedOutput = `${extractedText}\n${stdout}\n${stderr}`.trim();
    const earlyQuota = detectQuotaExhausted(rawCombinedOutput);
    if (earlyQuota.exhausted) {
      const qErr = new Error(
        `账号「${accountName || '当前账号'}」豆包视频生成额度已用完${earlyQuota.resetHint ? `（${earlyQuota.resetHint}）` : ''}`
      );
      qErr.code = 'QUOTA_EXHAUSTED';
      qErr.resetHint = earlyQuota.resetHint;
      throw qErr;
    }

    // 1. 检查目标路径是否已由 CLI 写入
    let finalPath = '';
    try {
      const st = await fs.stat(targetOutputPath);
      if (st.isFile() && st.size > 0) {
        finalPath = targetOutputPath;
      }
    } catch {
      // continue
    }

    // 2. 尝试从 stdout/stderr 提取本地 mp4 路径或下载 URL
    if (!finalPath) {
      const found = extractVideoArtifactFromOutput(`${extractedText}\n${stdout}\n${stderr}`);
      if (found?.type === 'file') {
        try {
          await fs.access(found.value);
          if (path.resolve(found.value) !== path.resolve(targetOutputPath)) {
            await fs.copyFile(found.value, targetOutputPath);
          }
          finalPath = targetOutputPath;
        } catch {
          // continue
        }
      } else if (found?.type === 'url') {
        emitProgress('download', '正在下载豆包生成的 MP4 视频…');
        const resp = await fetch(found.value);
        if (!resp.ok) throw new Error(`下载豆包生成的视频失败 (${resp.status})`);
        const contentType = String(resp.headers.get('content-type') || '').toLowerCase();
        if (contentType.includes('text/') || contentType.includes('application/json')) {
          throw new Error(`豆包返回的链接不是有效视频（${contentType}）`);
        }
        const buf = Buffer.from(await resp.arrayBuffer());
        if (buf.length < 1024 || (!buf.subarray(0, 64).includes(Buffer.from('ftyp')) && !contentType.includes('video/'))) {
          throw new Error('下载的文件不是有效的 MP4 视频，已跳过保存');
        }
        await fs.writeFile(targetOutputPath, buf);
        finalPath = targetOutputPath;
      }
    }

    // 3. 检查 videosDir 中本次调用期间新生成的最新 mp4
    if (!finalPath) {
      try {
        const entries = await fs.readdir(videosDir);
        let newest = null;
        for (const name of entries) {
          if (!name.toLowerCase().endsWith('.mp4')) continue;
          const p = path.join(videosDir, name);
          const st = await fs.stat(p);
          if (st.mtimeMs >= startedAt - 2000 && (!newest || st.mtimeMs > newest.mtimeMs)) {
            newest = { path: p, name, mtimeMs: st.mtimeMs };
          }
        }
        if (newest) finalPath = newest.path;
      } catch {
        // continue
      }
    }

    if (!finalPath) {
      const combined = `${extractedText}\n${stdout}\n${stderr}`.trim();
      const quota = detectQuotaExhausted(combined);
      if (quota.exhausted) {
        const qErr = new Error(
          `账号「${accountName || '当前账号'}」豆包视频生成额度已用完${quota.resetHint ? `（${quota.resetHint}）` : ''}`
        );
        qErr.code = 'QUOTA_EXHAUSTED';
        qErr.resetHint = quota.resetHint;
        throw qErr;
      }
      throw new Error(`豆包 CLI 已完成但未找到生成的 MP4 文件。豆包回复：${(extractedText || combined).slice(-400)}`);
    }

    const finalFilename = path.basename(finalPath);
    const videoUrl = customRoot
      ? `/api/media?path=${encodeURIComponent(finalPath)}`
      : `/outputs/videos/${finalFilename}`;

    return {
      filename: finalFilename,
      localPath: finalPath,
      videoUrl,
      model,
      ratio: safeRatio,
      resolution: safeResolution,
      duration: clampedDuration
    };
  } finally {
    await cleanupStagedImage();
  }
}
