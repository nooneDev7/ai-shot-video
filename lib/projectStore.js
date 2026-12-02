import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { collectPublication, extractStoryboardCopy } from './storyboardCopy.js';

function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

function nowIso() {
  return new Date().toISOString();
}

function loadProjectCopy(project) {
  if (Array.isArray(project.publication)) return;
  const copy = extractStoryboardCopy(project.storyboardPrompt);
  project.publication = collectPublication(copy);
  for (const shot of project.shots || []) {
    const originalNumber = Number(String(shot.title || '').match(/^(\d+)\s*首帧/)?.[1]) || shot.shotNumber;
    if (shot.staticCaption == null) shot.staticCaption = copy.captions.get(originalNumber) || '';
  }
}

export class ProjectStore {
  constructor({ dataDir, legacyProjectFile }) {
    this.dataDir = dataDir;
    this.workspaceFile = path.join(dataDir, 'workspace.json');
    this.legacyProjectFile = legacyProjectFile;
  }

  async loadWorkspace() {
    await fs.mkdir(this.dataDir, { recursive: true });
    try {
      const raw = await fs.readFile(this.workspaceFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.folders) && Array.isArray(parsed.projects)) {
        parsed.projects.forEach(loadProjectCopy);
        return parsed;
      }
    } catch {
      // initialize below
    }

    let legacyProject = null;
    if (this.legacyProjectFile) {
      try {
        const rawLegacy = await fs.readFile(this.legacyProjectFile, 'utf8');
        legacyProject = JSON.parse(rawLegacy);
      } catch {
        // no legacy project
      }
    }

    const defaultFolderId = makeId('folder');
    const ts = nowIso();
    const initialFolder = {
      id: defaultFolderId,
      name: '视频号 1',
      defaultStyle: legacyProject?.visualStyle || '',
      outputDir: '',
      createdAt: ts,
      updatedAt: ts
    };

    const initialProject = {
      id: makeId('proj'),
      folderId: defaultFolderId,
      projectTitle: legacyProject?.projectTitle || '未命名项目 1',
      visualStyle: legacyProject?.visualStyle || '',
      storyboardPrompt: legacyProject?.storyboardPrompt || '',
      extractAssets: legacyProject?.extractAssets !== false,
      globalAssets: Array.isArray(legacyProject?.globalAssets) ? legacyProject.globalAssets : [],
      shots: Array.isArray(legacyProject?.shots) ? legacyProject.shots : [],
      publication: legacyProject?.publication,
      lastVideoUrl: legacyProject?.lastVideoUrl || '',
      createdAt: ts,
      updatedAt: ts
    };

    loadProjectCopy(initialProject);
    const workspace = {
      folders: [initialFolder],
      projects: [initialProject]
    };

