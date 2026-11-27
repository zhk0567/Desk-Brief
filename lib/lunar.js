'use strict';

/**
 * 农历 + 二十四节气（本地推算，无网络）。
 * 数据覆盖 1900–2100；输出供顶栏一行展示。
 *
 * 必须用 IIFE：作为经典脚本与 renderer/app.js 同页加载时，
 * 顶层 const/function 会共享作用域，易撞名导致整页 app.js 无法解析。
 */

(function (root, factory) {
  const lunarApi = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = lunarApi;
  }
  if (root) {
    root.DeskBriefLunar = lunarApi;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const LUNAR_MONTHS = ['正', '二', '三', '四', '五', '六', '七', '八', '九', '十', '冬', '腊'];
  const LUNAR_DAYS = [
    '初一', '初二', '初三', '初四', '初五', '初六', '初七', '初八', '初九', '初十',
    '十一', '十二', '十三', '十四', '十五', '十六', '十七', '十八', '十九', '二十',
    '廿一', '廿二', '廿三', '廿四', '廿五', '廿六', '廿七', '廿八', '廿九', '三十',
  ];
  const TERM_NAMES = [
    '小寒', '大寒', '立春', '雨水', '惊蛰', '春分', '清明', '谷雨',
    '立夏', '小满', '芒种', '夏至', '小暑', '大暑', '立秋', '处暑',
    '白露', '秋分', '寒露', '霜降', '立冬', '小雪', '大雪', '冬至',
  ];

  /** 1900–2100 农历年编码（闰月 / 每月大小月） */
  const LUNAR_INFO = [
    0x04bd8, 0x04ae0, 0x0a570, 0x054d5, 0x0d260, 0x0d950, 0x16554, 0x056a0, 0x09ad0, 0x055d2,
    0x04ae0, 0x0a5b6, 0x0a4d0, 0x0d250, 0x1d255, 0x0b540, 0x0d6a0, 0x0ada2, 0x095b0, 0x14977,
    0x04970, 0x0a4b0, 0x0b4b5, 0x06a50, 0x06d40, 0x1ab54, 0x02b60, 0x09570, 0x052f2, 0x04970,
    0x06566, 0x0d4a0, 0x0ea50, 0x06e95, 0x05ad0, 0x02b60, 0x186e3, 0x092e0, 0x1c8d7, 0x0c950,
    0x0d4a0, 0x1d8a6, 0x0b550, 0x056a0, 0x1a5b4, 0x025d0, 0x092d0, 0x0d2b2, 0x0a950, 0x0b557,
    0x06ca0, 0x0b550, 0x15355, 0x04da0, 0x0a5b0, 0x14573, 0x052b0, 0x0a9a8, 0x0e950, 0x06aa0,
    0x0aea6, 0x0ab50, 0x04b60, 0x0aae4, 0x0a570, 0x05260, 0x0f263, 0x0d950, 0x05b57, 0x056a0,
    0x096d0, 0x04dd5, 0x04ad0, 0x0a4d0, 0x0d4d4, 0x0d250, 0x0d558, 0x0b540, 0x0b6a0, 0x195a6,
    0x095b0, 0x049b0, 0x0a974, 0x0a4b0, 0x0b27a, 0x06a50, 0x06d40, 0x0af46, 0x0ab60, 0x09570,
    0x04af5, 0x04970, 0x064b0, 0x074a3, 0x0ea50, 0x06b58, 0x05ac0, 0x0ab60, 0x096d5, 0x092e0,
    0x0c960, 0x0d954, 0x0d4a0, 0x0da50, 0x07552, 0x056a0, 0x0abb7, 0x025d0, 0x092d0, 0x0cab5,
    0x0a950, 0x0b4a0, 0x0baa4, 0x0ad50, 0x055d9, 0x04ba0, 0x0a5b0, 0x15176, 0x052b0, 0x0a930,
    0x07954, 0x06aa0, 0x0ad50, 0x05b52, 0x04b60, 0x0a6e6, 0x0a4e0, 0x0d260, 0x0ea65, 0x0d530,
    0x05aa0, 0x076a3, 0x096d0, 0x04afb, 0x04ad0, 0x0a4d0, 0x1d0b6, 0x0d250, 0x0d520, 0x0dd45,
    0x0b5a0, 0x056d0, 0x055b2, 0x049b0, 0x0a577, 0x0a4b0, 0x0aa50, 0x1b255, 0x06d20, 0x0ada0,
    0x14b63, 0x09370, 0x049f8, 0x04970, 0x064b0, 0x168a6, 0x0ea50, 0x06b20, 0x1a6c4, 0x0aae0,
    0x0a2e0, 0x0d2e3, 0x0c960, 0x0d557, 0x0d4a0, 0x0da50, 0x05d55, 0x056a0, 0x0a6d0, 0x055d4,
    0x052d0, 0x0a9b8, 0x0a950, 0x0b4a0, 0x0b6a6, 0x0ad50, 0x055a0, 0x0aba4, 0x0a5b0, 0x052b0,
    0x0b273, 0x06930, 0x07337, 0x06aa0, 0x0ad50, 0x14b55, 0x04b60, 0x0a570, 0x054e4, 0x0d160,
    0x0e968, 0x0d520, 0x0daa0, 0x16aa6, 0x056d0, 0x04ae0, 0x0a9d4, 0x0a2d0, 0x0d150, 0x0f252,
    0x0d520,
  ];

  /** 1900 年各节气相对基准的分钟偏移（寿星近似） */
  const TERM_INFO = [
    0, 21208, 42467, 63836, 85337, 107014, 128867, 150921, 173149, 195551,
    218072, 240693, 263343, 285989, 308563, 331033, 353350, 375521, 397453,
    419114, 440455, 461456, 482104, 502364,
  ];

  function leapMonth(y) {
    return LUNAR_INFO[y - 1900] & 0xf;
  }

  function leapDays(y) {
    if (leapMonth(y)) return LUNAR_INFO[y - 1900] & 0x10000 ? 30 : 29;
    return 0;
  }

  function monthDays(y, m) {
    return LUNAR_INFO[y - 1900] & (0x10000 >> m) ? 30 : 29;
  }

  function yearDays(y) {
    let sum = 348;
    for (let i = 0x8000; i > 0x8; i >>= 1) {
      sum += LUNAR_INFO[y - 1900] & i ? 1 : 0;
    }
    return sum + leapDays(y);
  }

  function termDate(year, n) {
    const ms = 31556925974.7 * (year - 1900) + TERM_INFO[n] * 60000;
    const base = Date.UTC(1900, 0, 6, 2, 5, 0);
    return new Date(base + ms);
  }

  function pad2(n) {
    return n < 10 ? `0${n}` : String(n);
  }

  function ymdKey(d) {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function startOfLocalDay(d) {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate());
  }

  /**
   * 公历 → 农历
   * @param {Date} date
   * @returns {{ year:number, month:number, day:number, isLeap:boolean, monthName:string, dayName:string, text:string }|null}
   */
  function solarToLunar(date) {
    const y = date.getFullYear();
    if (y < 1900 || y > 2100) return null;

    let offset = Math.floor((startOfLocalDay(date) - new Date(1900, 0, 31)) / 86400000);
    let lunarYear = 1900;
    let daysOfYear = 0;
    for (; lunarYear < 2101 && offset > 0; lunarYear++) {
      daysOfYear = yearDays(lunarYear);
      offset -= daysOfYear;
    }
    if (offset < 0) {
      offset += daysOfYear;
      lunarYear--;
    }

    const leap = leapMonth(lunarYear);
    let isLeap = false;
    let lunarMonth = 1;
    let daysOfMonth = 0;
    for (; lunarMonth < 13 && offset > 0; lunarMonth++) {
      if (leap > 0 && lunarMonth === leap + 1 && !isLeap) {
        lunarMonth--;
        isLeap = true;
        daysOfMonth = leapDays(lunarYear);
      } else {
        daysOfMonth = monthDays(lunarYear, lunarMonth);
      }
      if (isLeap && lunarMonth === leap + 1) isLeap = false;
      offset -= daysOfMonth;
    }
    if (offset === 0 && leap > 0 && lunarMonth === leap + 1) {
      if (isLeap) isLeap = false;
      else {
        isLeap = true;
        lunarMonth--;
      }
    }
    if (offset < 0) {
      offset += daysOfMonth;
      lunarMonth--;
    }

    const lunarDay = offset + 1;
    const monthName = `${isLeap ? '闰' : ''}${LUNAR_MONTHS[lunarMonth - 1]}月`;
    const dayName = LUNAR_DAYS[lunarDay - 1] || String(lunarDay);
    return {
      year: lunarYear,
      month: lunarMonth,
      day: lunarDay,
      isLeap,
      monthName,
      dayName,
      text: `${monthName}${dayName}`,
    };
  }

  /**
   * 当前节气 + 距下一节气天数
   * @param {Date} date
   */
  function solarTermInfo(date) {
    const y = date.getFullYear();
    const today = startOfLocalDay(date);
    const terms = [];
    for (let yy = y - 1; yy <= y + 1; yy++) {
      for (let i = 0; i < 24; i++) {
        const d = termDate(yy, i);
        terms.push({ name: TERM_NAMES[i], date: startOfLocalDay(d), at: d });
      }
    }
    terms.sort((a, b) => a.date - b.date);

    let current = terms[0];
    let next = terms[1];
    for (let i = 0; i < terms.length; i++) {
      if (terms[i].date.getTime() <= today.getTime()) {
        current = terms[i];
        next = terms[i + 1] || terms[i];
      } else {
        next = terms[i];
        break;
      }
    }

    const daysToNext = Math.max(0, Math.round((next.date - today) / 86400000));
    const isTermToday = current.date.getTime() === today.getTime();
    return {
      current: current.name,
      currentDate: ymdKey(current.date),
      next: next.name,
      nextDate: ymdKey(next.date),
      daysToNext,
      isTermToday,
    };
  }

  /**
   * 一行展示文案，如「农历三月初八 · 谷雨 · 距立夏 6 天」
   * @param {Date} [date]
   */
  function formatLunarLine(date = new Date()) {
    const lunar = solarToLunar(date);
    const term = solarTermInfo(date);
    if (!lunar || !term) return { text: '', lunar: null, term: null };

    let text = `农历${lunar.text}`;
    if (term.isTermToday) {
      text += ` · ${term.current}`;
    } else {
      text += ` · ${term.current}`;
      if (term.daysToNext > 0) {
        text += ` · 距${term.next} ${term.daysToNext} 天`;
      }
    }
    return { text, lunar, term };
  }

  return {
    solarToLunar,
    solarTermInfo,
    formatLunarLine,
    TERM_NAMES,
  };
});
