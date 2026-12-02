// Labels used both in plain-text scripts and as Markdown subsection headings.
const publicationLabels = [
  ['发布标题', /^(?:(?:视频号|视频|短视频|发布|作品|推荐|备选|建议|主)标题|标题)(?:[一二三\d]+)?$/],
  ['封面文案', /^封面(?:大字|标题|文案|文字)$/],
  ['发布正文', /^(?:视频号|发布|视频|作品|小红书|抖音)(?:正文|文案|描述|简介)$|^正文$/],
  ['话题标签', /^(?:推荐)?(?:话题(?:标签)?|标签|hashtags?)$/i],
  ['置顶评论', /^(?:高互动)?置顶(?:评论|自评|留言)$/],
  ['评论', /^(?:(?:互动|引导|首条|推荐|评论区)?评论(?:文案)?|评论区(?:引导语?|文案|互动)?|首评|自评)$/],
  ['建议发布时间', /^(?:建议|推荐|最佳)?发布(?:时间|时段)$/]
];

const captionLabel = /^(?:(?:静态[帧图]|静态分镜|首帧|画面|屏显|屏幕|叠加|顶部|上屏)(?:文字|文案|大字|字幕)|(?:上半区|顶部)?\s*(?:\d+\s*行)?\s*配方卡(?:文案|文字)?)$/;
const shotPrefix = /^(?:【?\s*(?:镜头|分镜|Shot|Scene)\s*0*(\d+)|0*(\d+)\s*(?:首帧|镜头|分镜|[·｜|])|\d+(?:\.\d+)?\s*[–—~\-]\s*\d+(?:\.\d+)?\s*(?:s|秒)\s*[（(]\s*(?:Shot|镜头|分镜)\s*0*(\d+))/i;

function publicationLabel(label) {
  return publicationLabels.find(([, pattern]) => pattern.test(label))?.[0];
}

function cleanCopy(text) {
  return text.split('\n').map(line => line.trim()
    .replace(/^>\s?/, '').replace(/^[-*+]\s+/, '')
    .replace(/\*\*(.*?)\*\*/g, '$1').replace(/\x60([^\x60]+)\x60/g, '$1')
  ).join('\n').trim();
}

function appendValue(map, key, text) {
  if (!text) return;
  const before = map.get(key);
  if (!before) map.set(key, text);
  else if (before !== text) map.set(key, before + '\n\n' + text);
}

// Read the copy separately so publishing instructions never become shots or image prompts.
export function extractStoryboardCopy(raw) {
  const publication = new Map();
  const captions = new Map();
  const narrations = new Map();
  const motions = new Map();
  const staticShots = new Set();
  const motionSectionShots = new Set();
  const shotLines = [];
  let scriptTitle = '';
  let shotNumber = 0;
  let publishingLevel = 0;
  let motionSectionLevel = 0;
  let field = null;
  let fence = '';

  function finishField() {
    if (field) {
      let text = cleanCopy(field.lines.join('\n'));
      if (field.map === narrations) text = text.replace(/^(?:「([\s\S]*)」|“([\s\S]*)”)$/, '$1$2');
      appendValue(field.map, field.key, text);
    }
    field = null;
  }

  const lines = String(raw || '').replace(/\r\n?/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    let rawLine = lines[i];
    const line = rawLine.trim();
    const fenceMark = line.match(/^(?:\x60{3,}|~{3,})/)?.[0];
    if (fence) {
      if (!field) shotLines.push(rawLine);
      if (fenceMark === fence) fence = '';
      else if (field) field.lines.push(rawLine);
      continue;
    }
    if (fenceMark) {
      fence = fenceMark;
      if (!field) shotLines.push(rawLine);
      continue;
    }
    if (field && /^>/.test(line)) {
      field.lines.push(rawLine);
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+/);
    const level = heading?.[1].length || 0;
    const content = line.slice(heading?.[0].length || 0)
      .replace(/^(?:[-*+]\s+|[一二三四五六七八九十]+[、.]\s*)/, '').replace(/\*\*/g, '').trim();
    const parts = content.match(/^【([^】]+)】\s*[：:]?\s*(.*)$/) || content.match(/^([^：:]+?)(?:[：:]\s*(.*))?$/);
    const label = (parts?.[1] || '').replace(/[（(][^）)]*[）)]\s*$/, '').trim();
    const value = parts?.[2] || '';
    if (level && level <= motionSectionLevel) motionSectionLevel = 0;
    if (level && /(?:Stage\s*2|图生视频|I2V).*提示词/i.test(content)) motionSectionLevel = level;
    const shot = content.match(shotPrefix) || (!publishingLevel && field?.map !== publication &&
      content.match(/^(\d+)\s*[.、)]\s*(?=\S)/));
    if (shot) {
      finishField();
      publishingLevel = 0;
      shotNumber = Number(shot[1] || shot[2] || shot[3]);
      if (motionSectionLevel) motionSectionShots.add(shotNumber);
      if (/静态(?:帧|图|分镜|镜头)/.test(content)) staticShots.add(shotNumber);
      // A plain-text shot may put the caption and narration on the same line as the scene.
      const inlineFields = rawLine.split(/(?<=[。；;，,：:\s])(?=(?:静态帧文案|静态图文案|顶部文案|顶部大字|画面文案|画面文字|配方卡|口播|旁白)[：:])/);
      if (inlineFields.length > 1) {
        rawLine = inlineFields.shift();
        lines.splice(i + 1, 0, ...inlineFields);
      }
      shotLines.push(rawLine);
      continue;
    }
    if (level && level <= publishingLevel) publishingLevel = 0;
    if (/^(?:视频号)?发布(?:配套|素材|信息|方案|设置|套件|物料|包)/.test(label) && !value) {
      finishField();
      publishingLevel = level || 1;
      shotNumber = 0;
      continue;
    }
    if (/^(?:标题|项目标题|脚本标题)$/.test(label) && !publishingLevel && !shotNumber && value) {
      finishField();
      scriptTitle = cleanCopy(value);
      continue;
    }
    const pubKey = label === '标题' && shotNumber && !publishingLevel ? '' : publicationLabel(label);
    const isCaption = captionLabel.test(label);
    const isNarration = /^(?:口播|旁白|台词|解说)(?:文案)?$/.test(label);
    const isMotion = /^(?:动态|视频动态|图生视频|I2V)提示词$/i.test(label);
    if (pubKey || (publishingLevel && level > publishingLevel) || (shotNumber && (isCaption || isNarration || isMotion))) {
      finishField();
      if (pubKey || publishingLevel) {
        field = { map: publication, key: pubKey || label, lines: [value] };
      } else {
        const map = isCaption ? captions : isNarration ? narrations : motions;
        field = { map, key: shotNumber, lines: [value] };
        if (isCaption && label.startsWith('静态')) staticShots.add(shotNumber);
      }
      continue;
    }
    if (level || /^(?:风格|角色|场景|画面|景别|时长|运镜|(?:中文|英文|动态|首帧|尾帧)(?:提示词)?|English Prompt)[：:]/i.test(content) || /^-{3,}$/.test(line)) {
      finishField();
      if (level === 1 && !scriptTitle) scriptTitle = content;
      if (level) shotNumber = 0;
    }
    if (field) field.lines.push(rawLine);
    else shotLines.push(rawLine);
  }
  finishField();

  // The sample scripts put hashtags on the last line of the post body.
  const body = publication.get('发布正文');
  if (body) {
    const tagLines = body.split('\n').filter(line => /^(?:#[^\s#]+\s*)+$/.test(line));
    if (tagLines.length) {
      appendValue(publication, '话题标签', tagLines.join('\n'));
      publication.set('发布正文', body.split('\n').filter(line => !tagLines.includes(line)).join('\n').trim());
    }
  }
  for (const number of [...motions.keys(), ...motionSectionShots]) staticShots.delete(number);
  return { publication, captions, narrations, motions, staticShots, scriptTitle, shotText: shotLines.join('\n').trim() };
}

export function collectPublication(copy, modelEntries = []) {
  const result = new Map(copy.publication);
  for (const item of Array.isArray(modelEntries) ? modelEntries : []) {
    const label = String(item?.label || '').trim();
    const text = String(item?.text || '').trim();
    const key = publicationLabel(label) || label;
    if (key && text && !copy.publication.has(key)) appendValue(result, key, text);
  }
  if (!result.get('发布标题') && copy.scriptTitle) result.set('发布标题', copy.scriptTitle);
  const labels = [...new Set([...publicationLabels.map(([label]) => label), ...result.keys()])];
  return labels.filter(label => result.get(label)).map(label => ({ label, text: result.get(label) }));
}
