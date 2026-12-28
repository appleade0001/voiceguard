/* 보이스가드 - 키워드 탐지 로직 (브라우저와 Node 양쪽에서 사용 가능) */
(function (root) {
  'use strict';

  // 기본 예시 키워드 (실제 데이터로 교체하세요) — 키워드,가중치
  const BASE_CSV = [
    '키워드,가중치',
    '검찰,2', '검찰청,2', '수사관,2', '검사,1', '금융감독원,2', '금감원,2', '경찰청,1',
    '사이버수사대,2', '구속영장,3', '출석요구,2', '범죄연루,3', '연루,2', '명의도용,3',
    '대포통장,3', '안전계좌,3', '자산보호,2', '피해자,1', '공범,2', '약식조사,2',
    '계좌이체,2', '이체,1', '송금,1', '현금인출,2', '현금,1', '계좌번호,2',
    '보안카드,3', '오티피,3', 'OTP,3', '인증번호,2', '비밀번호,2', '앱설치,3', '원격,2',
    '저금리,2', '대환대출,2', '대출,1', '기존대출,2', '수수료,1',
    '녹취,1', '비밀유지,3', '아무에게도,2', '가족에게,1',
  ].join('\n');
  // 가족 사칭·자녀 납치 빙자형. '+'로 이으면 한 문장에 모두 나올 때만 점수를 줌
  const FAMILY_CSV = [
    '납치,3', '합의금,2', '성의표시,2', '수리비,1', '입금,1', '수리비+입금,1',
    '급하게+돈,3', '급히+돈,3', '큰일+돈,2', '보내면+풀어,3', '아이+데리고있,3',
  ].join('\n');
  const SAMPLE_CSV = BASE_CSV + '\n' + FAMILY_CSV;

  // 소문자 + 공백 제거 (STT 띄어쓰기 흔들림 대응)
  const norm = (s) => String(s).toLowerCase().replace(/\s+/g, '');
  const escRe = (c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  // CSV 파싱: "키워드,가중치" 또는 한 줄에 키워드 하나. 첫 줄 머리글은 자동으로 건너뜀
  function parseCsv(text) {
    const seen = new Map();
    String(text).replace(/^﻿/, '').split(/\r?\n/).forEach((line, i) => {
      const cells = line.split(',').map((c) => c.trim().replace(/^"|"$/g, '').trim());
      const word = cells[0];
      if (!word) return;
      const w = parseFloat(cells[1]);
      if (i === 0 && /키워드|keyword|단어|word/i.test(word) && (cells.length < 2 || isNaN(w))) return; // 머리글
      const key = norm(word);
      if (!key) return;
      seen.set(key, { word, weight: isNaN(w) || w <= 0 ? 1 : w });
    });
    return [...seen.values()];
  }

  // 파일 인코딩 자동 판별: UTF-8 우선, 실패하면 엑셀 기본 CSV 인코딩(CP949/EUC-KR)
  function decodeText(buf) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); }
    catch (e) { return new TextDecoder('euc-kr').decode(buf); }
  }

  class Detector {
    constructor(list, opts) {
      this.opts = Object.assign({ suspect: 3, danger: 6, windowSec: 120 }, opts || {});
      const isCombo = (k) => k.word.includes('+');
      this.combos = list.filter(isCombo).map((k) => ({ ...k, parts: k.word.split('+').map(norm).filter(Boolean) })).filter((k) => k.parts.length > 1);
      this.map = new Map(list.filter((k) => !isCombo(k)).map((k) => [norm(k.word), k]));
      // 긴 키워드 우선 매칭 → "안전계좌"가 "계좌"로 중복 계산되지 않음. 글자 사이 공백 허용
      const alts = [...this.map.keys()].sort((a, b) => b.length - a.length)
        .map((k) => [...k].map(escRe).join('\\s*'));
      this.re = alts.length ? new RegExp(alts.join('|'), 'gi') : null;
      this.events = [];
    }
    reset() { this.events = []; }
    find(text) {
      const out = [];
      if (!this.re) return out;
      this.re.lastIndex = 0;
      for (const m of String(text).matchAll(this.re)) {
        const k = this.map.get(norm(m[0]));
        if (k) out.push({ start: m.index, end: m.index + m[0].length, word: k.word, weight: k.weight });
      }
      return out;
    }
    findCombos(text) {
      const t = norm(text);
      return this.combos.filter((c) => c.parts.every((p) => t.includes(p)));
    }
    feed(text, now) {
      now = now == null ? Date.now() : now;
      const matches = this.find(text);
      const combos = this.findCombos(text).map((c) => ({ word: c.parts.join(' + '), weight: c.weight }));
      matches.concat(combos).forEach((m) => this.events.push({ t: now, word: m.word, weight: m.weight }));
      return Object.assign({ matches, combos }, this.state(now));
    }
    state(now) {
      now = now == null ? Date.now() : now;
      const from = now - this.opts.windowSec * 1000;
      this.events = this.events.filter((e) => e.t >= from);
      let score = 0;
      const counts = new Map();
      for (const e of this.events) {
        score += e.weight;
        counts.set(e.word, (counts.get(e.word) || 0) + 1);
      }
      const level = score >= this.opts.danger ? 2 : score >= this.opts.suspect ? 1 : 0;
      return {
        score, level,
        counts: [...counts].map(([word, count]) => ({ word, count })).sort((a, b) => b.count - a.count),
      };
    }
  }

  /* ---------- 자막 보정 (온디바이스 소형 모델용) ----------
   * 1) 떨어져 나온 조사를 붙이고  2) 아래 문장과 발음이 아주 비슷하면 그 문장으로 바꿔 보여 준다.
   * 점수는 항상 보정 전 원문으로 계산하고, 보정으로 새 키워드가 생기거나 사라지면 바꾸지 않는다. */
  const PHRASES = [
    '고객님의 계좌가 대포통장에 연루되셨어요', '고객님 명의로 대포통장이 개설되었습니다',
    '고객님의 계좌가 범죄에 이용되었습니다', '고객님 명의가 도용되었습니다',
    '서울중앙지검 수사관입니다', '서울중앙지방검찰청 검사입니다', '금융감독원 직원입니다',
    '안전계좌로 이체하셔야 합니다', '안전계좌로 돈을 옮기셔야 합니다', '현금을 인출해 주세요',
    '계좌번호와 비밀번호를 말씀해 주세요', '인증번호를 불러 주세요', '보안카드 번호를 불러 주세요',
    '구속영장이 발부되었습니다', '아무에게도 말씀하시면 안 됩니다', '가족에게 말씀하시면 안 됩니다',
    '저금리로 대환대출이 가능합니다', '기존대출을 먼저 상환하셔야 합니다', '원격 앱을 설치해 주세요',
  ];
  // 한글을 자모로 풀어 발음 차이를 비교
  function jamo(s) {
    const out = [];
    for (const ch of norm(s).replace(/[^0-9a-z가-힣]/g, '')) {
      const c = ch.charCodeAt(0) - 0xac00;
      if (c < 0 || c > 11171) { out.push(ch); continue; }
      out.push('c' + Math.floor(c / 588), 'v' + Math.floor((c % 588) / 28));
      if (c % 28) out.push('f' + (c % 28));
    }
    return out;
  }
  function similarity(a, b) {
    let prev = b.map((_, i) => i + 1); prev.unshift(0);
    for (let i = 1; i <= a.length; i++) {
      const cur = [i];
      for (let j = 1; j <= b.length; j++)
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
    return 1 - prev[b.length] / Math.max(a.length, b.length, 1);
  }
  const joinParticles = (t) => t.replace(/([가-힣])\s+(은|는|가|을|를|의|에|에게|에서|으로|로|와|과)(?=\s|$)/g, '$1$2');
  function correct(text, detector, phrases, threshold) {
    const min = threshold || 0.8;
    const keys = (t) => detector.find(t).map((m) => norm(m.word)).sort().join();
    const bank = (phrases || PHRASES).map((p) => ({ p, j: jamo(p) }));
    const w = joinParticles(String(text)).split(/\s+/).filter(Boolean);
    const out = [];
    for (let i = 0; i < w.length;) {
      let best = null;
      for (let n = 2; n <= 12 && i + n <= w.length; n++) {
        const part = w.slice(i, i + n).join(' '), pj = jamo(part);
        for (const b of bank) {
          if (Math.abs(pj.length - b.j.length) > b.j.length * 0.3) continue;
          const s = similarity(pj, b.j);
          if (s >= min && (!best || s > best.s) && keys(part) === keys(b.p)) best = { s, n, p: b.p };
        }
      }
      if (best) { out.push(best.p); i += best.n; } else out.push(w[i++]);
    }
    return out.join(' ');
  }

  // 자막에서 탐지된 부분을 <mark>로 강조
  function highlight(text, matches, esc) {
    let html = '', pos = 0;
    for (const m of matches) {
      html += esc(text.slice(pos, m.start)) + '<mark>' + esc(text.slice(m.start, m.end)) + '</mark>';
      pos = m.end;
    }
    return html + esc(text.slice(pos));
  }

  const VG = { SAMPLE_CSV, BASE_CSV, parseCsv, decodeText, Detector, highlight, norm, correct, PHRASES };
  if (typeof module !== 'undefined' && module.exports) module.exports = VG;
  else root.VG = VG;
})(typeof window !== 'undefined' ? window : globalThis);
