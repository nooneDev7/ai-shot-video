import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const execFileAsync = promisify(execFile);

let cachedFfmpegPath = null;

function expandUserPath(dirPath) {
  const raw = String(dirPath || '').trim();
  if (!raw) return '';
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/')) return path.join(os.homedir(), raw.slice(2));
  return path.resolve(raw);
}

export async function findFfmpegPath() {
  if (cachedFfmpegPath !== null) return cachedFfmpegPath;

  const candidates = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', 'ffmpeg'];
  for (const bin of candidates) {
    try {
      await execFileAsync(bin, ['-version']);
      cachedFfmpegPath = bin;
      return bin;
    } catch {
      // continue
    }
  }
  cachedFfmpegPath = '';
  return '';
}

async function requireFfmpeg() {
  const ffmpeg = await findFfmpegPath();
  if (!ffmpeg) throw new Error('未检测到本地 ffmpeg，请先安装 ffmpeg（例如 brew install ffmpeg）');
  return ffmpeg;
}

function buildMotionFilter(motion, width, height, fps, durationSec) {
  const frames = Math.max(fps, Math.round(durationSec * fps));
  // 3 倍超采样（上限 2160 宽）可显著消除 ffmpeg zoompan 慢速推镜时的亚像素抖动
  const scaleFactor = width <= 720 ? 3 : 2;
  const hiW = Math.round(width * scaleFactor);
  const hiH = Math.round(height * scaleFactor);
  const baseScale = `scale=${hiW}:${hiH}:force_original_aspect_ratio=increase,crop=${hiW}:${hiH},setsar=1`;

  switch (motion) {
    case 'zoom_out':
      return `${baseScale},zoompan=z='max(1.0,1.06-0.06*on/${frames})':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${width}x${height}:fps=${fps}`;
    case 'pan_left':
      return `${baseScale},zoompan=z='1.06':x='(iw-iw/zoom)*(1-on/${frames})':y='ih/2-(ih/zoom/2)':d=${frames}:s=${width}x${height}:fps=${fps}`;
    case 'pan_right':
      return `${baseScale},zoompan=z='1.06':x='(iw-iw/zoom)*(on/${frames})':y='ih/2-(ih/zoom/2)':d=${frames}:s=${width}x${height}:fps=${fps}`;
    case 'static':
      return `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1`;
    case 'zoom_in':
    default:
      return `${baseScale},zoompan=z='min(1.06,1.0+0.06*on/${frames})':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${width}x${height}:fps=${fps}`;
  }
}

async function probeVideoSize(videoPath) {
  const candidates = ['/opt/homebrew/bin/ffprobe', '/usr/local/bin/ffprobe', 'ffprobe'];
  for (const bin of candidates) {
    try {
      const { stdout } = await execFileAsync(
        bin,
        ['-v', 'error', '-select_streams', 'v:0', '-read_intervals', '%+#1', '-show_entries',
          'stream=width,height:stream_side_data=rotation:frame_side_data=rotation', '-of', 'json', videoPath],
        { timeout: 5000 }
      );
      const { streams, frames } = JSON.parse(stdout);
      const stream = streams?.[0];
      if (stream?.width > 0 && stream.height > 0) {
        const orientation = [...(stream.side_data_list || []), ...(frames?.[0]?.side_data_list || [])]
          .find((data) => Number.isFinite(data.rotation));
        if (Math.abs(orientation?.rotation) % 180 === 90) {
          return { width: stream.height, height: stream.width };
        }
        return { width: stream.width, height: stream.height };
      }
    } catch {
      // continue
    }
  }
  return null;
}

async function probeHasAudio(videoPath) {
  const candidates = ['/opt/homebrew/bin/ffprobe', '/usr/local/bin/ffprobe', 'ffprobe'];
  for (const bin of candidates) {
    try {
      const { stdout } = await execFileAsync(
        bin,
        ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', videoPath],
        { timeout: 5000 }
      );
      return stdout.trim().includes('audio');
    } catch {
      // continue
    }
  }
  return false;
}

async function probeDuration(videoPath) {
  const candidates = ['/opt/homebrew/bin/ffprobe', '/usr/local/bin/ffprobe', 'ffprobe'];
  for (const bin of candidates) {
    try {
      const { stdout } = await execFileAsync(
        bin,
        ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', videoPath],
        { timeout: 5000 }
      );
      const val = Number(stdout.trim());
      if (Number.isFinite(val) && val > 0) return val;
    } catch {
      // continue
    }
  }
  return 3;
}

