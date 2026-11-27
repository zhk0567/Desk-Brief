'use strict';

/**
 * 本地天气：优先腾讯天气（免 key、国内可达），其次 wttr.in；
 * Open-Meteo 按经纬度作可选；和风等需 key 时读 config / 环境变量，无 key 则降级文案。
 */

const DEFAULT_CITY = '北京';
const DEFAULT_PROVINCE = '北京';
/** 默认城市坐标（不走外部 geocoding，避免重名城市排错） */
const DEFAULT_LAT = 39.9;
const DEFAULT_LON = 116.41;

const UA = 'DeskBrief/0.1 (desktop briefing; weather)';

async function fetchJson(url, { timeoutMs = 12000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        'User-Agent': UA,
        Accept: 'application/json,text/plain,*/*',
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function clampMinutes(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 45;
  return Math.min(60, Math.max(30, Math.round(n)));
}

function normalizeCityName(name) {
  return String(name || '')
    .trim()
    .replace(/市$|地区$|自治州$|盟$/, '');
}

/** WMO / wttr 英文现象 → 简短中文 */
function zhFromEnglish(desc) {
  const s = String(desc || '').toLowerCase();
  if (!s) return '未知';
  if (/thunder|lightning|雷/.test(s)) return '雷雨';
  if (/snow|blizzard|吹雪|雪/.test(s)) return '雪';
  if (/sleet|雨夹雪/.test(s)) return '雨夹雪';
  if (/drizzle|毛毛雨/.test(s)) return '小雨';
  if (/rain|shower|雨/.test(s)) return '雨';
  if (/fog|mist|霾|haze|烟/.test(s)) return /霾|haze|smok/.test(s) ? '霾' : '雾';
  if (/overcast|阴/.test(s)) return '阴';
  if (/cloud|多云/.test(s)) return '多云';
  if (/clear|sunny|晴/.test(s)) return '晴';
  if (/wind|大风/.test(s)) return '大风';
  return desc.slice(0, 8);
}

function zhFromWmo(code) {
  const c = Number(code);
  if (!Number.isFinite(c)) return '未知';
  if (c === 0) return '晴';
  if (c <= 3) return '多云';
  if (c <= 48) return c >= 45 ? '雾' : '霾';
  if (c <= 57) return '小雨';
  if (c <= 67) return '雨';
  if (c <= 77) return '雪';
  if (c <= 82) return '阵雨';
  if (c <= 86) return '阵雪';
  if (c >= 95) return '雷雨';
  return '阴';
}

/**
 * 城市搜索：腾讯匹配 → 「省, 市」
 * @returns {Promise<Array<{ id:string, city:string, province:string, label:string }>>}
 */
async function searchCities(query) {
  const q = String(query || '').trim();
  if (!q) return [];
  const url = `https://wis.qq.com/city/matching?source=pc&city=${encodeURIComponent(q)}`;
  const data = await fetchJson(url);
  const internal = data?.data?.internal || {};
  const out = [];
  for (const [id, label] of Object.entries(internal)) {
    const parts = String(label).split(',').map((s) => s.trim()).filter(Boolean);
    const province = parts[0] || '';
    const city = normalizeCityName(parts[1] || parts[0] || q);
    if (!city) continue;
    out.push({
      id: String(id),
      city,
      province,
      label: parts.length > 1 ? `${province} · ${city}` : city,
    });
  }
  return out.slice(0, 8);
}

async function fetchTencent({ city, province }) {
  const c = normalizeCityName(city) || DEFAULT_CITY;
  const p = String(province || '').trim();
  let url = `https://wis.qq.com/weather/common?source=pc&weather_type=observe&city=${encodeURIComponent(c)}`;
  if (p) url += `&province=${encodeURIComponent(p)}`;
  const data = await fetchJson(url);
  const obs = data?.data?.observe;
  if (!obs || obs.degree === '' || obs.degree == null) {
    throw new Error('腾讯天气无数据');
  }
  const temp = Number(obs.degree);
  const text = String(obs.weather_short || obs.weather || '').trim() || '未知';
  return {
    provider: 'tencent',
    city: c,
    province: p || undefined,
    temp: Number.isFinite(temp) ? temp : null,
    text,
    updatedAt: Date.now(),
  };
}

async function fetchWttr({ city, lat, lon }) {
  let path = encodeURIComponent(normalizeCityName(city) || DEFAULT_CITY);
  if (Number.isFinite(lat) && Number.isFinite(lon)) {
    path = `${lat},${lon}`;
  }
  const data = await fetchJson(`https://wttr.in/${path}?format=j1`, { timeoutMs: 15000 });
  const cur = data?.current_condition?.[0];
  if (!cur) throw new Error('wttr.in 无数据');
  const temp = Number(cur.temp_C);
  const desc = cur.weatherDesc?.[0]?.value || '';
  const nearest = data?.nearest_area?.[0];
  const areaName = nearest?.areaName?.[0]?.value;
  return {
    provider: 'wttr',
    city: normalizeCityName(city) || areaName || DEFAULT_CITY,
    temp: Number.isFinite(temp) ? temp : null,
    text: zhFromEnglish(desc),
    lat: lat != null ? Number(lat) : undefined,
    lon: lon != null ? Number(lon) : undefined,
    updatedAt: Date.now(),
  };
}

async function fetchOpenMeteo({ lat, lon, city }) {
  const latitude = Number(lat);
  const longitude = Number(lon);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    throw new Error('缺少经纬度');
  }
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}` +
    '&current=temperature_2m,weather_code&timezone=auto';
  // 国内常 TLS 超时，短超时快速失败交给前序源
  const data = await fetchJson(url, { timeoutMs: 6000 });
  const cur = data?.current;
  if (!cur || cur.temperature_2m == null) throw new Error('Open-Meteo 无数据');
  return {
    provider: 'open-meteo',
    city: normalizeCityName(city) || DEFAULT_CITY,
    temp: Number(cur.temperature_2m),
    text: zhFromWmo(cur.weather_code),
    lat: latitude,
    lon: longitude,
    updatedAt: Date.now(),
  };
}

async function fetchQWeather({ city, lat, lon, key }) {
  if (!key) throw new Error('未配置和风 Key');
  let location = '';
  if (Number.isFinite(Number(lat)) && Number.isFinite(Number(lon))) {
    location = `${lon},${lat}`;
  } else {
    const geoUrl = `https://geoapi.qweather.com/v2/city/lookup?location=${encodeURIComponent(city)}&key=${encodeURIComponent(key)}`;
    const geo = await fetchJson(geoUrl);
    const loc = geo?.location?.[0];
    if (!loc) throw new Error('和风地理编码失败');
    location = loc.id;
  }
  const url = `https://devapi.qweather.com/v7/weather/now?location=${encodeURIComponent(location)}&key=${encodeURIComponent(key)}`;
  const data = await fetchJson(url);
  const now = data?.now;
  if (!now) throw new Error(data?.code === '401' ? '和风 Key 无效' : '和风天气无数据');
  return {
    provider: 'qweather',
    city: normalizeCityName(city) || DEFAULT_CITY,
    temp: Number(now.temp),
    text: String(now.text || '').trim() || '未知',
    updatedAt: Date.now(),
  };
}

