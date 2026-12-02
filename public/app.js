const STORAGE_KEY_CONFIG = 'shotvideo_model_config_v1';
const STORAGE_KEY_ACTIVE_PROJECT = 'shotvideo_active_project_id_v1';

const DEFAULT_CONFIG = {
  image: {
    baseUrl: 'https://api.kunrouai.com/v1',
    model: 'gpt-image-2',
    apiKey: '',
    quality: 'auto'
  },
  storage: {
    defaultSaveDir: ''
  },
  doubao: {
    commandPath: 'doubao',
    model: 'Seedance 2.0 Mini',
    ratio: '9:16',
    resolution: 'auto',
    duration: 6,
    argsTemplate: '',
    timeoutSec: 600
  },
  codex: {
    commandPath: 'codex',
    model: '',
    profile: '',
    extraArgs: '',
    timeoutSec: 180
  },
  llm: {
    reuseImageCreds: true,
    baseUrl: 'https://api.kunrouai.com/v1',
    model: 'gpt-4o-mini',
    apiKey: ''
  }
};

const EXAMPLE_STORYBOARD = `风格：电影级赛博雨夜质感，霓虹青橙冷暖对比，浅景深，35mm 胶片颗粒
角色：身穿透明机能雨衣的短发少女，背着银色小背包，手持微光折叠伞
场景：雨夜霓虹闪烁的赛博都市小巷，湿润石板路倒映全息招牌

镜头1（3秒）：远景缓慢推进，雨夜赛博小巷空镜，细雨落下，霓虹光影在积水中泛起涟漪。旁白：凌晨两点，这座城市才刚刚苏醒。
镜头2（4秒）：中景向右平移，短发少女撑着微光折叠伞穿过积水小巷，神情专注地望向远方的全息塔楼。旁白：她在寻找最后一段丢失的信号。
镜头3（3秒）：近景特写缓慢拉远，雨滴顺着透明雨衣帽檐滑落，少女抬起手腕查看发光终端，眼中映出金色光芒。旁白：信号终于接通了。`;

const PLAIN_TEXT_EXTS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.json',
  '.csv',
  '.srt',
  '.vtt',
  '.yaml',
  '.yml',
  '.xml',
  '.log'
]);

let workspace = {
  folders: [],
  projects: []
};

let collapsedFolders = new Set();
let editingFolderId = null;

let state = {
  id: '',
  folderId: '',
  projectTitle: '未命名项目 1',
  visualStyle: '',
  storyboardPrompt: '',
  publication: [],
  extractAssets: true,
  globalAssets: [],
  shots: [],
  lastVideoUrl: ''
};

let config = loadConfig();

const $ = (id) => document.getElementById(id);

function loadConfig() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_CONFIG);
    if (!raw) return structuredClone(DEFAULT_CONFIG);
    const parsed = JSON.parse(raw);
    return {
      image: { ...DEFAULT_CONFIG.image, ...(parsed.image || {}) },
      storage: { ...DEFAULT_CONFIG.storage, ...(parsed.storage || {}) },
      doubao: { ...DEFAULT_CONFIG.doubao, ...(parsed.doubao || {}) },
      codex: { ...DEFAULT_CONFIG.codex, ...(parsed.codex || {}) },
      llm: { ...DEFAULT_CONFIG.llm, ...(parsed.llm || {}) }
    };
  } catch {
    return structuredClone(DEFAULT_CONFIG);
  }
}

function saveConfigToStorage(next) {
  config = next;
  localStorage.setItem(STORAGE_KEY_CONFIG, JSON.stringify(config));
}

function getEffectiveLlmConfig() {
  if (config.llm.reuseImageCreds) {
    return {
      baseUrl: config.image.baseUrl,
      apiKey: config.image.apiKey,
      model: config.llm.model || 'gpt-4o-mini'
    };
  }
  return {
    baseUrl: config.llm.baseUrl,
    apiKey: config.llm.apiKey,
    model: config.llm.model || 'gpt-4o-mini'
  };
}

let toastTimer = null;
function showToast(msg, isError = false) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.toggle('error', isError);
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), isError ? 8000 : 3800);
}

function showDoubaoAlertBanner(message) {
  const banner = $('doubaoAlertBanner');
  const textEl = $('doubaoAlertText');
  if (!banner || !textEl || !message) return;
  textEl.textContent = message;
  banner.classList.remove('hidden');
}

function hideDoubaoAlertBanner() {
  const banner = $('doubaoAlertBanner');
  if (banner) banner.classList.add('hidden');
}

async function apiJson(url, options = {}) {
  const resp = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.ok === false) {
    throw new Error(data.error || `请求失败 (${resp.status})`);
  }
  return data;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

let currentLightboxCopyText = '';

function closeLightbox() {
  const img = $('lightboxImg');
  if (img.src.startsWith('blob:')) URL.revokeObjectURL(img.src);
  img.removeAttribute('src');
  $('downloadCaptionFrame').removeAttribute('href');
  $('lightbox').classList.add('hidden');
}

function openLightbox(src, meta = null) {
  if (!src) return;
  closeLightbox();
  $('lightboxImg').src = src;
  const panel = $('lightboxPromptPanel');
  const body = $('lightboxPromptBody');
  const titleEl = $('lightboxTitle');
  currentLightboxCopyText = '';
  const download = $('downloadCaptionFrame');
  download.classList.toggle('hidden', !meta?.downloadName);
  $('copyLightboxPromptBtn').classList.toggle('hidden', Boolean(meta?.downloadName));
  if (meta?.downloadName) {
    download.href = src;
    download.download = meta.downloadName;
  }

  if (meta?.downloadName || meta?.blocks?.some((b) => b.text)) {
    titleEl.textContent = meta.title || '分镜提示词';
    const validBlocks = meta.blocks.filter((b) => b.text && String(b.text).trim());
    body.innerHTML = validBlocks
      .map(
        (b) => `
        <div class="lightbox-prompt-block">
          <div class="lightbox-prompt-label">${escapeHtml(b.label)}</div>
          <div class="lightbox-prompt-text">${escapeHtml(b.text)}</div>
        </div>
      `
      )
      .join('');
    currentLightboxCopyText = validBlocks.map((b) => `【${b.label}】\n${b.text}`).join('\n\n');
    panel.classList.remove('hidden');
  } else {
    panel.classList.add('hidden');
    body.innerHTML = '';
  }

  $('lightbox').classList.remove('hidden');
}

function openShotLightbox(shot, idx) {
  if (!shot?.firstFrameImageUrl) return;
  openLightbox(shot.firstFrameImageUrl, {
    title: `#${idx + 1} · ${shot.title || `镜头 ${idx + 1}`}`,
    blocks: [
      { label: '首帧提示词', text: shot.firstFramePrompt || '' },
      { label: '顶部文案', text: isLocalStaticShot(shot) ? shot.staticCaption : '' },
      { label: '分镜视频提示词（图生视频 / 动态）', text: shot.videoMotionPrompt || '' },
      { label: '旁白 / 台词', text: shot.narration || '' }
    ]
  });
}

function getActiveFolder() {
  return workspace.folders.find((f) => f.id === state.folderId) || workspace.folders[0] || null;
}

function loadProjectIntoEditor(project) {
  if (!project) return;
  state = {
    id: project.id,
    folderId: project.folderId,
    projectTitle: project.projectTitle || '未命名项目',
    visualStyle: project.visualStyle || '',
    storyboardPrompt: project.storyboardPrompt || '',
    publication: structuredClone(project.publication || []),
    extractAssets: project.extractAssets !== false,
    globalAssets: Array.isArray(project.globalAssets) ? structuredClone(project.globalAssets) : [],
    shots: Array.isArray(project.shots) ? structuredClone(project.shots) : [],
    lastVideoUrl: project.lastVideoUrl || '',
    ttsText: project.ttsText || '',
    ttsVoice: project.ttsVoice || 'zh-CN-XiaoxiaoNeural',
    ttsRate: Number(project.ttsRate) || 0,
    ttsPitch: Number(project.ttsPitch) || 0,
    ttsAudioUrl: project.ttsAudioUrl || '',
    ttsAudioLocalPath: project.ttsAudioLocalPath || '',
    ttsSrtUrl: project.ttsSrtUrl || ''
  };

  localStorage.setItem(STORAGE_KEY_ACTIVE_PROJECT, state.id);

  $('projectTitleInput').value = state.projectTitle;
  $('storyboardInput').value = state.storyboardPrompt;
  $('styleHintInput').value = state.visualStyle;
  $('extractAssetsCheckbox').checked = state.extractAssets;
  $('uploadedFileBadge').classList.add('hidden');
  renderTtsState();

  if (state.lastVideoUrl) {
    $('outputVideo').src = state.lastVideoUrl;
    $('downloadVideoLink').href = state.lastVideoUrl;
    $('videoMetaText').textContent = '已加载上次合成的视频';
    $('videoResultBox').classList.remove('hidden');
  } else {
    $('outputVideo').removeAttribute('src');
    $('videoResultBox').classList.add('hidden');
  }

  renderProjectBar();
  renderSidebar();
  renderAll();
}

function sanitizeDirName(name, fallback) {
  const clean = String(name || '')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 60);
  return clean || fallback;
}

function getEffectiveSaveDir() {
  const folder = getActiveFolder();
  const baseRoot = ((folder?.outputDir || '').trim() || (config.storage?.defaultSaveDir || '').trim()).replace(/\/+$/, '');
  if (!baseRoot) return '';
  const folderSeg = sanitizeDirName(folder?.name, '默认文件夹');
  const projectSeg = sanitizeDirName(state.projectTitle, '未命名项目');
  const alreadyHasFolder = baseRoot.endsWith(`/${folderSeg}`);
  return alreadyHasFolder ? `${baseRoot}/${projectSeg}` : `${baseRoot}/${folderSeg}/${projectSeg}`;
}

async function pickDirectoryInto(inputEl, btnEl) {
  const origText = btnEl.textContent;
  btnEl.disabled = true;
  btnEl.textContent = '选择中…';
  try {
    const res = await apiJson('/api/pick-directory', { method: 'POST', body: '{}' });
    if (res.data?.path) {
      inputEl.value = res.data.path;
      showToast(`已选择目录：${res.data.path}`);
    }
  } catch (err) {
    showToast(err.message, true);
  } finally {
    btnEl.disabled = false;
    btnEl.textContent = origText;
  }
}

function renderProjectBar() {
  const folder = getActiveFolder();
  $('activeFolderTag').textContent = folder ? `📁 ${folder.name}` : '📁 默认目录';
  const applyBtn = $('applyFolderStyleBtn');
  if (folder && folder.defaultStyle) {
    applyBtn.classList.remove('hidden');
    applyBtn.title = `文件夹默认风格：${folder.defaultStyle}`;
  } else {
    applyBtn.classList.add('hidden');
  }

  const saveDir = getEffectiveSaveDir();
  const saveBadge = $('activeSaveDirBadge');
  if (saveBadge) {
    saveBadge.textContent = saveDir ? `📂 保存至：${saveDir}` : '📂 默认保存：outputs/';
    saveBadge.title = saveDir
      ? `当前资产/分镜图/视频保存根目录：${saveDir}（点击修改）`
      : '当前使用项目默认目录 outputs/（点击为文件夹指定保存路径）';
  }
}