function resolveSizeFromRatioAndTier(ratio = '9:16', tier = '720p') {
  const shortSide = tier === '1080p' ? 1080 : tier === '480p' ? 480 : 720;
  const map = {
    '9:16': [shortSide, Math.round((shortSide * 16) / 9)],
    '16:9': [Math.round((shortSide * 16) / 9), shortSide],
    '3:4': [shortSide, Math.round((shortSide * 4) / 3)],
    '4:3': [Math.round((shortSide * 4) / 3), shortSide],
    '1:1': [shortSide, shortSide],
    '21:9': [Math.round((shortSide * 21) / 9), shortSide]
  };
  const [w, h] = map[ratio] || map['9:16'];
  // 确保宽高均为偶数（libx264 yuv420p 要求）
  return { width: w % 2 === 0 ? w : w + 1, height: h % 2 === 0 ? h : h + 1 };
}

async function resolveImageSize(imagePath, ratio, tier) {
  const size = resolveSizeFromRatioAndTier(ratio, tier);
  if (ratio !== 'auto') return size;
  const source = await probeVideoSize(imagePath);
  if (!source) return size;
  const scale = Math.min(size.width, size.height) / Math.min(source.width, source.height);
  return {
    width: Math.max(2, 2 * Math.round(source.width * scale / 2)),
    height: Math.max(2, 2 * Math.round(source.height * scale / 2))
  };
}

function wrapCaptionLine(paragraph, maxUnits) {
  const lines = [];
  let line = '';
  let units = 0;
  for (const char of paragraph) {
    // 汉字按一字宽排版，窄拉丁字母和空格可共享行宽。
    const advance = /[a-z0-9 .,;:!'|·]/.test(char) && char !== 'm' && char !== 'w' ? 0.7 : 1;
    if (line && units + advance > maxUnits) {
      lines.push(line);
      line = '';
      units = 0;
    }
    line += char;
    units += advance;
  }
  lines.push(line);
  return lines;
}

async function captionFilters(caption, width, height, workDir) {
  if (typeof caption !== 'string' || caption.length > 200) throw new Error('顶部文案最多可输入 200 个字符');
  const text = caption.replace(/\r\n?/g, '\n').trim();
  if (!text) return [];
  const shortSide = Math.min(width, height);
  const paragraphs = text.split('\n');
  const minSize = Math.max(8, Math.round(shortSide * 0.018));
  const font = process.platform === 'darwin' ? 'Songti SC'
    : process.platform === 'win32' ? 'Noto Serif CJK SC,SimSun' : 'Noto Serif CJK SC,Source Han Serif SC,serif';
  let lines = [];
  let blockHeight = 0;
  for (let bodySize = Math.max(12, Math.round(shortSide * 0.062)); bodySize >= minSize; bodySize--) {
    lines = [];
    blockHeight = 0;
    for (const [index, paragraph] of paragraphs.entries()) {
      const isTitle = index === 0;
      const size = isTitle ? Math.round(bodySize * 1.48) : bodySize;
      for (const line of wrapCaptionLine(paragraph, width * 0.90 / size)) {
        lines.push({ text: line, size, y: blockHeight, weight: isTitle ? 'black' : 'bold' });
        blockHeight += Math.ceil(size * 1.32);
      }
    }
    if (blockHeight <= height * 0.34) break;
  }
  if (blockHeight > height * 0.34) throw new Error('顶部留白无法容纳这些文字，请减少换行或缩短文案');
  const top = Math.round(height * 0.22 - blockHeight / 2);
  const filters = [];
  for (const [i, line] of lines.entries()) {
    if (!line.text.trim()) continue;
    const file = `caption_${i}.txt`;
    await fs.writeFile(path.join(workDir, file), line.text);
    // drawtext 通过 fontfile 解析 Fontconfig 描述，以选中字体集合里的指定字重。
    const fontPattern = `${font}\\:weight=${line.weight}`;
    filters.push(`drawtext=fontfile='${fontPattern}':textfile=${file}:expansion=none:fontsize=${line.size}` +
      `:fontcolor=0x503C29:x=(w-tw)/2:y=${top + line.y}`);
  }
  return filters;
}

async function buildImageFilters({ shot, width, height, fps, durationSec, workDir }) {
  const filters = [
    'trim=end_frame=1', 'setpts=PTS-STARTPTS',
    buildMotionFilter(shot.cameraMotion, width, height, fps, durationSec),
    ...await captionFilters(shot.staticCaption ?? '', width, height, workDir)
  ];
  if (shot.cameraMotion === 'static') {
    // 只复制首帧，让动图也能作为完全静止的分镜。zoompan 本身会生成所需帧数。
    filters.push(`loop=loop=-1:size=1:start=0,settb=1/${fps},setpts=N,fps=${fps}`);
  }
  return filters.join(',');
}

async function runImageFfmpeg(ffmpeg, args, workDir) {
  try {
    return await execFileAsync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
      cwd: workDir, encoding: 'buffer', maxBuffer: 32 * 1024 * 1024
    });
  } catch (err) {
    if (/No such filter.*drawtext/i.test(err.stderr || '')) {
      throw new Error('当前 FFmpeg 缺少 drawtext 滤镜，请安装支持文字绘制的 FFmpeg 后重试');
    }
    throw err;
  }
}