/**
 * @param {object} opts
 * @param {string} [opts.city]
 * @param {string} [opts.province]
 * @param {number} [opts.lat]
 * @param {number} [opts.lon]
 * @param {string} [opts.qweatherKey] config 或环境变量
 */
async function fetchWeather(opts = {}) {
  const city = normalizeCityName(opts.city) || DEFAULT_CITY;
  const province = String(opts.province || (city === DEFAULT_CITY ? DEFAULT_PROVINCE : '')).trim();
  let lat = opts.lat != null && opts.lat !== '' ? Number(opts.lat) : NaN;
  let lon = opts.lon != null && opts.lon !== '' ? Number(opts.lon) : NaN;
  if (city === DEFAULT_CITY && (!Number.isFinite(lat) || !Number.isFinite(lon))) {
    lat = DEFAULT_LAT;
    lon = DEFAULT_LON;
  }
  const coordOpts = {
    lat: Number.isFinite(lat) ? lat : undefined,
    lon: Number.isFinite(lon) ? lon : undefined,
  };
  const qweatherKey =
    String(opts.qweatherKey || process.env.HEFENG_KEY || process.env.QWEATHER_KEY || '').trim();

  const errors = [];

  // 1) 腾讯（国内免 key）
  try {
    let p = province;
    if (!p) {
      const hits = await searchCities(city);
      if (hits[0]) p = hits[0].province;
    }
    return await fetchTencent({ city, province: p });
  } catch (err) {
    errors.push(`腾讯: ${err.message}`);
  }

  // 2) wttr.in（有坐标用坐标，否则用城市名）
  try {
    return await fetchWttr({ city, ...coordOpts });
  } catch (err) {
    errors.push(`wttr: ${err.message}`);
  }

  // 3) 和风（需 key；国内可达时作后备）
  if (qweatherKey) {
    try {
      return await fetchQWeather({ city, ...coordOpts, key: qweatherKey });
    } catch (err) {
      errors.push(`和风: ${err.message}`);
    }
  } else {
    errors.push('和风: 未配置 Key（config.qweatherKey 或环境变量 HEFENG_KEY）');
  }

  // 4) Open-Meteo（需经纬度；国内常超时，放最后）
  if (Number.isFinite(lat) && Number.isFinite(lon)) {
    try {
      return await fetchOpenMeteo({ city, lat, lon });
    } catch (err) {
      errors.push(`Open-Meteo: ${err.message}`);
    }
  } else {
    errors.push('Open-Meteo: 缺少经纬度');
  }

  return {
    provider: null,
    city,
    province: province || undefined,
    temp: null,
    text: '暂无天气',
    error: errors.join('；'),
    degraded: true,
    updatedAt: Date.now(),
  };
}