function renderSidebar() {
  const tree = $('folderTree');
  if (!workspace.folders.length) {
    tree.innerHTML = '<div class="empty-state">暂无文件夹，点击上方「+ 新建文件夹」</div>';
    return;
  }

  tree.innerHTML = workspace.folders
    .map((folder) => {
      const folderProjects = workspace.projects.filter((p) => p.folderId === folder.id);
      const isCollapsed = collapsedFolders.has(folder.id);
      return `
        <div class="folder-group" data-folder-id="${escapeHtml(folder.id)}">
          <div class="folder-header">
            <div class="folder-header-main">
              <span class="folder-caret">${isCollapsed ? '▸' : '▾'}</span>
              <span class="folder-name" title="${escapeHtml(folder.name)}">📁 ${escapeHtml(folder.name)}</span>
              <span class="folder-count">${folderProjects.length}</span>
            </div>
            <div class="folder-actions">
              <button class="mini-icon-btn add-proj-btn" title="在此文件夹新建项目">＋</button>
              <button class="mini-icon-btn edit-folder-btn" title="编辑文件夹与默认风格">✎</button>
              <button class="mini-icon-btn danger del-folder-btn" title="删除文件夹">✕</button>
            </div>
          </div>
          ${
            folder.defaultStyle
              ? `<div class="folder-style-tip" title="默认风格：${escapeHtml(folder.defaultStyle)}">🎨 ${escapeHtml(folder.defaultStyle)}</div>`
              : ''
          }
          <div class="folder-projects ${isCollapsed ? 'collapsed' : ''}">
            ${
              folderProjects.length
                ? folderProjects
                    .map(
                      (p) => `
                  <div class="project-item ${p.id === state.id ? 'active' : ''}" data-project-id="${escapeHtml(p.id)}">
                    <div class="project-item-main">
                      <div class="project-item-title">${escapeHtml(p.projectTitle || '未命名项目')}</div>
                      <div class="project-item-meta">${(p.shots || []).length} 镜头</div>
                    </div>
                    <button class="mini-icon-btn danger del-proj-btn" title="删除项目">✕</button>
                  </div>
                `
                    )
                    .join('')
                : '<div class="folder-empty-tip">暂无项目，点右上角 ＋ 新增</div>'
            }
          </div>
        </div>
      `;
    })
    .join('');

  tree.querySelectorAll('.folder-group').forEach((groupEl) => {
    const folderId = groupEl.dataset.folderId;
    const folder = workspace.folders.find((f) => f.id === folderId);

    groupEl.querySelector('.folder-header-main').addEventListener('click', () => {
      if (collapsedFolders.has(folderId)) collapsedFolders.delete(folderId);
      else collapsedFolders.add(folderId);
      renderSidebar();
    });

    groupEl.querySelector('.add-proj-btn').addEventListener('click', async (e) => {
      e.stopPropagation();
      await handleCreateProject(folderId);
    });

    groupEl.querySelector('.edit-folder-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      openFolderModal(folder);
    });

    groupEl.querySelector('.del-folder-btn').addEventListener('click', async (e) => {
      e.stopPropagation();
      const count = workspace.projects.filter((p) => p.folderId === folderId).length;
      const tip = count
        ? `确定删除文件夹「${folder.name}」及其中的 ${count} 个项目吗？`
        : `确定删除文件夹「${folder.name}」吗？`;
      if (!confirm(tip)) return;
      try {
        const res = await apiJson(`/api/folders/${encodeURIComponent(folderId)}`, { method: 'DELETE' });
        workspace = res.data.workspace;
        if (!workspace.projects.some((p) => p.id === state.id)) {
          if (workspace.projects.length) {
            loadProjectIntoEditor(workspace.projects[0]);
          } else {
            await handleCreateProject(workspace.folders[0].id, true);
          }
        } else {
          renderProjectBar();
          renderSidebar();
        }
        showToast(`已删除文件夹「${folder.name}」`);
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  tree.querySelectorAll('.project-item').forEach((itemEl) => {
    const projectId = itemEl.dataset.projectId;
    itemEl.addEventListener('click', async () => {
      if (projectId === state.id) return;
      await persistProjectSilent();
      const target = workspace.projects.find((p) => p.id === projectId);
      if (target) {
        loadProjectIntoEditor(target);
        showToast(`已切换至项目「${target.projectTitle}」`);
      }
    });

    itemEl.querySelector('.del-proj-btn').addEventListener('click', async (e) => {
      e.stopPropagation();
      const target = workspace.projects.find((p) => p.id === projectId);
      if (!confirm(`确定删除项目「${target?.projectTitle || '未命名项目'}」吗？`)) return;
      try {
        const res = await apiJson(`/api/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' });
        workspace = res.data.workspace;
        if (projectId === state.id) {
          if (workspace.projects.length) {
            loadProjectIntoEditor(workspace.projects[0]);
          } else {
            await handleCreateProject(workspace.folders[0].id, true);
          }
        } else {
          renderSidebar();
        }
        showToast('项目已删除');
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });
}

function openFolderModal(folder = null) {
  editingFolderId = folder ? folder.id : null;
  $('folderModalTitle').textContent = folder ? '编辑文件夹与默认风格' : '新建文件夹';
  $('folderNameInput').value = folder ? folder.name : `视频号 ${workspace.folders.length + 1}`;
  $('folderStyleInput').value = folder ? folder.defaultStyle || '' : '';
  $('folderOutputDirInput').value = folder ? folder.outputDir || '' : '';
  $('folderModal').classList.remove('hidden');
  $('folderNameInput').focus();
}

async function handleCreateProject(folderId, silent = false) {
  try {
    if (state.id) {
      await persistProjectSilent();
    }
    const res = await apiJson('/api/projects', {
      method: 'POST',
      body: JSON.stringify({ folderId })
    });
    workspace = res.data.workspace;
    collapsedFolders.delete(folderId);
    loadProjectIntoEditor(res.data.project);
    if (!silent) {
      const folder = workspace.folders.find((f) => f.id === folderId);
      showToast(
        folder?.defaultStyle
          ? `已在「${folder.name}」新建项目并自动继承文件夹风格`
          : `已在「${folder?.name || '目录'}」新建项目`
      );
    }
  } catch (err) {
    showToast(err.message, true);
  }
}

function modelSupportsResolution(modelName) {
  return !/(?:mini|fast)/i.test(String(modelName || ''));
}

function syncDoubaoControlsFromConfig() {
  const ratio = config.doubao?.ratio || '9:16';
  document.querySelectorAll('#doubaoRatioGroup .ratio-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.ratio === ratio);
  });
  const dur = Math.min(15, Math.max(4, Number(config.doubao?.duration) || 6));
  $('doubaoDurationRange').value = String(dur);
  $('doubaoDurationValue').textContent = `${dur}s`;
  const model = config.doubao?.model || 'Seedance 2.0 Mini';
  $('doubaoModelSelect').value = model;
  const resSel = $('doubaoResolutionSelect');
  if (resSel) {
    const canPick = modelSupportsResolution(model);
    resSel.disabled = !canPick;
    resSel.value = canPick ? config.doubao?.resolution || '720p' : 'auto';
    resSel.title = canPick ? '选择输出分辨率' : `${model} 不支持手动指定分辨率，将自动忽略该参数`;
  }
}

function syncConfigModalFromState() {
  $('imgBaseUrl').value = config.image.baseUrl || '';
  $('imgModel').value = config.image.model || '';
  $('imgApiKey').value = config.image.apiKey || '';
  $('imgQuality').value = config.image.quality || 'auto';
  $('defaultSaveDirInput').value = config.storage?.defaultSaveDir || '';
  $('doubaoCommandPath').value = config.doubao?.commandPath || 'doubao';
  $('doubaoTimeoutSec').value = config.doubao?.timeoutSec || 600;
  $('doubaoArgsTemplate').value = config.doubao?.argsTemplate || '';
  $('doubaoHelpOutput').classList.add('hidden');

  $('codexCommandPath').value = config.codex.commandPath || 'codex';
  $('codexModel').value = config.codex.model || '';
  $('codexProfile').value = config.codex.profile || '';
  $('codexExtraArgs').value = config.codex.extraArgs || '';
  $('codexTimeoutSec').value = config.codex.timeoutSec || 180;

  $('reuseImgCreds').checked = Boolean(config.llm.reuseImageCreds);
  $('llmBaseUrl').value = config.llm.baseUrl || '';
  $('llmModel').value = config.llm.model || 'gpt-4o-mini';
  $('llmApiKey').value = config.llm.apiKey || '';
  toggleLlmInputs();
}

function toggleLlmInputs() {
  const reuse = $('reuseImgCreds').checked;
  $('llmBaseUrl').disabled = reuse;
  $('llmApiKey').disabled = reuse;
}

function renderAll() {
  renderStoryboardCopy();
  renderAssets();
  renderShots();
  renderStep3VideoQueue();
  renderTimeline();
}

function renderStoryboardCopy() {
  const container = $('storyboardCopyFields');
  const fields = [
    ...state.publication.map((entry) => ({
      label: entry.label, text: entry.text, set: (text) => { entry.text = text; }
    })),
    ...state.shots.flatMap((shot, idx) => {
      const isStatic = !String(shot.videoMotionPrompt || '').trim();
      if (!isStatic && !shot.staticCaption) return [];
      return [{
        label: `镜头 ${idx + 1} · ${isStatic ? '静态帧文案' : '画面文案'}`,
        text: shot.staticCaption || '', shot,
        set: (text) => {
          const discarded = applyShotSettings(shot, { staticCaption: text });
          const card = document.querySelector(`.step3-shot-card[data-step3-idx="${idx}"]`);
          if (card) {
            card.querySelector('.step3-caption').value = text;
            card.querySelector('.step3-caption-count').textContent = `${text.length}/200`;
            if (discarded) updateStep3Card(card, shot, idx);
          }
          if (discarded) {
            renderShots();
            updateVideoQueueStats();
          }
        }
      }];
    })
  ];
  $('storyboardCopySection').classList.toggle('hidden', !fields.length);
  container.replaceChildren();
  for (const field of fields) {
    const group = document.createElement('div');
    group.className = 'field-group';
    const label = document.createElement('label');
    const editor = document.createElement('textarea');
    editor.id = 'copy-field-' + container.childElementCount;
    label.htmlFor = editor.id;
    label.textContent = field.label;
    editor.value = field.text;
    editor.rows = Math.min(8, Math.max(2, editor.value.split('\n').length + 1));
    if (field.shot) editor.maxLength = 200;
    editor.addEventListener('input', () => field.set(editor.value));
    editor.addEventListener('change', persistProjectSilent);
    group.append(label, editor);
    container.append(group);
  }
}

function assetTypeLabel(type) {
  if (type === 'character') return { text: '角色', cls: '' };
  if (type === 'prop') return { text: '道具', cls: 'tag-prop' };
  return { text: '场景', cls: 'tag-scene' };
}

function renderAssets() {
  const section = $('assetsSection');
  const container = $('assetsGrid');
  // 只要当前没有资产，就隐藏整个「全局资产提示词」区块
  const hasAssets = state.globalAssets.length > 0;
  if (section) {
    section.classList.toggle('hidden', !hasAssets);
  }
  if (!hasAssets) {
    container.innerHTML = '';
    return;
  }

  container.innerHTML = state.globalAssets
    .map((asset, idx) => {
      const badge = assetTypeLabel(asset.type);
      return `
        <div class="asset-card" data-asset-idx="${idx}">
          <div class="asset-card-head">
            <span class="tag ${badge.cls}">${badge.text}</span>
            <input type="text" class="asset-name-input" value="${escapeHtml(asset.name)}" placeholder="资产名称" />
            <button class="btn btn-danger-ghost btn-xs del-asset-btn" title="删除">✕</button>
          </div>
          <div class="img-preview asset-preview" data-src="${escapeHtml(asset.imageUrl)}">
            ${asset.imageUrl ? `<img src="${escapeHtml(asset.imageUrl)}" alt="${escapeHtml(asset.name)}" />` : '<span>尚未生成参考图</span>'}
          </div>
          <textarea class="asset-prompt-input" rows="3" placeholder="输入资产提示词…">${escapeHtml(asset.prompt)}</textarea>
          <div class="header-tools">
            <button class="btn btn-secondary btn-sm gen-asset-btn" style="flex:1">
              ${asset.imageUrl ? '🔄 重新生成资产图' : '🎨 生成资产图'}
            </button>
          </div>
        </div>
      `;
    })
    .join('');

  container.querySelectorAll('.asset-card').forEach((card) => {
    const idx = Number(card.dataset.assetIdx);
    card.querySelector('.asset-name-input').addEventListener('input', (e) => {
      state.globalAssets[idx].name = e.target.value;
    });
    card.querySelector('.asset-prompt-input').addEventListener('input', (e) => {
      state.globalAssets[idx].prompt = e.target.value;
    });
    card.querySelector('.del-asset-btn').addEventListener('click', () => {
      state.globalAssets.splice(idx, 1);
      renderAssets();
    });
    card.querySelector('.asset-preview').addEventListener('click', () => {
      const a = state.globalAssets[idx];
      openLightbox(a.imageUrl, {
        title: `资产 · ${a.name || '未命名资产'}`,
        blocks: [{ label: '资产提示词', text: a.prompt || '' }]
      });
    });
    card.querySelector('.gen-asset-btn').addEventListener('click', async (e) => {
      await handleGenerateAssetImage(idx, e.currentTarget);
    });
  });
}

function renderShots() {
  const container = $('shotsList');
  const frameCount = state.shots.filter((s) => s.firstFrameImageUrl).length;
  const videoCount = state.shots.filter((s) => s.videoUrl).length;
  $('shotStats').textContent = `${state.shots.length} 个镜头 · ${frameCount} 张首帧 · ${videoCount} 段分镜视频`;

  if (!state.shots.length) {
    container.innerHTML = '<div class="empty-state">拆解后的分镜卡片将显示在这里</div>';
    return;
  }

  container.innerHTML = state.shots
    .map(
      (shot, idx) => `
      <div class="shot-card" data-shot-idx="${idx}">
        <div class="frame-box">
          <div class="img-preview shot-preview" data-src="${escapeHtml(shot.firstFrameImageUrl)}">
            ${shot.firstFrameImageUrl ? `<img src="${escapeHtml(shot.firstFrameImageUrl)}" alt="镜头 ${idx + 1} 首帧" />` : `<span>镜头 ${idx + 1} 首帧待生成</span>`}
          </div>
          <button class="btn btn-primary btn-sm gen-shot-btn">
            ${shot.firstFrameImageUrl ? '🔄 重新生成首帧' : '🎨 生成首帧图片'}
          </button>
          <button class="btn btn-secondary btn-sm upload-shot-frame-btn">
            ${shot.firstFrameImageUrl ? '📤 替换首帧图' : '📤 上传首帧图'}
          </button>
          ${shot.videoUrl ? `<video class="shot-video-preview" src="${escapeHtml(shot.videoUrl)}" controls playsinline></video>` : ''}
          <div class="header-tools" style="justify-content:center">
            ${shot.firstFrameImageUrl ? `<a class="btn btn-ghost btn-xs" href="${escapeHtml(shot.firstFrameImageUrl)}" download>⬇ 下载首帧</a>` : ''}
            ${shot.firstFrameImageUrl ? `<button type="button" class="btn btn-danger-ghost btn-xs clear-shot-frame-btn">🗑 移除首帧</button>` : ''}
            ${shot.videoUrl ? `<button type="button" class="btn btn-danger-ghost btn-xs clear-shot-video-btn">🗑 移除视频</button>` : ''}
          </div>
        </div>

        <div class="shot-body">
          <div class="shot-meta-row">
            <span class="tag">#${idx + 1}</span>
            <input type="text" class="shot-title-input" value="${escapeHtml(shot.title)}" placeholder="镜头标题" />
            <input type="number" class="mini-field shot-dur-input" min="1" max="15" value="${shot.durationSec || 3}" title="时长(秒)" />
            <button class="btn btn-danger-ghost btn-xs del-shot-btn">删除</button>
          </div>

          <div class="field-group">
            <label>首帧资产提示词（用于直接生图）</label>
            <textarea class="shot-first-prompt" rows="3">${escapeHtml(shot.firstFramePrompt)}</textarea>
          </div>

          <div class="prompt-tabs">
            <div class="field-group">
              <label>尾帧提示词（可选参考）</label>
              <textarea class="shot-last-prompt" rows="2">${escapeHtml(shot.lastFramePrompt)}</textarea>
            </div>
            <div class="field-group">
              <label>图生视频动态提示词（豆包 CLI 将优先使用）</label>
              <textarea class="shot-motion-prompt" rows="2">${escapeHtml(shot.videoMotionPrompt)}</textarea>
            </div>
          </div>
        </div>
      </div>
    `
    )
    .join('');

  container.querySelectorAll('.shot-card').forEach((card) => {
    const idx = Number(card.dataset.shotIdx);
    card.querySelector('.shot-title-input').addEventListener('input', (e) => {
      state.shots[idx].title = e.target.value;
    });
    card.querySelector('.shot-dur-input').addEventListener('change', (e) => {
      const shot = state.shots[idx];
      const duration = Math.min(15, Math.max(1, Math.round(Number(e.target.value) || 3)));
      applyShotSettings(shot, isLocalStaticShot(shot) ? { durationSec: duration, videoDuration: duration } : { durationSec: duration });
      renderStep3VideoQueue();
      renderTimeline();
    });

    card.querySelector('.shot-first-prompt').addEventListener('input', (e) => {
      state.shots[idx].firstFramePrompt = e.target.value;
    });
    card.querySelector('.shot-last-prompt').addEventListener('input', (e) => {
      state.shots[idx].lastFramePrompt = e.target.value;
    });
    card.querySelector('.shot-motion-prompt').addEventListener('input', (e) => {
      applyShotSettings(state.shots[idx], { videoMotionPrompt: e.target.value });
      renderStep3VideoQueue();
    });
    card.querySelector('.shot-preview').addEventListener('click', () => {
      openShotLightbox(state.shots[idx], idx);
    });
    card.querySelector('.del-shot-btn').addEventListener('click', async () => {
      await deleteShotByIndex(idx);
    });
    card.querySelector('.gen-shot-btn').addEventListener('click', async (e) => {
      await handleGenerateShotImage(idx, e.currentTarget);
    });
    card.querySelector('.upload-shot-frame-btn').addEventListener('click', () => {
      triggerShotImageUpload(idx);
    });
    card.querySelector('.clear-shot-frame-btn')?.addEventListener('click', async () => {
      await clearShotFrame(idx);
    });
    card.querySelector('.clear-shot-video-btn')?.addEventListener('click', async () => {
      await clearShotVideo(idx);
    });
  });
}

async function clearShotFrame(idx) {
  const shot = state.shots[idx];
  if (!shot) return;
  applyShotSettings(shot, { firstFrameImageUrl: '', firstFrameLocalPath: '' });
  renderAll();
  await persistProjectSilent();
  showToast(`已移除镜头 ${idx + 1} 的首帧图`);
}

async function clearShotVideo(idx) {
  const shot = state.shots[idx];
  if (!shot) return;
  activeVideoJobs.delete(shot);
  shot.videoSource = '';
  shot.videoUrl = '';
  shot.videoLocalPath = '';
  shot.videoError = '';
  renderAll();
  await persistProjectSilent();
  showToast(`已移除镜头 ${idx + 1} 的分镜视频`);
}

async function moveShotOrder(idx, delta) {
  const nextIdx = idx + delta;
  if (nextIdx < 0 || nextIdx >= state.shots.length) return;
  const [moved] = state.shots.splice(idx, 1);
  state.shots.splice(nextIdx, 0, moved);
  state.shots.forEach((s, i) => { s.shotNumber = i + 1; });
  renderAll();
  await persistProjectSilent();
  showToast(`已将分镜移动至第 ${nextIdx + 1} 位`);
}

async function deleteShotByIndex(idx) {
  const shot = state.shots[idx];
  if (!shot) return;
  if (!confirm(`确定删除第 ${idx + 1} 个分镜「${shot.title || `镜头 ${idx + 1}`}」吗？`)) return;
  activeVideoJobs.delete(shot);
  state.shots.splice(idx, 1);
  state.shots.forEach((s, i) => { s.shotNumber = i + 1; });
  renderAll();
  await persistProjectSilent();
  showToast(`已删除第 ${idx + 1} 个分镜`);
}

function isLocalStaticShot(shot) {
  return Boolean(shot.firstFrameImageUrl || shot.firstFrameLocalPath) && !String(shot.videoMotionPrompt || '').trim();
}

function getShotVideoParams(shot) {
  const defaultModel = config.doubao?.model || 'Seedance 2.0 Mini';
  const defaultRatio = config.doubao?.ratio || '9:16';
  const defaultResolution = config.doubao?.resolution || 'auto';
  const isStaticShot = isLocalStaticShot(shot);
  const minDur = isStaticShot ? 1 : 4;
  const defaultDur = Math.min(15, Math.max(minDur, Number(config.doubao?.duration) || 6));
  const model = shot.videoModel || defaultModel;
  const canPickRes = isStaticShot || modelSupportsResolution(model);
  const rawDur =
    shot.videoDuration !== undefined && shot.videoDuration !== ''
      ? Number(shot.videoDuration)
      : Number(shot.durationSec) || defaultDur;
  return {
    model,
    ratio: shot.videoRatio || defaultRatio,
    resolution: canPickRes ? shot.videoResolution || (defaultResolution === 'auto' ? '720p' : defaultResolution) : 'auto',
    canPickRes,
    minDur,
    duration: Math.min(15, Math.max(minDur, Math.round(rawDur || defaultDur)))
  };
}

function staticVideoInputs(shot) {
  const params = getShotVideoParams(shot);
  return {
    imageUrl: shot.firstFrameImageUrl || '',
    imageLocalPath: shot.firstFrameLocalPath || '',
    durationSec: params.duration,
    ratio: params.ratio,
    resolution: params.resolution === 'auto' ? '720p' : params.resolution,
    cameraMotion: shot.cameraMotion || 'zoom_in',
    staticCaption: shot.staticCaption || ''
  };
}

async function previewStaticFrame(shot, button) {
  const inputs = staticVideoInputs(shot);
  button.disabled = true;
  button.textContent = '正在排字…';
  try {
    const response = await fetch('/api/preview-static-frame', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(inputs)
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.error || '首帧预览失败');
    }
    const image = await response.blob();
    if (!button.isConnected || !isLocalStaticShot(shot) || JSON.stringify(inputs) !== JSON.stringify(staticVideoInputs(shot))) return;
    const number = state.shots.indexOf(shot) + 1;
    openLightbox(URL.createObjectURL(image), {
      title: `镜头 ${number} · 首帧排字预览`,
      blocks: [{ label: '顶部文案', text: inputs.staticCaption }],
      downloadName: `shot_${number}_caption.png`
    });
  } catch (err) {
    showToast(err.message, true);
  } finally {
    button.disabled = false;
    button.textContent = '预览排字';
  }
}

function applyShotSettings(shot, changes) {
  const hadLocalClip = shot.videoSource === 'static';
  const previousInputs = hadLocalClip ? JSON.stringify(staticVideoInputs(shot)) : '';
  Object.assign(shot, changes);
  if (hadLocalClip && (!isLocalStaticShot(shot) || previousInputs !== JSON.stringify(staticVideoInputs(shot)))) {
    Object.assign(shot, { videoSource: '', videoUrl: '', videoLocalPath: '', videoError: '' });
    return true;
  }
  return false;
}

function renderStep3VideoQueue() {
  const container = $('step3ShotsList');
  if (!container) return;
  updateVideoQueueStats();

  if (!state.shots.length) {
    container.innerHTML =
      '<div class="empty-state">拆解分镜并生成首帧后，可在此为每个分镜单独设置比例/时长/模型与视频提示词</div>';
    return;
  }

  const ratioOptions = [
    { value: 'auto', label: '自动' },
    { value: '3:4', label: '3:4' },
    { value: '4:3', label: '4:3' },
    { value: '9:16', label: '9:16' },
    { value: '16:9', label: '16:9' },
    { value: '1:1', label: '1:1' },
    { value: '21:9', label: '21:9' }
  ];
  const modelOptions = ['Seedance 2.0 Mini', 'Seedance 2.0', 'Seedance 2.0 Fast', 'Seedance 2.5'];

  container.innerHTML = state.shots
    .map((shot, idx) => {
      const params = getShotVideoParams(shot);
      const promptValue = String(shot.videoMotionPrompt || '');
      const isStaticShot = isLocalStaticShot(shot);
      const shotIndexLabel = String(idx + 1).padStart(2, '0');
      return `
      <div class="step3-shot-card ${isStaticShot ? 'is-static' : ''}" data-step3-idx="${idx}">
        <div class="step3-thumb-box">
          <div class="step3-thumb step3-open-lightbox" title="点击查看大图与分镜提示词">
            ${
              shot.firstFrameImageUrl
                ? `<img src="${escapeHtml(shot.firstFrameImageUrl)}" alt="镜头 ${idx + 1} 首帧" /><div class="thumb-hover-overlay"><span>查看提示词</span></div>`
                : '<div class="empty-frame-placeholder"><span>未生成首帧</span></div>'
            }
          </div>
          <button type="button" class="btn btn-secondary btn-xs step3-upload-frame-btn" style="width:100%;height:34px;border-radius:9px;">
            ${shot.firstFrameImageUrl ? '📤 替换首帧图' : '📤 上传首帧图'}
          </button>
          ${shot.firstFrameImageUrl ? '<button type="button" class="btn btn-danger-ghost btn-xs step3-clear-frame-btn" style="width:100%;">🗑 移除首帧</button>' : ''}
        </div>

        <div class="step3-center">
          <div class="step3-card-head">
            <div class="step3-shot-heading">
              <span class="shot-index-pill">${shotIndexLabel}</span>
              <strong class="step3-shot-title" title="${escapeHtml(shot.title || `镜头 ${idx + 1}`)}">${escapeHtml(shot.title || `镜头 ${idx + 1}`)}</strong>
            </div>
            <div class="header-tools" style="gap:6px">
              <span class="submit-mode-pill"></span>
              <button type="button" class="btn btn-ghost btn-xs step3-move-up-btn" title="上移分镜" ${idx === 0 ? 'disabled' : ''}>↑</button>
              <button type="button" class="btn btn-ghost btn-xs step3-move-down-btn" title="下移分镜" ${idx === state.shots.length - 1 ? 'disabled' : ''}>↓</button>
              <button type="button" class="btn btn-danger-ghost btn-xs step3-del-shot-btn" title="删除整个分镜">✕</button>
            </div>
          </div>

          <div class="step3-params-row">
            <div class="field-group dynamic-only">
              <label>模型</label>
              <select class="step3-model-select control-h">
                ${modelOptions.map((m) => `<option value="${m}" ${params.model === m ? 'selected' : ''}>${m}</option>`).join('')}
              </select>
            </div>
            <div class="field-group">
              <label>比例</label>
              <select class="step3-ratio-select control-h">
                ${ratioOptions.map((r) => `<option value="${r.value}" ${params.ratio === r.value ? 'selected' : ''}>${r.label}</option>`).join('')}
              </select>
            </div>
            <div class="field-group static-only">
              <label>静态运镜</label>
              <select class="step3-motion-select control-h">
                <option value="zoom_in" ${(shot.cameraMotion || 'zoom_in') === 'zoom_in' ? 'selected' : ''}>缓缓推进</option>
                <option value="zoom_out" ${shot.cameraMotion === 'zoom_out' ? 'selected' : ''}>缓缓拉远</option>
                <option value="pan_left" ${shot.cameraMotion === 'pan_left' ? 'selected' : ''}>缓慢左移</option>
                <option value="pan_right" ${shot.cameraMotion === 'pan_right' ? 'selected' : ''}>缓慢右移</option>
                <option value="static" ${shot.cameraMotion === 'static' ? 'selected' : ''}>完全静止</option>
              </select>
            </div>
            <div class="field-group dynamic-only">
              <label>分辨率</label>
              <select class="step3-resolution-select control-h">
                <option value="auto">模型默认</option>
                <option value="480p">480p</option>
                <option value="720p">720p</option>
                <option value="1080p">1080p</option>
              </select>
            </div>
            <div class="field-group">
              <div class="label-row">
                <label>时长</label>
                <span class="duration-badge step3-dur-val">${params.duration}s</span>
              </div>
              <div class="slider-control-shell control-h">
                <span class="slider-edge">${params.minDur}s</span>
                <input type="range" class="duration-slider step3-dur-range" min="${params.minDur}" max="15" step="1" value="${params.duration}" />
                <span class="slider-edge">15s</span>
              </div>
            </div>
          </div>

          <div class="field-group static-only">
            <div class="label-row">
              <label for="static-caption-${idx}">顶部文案（可选）</label>
              <div class="header-tools">
                <span class="char-counter step3-caption-count">${(shot.staticCaption || '').length}/200</span>
                <button type="button" class="btn btn-ghost btn-xs step3-preview-caption">预览排字</button>
              </div>
            </div>
            <textarea id="static-caption-${idx}" class="step3-caption" rows="3" maxlength="200" placeholder="首行输入标题，换行输入正文">${escapeHtml(shot.staticCaption)}</textarea>
          </div>
          <div class="field-group step3-prompt-field">
            <div class="label-row">
              <label for="motion-prompt-${idx}">豆包动态提示词</label>
              <span class="char-counter step3-char-count">${promptValue.length} 字</span>
            </div>
            <textarea id="motion-prompt-${idx}" class="step3-video-prompt" placeholder="已有首帧时，留空即可本地生成。填写后改用豆包。">${escapeHtml(promptValue)}</textarea>
          </div>
        </div>

        <div class="step3-output-box">
          <div class="step3-video-slot"></div>
          <div class="step3-output-actions">
            <button type="button" class="btn btn-primary btn-sm step3-gen-video-btn" style="width:100%"></button>
            <button type="button" class="btn btn-secondary btn-xs step3-upload-video-btn" style="width:100%;height:34px;border-radius:9px;">
              ${shot.videoUrl ? '📤 替换分镜视频' : '📤 上传分镜视频'}
            </button>
            <div class="header-tools step3-video-tools" style="width:100%;gap:6px">
              <a class="btn btn-ghost btn-xs step3-download-video" download style="flex:1;text-align:center">⬇ 下载 MP4</a>
              <button type="button" class="btn btn-danger-ghost btn-xs step3-clear-video-btn" style="flex:1">🗑 移除视频</button>
            </div>
          </div>
        </div>
      </div>
      `;
    })
    .join('');

  container.querySelectorAll('.step3-shot-card').forEach((card) => {
    const idx = Number(card.dataset.step3Idx);
    const shot = state.shots[idx];
    function editSettings(changes) {
      const previousMode = isLocalStaticShot(shot);
      const discardedClip = applyShotSettings(shot, changes);
      if (previousMode !== isLocalStaticShot(shot)) shot.videoError = '';
      if (discardedClip || previousMode !== isLocalStaticShot(shot)) {
        updateStep3Card(card, shot, idx);
        renderShots();
        updateVideoQueueStats();
      }
    }
    updateStep3Card(card, shot, idx);
    card.querySelector('.step3-open-lightbox').addEventListener('click', () => {
      openShotLightbox(state.shots[idx], idx);
    });
    card.querySelector('.step3-upload-frame-btn').addEventListener('click', () => {
      triggerShotImageUpload(idx);
    });
    card.querySelector('.step3-model-select').addEventListener('change', (e) => {
      const nextModel = e.target.value;
      state.shots[idx].videoModel = nextModel;
      const resSelect = card.querySelector('.step3-resolution-select');
      if (resSelect) {
        const canPick = modelSupportsResolution(nextModel);
        resSelect.disabled = !canPick;
        if (!canPick) {
          resSelect.value = 'auto';
          state.shots[idx].videoResolution = 'auto';
        } else if (resSelect.value === 'auto') {
          resSelect.value = '720p';
          state.shots[idx].videoResolution = '720p';
        }
      }
    });
    card.querySelector('.step3-ratio-select').addEventListener('change', (e) => {
      editSettings({ videoRatio: e.target.value });
      persistProjectSilent();
    });
    card.querySelector('.step3-resolution-select')?.addEventListener('change', (e) => {
      state.shots[idx].videoResolution = e.target.value;
    });
    card.querySelector('.step3-motion-select')?.addEventListener('change', async (e) => {
      editSettings({ cameraMotion: e.target.value });
      await persistProjectSilent();
    });
    card.querySelector('.step3-dur-range').addEventListener('input', (e) => {
      const val = Number(e.target.value) || 6;
      editSettings({ videoDuration: val, durationSec: val });
      card.querySelector('.step3-dur-val').textContent = `${val}s`;
    });
    card.querySelector('.step3-dur-range').addEventListener('change', () => {
      renderShots();
      persistProjectSilent();
    });
    card.querySelector('.step3-caption').addEventListener('input', (e) => {
      editSettings({ staticCaption: e.target.value });
      card.querySelector('.step3-caption-count').textContent = `${e.target.value.length}/200`;
    });
    card.querySelector('.step3-caption').addEventListener('change', () => {
      renderStoryboardCopy();
      persistProjectSilent();
    });
    card.querySelector('.step3-preview-caption').addEventListener('click', (e) => {
      previewStaticFrame(shot, e.currentTarget);
    });
    card.querySelector('.step3-video-prompt').addEventListener('input', (e) => {
      editSettings({ videoMotionPrompt: e.target.value });
      const counter = card.querySelector('.step3-char-count');
      if (counter) counter.textContent = `${e.target.value.length} 字`;
    });
    card.querySelector('.step3-video-prompt').addEventListener('change', () => {
      renderShots();
      persistProjectSilent();
    });
    card.querySelector('.step3-gen-video-btn').addEventListener('click', async (e) => {
      await generateShotVideo(idx, e.currentTarget);
    });
    card.querySelector('.step3-upload-video-btn').addEventListener('click', () => {
      triggerShotVideoUpload(idx);
    });
    card.querySelector('.step3-clear-frame-btn')?.addEventListener('click', async () => {
      await clearShotFrame(idx);
    });
    card.querySelector('.step3-clear-video-btn')?.addEventListener('click', async () => {
      await clearShotVideo(idx);
    });
    card.querySelector('.step3-move-up-btn')?.addEventListener('click', async () => {
      await moveShotOrder(idx, -1);
    });
    card.querySelector('.step3-move-down-btn')?.addEventListener('click', async () => {
      await moveShotOrder(idx, 1);
    });
    card.querySelector('.step3-del-shot-btn')?.addEventListener('click', async () => {
      await deleteShotByIndex(idx);
    });
  });
}

function updateVideoQueueStats() {
  const count = state.shots.filter((s) => s.videoUrl).length;
  $('videoQueueStats').textContent = `${state.shots.length} 个分镜 · 已就绪 ${count} 段视频`;
}

function updateStep3Card(card, shot, idx) {
  const local = isLocalStaticShot(shot);
  const params = getShotVideoParams(shot);
  card.classList.toggle('is-static', local);
  const pill = card.querySelector('.submit-mode-pill');
  pill.className = `submit-mode-pill ${local || shot.firstFrameImageUrl ? 'i2v' : 't2v'}`;
  pill.textContent = local ? '本地静态视频' : shot.firstFrameImageUrl ? '豆包 · 首帧图 + 提示词' : '豆包 · 文生视频';
  const resolutionSelect = card.querySelector('.step3-resolution-select');
  resolutionSelect.disabled = !params.canPickRes;
  resolutionSelect.value = params.resolution;
  const slider = card.querySelector('.step3-dur-range');
  slider.min = params.minDur;
  slider.value = params.duration;
  card.querySelector('.slider-edge').textContent = `${params.minDur}s`;
  card.querySelector('.step3-dur-val').textContent = `${params.duration}s`;

  const slot = card.querySelector('.step3-video-slot');
  const button = card.querySelector('.step3-gen-video-btn');
  const job = activeVideoJobs.get(shot);
  button.disabled = job?.status === 'running';
  button.textContent = button.disabled
    ? job.local ? '本地生成中…' : '豆包生成中…'
    : local
      ? shot.videoUrl ? '本地重新生成视频' : '本地生成静态视频'
      : shot.videoUrl ? '豆包重新生成视频' : '豆包生成此分镜视频';
  card.querySelector('.step3-video-tools').classList.toggle('hidden', !shot.videoUrl && !shot.videoError);
  const download = card.querySelector('.step3-download-video');
  download.classList.toggle('hidden', !shot.videoUrl);
  if (shot.videoUrl) download.href = shot.videoUrl;
  else download.removeAttribute('href');
  card.querySelector('.step3-upload-video-btn').textContent = shot.videoUrl ? '📤 替换分镜视频' : '📤 上传分镜视频';
  slot.classList.toggle('has-video', Boolean(shot.videoUrl && !shot.videoError));
  if (job?.status === 'running') {
    renderShotProgressPanel(idx);
  } else if (shot.videoError) {
    slot.innerHTML = `<div class="video-slot-progress is-error"><div class="progress-head">视频生成失败</div><div class="progress-logs">${escapeHtml(shot.videoError)}</div></div>`;
  } else if (shot.videoUrl) {
    slot.innerHTML = `<video src="${escapeHtml(shot.videoUrl)}" controls playsinline></video>`;
  } else {
    slot.innerHTML = `<div class="video-slot-empty"><div class="play-ring">▶</div><span>${local ? '生成后可在此预览静态视频' : '等待生成分镜视频'}</span></div>`;
  }
}

function renderTimeline() {
  const container = $('timelinePreview');
  if (!container) return;
}

function ensureImageConfigOrOpenModal() {
  if (!config.image.baseUrl || !config.image.model || !config.image.apiKey) {
    showToast('请先配置生图 API 地址、模型与 API Key', true);
    syncConfigModalFromState();
    $('configModal').classList.remove('hidden');
    return false;
  }
  return true;
}

async function handleGenerateAssetImage(idx, btn) {
  if (!ensureImageConfigOrOpenModal()) return;
  const asset = state.globalAssets[idx];
  const origText = btn.textContent;
  btn.disabled = true;
  btn.textContent = '生成中…';

  try {
    const res = await apiJson('/api/generate-image', {
      method: 'POST',
      body: JSON.stringify({
        prompt: asset.prompt,
        imageConfig: config.image,
        size: $('imageSizeSelect').value,
        quality: config.image.quality,
        saveDir: getEffectiveSaveDir(),
        category: 'assets',
        prefix: `asset_${idx + 1}`
      })
    });
    state.globalAssets[idx].imageUrl = res.data.imageUrl;
    state.globalAssets[idx].localPath = res.data.localPath || '';
    renderAssets();
    await persistProjectSilent();
    showToast(`资产「${asset.name}」已保存：${res.data.localPath || res.data.filename}`);
  } catch (err) {
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = origText;
  }
}

async function handleGenerateShotImage(idx, btn) {
  if (!ensureImageConfigOrOpenModal()) return;
  const shot = state.shots[idx];
  const origText = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = '生成中…';
  }

  try {
    const res = await apiJson('/api/generate-image', {
      method: 'POST',
      body: JSON.stringify({
        prompt: shot.firstFramePrompt,
        imageConfig: config.image,
        size: $('imageSizeSelect').value,
        quality: config.image.quality,
        saveDir: getEffectiveSaveDir(),
        category: 'frames',
        prefix: `shot_${idx + 1}`
      })
    });
    if (!state.shots.includes(shot)) return false;
    applyShotSettings(shot, { firstFrameImageUrl: res.data.imageUrl, firstFrameLocalPath: res.data.localPath || '' });
    renderAll();
    await persistProjectSilent();
    showToast(`镜头 ${idx + 1} 首帧已保存：${res.data.localPath || res.data.filename}`);
    return true;
  } catch (err) {
    showToast(`镜头 ${idx + 1} 生图失败：${err.message}`, true);
    return false;
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = origText;
    }
  }
}

const activeVideoJobs = new WeakMap();

async function generateShotVideo(idx, btn) {
  const shot = state.shots[idx];
  if (!shot || activeVideoJobs.get(shot)?.status === 'running') return false;
  if (!isLocalStaticShot(shot)) return handleGenerateShotVideoWithDoubao(idx, btn);

  const inputs = staticVideoInputs(shot);
  const job = { local: true, status: 'running', logs: [`正在将首帧和顶部文案合成为 ${inputs.durationSec} 秒 MP4…`] };
  activeVideoJobs.set(shot, job);
  const cardForShot = () => document.querySelector(`.step3-shot-card[data-step3-idx="${state.shots.indexOf(shot)}"]`);
  function refreshCard() {
    const card = cardForShot();
    if (card) updateStep3Card(card, shot, state.shots.indexOf(shot));
  }
  refreshCard();
  try {
    const res = await apiJson('/api/generate-static-video', {
      method: 'POST',
      body: JSON.stringify({ ...inputs, saveDir: getEffectiveSaveDir(), prefix: `shot_${idx + 1}` })
    });
    if (!state.shots.includes(shot) || activeVideoJobs.get(shot) !== job) return false;
    if (!isLocalStaticShot(shot) || JSON.stringify(inputs) !== JSON.stringify(staticVideoInputs(shot))) {
      showToast('分镜设置已变更，请按当前设置重新生成');
      return false;
    }
    Object.assign(shot, {
      videoSource: 'static', videoUrl: res.data.videoUrl, videoLocalPath: res.data.localPath || '', videoError: '',
      videoDuration: inputs.durationSec, durationSec: inputs.durationSec, videoRatio: inputs.ratio, videoResolution: inputs.resolution
    });
    renderShots();
    updateVideoQueueStats();
    await persistProjectSilent();
    showToast(`已生成 ${inputs.durationSec} 秒静态视频，可在分镜右侧预览`);
    return true;
  } catch (err) {
    if (state.shots.includes(shot) && activeVideoJobs.get(shot) === job) {
      shot.videoError = err.message;
      showToast(`本地视频生成失败：${err.message}`, true);
    }
    return false;
  } finally {
    if (activeVideoJobs.get(shot) === job) {
      activeVideoJobs.delete(shot);
      refreshCard();
    }
  }
}

function renderShotProgressPanel(idx) {
  const job = activeVideoJobs.get(state.shots[idx]);
  const slot = document.querySelector(`.step3-shot-card[data-step3-idx="${idx}"] .step3-video-slot`);
  if (!slot || !job) return;
  const isErr = job.status === 'error';
  const logs = (job.logs || []).slice(-25);

  const existingLogsEl = slot.querySelector('.progress-logs');
  const prevScrollTop = existingLogsEl ? existingLogsEl.scrollTop : 0;
  const wasAtBottom =
    !existingLogsEl ||
    existingLogsEl.scrollHeight - existingLogsEl.scrollTop - existingLogsEl.clientHeight < 24;

  slot.classList.remove('has-video');
  slot.innerHTML = `
    <div class="video-slot-progress ${isErr ? 'is-error' : ''}">
      <div class="progress-head">
        <span>${job.local ? '本地视频生成中' : isErr ? '❌ 豆包生成失败' : '⏳ 豆包 CLI 执行中'}</span>
        <div class="header-tools" style="gap:6px">
          ${job.local ? '' : `<span class="progress-elapsed">${job.elapsedSec || 0}s</span>`}
          ${!isErr && job.taskId ? `<button type="button" class="btn btn-danger-ghost btn-xs cancel-doubao-task-btn" style="padding:1px 6px;font-size:11px">取消</button>` : ''}
        </div>
      </div>
      <div class="progress-logs">
        ${logs.map((line) => `<div class="progress-log-line">${escapeHtml(line)}</div>`).join('')}
      </div>
    </div>
  `;
  const cancelBtn = slot.querySelector('.cancel-doubao-task-btn');
  if (cancelBtn && job.taskId) {
    cancelBtn.addEventListener('click', async () => {
      cancelBtn.disabled = true;
      cancelBtn.textContent = '取消中…';
      try {
        await apiJson('/api/doubao/cancel-task', {
          method: 'POST',
          body: JSON.stringify({ taskId: job.taskId })
        });
      } catch {}
    });
  }
  const logsEl = slot.querySelector('.progress-logs');
  if (logsEl) {
    logsEl.scrollTop = wasAtBottom ? logsEl.scrollHeight : prevScrollTop;
  }
}

async function handleGenerateShotVideoWithDoubao(idx, btn) {
  const shot = state.shots[idx];
  const prompt = (shot.videoMotionPrompt || shot.firstFramePrompt || '').trim();
  if (!prompt) {
    showToast(`镜头 ${idx + 1} 缺少分镜视频提示词`, true);
    return false;
  }

  const params = getShotVideoParams(shot);
  const origText = btn ? btn.textContent : '';
  const taskId = `doubao_${idx}_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
  const startedAt = Date.now();

  if (btn) {
    btn.disabled = true;
    btn.textContent = '豆包生成中 0s…';
  }

  activeVideoJobs.set(shot, {
    taskId,
    status: 'running',
    elapsedSec: 0,
    logs: [`▶ 正在提交任务（${params.model} · ${params.ratio} · ${params.duration}s）…`]
  });
  renderShotProgressPanel(idx);

  const pollTimer = setInterval(async () => {
    const elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
    if (btn) btn.textContent = `豆包生成中 ${elapsedSec}s…`;
    const cur = activeVideoJobs.get(shot);
    if (cur?.taskId === taskId) {
      cur.elapsedSec = elapsedSec;
      renderShotProgressPanel(state.shots.indexOf(shot));
    }
    try {
      const stRes = await apiJson(`/api/doubao/task-status?taskId=${encodeURIComponent(taskId)}`);
      if (stRes.data && activeVideoJobs.get(shot)?.taskId === taskId) {
        activeVideoJobs.set(shot, {
          taskId,
          status: 'running',
          elapsedSec: stRes.data.elapsedSec ?? elapsedSec,
          logs: stRes.data.logs?.length ? stRes.data.logs : cur?.logs || []
        });
        renderShotProgressPanel(state.shots.indexOf(shot));
      }
    } catch {
      // ignore transient poll error
    }
  }, 1200);

  try {
    const res = await apiJson('/api/doubao/generate-video', {
      method: 'POST',
      body: JSON.stringify({
        taskId,
        prompt,
        imageLocalPath: shot.firstFrameLocalPath || '',
        imageUrl: shot.firstFrameImageUrl || '',
        doubaoConfig: {
          ...config.doubao,
          model: params.model,
          ratio: params.ratio,
          resolution: params.resolution,
          duration: params.duration
        },
        saveDir: getEffectiveSaveDir(),
        prefix: `shot_${idx + 1}`
      })
    });
    clearInterval(pollTimer);
    if (activeVideoJobs.get(shot)?.taskId !== taskId || !state.shots.includes(shot)) return false;
    activeVideoJobs.delete(shot);
    if (isLocalStaticShot(shot)) {
      renderStep3VideoQueue();
      showToast('分镜已切换为静态，可按当前设置本地生成视频');
      return false;
    }
    shot.videoSource = 'doubao';
    shot.videoError = '';
    shot.videoUrl = res.data.videoUrl;
    shot.videoLocalPath = res.data.localPath || '';
    hideDoubaoAlertBanner();
    renderAll();
    await persistProjectSilent();
    await loadDoubaoAccountsSilent();
    const accNote = res.data.usedAccountName
      ? res.data.switchedCount > 0
        ? `（已自动切号至「${res.data.usedAccountName}」）`
        : `（账号：${res.data.usedAccountName}）`
      : '';
    showToast(`镜头 ${idx + 1} 豆包视频已保存${accNote}：${res.data.localPath || res.data.filename}`);
    return true;
  } catch (err) {
    clearInterval(pollTimer);
    if (activeVideoJobs.get(shot)?.taskId !== taskId || !state.shots.includes(shot)) return false;
    shot.videoError = err.message;
    const prev = activeVideoJobs.get(shot);
    const logs = [...(prev?.logs || []), `❌ ${err.message}`];
    activeVideoJobs.set(shot, {
      taskId,
      status: 'error',
      elapsedSec: Math.floor((Date.now() - startedAt) / 1000),
      logs
    });
    renderStep3VideoQueue();
    renderShotProgressPanel(state.shots.indexOf(shot));
    showDoubaoAlertBanner(`镜头 ${idx + 1} 生成失败：${err.message}`);
    await loadDoubaoAccountsSilent();
    showToast(`镜头 ${idx + 1} 豆包生视频失败：${err.message}`, true);
    return false;
  } finally {
    clearInterval(pollTimer);
    if (btn) {
      btn.disabled = false;
      btn.textContent = origText;
    }
  }
}

function renderTtsState() {
  const voiceEl = $('ttsVoiceSelect');
  const rateEl = $('ttsRateRange');
  const pitchEl = $('ttsPitchRange');
  const textEl = $('ttsTextInput');
  if (!voiceEl || !textEl) return;

  voiceEl.value = state.ttsVoice || 'zh-CN-XiaoxiaoNeural';
  const rate = Number(state.ttsRate) || 0;
  const pitch = Number(state.ttsPitch) || 0;
  rateEl.value = String(rate);
  pitchEl.value = String(pitch);
  $('ttsRateVal').textContent = `${rate >= 0 ? '+' : ''}${rate}%`;
  $('ttsPitchVal').textContent = `${pitch >= 0 ? '+' : ''}${pitch}Hz`;
  textEl.value = state.ttsText || '';
  $('ttsCharCount').textContent = `${(state.ttsText || '').length} 字`;

  const row = $('ttsResultRow');
  if (state.ttsAudioUrl) {
    $('ttsAudioPlayer').src = state.ttsAudioUrl;
    $('downloadTtsMp3').href = state.ttsAudioUrl;
    $('ttsDurationMeta').textContent = state.ttsAudioLocalPath ? '已生成统一配音' : '';
    const srtLink = $('downloadTtsSrt');
    if (state.ttsSrtUrl) {
      srtLink.href = state.ttsSrtUrl;
      srtLink.classList.remove('hidden');
    } else {
      srtLink.classList.add('hidden');
    }
    row.classList.remove('hidden');
  } else {
    $('ttsAudioPlayer').removeAttribute('src');
    row.classList.add('hidden');
  }
}

function extractUnifiedNarration() {
  // 1. 优先从各分镜已拆解的 narration 拼接
  const fromShots = state.shots.map((s) => (s.narration || '').trim()).filter(Boolean);
  if (fromShots.length > 0) {
    return fromShots.join('\n');
  }

  // 2. 从原始脚本中提取「口播：「...」 / 旁白：... / voiceover speaking: "..."」
  const raw = ($('storyboardInput')?.value || state.storyboardPrompt || '').trim();
  if (!raw) return '';

  const lines = [];
  const cnMatches = [...raw.matchAll(/(?:口播|旁白|解说|台词)[：:\s]*[「“"]([^」”"\n]+)[」”"]/g)];
  for (const m of cnMatches) {
    const t = m[1].trim();
    if (t && !lines.includes(t)) lines.push(t);
  }
  if (lines.length > 0) return lines.join('\n');

  const enMatches = [...raw.matchAll(/voiceover\s+speaking[：:\s]*["“「]([^"”」\n]+)["”」]/gi)];
  for (const m of enMatches) {
    const t = m[1].trim();
    if (t && !lines.includes(t)) lines.push(t);
  }
  return lines.join('\n');
}

function collectCurrentProjectState() {
  state.projectTitle = $('projectTitleInput').value.trim() || '未命名项目';
  state.storyboardPrompt = $('storyboardInput').value;
  state.visualStyle = $('styleHintInput').value;
  state.extractAssets = $('extractAssetsCheckbox').checked;
  if ($('ttsTextInput')) {
    state.ttsText = $('ttsTextInput').value;
    state.ttsVoice = $('ttsVoiceSelect').value;
    state.ttsRate = Number($('ttsRateRange').value) || 0;
    state.ttsPitch = Number($('ttsPitchRange').value) || 0;
  }
  return state;
}

let pendingProjectSave = Promise.resolve();
function persistProjectSilent() {
  if (!state.id) return false;
  const url = `/api/projects/${encodeURIComponent(state.id)}`;
  const body = JSON.stringify(collectCurrentProjectState());
  // Save snapshots in edit order when a field blurs just before generation finishes.
  pendingProjectSave = pendingProjectSave.then(async () => {
    try {
      const res = await apiJson(url, { method: 'PUT', body });
      workspace = res.data.workspace;
      renderSidebar();
      return true;
    } catch {
      return false;
    }
  });
  return pendingProjectSave;
}

async function handleScriptFileUpload(file) {
  if (!file) return;
  if (file.size > 10 * 1024 * 1024) {
    showToast('文件大小不能超过 10MB', true);
    return;
  }

  const btn = $('uploadScriptBtn');
  const origText = btn.textContent;
  btn.disabled = true;
  btn.textContent = '解析文件中…';

  try {
    const dotIdx = file.name.lastIndexOf('.');
    const ext = dotIdx >= 0 ? file.name.slice(dotIdx).toLowerCase() : '';
    let text = '';

    if (PLAIN_TEXT_EXTS.has(ext) || !ext) {
      text = (await file.text()).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
      if (!text) throw new Error('文件内容为空');
    } else {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let binary = '';
      const chunkSize = 0x8000;
      for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
      }
      const base64 = btoa(binary);
      const res = await apiJson('/api/parse-script-file', {
        method: 'POST',
        body: JSON.stringify({ filename: file.name, base64 })
      });
      text = res.data.text;
    }

    $('storyboardInput').value = text;
    state.storyboardPrompt = text;
    const badge = $('uploadedFileBadge');
    badge.textContent = `已导入：${file.name}（${text.length} 字）`;
    badge.classList.remove('hidden');
    showToast(`已导入脚本文件「${file.name}」`);
  } catch (err) {
    showToast(err.message || '读取脚本文件失败', true);
  } finally {
    btn.disabled = false;
    btn.textContent = origText;
    $('scriptFileInput').value = '';
  }
}

function addManualAsset() {
  state.globalAssets.push({
    id: `asset_${Date.now()}`,
    type: 'character',
    name: '新资产',
    prompt: '',
    imageUrl: ''
  });
  renderAssets();
}

async function init() {
  syncDoubaoControlsFromConfig();

  // 健康检查
  try {
    const health = await apiJson('/api/health');
    const badge = $('healthBadge');
    badge.className = 'badge badge-ok';
    const parts = [`Node ${health.nodeVersion}`];
    parts.push(health.codexAvailable ? 'Codex 就绪' : '无 Codex');
    parts.push(health.doubaoAvailable ? '豆包 CLI 就绪' : '无豆包 CLI');
    parts.push(health.edgeTtsAvailable ? 'Edge TTS 就绪' : '未装 Edge TTS');
    parts.push(health.ffmpegAvailable ? 'ffmpeg 就绪' : '无 ffmpeg');
    badge.textContent = parts.join(' · ');
    const ttsPill = $('edgeTtsStatusPill');
    if (ttsPill) {
      ttsPill.textContent = health.edgeTtsAvailable ? 'Edge TTS 就绪（免费）' : '需安装：pip3 install edge-tts';
      ttsPill.className = `submit-mode-pill ${health.edgeTtsAvailable ? 'i2v' : 't2v'}`;
    }
    if (health.codexAvailable && (!config.codex.commandPath || config.codex.commandPath === 'codex') && health.codexPath) {
      config.codex.commandPath = health.codexPath;
    }
    if (health.doubaoAvailable && (!config.doubao.commandPath || config.doubao.commandPath === 'doubao') && health.doubaoPath) {
      config.doubao.commandPath = health.doubaoPath;
    }
    if (!health.codexAvailable) {
      $('decomposeMode').value = 'local';
    }
  } catch {
    $('healthBadge').textContent = '服务连接异常';
  }

  // 加载豆包多账号池
  await loadDoubaoAccountsSilent();

  // 加载工作区（文件夹 + 项目列表）
  try {
    const res = await apiJson('/api/workspace');
    workspace = res.data;
    const lastId = localStorage.getItem(STORAGE_KEY_ACTIVE_PROJECT);
    const active = workspace.projects.find((p) => p.id === lastId) || workspace.projects[0];
    if (active) {
      loadProjectIntoEditor(active);
    } else if (workspace.folders.length) {
      await handleCreateProject(workspace.folders[0].id, true);
    }
  } catch (err) {
    showToast(`加载项目列表失败：${err.message}`, true);
  }

  // 左侧目录 & 文件夹弹窗事件
  $('newFolderBtn').addEventListener('click', () => openFolderModal(null));
  $('closeFolderBtn').addEventListener('click', () => $('folderModal').classList.add('hidden'));
  $('closeFolderBackdrop').addEventListener('click', () => $('folderModal').classList.add('hidden'));
  $('cancelFolderBtn').addEventListener('click', () => $('folderModal').classList.add('hidden'));

  $('pickFolderOutputDirBtn').addEventListener('click', (e) => {
    pickDirectoryInto($('folderOutputDirInput'), e.currentTarget);
  });

  $('pickDefaultSaveDirBtn').addEventListener('click', (e) => {
    pickDirectoryInto($('defaultSaveDirInput'), e.currentTarget);
  });

  $('activeSaveDirBadge').addEventListener('click', () => {
    const folder = getActiveFolder();
    if (folder) openFolderModal(folder);
  });

  $('saveFolderBtn').addEventListener('click', async () => {
    const name = $('folderNameInput').value.trim();
    const defaultStyle = $('folderStyleInput').value.trim();
    const outputDir = $('folderOutputDirInput').value.trim();
    if (!name) {
      showToast('请输入文件夹名称', true);
      return;
    }

    try {
      if (editingFolderId) {
        const res = await apiJson(`/api/folders/${encodeURIComponent(editingFolderId)}`, {
          method: 'PUT',
          body: JSON.stringify({ name, defaultStyle, outputDir })
        });
        workspace = res.data.workspace;
        showToast(`文件夹「${name}」已更新`);
      } else {
        const res = await apiJson('/api/folders', {
          method: 'POST',
          body: JSON.stringify({ name, defaultStyle, outputDir })
        });
        workspace = res.data.workspace;
        showToast(`已新建文件夹「${name}」`);
      }
      $('folderModal').classList.add('hidden');
      renderProjectBar();
      renderSidebar();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('newProjectInActiveFolderBtn').addEventListener('click', async () => {
    const folder = getActiveFolder();
    if (folder) await handleCreateProject(folder.id);
  });

  $('applyFolderStyleBtn').addEventListener('click', () => {
    const folder = getActiveFolder();
    if (folder?.defaultStyle) {
      $('styleHintInput').value = folder.defaultStyle;
      state.visualStyle = folder.defaultStyle;
      showToast(`已套用「${folder.name}」的默认风格`);
    }
  });

  const titleInputEl = $('projectTitleInput');
  let lastSavedTitle = '';

  titleInputEl.addEventListener('focus', () => {
    lastSavedTitle = titleInputEl.value.trim();
  });

  titleInputEl.addEventListener('input', (e) => {
    state.projectTitle = e.target.value;
    const activeTitleEl = document.querySelector('.project-item.active .project-item-title');
    if (activeTitleEl) {
      activeTitleEl.textContent = e.target.value.trim() || '未命名项目';
    }
    renderProjectBar();
  });

  titleInputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      titleInputEl.blur();
    }
  });

  titleInputEl.addEventListener('blur', async () => {
    const nextTitle = titleInputEl.value.trim() || '未命名项目';
    titleInputEl.value = nextTitle;
    state.projectTitle = nextTitle;
    if (nextTitle !== lastSavedTitle) {
      const ok = await persistProjectSilent();
      if (ok) {
        lastSavedTitle = nextTitle;
        showToast(`项目标题已保存为「${nextTitle}」`);
      }
    }
  });

  $('extractAssetsCheckbox').addEventListener('change', (e) => {
    state.extractAssets = e.target.checked;
  });

  // 脚本文件上传与拖拽
  $('uploadScriptBtn').addEventListener('click', () => $('scriptFileInput').click());
  $('scriptFileInput').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) handleScriptFileUpload(file);
  });

  const storyboardEl = $('storyboardInput');
  storyboardEl.addEventListener('dragover', (e) => {
    e.preventDefault();
    storyboardEl.classList.add('drag-over');
  });
  storyboardEl.addEventListener('dragleave', () => storyboardEl.classList.remove('drag-over'));
  storyboardEl.addEventListener('drop', (e) => {
    e.preventDefault();
    storyboardEl.classList.remove('drag-over');
    const file = e.dataTransfer?.files?.[0];
    if (file) handleScriptFileUpload(file);
  });

  $('loadExampleBtn').addEventListener('click', () => {
    $('storyboardInput').value = EXAMPLE_STORYBOARD;
    $('uploadedFileBadge').classList.add('hidden');
    showToast('已填入示例分镜提示词');
  });

  // 模型配置弹窗
  $('openConfigBtn').addEventListener('click', () => {
    syncConfigModalFromState();
    $('configModal').classList.remove('hidden');
  });
  $('closeConfigBtn').addEventListener('click', () => $('configModal').classList.add('hidden'));
  $('closeConfigBackdrop').addEventListener('click', () => $('configModal').classList.add('hidden'));
  $('reuseImgCreds').addEventListener('change', toggleLlmInputs);

  $('inspectDoubaoHelpBtn').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const box = $('doubaoHelpOutput');
    btn.disabled = true;
    btn.textContent = '检测中…';
    try {
      const res = await apiJson('/api/doubao/help', {
        method: 'POST',
        body: JSON.stringify({ commandPath: $('doubaoCommandPath').value.trim() })
      });
      box.textContent = `[${res.data.bin} --help]
${res.data.output || '（无输出）'}`;
      box.classList.remove('hidden');
    } catch (err) {
      box.textContent = err.message;
      box.classList.remove('hidden');
    } finally {
      btn.disabled = false;
      btn.textContent = '🔍 检测 doubao --help';
    }
  });

  $('saveConfigBtn').addEventListener('click', () => {
    saveConfigToStorage({
      image: {
        baseUrl: $('imgBaseUrl').value.trim(),
        model: $('imgModel').value.trim(),
        apiKey: $('imgApiKey').value.trim(),
        quality: $('imgQuality').value
      },
      storage: {
        defaultSaveDir: $('defaultSaveDirInput').value.trim()
      },
      doubao: {
        ...config.doubao,
        commandPath: $('doubaoCommandPath').value.trim() || 'doubao',
        timeoutSec: Math.min(1800, Math.max(30, Number($('doubaoTimeoutSec').value) || 600)),
        argsTemplate: $('doubaoArgsTemplate').value.trim()
      },
      codex: {
        commandPath: $('codexCommandPath').value.trim() || 'codex',
        model: $('codexModel').value.trim(),
        profile: $('codexProfile').value.trim(),
        extraArgs: $('codexExtraArgs').value.trim(),
        timeoutSec: Math.min(600, Math.max(15, Number($('codexTimeoutSec').value) || 180))
      },
      llm: {
        reuseImageCreds: $('reuseImgCreds').checked,
        baseUrl: $('llmBaseUrl').value.trim(),
        model: $('llmModel').value.trim() || 'gpt-4o-mini',
        apiKey: $('llmApiKey').value.trim()
      }
    });
    $('configModal').classList.add('hidden');
    renderProjectBar();
    showToast('模型、保存路径、豆包 CLI 与 Codex CLI 配置已保存');
  });

  // 第 3 步：豆包视频生成参数交互（比例 / 时长 / 模型）
  document.querySelectorAll('#doubaoRatioGroup .ratio-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      config.doubao.ratio = btn.dataset.ratio;
      saveConfigToStorage(config);
      syncDoubaoControlsFromConfig();
    });
  });

  $('doubaoDurationRange').addEventListener('input', (e) => {
    const val = Number(e.target.value) || 6;
    $('doubaoDurationValue').textContent = `${val}s`;
    config.doubao.duration = val;
    saveConfigToStorage(config);
  });

  $('doubaoModelSelect').addEventListener('change', (e) => {
    config.doubao.model = e.target.value;
    if (!modelSupportsResolution(e.target.value)) {
      config.doubao.resolution = 'auto';
    } else if (!config.doubao.resolution || config.doubao.resolution === 'auto') {
      config.doubao.resolution = '720p';
    }
    saveConfigToStorage(config);
    syncDoubaoControlsFromConfig();
  });

  $('doubaoResolutionSelect').addEventListener('change', (e) => {
    config.doubao.resolution = e.target.value;
    saveConfigToStorage(config);
  });

  $('batchDoubaoVideoBtn').addEventListener('click', async () => {
    if (!state.shots.length) {
      showToast('请先拆解出分镜后再生成视频', true);
      return;
    }
    const targets = state.shots.filter((shot) => {
      if (shot.videoUrl && (shot.videoSource === 'upload' || (isLocalStaticShot(shot) && shot.videoSource !== 'static'))) return false;
      return isLocalStaticShot(shot) || String(shot.videoMotionPrompt || '').trim();
    });
    if (!targets.length) {
      showToast('没有待生成的分镜。可上传首帧或填写动态提示词。');
      return;
    }
    const btn = $('batchDoubaoVideoBtn');
    btn.disabled = true;
    let okCount = 0;
    try {
      for (const [i, shot] of targets.entries()) {
        const idx = state.shots.indexOf(shot);
        if (idx < 0) continue;
        btn.textContent = `${isLocalStaticShot(shot) ? '本地' : '豆包'}生成中 (${i + 1}/${targets.length})…`;
        if (await generateShotVideo(idx, null)) okCount++;
      }
      showToast(`批量生成完成，共生成 ${okCount} / ${targets.length} 段视频`);
    } finally {
      btn.disabled = false;
      btn.textContent = '批量生成分镜视频';
    }
  });

  $('closeLightbox').addEventListener('click', closeLightbox);
  $('closeLightboxBtn').addEventListener('click', closeLightbox);
  $('copyLightboxPromptBtn').addEventListener('click', async () => {
    if (!currentLightboxCopyText) return;
    try {
      await navigator.clipboard.writeText(currentLightboxCopyText);
      showToast('分镜提示词已复制到剪贴板');
    } catch {
      showToast('复制失败，请手动选中复制', true);
    }
  });
  let pendingUploadShotIdx = -1;
  window.triggerShotImageUpload = function triggerShotImageUpload(idx) {
    pendingUploadShotIdx = idx;
    $('shotImageUploadInput').value = '';
    $('shotImageUploadInput').click();
  };

  $('shotImageUploadInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    const idx = pendingUploadShotIdx;
    pendingUploadShotIdx = -1;
    if (!file || idx < 0 || !state.shots[idx]) return;
    const shot = state.shots[idx];
    if (file.size > 20 * 1024 * 1024) {
      showToast('图片大小不能超过 20MB', true);
      return;
    }
    try {
      showToast(`正在上传镜头 ${idx + 1} 首帧图…`);
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let binary = '';
      const chunkSize = 0x8000;
      for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
      }
      const base64 = btoa(binary);
      const res = await apiJson('/api/upload-image', {
        method: 'POST',
        body: JSON.stringify({
          filename: file.name,
          base64,
          saveDir: getEffectiveSaveDir(),
          category: 'frames',
          prefix: `shot_${idx + 1}`
        })
      });
      if (!state.shots.includes(shot)) return;
      applyShotSettings(shot, { firstFrameImageUrl: res.data.imageUrl, firstFrameLocalPath: res.data.localPath || '' });
      renderAll();
      await persistProjectSilent();
      showToast(`镜头 ${idx + 1} 首帧图已替换为「${file.name}」`);
    } catch (err) {
      showToast(`上传首帧图失败：${err.message}`, true);
    }
  });

  let pendingUploadVideoShotIdx = -1;
  window.triggerShotVideoUpload = function triggerShotVideoUpload(idx) {
    pendingUploadVideoShotIdx = idx;
    $('shotVideoUploadInput').value = '';
    $('shotVideoUploadInput').click();
  };

  $('shotVideoUploadInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    const idx = pendingUploadVideoShotIdx;
    pendingUploadVideoShotIdx = -1;
    if (!file || idx < 0 || !state.shots[idx]) return;
    const shot = state.shots[idx];
    if (file.size > 200 * 1024 * 1024) {
      showToast('视频大小不能超过 200MB', true);
      return;
    }
    try {
      showToast(`正在上传镜头 ${idx + 1} 分镜视频…`);
      const qs = new URLSearchParams({
        filename: file.name,
        saveDir: getEffectiveSaveDir(),
        prefix: `shot_${idx + 1}`
      });
      const resp = await fetch(`/api/upload-video?${qs.toString()}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: file
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data.ok === false) {
        throw new Error(data.error || `上传失败 (${resp.status})`);
      }
      if (!state.shots.includes(shot)) return;
      activeVideoJobs.delete(shot);
      shot.videoSource = 'upload';
      shot.videoUrl = data.data.videoUrl;
      shot.videoLocalPath = data.data.localPath || '';
      shot.videoError = '';
      hideDoubaoAlertBanner();
      renderAll();
      await persistProjectSilent();
      showToast(`镜头 ${idx + 1} 分镜视频已上传：「${file.name}」`);
    } catch (err) {
      showToast(`上传分镜视频失败：${err.message}`, true);
    }
  });

  function extractDurationsFromStoryboardTable(rawText) {
    const raw = String(rawText || '');
    const map = new Map();
    // 1. 优先解析 Markdown 分镜总览表区间：| 01 · 标题 | 0.00–4.50s | ...
    const tableRangeRegex = /\|\s*0*(\d+)[^|]*\|\s*(\d+(?:\.\d+)?)\s*[–\-~—]\s*(\d+(?:\.\d+)?)\s*(?:s|秒)/gi;
    for (const m of raw.matchAll(tableRangeRegex)) {
      const num = Number(m[1]);
      const diff = Number(m[3]) - Number(m[2]);
      if (Number.isFinite(diff) && diff > 0 && !map.has(num)) {
        map.set(num, diff);
      }
    }
    // 2. 兼容单值时长列：| 01 · 标题 | 4.5s |
    const tableSingleRegex = /\|\s*0*(\d+)[^|]*\|\s*(\d+(?:\.\d+)?)\s*(?:s|秒)\s*\|/gi;
    for (const m of raw.matchAll(tableSingleRegex)) {
      const num = Number(m[1]);
      const val = Number(m[2]);
      if (Number.isFinite(val) && val > 0 && !map.has(num)) {
        map.set(num, val);
      }
    }
    // 3. 兼容二级/三级标题时长：### 01 · 舀汤钩子｜4.50s
    const headingDurRegex = /^###\s*0*(\d+)[^\n]*?[｜|（(]\s*(\d+(?:\.\d+)?)\s*(?:s|秒)/gim;
    for (const m of raw.matchAll(headingDurRegex)) {
      const num = Number(m[1]);
      const val = Number(m[2]);
      if (Number.isFinite(val) && val > 0 && !map.has(num)) {
        map.set(num, val);
      }
    }
    return map;
  }

  $('syncDurationsFromTableBtn').addEventListener('click', async () => {
    if (!state.shots.length) {
      showToast('当前还没有拆解出的分镜', true);
      return;
    }
    const raw = $('storyboardInput').value || state.storyboardPrompt || '';
    const durMap = extractDurationsFromStoryboardTable(raw);
    if (durMap.size === 0) {
      showToast('未在脚本中识别到「分镜总览表」时长（如 0.00–4.50s）', true);
      return;
    }
    const summary = [];
    state.shots.forEach((s, idx) => {
      const shotNum = Number(s.shotNumber) || idx + 1;
      const rawSec = durMap.get(shotNum) ?? durMap.get(idx + 1);
      if (rawSec) {
        const rounded = Math.max(1, Math.round(rawSec));
        const duration = Math.min(15, Math.max(String(s.videoMotionPrompt || '').trim() ? 4 : 1, rounded));
        applyShotSettings(s, { durationSec: rounded, videoDuration: duration });
        summary.push(`#${idx + 1}:${duration}s`);
      }
    });
    renderAll();
    await persistProjectSilent();
    showToast(`已从分镜总览表同步时长（${summary.join(' / ')}）`);
  });

  $('applyDoubaoDefaultsBtn').addEventListener('click', async () => {
    const model = $('doubaoModelSelect').value;
    const ratio = config.doubao.ratio || '9:16';
    const resolution = modelSupportsResolution(model) ? $('doubaoResolutionSelect').value || '720p' : 'auto';
    state.shots.forEach((s) => {
      applyShotSettings(s, { videoModel: model, videoRatio: ratio, videoResolution: resolution });
    });
    renderAll();
    await persistProjectSilent();
    showToast(`已将默认模型与比例（${model} · ${ratio}）同步到全部 ${state.shots.length} 个分镜，已保留各分镜独立时长`);
  });

  // 拆解分镜
  $('decomposeBtn').addEventListener('click', async () => {
    const storyboardPrompt = $('storyboardInput').value.trim();
    const styleHint = $('styleHintInput').value.trim();
    const extractAssets = $('extractAssetsCheckbox').checked;
    const mode = $('decomposeMode').value;

    if (!storyboardPrompt) {
      showToast('请先输入分镜提示词', true);
      return;
    }

    const llmConfig = getEffectiveLlmConfig();
    if (mode === 'llm' && (!llmConfig.baseUrl || !llmConfig.apiKey)) {
      showToast('选用 AI 大模型拆解时，请先配置 API URL 和 API Key', true);
      syncConfigModalFromState();
      $('configModal').classList.remove('hidden');
      return;
    }

    const btn = $('decomposeBtn');
    btn.disabled = true;
    btn.textContent = mode === 'codex' ? 'Codex CLI 拆解中…' : mode === 'llm' ? 'API 拆解中…' : '拆解中…';

    const targetProject = state;
    try {
      const res = await apiJson('/api/decompose', {
        method: 'POST',
        body: JSON.stringify({
          storyboardPrompt,
          styleHint,
          extractAssets,
          mode,
          llmConfig,
          codexConfig: config.codex
        })
      });
      if (state !== targetProject) return;
      if (!$('projectTitleInput').value.trim() || /^未命名项目|^新项目/.test($('projectTitleInput').value.trim())) {
        state.projectTitle = res.data.projectTitle || state.projectTitle;
        $('projectTitleInput').value = state.projectTitle;
      }
      state.visualStyle = styleHint || res.data.visualStyle || state.visualStyle;
      $('styleHintInput').value = state.visualStyle;
      state.storyboardPrompt = storyboardPrompt;
      state.publication = res.data.publication || [];
      state.extractAssets = extractAssets;
      state.globalAssets = extractAssets ? res.data.globalAssets || [] : [];
      state.shots = res.data.shots || [];
      renderAll();
      await persistProjectSilent();
      showToast(
        extractAssets
          ? `拆解完成：${state.globalAssets.length} 个固定资产，${state.shots.length} 个分镜`
          : `拆解完成：${state.shots.length} 个分镜（未提取固定资产）`
      );
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = '✨ 拆解分镜';
    }
  });

  $('addAssetBtn').addEventListener('click', addManualAsset);
  $('addAssetTopBtn').addEventListener('click', addManualAsset);

  $('addShotBtn').addEventListener('click', () => {
    const n = state.shots.length + 1;
    state.shots.push({
      id: `shot_${Date.now()}`,
      shotNumber: n,
      title: `镜头 ${n}`,
      durationSec: 3,
      cameraMotion: 'zoom_in',
      narration: '',
      firstFramePrompt: '',
      lastFramePrompt: '',
      videoMotionPrompt: '',
      firstFrameImageUrl: '',
      lastFrameImageUrl: ''
    });
    renderAll();
  });

  $('batchGenerateBtn').addEventListener('click', async () => {
    if (!state.shots.length) {
      showToast('请先拆解出分镜后再批量生图', true);
      return;
    }
    if (!ensureImageConfigOrOpenModal()) return;

    const btn = $('batchGenerateBtn');
    btn.disabled = true;
    let okCount = 0;

    for (let i = 0; i < state.shots.length; i++) {
      btn.textContent = `生成中 (${i + 1}/${state.shots.length})…`;
      const ok = await handleGenerateShotImage(i, null);
      if (ok) okCount++;
    }

    btn.disabled = false;
    btn.textContent = '🎨 一键生成全部首帧';
    showToast(`批量生图结束：成功 ${okCount} / ${state.shots.length} 张`);
  });

  // 第 4 步：免费 Edge TTS 统一配音交互
  $('ttsRateRange').addEventListener('input', (e) => {
    const val = Number(e.target.value) || 0;
    state.ttsRate = val;
    $('ttsRateVal').textContent = `${val >= 0 ? '+' : ''}${val}%`;
  });

  $('ttsPitchRange').addEventListener('input', (e) => {
    const val = Number(e.target.value) || 0;
    state.ttsPitch = val;
    $('ttsPitchVal').textContent = `${val >= 0 ? '+' : ''}${val}Hz`;
  });

  $('ttsVoiceSelect').addEventListener('change', (e) => {
    state.ttsVoice = e.target.value;
  });

  $('ttsTextInput').addEventListener('input', (e) => {
    state.ttsText = e.target.value;
    $('ttsCharCount').textContent = `${e.target.value.length} 字`;
  });

  $('extractNarrationBtn').addEventListener('click', () => {
    const extracted = extractUnifiedNarration();
    if (!extracted) {
      showToast('未在分镜或脚本中找到「口播 / 旁白」文案，请直接手动输入', true);
      return;
    }
    $('ttsTextInput').value = extracted;
    state.ttsText = extracted;
    $('ttsCharCount').textContent = `${extracted.length} 字`;
    showToast(`已自动提取口播文案（${extracted.length} 字）`);
  });

  $('generateEdgeTtsBtn').addEventListener('click', async () => {
    const text = $('ttsTextInput').value.trim();
    if (!text) {
      showToast('请先输入或提取要合成的口播文案', true);
      return;
    }

    const btn = $('generateEdgeTtsBtn');
    btn.disabled = true;
    btn.textContent = '🎙 正在合成配音…';

    try {
      const res = await apiJson('/api/tts/edge', {
        method: 'POST',
        body: JSON.stringify({
          text,
          voice: $('ttsVoiceSelect').value,
          rate: Number($('ttsRateRange').value) || 0,
          pitch: Number($('ttsPitchRange').value) || 0,
          saveDir: getEffectiveSaveDir(),
          prefix: 'voiceover'
        })
      });
      state.ttsText = text;
      state.ttsVoice = res.data.voice;
      state.ttsAudioUrl = res.data.audioUrl;
      state.ttsAudioLocalPath = res.data.localPath || '';
      state.ttsSrtUrl = res.data.srtUrl || '';
      renderTtsState();
      await persistProjectSilent();
      showToast(`统一配音已保存：${res.data.localPath || res.data.filename}`);
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = '🎙 生成免费统一配音 MP3';
    }
  });

  $('clearTtsBtn')?.addEventListener('click', async () => {
    state.ttsAudioUrl = '';
    state.ttsAudioLocalPath = '';
    state.ttsSrtUrl = '';
    $('useTtsInRenderCheckbox').checked = false;
    renderTtsState();
    await persistProjectSilent();
    showToast('已移除统一配音');
  });

  $('clearFinalVideoBtn')?.addEventListener('click', async () => {
    state.lastVideoUrl = '';
    $('outputVideo').removeAttribute('src');
    $('videoResultBox').classList.add('hidden');
    await persistProjectSilent();
    showToast('已清除成片预览记录');
  });

  $('renderVideoBtn').addEventListener('click', async () => {
    const ready = state.shots.filter((s) => s.videoUrl || s.videoLocalPath || s.firstFrameImageUrl || s.firstFrameLocalPath);
    if (!ready.length) {
      showToast('请先准备至少 1 段分镜视频或 1 张首帧图片', true);
      return;
    }

    const wantsTts = $('useTtsInRenderCheckbox').checked;
    const hasTtsAudio = Boolean(state.ttsAudioLocalPath || state.ttsAudioUrl);
    if (wantsTts && !hasTtsAudio) {
      showToast('你已勾选使用 Edge TTS 统一配音，请先点击「生成免费统一配音 MP3」，或取消勾选以保留分镜原声', true);
      return;
    }

    const useTts = wantsTts && hasTtsAudio;
    const btn = $('renderVideoBtn');
    btn.disabled = true;
    btn.textContent = useTts ? '🎬 正在拼接并合入 Edge TTS 配音…' : '🎬 正在拼接视频（保留分镜原声）…';

    const [transition, transDurStr] = String($('renderTransitionSelect')?.value || 'fade:0.5').split(':');
    const transitionDuration = Number(transDurStr) || 0;
    const firstShotParams = getShotVideoParams(ready[0]);

    try {
      const res = await apiJson('/api/render-video', {
        method: 'POST',
        body: JSON.stringify({
          shots: ready,
          resolution: 'auto',
          fallbackRatio: firstShotParams.ratio,
          fallbackTier: firstShotParams.resolution,
          fps: 24,
          saveDir: getEffectiveSaveDir(),
          audioLocalPath: useTts ? state.ttsAudioLocalPath || '' : '',
          audioUrl: useTts ? state.ttsAudioUrl || '' : '',
          transition,
          transitionDuration
        })
      });
      state.lastVideoUrl = res.data.videoUrl;
      $('outputVideo').src = res.data.videoUrl;
      $('downloadVideoLink').href = res.data.videoUrl;
      const audioLabel =
        res.data.audioMode === 'edge_tts'
          ? ' · 已合入 Edge TTS 统一配音'
          : res.data.audioMode === 'original'
            ? ' · 已保留分镜视频原声'
            : '';
      const transLabel =
        res.data.transition && res.data.transition !== 'none'
          ? ` · 柔和转场(${res.data.transitionDuration}s)`
          : '';
      $('videoMetaText').textContent = `已拼接 ${res.data.shotCount} 个镜头 · ${res.data.resolution}${transLabel}${audioLabel}${res.data.localPath ? ` · 已保存至 ${res.data.localPath}` : ''}`;
      $('videoResultBox').classList.remove('hidden');
      await persistProjectSilent();
      showToast(`最终 MP4 已保存：${res.data.localPath || res.data.filename}`);
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = '🎬 拼接最终 MP4（自动沿用分镜分辨率）';
    }
  });

  // 豆包多账号池与顶部额度提示条交互
  $('doubaoAlertSwitchBtn')?.addEventListener('click', () => {
    $('openDoubaoAccountsBtn').click();
  });
  $('doubaoAlertDismissBtn')?.addEventListener('click', hideDoubaoAlertBanner);

  $('openDoubaoAccountsBtn').addEventListener('click', async () => {
    stopDoubaoLoginPolling();
    await loadDoubaoAccountsSilent();
    $('doubaoQrBox').classList.add('hidden');
    $('doubaoAccountsModal').classList.remove('hidden');
  });
  $('closeDoubaoAccountsBtn').addEventListener('click', () => {
    stopDoubaoLoginPolling();
    $('doubaoAccountsModal').classList.add('hidden');
  });
  $('closeDoubaoAccountsBackdrop').addEventListener('click', () => {
    stopDoubaoLoginPolling();
    $('doubaoAccountsModal').classList.add('hidden');
  });
  $('closeDoubaoQrBtn').addEventListener('click', () => {
    stopDoubaoLoginPolling();
    $('doubaoQrBox').classList.add('hidden');
  });

  $('activeDoubaoAccountSelect').addEventListener('change', async (e) => {
    const accId = e.target.value;
    if (!accId) return;
    try {
      const res = await apiJson(`/api/doubao/accounts/${encodeURIComponent(accId)}/activate`, {
        method: 'POST',
        body: '{}'
      });
      renderDoubaoAccountsPool(res.data.pool);
      const active = res.data.pool.accounts.find((a) => a.id === accId);
      showToast(`已切换当前豆包账号为「${active?.name || accId}」`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('addDoubaoAccountBtn').addEventListener('click', async () => {
    const name = $('newDoubaoAccountName').value.trim();
    if (!name) {
      showToast('请输入新账号名称（如：bin、备用号）', true);
      return;
    }
    try {
      const res = await apiJson('/api/doubao/accounts', {
        method: 'POST',
        body: JSON.stringify({ name })
      });
      $('newDoubaoAccountName').value = '';
      renderDoubaoAccountsPool(res.data.pool);
      showToast(`已添加豆包账号「${name}」，请点击「扫码登录」完成绑定`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('doubaoAutoSwitchCheckbox').addEventListener('change', async (e) => {
    try {
      const res = await apiJson('/api/doubao/accounts/auto-switch', {
        method: 'POST',
        body: JSON.stringify({ autoSwitch: e.target.checked })
      });
      renderDoubaoAccountsPool(res.data.pool);
      showToast(e.target.checked ? '已开启额度用完自动切号' : '已关闭自动切号');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('resetDoubaoQuotaBtn').addEventListener('click', async () => {
    try {
      const res = await apiJson('/api/doubao/accounts/reset-quota', { method: 'POST', body: '{}' });
      renderDoubaoAccountsPool(res.data.pool);
      showToast('已重置所有账号的额度耗尽标记');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('saveProjectBtn').addEventListener('click', async () => {
    const ok = await persistProjectSilent();
    if (ok) {
      showToast(`项目「${state.projectTitle}」已保存`);
    } else {
      showToast('保存项目失败', true);
    }
  });
}

let doubaoPoolState = { activeAccountId: 'default', autoSwitch: true, accounts: [] };
let doubaoLoginPollTimer = null;

function stopDoubaoLoginPolling() {
  if (doubaoLoginPollTimer) {
    clearInterval(doubaoLoginPollTimer);
    doubaoLoginPollTimer = null;
  }
}

function startDoubaoLoginPolling() {
  stopDoubaoLoginPolling();
  doubaoLoginPollTimer = setInterval(async () => {
    try {
      const res = await apiJson('/api/doubao/login-status');
      const st = res.data?.loginState;
      if (!st) return;
      if (st.status === 'waiting' && st.message) {
        $('doubaoQrHint').textContent = st.message;
      } else if (st.status === 'success') {
        stopDoubaoLoginPolling();
        $('doubaoQrBox').classList.add('hidden');
        if (res.data.pool) renderDoubaoAccountsPool(res.data.pool);
        showToast('🎉 豆包扫码登录成功，新账号已就绪！');
      } else if (st.status === 'failed') {
        stopDoubaoLoginPolling();
        $('doubaoQrHint').textContent = st.message || '扫码登录未完成，请重新获取二维码';
        showToast(st.message || '扫码登录失败，请重试', true);
      }
    } catch {
      // ignore transient poll errors
    }
  }, 1500);
}

async function loadDoubaoAccountsSilent() {
  try {
    const res = await apiJson('/api/doubao/accounts');
    if (res.data) renderDoubaoAccountsPool(res.data);
  } catch {
    // ignore
  }
}

function accountStatusMeta(acc) {
  if (acc.status === 'quota_exhausted') {
    return { cls: 'exhausted', text: `⛔ 额度用完${acc.quotaResetHint ? `（${acc.quotaResetHint}）` : ''}` };
  }
  if (acc.status === 'logged_out') {
    return { cls: '', text: '⚪ 未登录（请点击扫码登录）' };
  }
  return { cls: 'ok', text: '✅ 已就绪' };
}

function renderDoubaoAccountsPool(pool) {
  if (!pool) return;
  doubaoPoolState = pool;

  const activeAcc = (pool.accounts || []).find((a) => a.id === pool.activeAccountId) || pool.accounts?.[0];
  if (activeAcc?.status === 'quota_exhausted') {
    showDoubaoAlertBanner(
      `⛔ 当前豆包账号「${activeAcc.name}」免费额度已用完${activeAcc.quotaResetHint ? `（${activeAcc.quotaResetHint}）` : ''}，请点击右侧「🔄 立即扫码切号」更换其他账号。`
    );
  } else if (activeAcc?.status === 'logged_out') {
    showDoubaoAlertBanner(`⚪ 当前豆包账号「${activeAcc.name}」尚未登录，请点击右侧「🔄 立即扫码切号」完成登录。`);
  }

  const sel = $('activeDoubaoAccountSelect');
  if (sel) {
    sel.innerHTML = (pool.accounts || [])
      .map((a) => {
        const tag = a.status === 'quota_exhausted' ? ' [无额度]' : a.status === 'logged_out' ? ' [未登录]' : '';
        return `<option value="${escapeHtml(a.id)}" ${a.id === pool.activeAccountId ? 'selected' : ''}>豆包：${escapeHtml(a.name)}${tag}</option>`;
      })
      .join('');
  }

  const autoCb = $('doubaoAutoSwitchCheckbox');
  if (autoCb) autoCb.checked = pool.autoSwitch !== false;

  const listEl = $('doubaoAccountsList');
  if (!listEl) return;

  listEl.innerHTML = (pool.accounts || [])
    .map((acc) => {
      const st = accountStatusMeta(acc);
      const isActive = acc.id === pool.activeAccountId;
      return `
      <div class="account-row ${isActive ? 'active' : ''}" data-acc-id="${escapeHtml(acc.id)}">
        <div class="account-info">
          <div class="account-name">
            <span>${escapeHtml(acc.name)}</span>
            ${isActive ? '<span class="tag">当前使用</span>' : ''}
          </div>
          <div class="account-status ${st.cls}">${escapeHtml(st.text)}</div>
        </div>
        <div class="header-tools">
          ${!isActive ? '<button type="button" class="btn btn-ghost btn-xs acc-activate-btn">设为当前</button>' : ''}
          <button type="button" class="btn btn-secondary btn-xs acc-login-btn">📱 扫码登录</button>
          <button type="button" class="btn btn-ghost btn-xs acc-relogin-btn" title="先退出当前会话再扫码登录新号">🔄 换号重登</button>
          <button type="button" class="btn btn-ghost btn-xs acc-check-btn">检测状态</button>
          ${acc.id !== 'default' ? '<button type="button" class="btn btn-danger-ghost btn-xs acc-del-btn">删除</button>' : ''}
        </div>
      </div>
      `;
    })
    .join('');

  listEl.querySelectorAll('.account-row').forEach((row) => {
    const accId = row.dataset.accId;
    const acc = pool.accounts.find((a) => a.id === accId);

    const activateBtn = row.querySelector('.acc-activate-btn');
    if (activateBtn) {
      activateBtn.addEventListener('click', async () => {
        const res = await apiJson(`/api/doubao/accounts/${encodeURIComponent(accId)}/activate`, {
          method: 'POST',
          body: '{}'
        });
        renderDoubaoAccountsPool(res.data.pool);
        showToast(`已切换当前账号为「${acc.name}」`);
      });
    }

    const runLogin = async (logoutFirst, btn) => {
      const orig = btn.textContent;
      btn.disabled = true;
      btn.textContent = '获取二维码…';
      try {
        const res = await apiJson(`/api/doubao/accounts/${encodeURIComponent(accId)}/login`, {
          method: 'POST',
          body: JSON.stringify({ commandPath: config.doubao?.commandPath || '', logoutFirst })
        });
        if (res.data.qrImageUrl) {
          $('doubaoQrTitle').textContent = `📱 扫码登录：${acc.name}`;
          $('doubaoQrImg').src = `${res.data.qrImageUrl}&t=${Date.now()}`;
          $('doubaoQrHint').textContent = res.data.message || '等待手机豆包 App 扫码确认，登录成功后将自动刷新状态…';
          $('doubaoQrBox').classList.remove('hidden');
          startDoubaoLoginPolling();
        } else {
          showToast(res.data.message || '该账号已登录');
          await loadDoubaoAccountsSilent();
        }
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
        btn.textContent = orig;
      }
    };

    row.querySelector('.acc-login-btn').addEventListener('click', (e) => runLogin(false, e.currentTarget));
    row.querySelector('.acc-relogin-btn').addEventListener('click', (e) => runLogin(true, e.currentTarget));

    row.querySelector('.acc-check-btn').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = '检测中…';
      try {
        const res = await apiJson(`/api/doubao/accounts/${encodeURIComponent(accId)}/check`, {
          method: 'POST',
          body: JSON.stringify({ commandPath: config.doubao?.commandPath || '' })
        });
        renderDoubaoAccountsPool(res.data.pool);
        showToast(
          res.data.loggedIn ? `「${acc.name}」已登录就绪` : `「${acc.name}」未登录：${res.data.detail || ''}`,
          !res.data.loggedIn
        );
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
        btn.textContent = '检测状态';
      }
    });

    const delBtn = row.querySelector('.acc-del-btn');
    if (delBtn) {
      delBtn.addEventListener('click', async () => {
        if (!confirm(`确定删除豆包账号「${acc.name}」吗？`)) return;
        const res = await apiJson(`/api/doubao/accounts/${encodeURIComponent(accId)}`, { method: 'DELETE' });
        renderDoubaoAccountsPool(res.data.pool);
        showToast(`已删除账号「${acc.name}」`);
      });
    }
  });
}

init();