async function encodeImageClip({ ffmpeg, shot, width, height, fps, silentTrack, workDir, clipPath }) {
  const durationSec = Math.min(15, Math.max(1, Number(shot.durationSec) || 3));
  const vf = await buildImageFilters({ shot, width, height, fps, durationSec, workDir });
  await runImageFfmpeg(ffmpeg, [
    '-i', path.resolve(shot.localImagePath),
    ...(silentTrack ? ['-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100'] : []),
    '-t', String(durationSec), '-map', '0:v:0', '-vf', vf,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', String(fps),
    ...(silentTrack ? ['-map', '1:a:0', '-c:a', 'aac', '-b:a', '192k'] : ['-an']),
    '-movflags', '+faststart', path.resolve(clipPath)
  ], workDir);
  return durationSec;
}

export async function renderStaticShotPreview({
  localImagePath, staticCaption = '', durationSec = 3, cameraMotion = 'static', ratio = '9:16', resolution = '720p'
}) {
  const ffmpeg = await requireFfmpeg();
  const { width, height } = await resolveImageSize(localImagePath, ratio, resolution);
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'shot-preview-'));
  try {
    const vf = await buildImageFilters({ shot: { staticCaption, cameraMotion }, width, height, fps: 24, durationSec, workDir });
    const { stdout } = await runImageFfmpeg(ffmpeg, [
      '-i', path.resolve(localImagePath), '-map', '0:v:0', '-vf', vf + ',format=yuv420p',
      '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1'
    ], workDir);
    return stdout;
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
  }
}

export async function renderStaticShotVideo({
  localImagePath, staticCaption = '', durationSec = 3, cameraMotion = 'static',
  ratio = '9:16', resolution = '720p', outputsDir, saveDir = '', prefix = 'shot'
}) {
  const ffmpeg = await requireFfmpeg();
  const { width, height } = await resolveImageSize(localImagePath, ratio, resolution);
  const customRoot = expandUserPath(saveDir);
  const videosDir = path.join(customRoot || outputsDir, 'videos');
  const safePrefix = String(prefix).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'shot';
  const filename = `static_${Date.now()}_${safePrefix}_${crypto.randomBytes(3).toString('hex')}.mp4`;
  const localPath = path.join(videosDir, filename);
  await fs.mkdir(videosDir, { recursive: true });
  const workDir = await fs.mkdtemp(path.join(videosDir, '.static-'));
  try {
    const clipPath = path.join(workDir, 'clip.mp4');
    const seconds = await encodeImageClip({
      ffmpeg, shot: { localImagePath, staticCaption, durationSec, cameraMotion },
      width, height, fps: 24, silentTrack: false, workDir, clipPath
    });
    await fs.rename(clipPath, localPath);
    return {
      filename, localPath, durationSec: seconds, resolution: `${width}x${height}`,
      videoUrl: customRoot ? `/api/media?path=${encodeURIComponent(localPath)}` : `/outputs/videos/${filename}`
    };
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
  }
}

/**
 * 将已生成的分镜视频片段（豆包 CLI 生成）或分镜首帧图片统一合成为 MP4 短视频
 * - 若传入 audioLocalPath（勾选 Edge TTS）：静音分镜原声并合入统一配音
 * - 若未传入 audioLocalPath（不选 Edge TTS）：保留各分镜视频原声，静态图自动补齐等长静音轨以便无缝拼接
 */