    await this.saveWorkspace(workspace);
    return workspace;
  }

  async saveWorkspace(workspace) {
    await fs.mkdir(this.dataDir, { recursive: true });
    await fs.writeFile(this.workspaceFile, JSON.stringify(workspace, null, 2), 'utf8');
  }

  async createFolder({ name, defaultStyle = '', outputDir = '' }) {
    const cleanName = String(name || '').trim();
    if (!cleanName) throw new Error('文件夹名称不能为空');

    const ws = await this.loadWorkspace();
    const ts = nowIso();
    const folder = {
      id: makeId('folder'),
      name: cleanName,
      defaultStyle: String(defaultStyle || '').trim(),
      outputDir: String(outputDir || '').trim(),
      createdAt: ts,
      updatedAt: ts
    };
    ws.folders.push(folder);
    await this.saveWorkspace(ws);
    return { folder, workspace: ws };
  }

  async updateFolder(folderId, { name, defaultStyle, outputDir }) {
    const ws = await this.loadWorkspace();
    const folder = ws.folders.find((f) => f.id === folderId);
    if (!folder) throw new Error('未找到目标文件夹');

    if (name !== undefined) {
      const cleanName = String(name).trim();
      if (!cleanName) throw new Error('文件夹名称不能为空');
      folder.name = cleanName;
    }
    if (defaultStyle !== undefined) {
      folder.defaultStyle = String(defaultStyle).trim();
    }
    if (outputDir !== undefined) {
      folder.outputDir = String(outputDir).trim();
    }
    folder.updatedAt = nowIso();
    await this.saveWorkspace(ws);
    return { folder, workspace: ws };
  }

  async deleteFolder(folderId) {
    const ws = await this.loadWorkspace();
    const idx = ws.folders.findIndex((f) => f.id === folderId);
    if (idx === -1) throw new Error('未找到目标文件夹');

    ws.folders.splice(idx, 1);
    ws.projects = ws.projects.filter((p) => p.folderId !== folderId);

    if (ws.folders.length === 0) {
      const ts = nowIso();
      ws.folders.push({
        id: makeId('folder'),
        name: '视频号 1',
        defaultStyle: '',
        outputDir: '',
        createdAt: ts,
        updatedAt: ts
      });
    }

    await this.saveWorkspace(ws);
    return { workspace: ws };
  }

  async createProject({ folderId, projectTitle = '', visualStyle }) {
    const ws = await this.loadWorkspace();
    const folder = ws.folders.find((f) => f.id === folderId) || ws.folders[0];
    if (!folder) throw new Error('请先创建文件夹');

    const siblingsCount = ws.projects.filter((p) => p.folderId === folder.id).length;
    const ts = nowIso();
    const project = {
      id: makeId('proj'),
      folderId: folder.id,
      projectTitle: String(projectTitle || '').trim() || `新项目 ${siblingsCount + 1}`,
      visualStyle: visualStyle !== undefined ? String(visualStyle) : folder.defaultStyle || '',
      storyboardPrompt: '',
      publication: [],
      extractAssets: true,
      globalAssets: [],
      shots: [],
      lastVideoUrl: '',
      createdAt: ts,
      updatedAt: ts
    };

    ws.projects.unshift(project);
    await this.saveWorkspace(ws);
    return { project, workspace: ws };
  }

  async updateProject(projectId, patch) {
    const ws = await this.loadWorkspace();
    const project = ws.projects.find((p) => p.id === projectId);
    if (!project) throw new Error('未找到目标项目');

    if (patch.folderId && ws.folders.some((f) => f.id === patch.folderId)) {
      project.folderId = patch.folderId;
    }
    if (patch.projectTitle !== undefined) {
      project.projectTitle = String(patch.projectTitle || '').trim() || '未命名项目';
    }
    if (patch.visualStyle !== undefined) project.visualStyle = String(patch.visualStyle || '');
    if (patch.storyboardPrompt !== undefined) project.storyboardPrompt = String(patch.storyboardPrompt || '');
    if (patch.extractAssets !== undefined) project.extractAssets = Boolean(patch.extractAssets);
    if (Array.isArray(patch.globalAssets)) project.globalAssets = patch.globalAssets;
    if (Array.isArray(patch.publication)) project.publication = patch.publication;
    if (Array.isArray(patch.shots)) project.shots = patch.shots;
    if (patch.lastVideoUrl !== undefined) project.lastVideoUrl = String(patch.lastVideoUrl || '');
    if (patch.ttsText !== undefined) project.ttsText = String(patch.ttsText || '');
    if (patch.ttsVoice !== undefined) project.ttsVoice = String(patch.ttsVoice || '');
    if (patch.ttsRate !== undefined) project.ttsRate = Number(patch.ttsRate) || 0;
    if (patch.ttsPitch !== undefined) project.ttsPitch = Number(patch.ttsPitch) || 0;
    if (patch.ttsAudioUrl !== undefined) project.ttsAudioUrl = String(patch.ttsAudioUrl || '');
    if (patch.ttsAudioLocalPath !== undefined) project.ttsAudioLocalPath = String(patch.ttsAudioLocalPath || '');
    if (patch.ttsSrtUrl !== undefined) project.ttsSrtUrl = String(patch.ttsSrtUrl || '');
    project.updatedAt = nowIso();

    await this.saveWorkspace(ws);
    return { project, workspace: ws };
  }

  async deleteProject(projectId) {
    const ws = await this.loadWorkspace();
    const idx = ws.projects.findIndex((p) => p.id === projectId);
    if (idx === -1) throw new Error('未找到目标项目');

    ws.projects.splice(idx, 1);
    await this.saveWorkspace(ws);
    return { workspace: ws };
  }
}
