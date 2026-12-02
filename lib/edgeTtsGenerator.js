import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { expandUserPath } from './imageGenerator.js';

const execFileAsync = promisify(execFile);

function getAugmentedEnv() {
  const home = os.homedir();
  const extraPaths = [
    path.dirname(process.execPath),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.local/bin'),
    path.join(home, 'Library/Python/3.9/bin'),
    path.join(home, 'Library/Python/3.10/bin'),
    path.join(home, 'Library/Python/3.11/bin'),
    path.join(home, 'Library/Python/3.12/bin'),
    path.join(home, 'Library/Python/3.13/bin')
  ];
  const currentPath = process.env.PATH || '';
  const merged = [...new Set([...extraPaths, ...currentPath.split(':').filter(Boolean)])].join(':');
  return { ...process.env, PATH: merged };
}

import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

/**
 * 探测本机可用的 edge-tts 命令（优先使用项目内置 .venv/bin/edge-tts，其次系统全局安装）
 */
export async function findEdgeTtsCommand() {
  const env = getAugmentedEnv();
  const home = os.homedir();
  const binCandidates = [
    path.join(PROJECT_ROOT, '.venv/bin/edge-tts'),
    '/opt/homebrew/bin/edge-tts',
    '/usr/local/bin/edge-tts',
    path.join(home, '.local/bin/edge-tts'),
    path.join(home, 'Library/Python/3.9/bin/edge-tts'),
    path.join(home, 'Library/Python/3.10/bin/edge-tts'),
    path.join(home, 'Library/Python/3.11/bin/edge-tts'),
    path.join(home, 'Library/Python/3.12/bin/edge-tts'),
    path.join(home, 'Library/Python/3.13/bin/edge-tts'),
    'edge-tts'
  ];

  for (const bin of [...new Set(binCandidates)]) {
    try {
      await execFileAsync(bin, ['--version'], { env, timeout: 4000 });
      return { cmd: bin, baseArgs: [] };
    } catch {
      // continue
    }
  }

  for (const py of ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3', 'python3']) {
    try {
      await execFileAsync(py, ['-m', 'edge_tts', '--version'], { env, timeout: 4000 });
      return { cmd: py, baseArgs: ['-m', 'edge_tts'] };
    } catch {
      // continue
    }
  }

  return null;
}

async function probeAudioDuration(audioPath) {
  const candidates = ['/opt/homebrew/bin/ffprobe', '/usr/local/bin/ffprobe', 'ffprobe'];
  for (const bin of candidates) {
    try {
      const { stdout } = await execFileAsync(
        bin,
        ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', audioPath],
        { timeout: 5000 }
      );
      const sec = Number(stdout.trim());
      if (Number.isFinite(sec) && sec > 0) return Number(sec.toFixed(2));
    } catch {
      // continue
    }
  }
  return 0;
}

function formatRate(ratePercent) {
  const n = Math.min(50, Math.max(-50, Math.round(Number(ratePercent) || 0)));
  return `${n >= 0 ? '+' : ''}${n}%`;
}

function formatPitch(pitchHz) {
  const n = Math.min(30, Math.max(-30, Math.round(Number(pitchHz) || 0)));
  return `${n >= 0 ? '+' : ''}${n}Hz`;
}

/**
 * 调用免费 Edge TTS 生成统一配音 MP3 + SRT 字幕
 */
export async function generateEdgeTts({
  text,
  voice = 'zh-CN-XiaoxiaoNeural',
  rate = 0,
  pitch = 0,
  outputsDir,
  saveDir = '',
  prefix = 'voiceover'
}) {
  const cleanText = String(text || '').trim();
  if (!cleanText) {
    throw new Error('请输入要合成配音的口播文案');
  }

  const found = await findEdgeTtsCommand();
  if (!found) {
    throw new Error(
      '未检测到本机 edge-tts，请先在终端运行一次安装命令：pip3 install edge-tts（或 pipx install edge-tts），安装完成后即可免费使用。'
    );
  }

  const customRoot = expandUserPath(saveDir);
  const audioDir = customRoot ? path.join(customRoot, 'audio') : path.join(outputsDir, 'audio');
  await fs.mkdir(audioDir, { recursive: true });

  const safePrefix = String(prefix || 'voiceover').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'voiceover';
  const baseName = `${Date.now()}_${safePrefix}_${crypto.randomBytes(3).toString('hex')}`;
  const mp3Filename = `${baseName}.mp3`;
  const srtFilename = `${baseName}.srt`;
  const mp3Path = path.join(audioDir, mp3Filename);
  const srtPath = path.join(audioDir, srtFilename);

  const rateStr = formatRate(rate);
  const pitchStr = formatPitch(pitch);
  const voiceStr = String(voice || 'zh-CN-XiaoxiaoNeural').trim();

  const args = [
    ...found.baseArgs,
    '--voice', voiceStr,
    `--rate=${rateStr}`,
    `--pitch=${pitchStr}`,
    '--text', cleanText,
    '--write-media', mp3Path,
    '--write-subtitles', srtPath
  ];

  try {
    await execFileAsync(found.cmd, args, {
      env: getAugmentedEnv(),
      timeout: 60000,
      maxBuffer: 5 * 1024 * 1024
    });
  } catch (err) {
    const detail = String(err?.stderr || err?.stdout || err?.message || '').trim().slice(-300);
    throw new Error(`Edge TTS 合成失败：${detail || '请检查网络连接或重试'}`);
  }

  const stat = await fs.stat(mp3Path).catch(() => null);
  if (!stat || stat.size === 0) {
    throw new Error('Edge TTS 未生成有效音频文件');
  }

  const durationSec = await probeAudioDuration(mp3Path);
  const audioUrl = customRoot
    ? `/api/media?path=${encodeURIComponent(mp3Path)}`
    : `/outputs/audio/${mp3Filename}`;

  let srtUrl = '';
  try {
    const srtStat = await fs.stat(srtPath);
    if (srtStat.size > 0) {
      srtUrl = customRoot
        ? `/api/media?path=${encodeURIComponent(srtPath)}`
        : `/outputs/audio/${srtFilename}`;
    }
  } catch {
    // optional srt
  }

  return {
    filename: mp3Filename,
    localPath: mp3Path,
    audioUrl,
    srtPath: srtUrl ? srtPath : '',
    srtUrl,
    durationSec,
    voice: voiceStr,
    rate: rateStr,
    pitch: pitchStr
  };
}