export async function renderShortVideo({
  shots,
  resolution = 'auto',
  fallbackRatio = '9:16',
  fallbackTier = '720p',
  fps = 24,
  outputsDir,
  saveDir = '',
  audioLocalPath = '',
  transition = 'fade',
  transitionDuration = 0.5
}) {
  const ffmpeg = await requireFfmpeg();

  const validShots = shots.filter((s) => s.localVideoPath || s.localImagePath);
  if (validShots.length === 0) {
    throw new Error('至少需要 1 个已生成视频或首帧图片的分镜才能合成视频');
  }

  let hasExternalAudio = false;
  if (audioLocalPath) {
    try {
      await fs.access(audioLocalPath);
      hasExternalAudio = true;
    } catch {
      hasExternalAudio = false;
    }
  }

  let width = 720;
  let height = 1280;
  if (resolution && /^\d+x\d+$/.test(resolution)) {
    const [w, h] = resolution.split('x').map(Number);
    width = w || 720;
    height = h || 1280;
  } else {
    const firstVideoShot = validShots.find((s) => s.localVideoPath);
    const probed = firstVideoShot ? await probeVideoSize(firstVideoShot.localVideoPath) : null;
    if (probed) {
      width = probed.width;
      height = probed.height;
    } else {
      const derived = await resolveImageSize(validShots[0].localImagePath, fallbackRatio, fallbackTier);
      width = derived.width;
      height = derived.height;
    }
  }

  const jobId = `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const customRoot = expandUserPath(saveDir);
  const videosDir = customRoot ? path.join(customRoot, 'videos') : path.join(outputsDir, 'videos');
  const tempDir = path.join(outputsDir, 'tmp', jobId);
  await fs.mkdir(videosDir, { recursive: true });
  await fs.mkdir(tempDir, { recursive: true });

  const clipPaths = [];
  let keptOriginalAudioCount = 0;

  try {
    for (let i = 0; i < validShots.length; i++) {
      const shot = validShots[i];
      const clipPath = path.join(tempDir, `clip_${String(i).padStart(3, '0')}.mp4`);

      let useVideoPath = shot.localVideoPath || '';
      if (useVideoPath) {
        const validVideo = await probeVideoSize(useVideoPath);
        if (!validVideo) {
          console.warn(`[VideoRenderer] 镜头 ${i + 1} 视频文件损坏或无法解析，已自动降级为首帧图：${useVideoPath}`);
          if (shot.localImagePath) {
            useVideoPath = '';
          } else {
            throw new Error(`镜头 ${i + 1} 的视频文件已损坏（${path.basename(useVideoPath)}），请重新生成该分镜视频`);
          }
        }
      }

      if (useVideoPath) {
        const fit = shot.videoSource === 'static'
          ? `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`
          : `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}`;
        const vf = `${fit},setsar=1,fps=${fps}`;
        if (hasExternalAudio) {
          await execFileAsync(
            ffmpeg,
            [
              '-y',
              '-i', useVideoPath,
              '-vf', vf,
              '-c:v', 'libx264',
              '-pix_fmt', 'yuv420p',
              '-r', String(fps),
              '-an',
              '-movflags', '+faststart',
              clipPath
            ],
            { maxBuffer: 20 * 1024 * 1024 }
          );
        } else {
          const clipHasAudio = await probeHasAudio(shot.localVideoPath);
          if (clipHasAudio) {
            keptOriginalAudioCount += 1;
            await execFileAsync(
              ffmpeg,
              [
                '-y',
                '-i', shot.localVideoPath,
                '-vf', vf,
                '-c:v', 'libx264',
                '-pix_fmt', 'yuv420p',
                '-r', String(fps),
                '-c:a', 'aac',
                '-ar', '44100',
                '-ac', '2',
                '-b:a', '192k',
                '-movflags', '+faststart',
                clipPath
              ],
              { maxBuffer: 20 * 1024 * 1024 }
            );
          } else {
            await execFileAsync(
              ffmpeg,
              [
                '-y',
                '-i', shot.localVideoPath,
                '-f', 'lavfi',
                '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
                '-map', '0:v:0',
                '-map', '1:a:0',
                '-vf', vf,
                '-c:v', 'libx264',
                '-pix_fmt', 'yuv420p',
                '-r', String(fps),
                '-c:a', 'aac',
                '-ar', '44100',
                '-ac', '2',
                '-b:a', '192k',
                ...(shot.videoSource === 'static' ? ['-t', String(await probeDuration(useVideoPath))] : ['-shortest']),
                '-movflags', '+faststart',
                clipPath
              ],
              { maxBuffer: 20 * 1024 * 1024 }
            );
          }
        }
      } else {
        await encodeImageClip({
          ffmpeg, shot, width, height, fps, silentTrack: !hasExternalAudio, workDir: tempDir, clipPath
        });
      }

      clipPaths.push(clipPath);
    }

    const allowedTransitions = new Set(['fade', 'fadeblack', 'dissolve', 'slideleft', 'slideright', 'wipeleft', 'smoothleft']);
    const safeTransition = allowedTransitions.has(transition) ? transition : 'none';
    const reqTransDur = Math.min(1.5, Math.max(0, Number(transitionDuration) || 0));
    let appliedTransition = 'none';
    let appliedTransDur = 0;

    const mergedPath = path.join(tempDir, 'merged.mp4');
    if (clipPaths.length === 1) {
      await fs.copyFile(clipPaths[0], mergedPath);
    } else if (safeTransition !== 'none' && reqTransDur > 0) {
      const durs = [];
      for (const cp of clipPaths) {
        durs.push(await probeDuration(cp));
      }
      const minDur = Math.min(...durs);
      const d = Math.min(reqTransDur, Math.max(0.15, Number((minDur * 0.4).toFixed(2))));
      appliedTransition = safeTransition;
      appliedTransDur = d;

      const inputArgs = [];
      const filters = [];
      for (let i = 0; i < clipPaths.length; i++) {
        inputArgs.push('-i', clipPaths[i]);
        filters.push(`[${i}:v]settb=AVTB,fps=${fps},format=yuv420p[v${i}]`);
      }

      let offset = durs[0] - d;
      for (let i = 1; i < clipPaths.length; i++) {
        const prevV = i === 1 ? 'v0' : `vx${i - 1}`;
        const outV = `vx${i}`;
        filters.push(
          `[${prevV}][v${i}]xfade=transition=${safeTransition}:duration=${d.toFixed(3)}:offset=${Math.max(0, offset).toFixed(3)}[${outV}]`
        );
        offset += durs[i] - d;
      }

      const lastV = `vx${clipPaths.length - 1}`;
      const mapArgs = ['-map', `[${lastV}]`];
      const audioEncArgs = [];
      if (!hasExternalAudio) {
        for (let i = 1; i < clipPaths.length; i++) {
          const prevA = i === 1 ? '0:a' : `ax${i - 1}`;
          const outA = `ax${i}`;
          filters.push(`[${prevA}][${i}:a]acrossfade=d=${d.toFixed(3)}:c1=tri:c2=tri[${outA}]`);
        }
        mapArgs.push('-map', `[ax${clipPaths.length - 1}]`);
        audioEncArgs.push('-c:a', 'aac', '-ar', '44100', '-ac', '2', '-b:a', '192k');
      }

      await execFileAsync(
        ffmpeg,
        [
          '-y',
          ...inputArgs,
          '-filter_complex', filters.join(';'),
          ...mapArgs,
          '-c:v', 'libx264',
          '-pix_fmt', 'yuv420p',
          '-r', String(fps),
          ...audioEncArgs,
          '-movflags', '+faststart',
          mergedPath
        ],
        { maxBuffer: 30 * 1024 * 1024 }
      );
    } else {
      const concatListPath = path.join(tempDir, 'concat.txt');
      const listContent = clipPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n');
      await fs.writeFile(concatListPath, listContent, 'utf8');

      await execFileAsync(
        ffmpeg,
        [
          '-y',
          '-f', 'concat',
          '-safe', '0',
          '-i', concatListPath,
          '-c', 'copy',
          '-movflags', '+faststart',
          mergedPath
        ],
        { maxBuffer: 20 * 1024 * 1024 }
      );
    }

    const finalFilename = `short_video_${jobId}.mp4`;
    const finalPath = path.join(videosDir, finalFilename);

    let audioMode = keptOriginalAudioCount > 0 ? 'original' : 'silent';
    if (hasExternalAudio) {
      await execFileAsync(
        ffmpeg,
        [
          '-y',
          '-i', mergedPath,
          '-i', audioLocalPath,
          '-map', '0:v:0',
          '-map', '1:a:0',
          '-c:v', 'copy',
          '-c:a', 'aac',
          '-b:a', '192k',
          '-movflags', '+faststart',
          finalPath
        ],
        { maxBuffer: 20 * 1024 * 1024 }
      );
      audioMode = 'edge_tts';
    } else {
      await fs.copyFile(mergedPath, finalPath);
    }

    return {
      filename: finalFilename,
      localPath: finalPath,
      videoUrl: customRoot
        ? `/api/media?path=${encodeURIComponent(finalPath)}`
        : `/outputs/videos/${finalFilename}`,
      shotCount: validShots.length,
      resolution: `${width}x${height}`,
      hasAudioTrack: audioMode !== 'silent',
      audioMode,
      transition: appliedTransition,
      transitionDuration: appliedTransDur
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}
