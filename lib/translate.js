'use strict';

/**
 * 英→中自动翻译（标题优先，摘要可选）。
 *
 * 优先级：
 *   1. 本地 Ollama（qwen3:8b 等）—— 准确优先
 *   2. MyMemory 公开接口 —— 国内可达的在线兜底（Google gtx 常超时）
 *   3. Google gtx —— 短超时再试一次
 *
 * 结果按「标题 + 摘要前 160 字」hash 缓存在 data/translations.json。
 * 忙时排队不丢任务；调用方可按条渐进刷新 UI。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');

const OLLAMA_HOST = process.env.OLLAMA_HOST || '127.0.0.1';
const OLLAMA_PORT = Number(process.env.OLLAMA_PORT) || 11434;
const PREFERRED_MODELS = ['qwen3:8b', 'qwen3:4b', 'qwen2.5:7b', 'qwen2.5:3b', 'gemma3:4b'];
/** 摘要参与 hash / 送译的最大长度，避免与 slimItems(360) 不一致导致缓存永远 miss */
const SUMMARY_HASH_LEN = 160;
const ONLINE_CONCURRENCY = 3;

const SYSTEM_PROMPT = [
  '你是学术与科技领域的专业中文译者，擅长 arXiv 论文、AI/音频/系统方向。',
  '把用户给出的 JSON 中 title、summary 从英文译为简体中文。',
  '硬性规则：',
  '1. 术语准确：LLM、API、GPU、CPU、Transformer、diffusion、transcription、MIDI、spectrogram、arXiv 等保留通用写法或学界通用译法；模型名/数据集名/专有名词不要硬译。',
  '2. 不增删信息，不加注释，不写「以下是翻译」。',
  '3. 只输出一个 JSON 对象：{"title":"...","summary":"..."}，summary 可为空字符串。',
].join('\n');

function clipSummary(summary) {
  return String(summary || '').slice(0, SUMMARY_HASH_LEN);
}