/**
 * 解析城市并补全省份 / 坐标（设置改城市时调用）
 */
function pickPreferredCity(hits, query) {
  const list = Array.isArray(hits) ? hits.slice() : [];
  const q = normalizeCityName(query);
  // 默认城市固定坐标，避免误选其它同名地
  if (q === DEFAULT_CITY) {
    const henan = list.find((h) => h.province === DEFAULT_PROVINCE && h.city === DEFAULT_CITY);
    if (henan) return henan;
    return {
      id: 'henan-luoyang',
      city: DEFAULT_CITY,
      province: DEFAULT_PROVINCE,
      label: `${DEFAULT_PROVINCE} · ${DEFAULT_CITY}`,
    };
  }
  // 查询含省名时优先匹配该省
  const provHit = list.find((h) => q.includes(h.province) && h.province);
  if (provHit) return provHit;
  return list[0] || null;
}

async function resolveCity(query) {
  const q = String(query || '').trim();
  if (!q) throw new Error('请输入城市名');
  const bare = normalizeCityName(q);
  // 默认城：不依赖外部 geocoding 排序
  if (bare === DEFAULT_CITY) {
    return {
      weatherCity: DEFAULT_CITY,
      weatherProvince: DEFAULT_PROVINCE,
      weatherLat: DEFAULT_LAT,
      weatherLon: DEFAULT_LON,
      matches: [
        {
          id: 'henan-luoyang',
          city: DEFAULT_CITY,
          province: DEFAULT_PROVINCE,
          label: `${DEFAULT_PROVINCE} · ${DEFAULT_CITY}`,
        },
      ],
    };
  }
  let hits = [];
  try {
    hits = await searchCities(q);
  } catch {
    hits = [];
  }
  const hit = pickPreferredCity(hits, q);
  if (hit) {
    const isDefault = hit.city === DEFAULT_CITY && hit.province === DEFAULT_PROVINCE;
    return {
      weatherCity: hit.city,
      weatherProvince: hit.province || '',
      weatherLat: isDefault ? DEFAULT_LAT : undefined,
      weatherLon: isDefault ? DEFAULT_LON : undefined,
      matches: hits.length ? hits : [hit],
    };
  }
  // 无腾讯匹配时仍写入城市名，靠 wttr
  return {
    weatherCity: bare,
    weatherProvince: '',
    weatherLat: undefined,
    weatherLon: undefined,
    matches: [],
  };
}

function formatWeatherLine(w) {
  if (!w) return '天气 —';
  const city = w.city || DEFAULT_CITY;
  if (w.degraded || w.temp == null) {
    return `${city} · ${w.text || '暂无天气'}`;
  }
  const temp = `${Math.round(w.temp)}°`;
  return `${city} ${temp} ${w.text || ''}`.trim();
}

module.exports = {
  DEFAULT_CITY,
  DEFAULT_PROVINCE,
  DEFAULT_LAT,
  DEFAULT_LON,
  clampMinutes,
  searchCities,
  fetchWeather,
  resolveCity,
  formatWeatherLine,
};