function hashText(title, summary) {
  return crypto
    .createHash('sha1')
    .update(`${title || ''}\n${clipSummary(summary)}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
}

function looksForeign(text) {
  if (!text || typeof text !== 'string') return false;
  const latin = (text.match(/[A-Za-z]/g) || []).length;
  const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
  // 英文标题通常拉丁字母很多；中文资讯偶发夹杂英文专名，cjk 会明显更多
  return latin >= 12 && latin > cjk * 1.6;
}

function needsItemTranslate(item) {
  const title = item.titleOrig || item.title;
  const summary = item.summaryOrig != null ? item.summaryOrig : item.summary;
  return looksForeign(title) || looksForeign(summary);
}

function stripThink(text) {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```(?:json)?\s*([\s\S]*?)```/gi, '$1')
    .trim();
}

function parseJsonLoose(text) {
  const raw = stripThink(text);
  try {
    return JSON.parse(raw);
  } catch {
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) return null;
    try {
      return JSON.parse(m[0]);
    } catch {
      return null;
    }
  }
}

function requestJson(url, { method = 'GET', body, timeout = 45000, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch (err) {
      reject(err);
      return;
    }
    const lib = u.protocol === 'http:' ? http : https;
    const payload = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    const req = lib.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'http:' ? 80 : 443),
        path: `${u.pathname}${u.search}`,
        method,
        headers: {
          Accept: 'application/json',
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
          ...headers,
        },
        timeout,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 400) {
            reject(new Error(`HTTP ${res.statusCode}: ${buf.slice(0, 180)}`));
            return;
          }
          try {
            resolve(JSON.parse(buf));
          } catch {
            resolve(buf);
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('timeout'));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

function createTranslator(rootDir) {
  const file = path.join(rootDir, 'data', 'translations.json');
  let cache = {};
  try {
    cache = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!cache || typeof cache !== 'object') cache = {};
  } catch {
    cache = {};
  }

  let model = null;
  let modelChecked = false;
  let busy = false;
  let queued = null;

  function persist() {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const keys = Object.keys(cache);
      if (keys.length > 800) {
        const ranked = keys
          .map((k) => ({ k, at: Number(cache[k]?.at) || 0 }))
          .sort((a, b) => b.at - a.at)
          .slice(0, 500);
        const next = {};
        for (const { k } of ranked) next[k] = cache[k];
        cache = next;
      }
      fs.writeFileSync(file, JSON.stringify(cache), 'utf8');
    } catch (err) {
      console.warn('[translate] 缓存写入失败:', err.message);
    }
  }

  async function pickModel() {
    if (modelChecked) return model;
    modelChecked = true;
    try {
      const tags = await requestJson(`http://${OLLAMA_HOST}:${OLLAMA_PORT}/api/tags`, { timeout: 2500 });
      const names = new Set((tags.models || []).map((m) => m.name));
      model =
        PREFERRED_MODELS.find((n) => names.has(n)) ||
        [...names].find((n) => /qwen/i.test(n) && !/embed|cloud|vl/i.test(n)) ||
        null;
      if (model) console.log('[translate] Ollama model =', model);
      else console.warn('[translate] 未找到合适的本地翻译模型，将用在线兜底');
    } catch (err) {
      console.warn('[translate] Ollama 不可用:', err.message);
      model = null;
    }
    return model;
  }

  async function viaOllama(title, summary) {
    const m = await pickModel();
    if (!m) return null;
    const user = JSON.stringify({ title: title || '', summary: clipSummary(summary) });
    const data = await requestJson(`http://${OLLAMA_HOST}:${OLLAMA_PORT}/api/chat`, {
      method: 'POST',
      timeout: 45000,
      body: {
        model: m,
        stream: false,
        think: false,
        options: { temperature: 0.1, num_predict: 320 },
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: user },
        ],
      },
    });
    const content = data?.message?.content || data?.response || '';
    const parsed = parseJsonLoose(content);
    if (!parsed || typeof parsed.title !== 'string') return null;
    return {
      title: parsed.title.trim(),
      summary: typeof parsed.summary === 'string' ? parsed.summary.trim() : '',
      engine: `ollama:${m}`,
    };
  }

  async function viaMyMemory(title, summary) {
    async function one(q) {
      if (!q) return '';
      const url =
        'https://api.mymemory.translated.net/get?q=' +
        encodeURIComponent(String(q).slice(0, 450)) +
        '&langpair=en|zh-CN';
      const data = await requestJson(url, {
        timeout: 10000,
        headers: { 'User-Agent': 'Mozilla/5.0 DeskBrief/0.1' },
      });
      const text = data?.responseData?.translatedText;
      if (!text || typeof text !== 'string') throw new Error('mymemory empty');
      // 配额耗尽时接口会回英文原文或报错句
      if (/MYMEMORY WARNING|QUERY LENGTH LIMIT/i.test(text)) throw new Error(text.slice(0, 80));
      return text.trim();
    }
    const t = await one(title);
    let s = '';
    if (looksForeign(summary) && String(summary || '').trim().length >= 12) {
      try {
        s = await one(clipSummary(summary));
      } catch {
        s = '';
      }
    }
    if (!t) return null;
    return { title: t, summary: s, engine: 'mymemory' };
  }

  async function viaGoogle(title, summary) {
    async function one(q) {
      if (!q) return '';
      const url =
        'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t&q=' +
        encodeURIComponent(String(q).slice(0, 450));
      const data = await requestJson(url, {
        timeout: 4000,
        headers: { 'User-Agent': 'Mozilla/5.0 DeskBrief/0.1' },
      });
      if (!Array.isArray(data) || !Array.isArray(data[0])) throw new Error('google translate bad payload');
      return data[0].map((seg) => seg?.[0] || '').join('').trim();
    }
    const t = await one(title);
    let s = '';
    if (looksForeign(summary) && String(summary || '').trim().length >= 12) {
      try {
        s = await one(clipSummary(summary));
      } catch {
        s = '';
      }
    }
    if (!t) return null;
    return { title: t, summary: s, engine: 'google-gtx' };
  }

  async function translatePair(title, summary, { preferOnline = false } = {}) {
    const key = hashText(title, summary);
    if (cache[key]?.title) return { ...cache[key], key, cached: true };
    let result = null;
    const tryOllama = async () => {
      try {
        result = await viaOllama(title, summary);
      } catch (err) {
        console.warn('[translate] Ollama 失败:', err.message);
      }
    };
    const tryOnline = async () => {
      if (!result?.title) {
        try {
          result = await viaMyMemory(title, summary);
        } catch (err) {
          console.warn('[translate] MyMemory 失败:', err.message);
        }
      }
      if (!result?.title) {
        try {
          result = await viaGoogle(title, summary);
        } catch (err) {
          console.warn('[translate] Google 兜底失败:', err.message);
        }
      }
    };
    if (preferOnline) {
      await tryOnline();
      if (!result?.title) await tryOllama();
    } else {
      await tryOllama();
      await tryOnline();
    }
    if (!result?.title) return null;
    const summaryTrim = String(result.summary || '').slice(0, 280);
    cache[key] = {
      title: String(result.title).trim().slice(0, 240),
      summary: summaryTrim,
      engine: result.engine,
      at: Date.now(),
    };
    persist();
    return { ...cache[key], key, cached: false };
  }

  function applyCached(items) {
    let hit = 0;
    const out = items.map((it) => {
      if (!needsItemTranslate(it)) return { ...it, translated: Boolean(it.titleZh) };
      if (it.titleZh) return { ...it, translated: true };
      const title = it.titleOrig || it.title;
      const summary = it.summaryOrig != null ? it.summaryOrig : it.summary;
      const key = hashText(title, summary);
      const row = cache[key];
      if (!row?.title) return { ...it, translated: false };
      hit += 1;
      return {
        ...it,
        titleOrig: it.titleOrig || it.title,
        summaryOrig: it.summaryOrig != null ? it.summaryOrig : it.summary || '',
        titleZh: row.title,
        summaryZh: row.summary || '',
        translated: true,
        translateEngine: row.engine,
      };
    });
    return { items: out, hit };
  }

  function attachTranslation(it, tr) {
    if (!tr?.title) return it;
    return {
      ...it,
      titleOrig: it.titleOrig || it.title,
      summaryOrig: it.summaryOrig != null ? it.summaryOrig : it.summary || '',
      titleZh: tr.title,
      summaryZh: tr.summary || '',
      translated: true,
      translateEngine: tr.engine,
    };
  }

  /**
   * @param {object[]} items
   * @param {{ onProgress?: Function, onItem?: Function }} [opts]
   *   onItem: 每成功译出一条就回调（用于渐进推 UI）
   */
  async function enrich(items, { onProgress, onItem } = {}) {
    if (busy) {
      queued = { items, onProgress, onItem };
      return { items, translated: 0, pending: 0, skipped: true, queued: true };
    }
    busy = true;
    try {
      const { items: seeded } = applyCached(items);
      const pendingIdx = seeded
        .map((it, i) => ({ it, i }))
        .filter(({ it }) => needsItemTranslate(it) && !it.translated)
        // 先译最新的（用户当前流里最先看见）
        .sort((a, b) => (b.it.ts || 0) - (a.it.ts || 0));
      let done = 0;
      const out = seeded.slice();
      const total = pendingIdx.length;

      // 积压多时走在线并发（先出中文）；少量时 Ollama 串行求准
      const ollama = await pickModel();
      const useOnlineBatch = !ollama || total > 12;
      if (useOnlineBatch) {
        if (ollama && total > 12) {
          console.log(`[translate] 积压 ${total} 条，先用在线并发出译文`);
        }
        let cursor = 0;
        async function worker() {
          while (cursor < pendingIdx.length) {
            const my = cursor;
            cursor += 1;
            const { it, i } = pendingIdx[my];
            try {
              const tr = await translatePair(
                it.titleOrig || it.title,
                it.summaryOrig != null ? it.summaryOrig : it.summary,
                { preferOnline: true }
              );
              if (tr?.title) {
                out[i] = attachTranslation(it, tr);
                done += 1;
                if (onItem) onItem({ items: out, item: out[i], done, total, index: i });
                if (onProgress && (done === 1 || done === total || done % 3 === 0)) {
                  onProgress({ done, total, item: out[i] });
                }
              }
            } catch (err) {
              console.warn('[translate] item failed:', err.message);
            }
          }
        }
        const n = Math.min(ONLINE_CONCURRENCY, Math.max(1, pendingIdx.length));
        await Promise.all(Array.from({ length: n }, () => worker()));
      } else {
        for (const { it, i } of pendingIdx) {
          try {
            const tr = await translatePair(
              it.titleOrig || it.title,
              it.summaryOrig != null ? it.summaryOrig : it.summary,
              { preferOnline: false }
            );
            if (tr?.title) {
              out[i] = attachTranslation(it, tr);
              done += 1;
              if (onItem) onItem({ items: out, item: out[i], done, total, index: i });
              if (onProgress && (done === 1 || done === total || done % 2 === 0)) {
                onProgress({ done, total, item: out[i] });
              }
            }
          } catch (err) {
            console.warn('[translate] item failed:', err.message);
          }
        }
      }
      return { items: out, translated: done, pending: total, skipped: false };
    } finally {
      busy = false;
      if (queued) {
        const next = queued;
        queued = null;
        setImmediate(() => {
          enrich(next.items, { onProgress: next.onProgress, onItem: next.onItem }).catch((err) => {
            console.warn('[translate] queued enrich failed:', err.message);
          });
        });
      }
    }
  }

  return {
    needsItemTranslate,
    applyCached,
    enrich,
    translatePair,
    hashText,
  };
}

module.exports = { createTranslator, needsItemTranslate: looksForeign, hashText };
