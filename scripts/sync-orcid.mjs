// scripts/sync-orcid.mjs
//
// 박남영 교수님 논문 목록을 data/publications.json 에 저장하는 스크립트.
//
// 2026-12-04 개정: ORCID 단독 → ORCID + OpenAlex 합집합.
//   ORCID 기록은 출판사·Crossref 자동 갱신에 의존해서, 2026년 논문 3편
//   (ESM 89, 한국전지학회지 리뷰, ACS Energy Lett. LNO)이 ORCID 에 끝내 들어오지
//   않아 사이트에서 빠졌다. OpenAlex(author.orcid 필터)는 세 편을 모두 갖고 있었다.
//
// 규칙 (아스트라 교차검토 반영):
//   1. ORCID 에 있는 논문은 그대로 채택(본인이 관리하는 기록).
//   2. OpenAlex 에만 있는 논문은 Crossref 메타데이터를 따로 받아, 출판사 저자 목록에
//      "Nam-Yung Park" 이 있을 때만 채택한다. OpenAlex 의 ORCID 매칭은 알고리즘 추정이라
//      그것 하나로는 본인 논문이라고 단정하지 않는다.
//   3. 학회 초록(10.1149/ma…, type conference-abstract), 정정·철회 공지, preprint 는 제외.
//      Angewandte 독일어판(10.1002/ange.)은 영어판(anie)과 짝이 있으면 영어판만 남긴다.
//   4. 한 번 목록에 올라간 논문은 API 일시 장애로 사라지지 않는다. 지우려면
//      data/publications-policy.json 의 exclude 에 DOI 를 넣는다.
//   5. 자동 수집이 끝내 못 잡는 논문은 policy.add 에 DOI 를 넣으면 Crossref 로 채운다.
//   6. 채택 기준을 통과하지 못한 후보는 data/publications-candidates.json 에 사유와 함께 남긴다.
//
// 실행: ORCID_ID=0000-0002-7626-5801 node scripts/sync-orcid.mjs

import fs from 'node:fs/promises';
import path from 'node:path';

const ORCID_ID = process.env.ORCID_ID;
if (!ORCID_ID || !/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/.test(ORCID_ID)) {
  console.error('❌ ORCID_ID 환경변수가 설정되지 않았거나 형식이 잘못되었습니다.');
  process.exit(1);
}

const UA = 'abcml-site-sync/2.0 (https://abcml.vercel.app)';
const OUTPUT_PATH = path.resolve('data', 'publications.json');
const POLICY_PATH = path.resolve('data', 'publications-policy.json');
const CANDIDATES_PATH = path.resolve('data', 'publications-candidates.json');

const PREPRINT_DOI_PREFIXES = ['10.21203/', '10.26434/', '10.1101/', '10.48550/', '10.2139/'];
const ABSTRACT_DOI_PREFIXES = ['10.1149/ma']; // ECS Meeting Abstracts
const ACCEPT_OPENALEX_TYPES = new Set(['article', 'review', 'letter']);
const NOTICE_TITLE = /^\s*(correction|corrigendum|erratum|retraction|expression of concern)\b/i;

// ---------- 공통 ----------

function normDoi(raw) {
  if (!raw) return null;
  let d = String(raw).trim();
  d = d.replace(/^https?:\/\/(dx\.)?doi\.org\//i, '').replace(/^doi:\s*/i, '');
  return d ? d.toLowerCase() : null;
}

const startsWithAny = (doi, prefixes) => !!doi && prefixes.some((p) => doi.startsWith(p));

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function getJson(url, { tries = 3, accept = 'application/json' } = {}) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { headers: { Accept: accept, 'User-Agent': UA } });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
      return await res.json();
    } catch (e) {
      lastErr = e;
      await sleep(1000 * (i + 1));
    }
  }
  throw lastErr;
}

async function readJson(p, fallback) {
  try {
    return JSON.parse(await fs.readFile(p, 'utf-8'));
  } catch {
    return fallback;
  }
}

// 이름 표기 변형(Nam-Yung, Nam‐Yung, Nam Yung, N.-Y.)을 모두 잡는다.
function isProfessor(given, family) {
  const g = (given || '').normalize('NFKC').replace(/[‐-―]/g, '-').toLowerCase();
  const f = (family || '').toLowerCase().trim();
  return f === 'park' && /^(nam[\s-]?yung|n\.?\s?-?\s?y\.?)$/.test(g.trim());
}

// ---------- ORCID ----------

function pickBestSummary(group) {
  const summaries = group['work-summary'] ?? [];
  if (summaries.length === 0) return null;
  const scored = summaries.map((s) => {
    const hasDoi = (s['external-ids']?.['external-id'] ?? []).some((e) => e['external-id-type'] === 'doi');
    const hasJournal = !!s['journal-title']?.value;
    return { s, score: (hasDoi ? 100 : 0) + (hasJournal ? 10 : 0), lastMod: s['last-modified-date']?.value ?? 0 };
  });
  scored.sort((a, b) => b.score - a.score || b.lastMod - a.lastMod);
  return scored[0].s;
}

async function fetchOrcidWorks() {
  const data = await getJson(`https://pub.orcid.org/v3.0/${ORCID_ID}/works`);
  const works = [];
  for (const group of data?.group ?? []) {
    const s = pickBestSummary(group);
    if (!s) continue;
    const doi = normDoi((s['external-ids']?.['external-id'] ?? []).find((e) => e['external-id-type'] === 'doi')?.['external-id-value']);
    if (startsWithAny(doi, PREPRINT_DOI_PREFIXES)) continue;
    let authors = '';
    if (s['put-code']) {
      try {
        const detail = await getJson(`https://pub.orcid.org/v3.0/${ORCID_ID}/work/${s['put-code']}`);
        authors = (detail?.contributors?.contributor ?? []).map((c) => c['credit-name']?.value).filter(Boolean).join('/');
      } catch (e) {
        console.warn(`⚠️  ORCID work ${s['put-code']} 상세 실패: ${e.message}`);
      }
      await sleep(150);
    }
    works.push({
      putCode: s['put-code'] ?? null,
      title: s?.title?.title?.value ?? '(Untitled)',
      authors,
      journal: s?.['journal-title']?.value ?? '',
      year: s['publication-date']?.year?.value ? Number(s['publication-date'].year.value) : null,
      doi,
      link: doi ? `https://doi.org/${doi}` : null,
      source: 'orcid',
    });
  }
  return works;
}

// ---------- OpenAlex ----------

async function fetchOpenAlexWorks() {
  const out = [];
  let cursor = '*';
  while (cursor) {
    const url = `https://api.openalex.org/works?filter=author.orcid:${ORCID_ID}&per-page=200&cursor=${encodeURIComponent(cursor)}&select=doi,title,type,publication_year`;
    const j = await getJson(url);
    for (const w of j?.results ?? []) out.push({ doi: normDoi(w.doi), title: w.title ?? '', type: w.type ?? '', year: w.publication_year ?? null });
    cursor = j?.meta?.next_cursor && (j?.results ?? []).length ? j.meta.next_cursor : null;
  }
  return out;
}

// ---------- Crossref ----------

async function fetchCrossref(doi) {
  const j = await getJson(`https://api.crossref.org/works/${encodeURIComponent(doi)}`);
  const m = j?.message;
  if (!m) return null;
  const authors = (m.author ?? []).map((a) => ({ given: a.given ?? '', family: a.family ?? '', orcid: a.ORCID ?? '' }));
  const year = m.issued?.['date-parts']?.[0]?.[0] ?? null;
  return {
    title: (m.title ?? [''])[0].replace(/\s+/g, ' ').trim(),
    journal: (m['container-title'] ?? [''])[0] ?? '',
    year: year ? Number(year) : null,
    type: m.type ?? '',
    authors,
    authorString: authors.map((a) => `${a.given} ${a.family}`.trim()).join('/'),
    isUpdateNotice: Array.isArray(m['update-to']) && m['update-to'].length > 0,
  };
}

// ---------- main ----------

async function main() {
  const policy = await readJson(POLICY_PATH, { add: [], exclude: [], aliases: {} });
  const exclude = new Set((policy.exclude ?? []).map(normDoi));
  const aliases = Object.fromEntries(Object.entries(policy.aliases ?? {}).map(([k, v]) => [normDoi(k), normDoi(v)]));
  const prev = await readJson(OUTPUT_PATH, { works: [] });
  const prevByDoi = new Map((prev.works ?? []).filter((w) => w.doi).map((w) => [normDoi(w.doi), w]));
  const candidates = [];
  const degraded = [];

  // 1) ORCID — 실패하면 중단(기존 동작 유지, 기존 파일을 덮어쓰지 않음)
  console.log(`📥 ORCID ${ORCID_ID} 조회...`);
  const orcidWorks = await fetchOrcidWorks();
  console.log(`   ORCID ${orcidWorks.length}건`);

  const byDoi = new Map();
  const noDoi = [];
  for (const w of orcidWorks) {
    if (!w.doi) { noDoi.push(w); continue; }
    if (exclude.has(w.doi) || byDoi.has(w.doi)) continue;
    byDoi.set(w.doi, w);
  }

  // 2) OpenAlex 후보 — 실패해도 ORCID 결과로 계속 진행
  let oaWorks = [];
  try {
    oaWorks = await fetchOpenAlexWorks();
    console.log(`   OpenAlex ${oaWorks.length}건`);
  } catch (e) {
    degraded.push(`openalex: ${e.message}`);
    console.warn(`⚠️  OpenAlex 실패 — 이번 실행은 ORCID+기존 목록만 사용: ${e.message}`);
  }
  const oaDois = new Set(oaWorks.map((w) => w.doi).filter(Boolean));

  const toVerify = [];
  for (const w of oaWorks) {
    const doi = w.doi;
    if (!doi || byDoi.has(doi) || exclude.has(doi)) continue;
    const reject = (reason) => candidates.push({ doi, title: w.title, type: w.type, source: 'openalex', reason });
    if (aliases[doi]) { reject(`alias of ${aliases[doi]}`); continue; }
    if (startsWithAny(doi, PREPRINT_DOI_PREFIXES)) { reject('preprint'); continue; }
    if (startsWithAny(doi, ABSTRACT_DOI_PREFIXES) || w.type === 'conference-abstract') { reject('conference abstract'); continue; }
    if (!ACCEPT_OPENALEX_TYPES.has(w.type)) { reject(`type ${w.type}`); continue; }
    if (NOTICE_TITLE.test(w.title)) { reject('correction/retraction notice'); continue; }
    if (doi.startsWith('10.1002/ange.')) {
      const twin = doi.replace('10.1002/ange.', '10.1002/anie.');
      if (byDoi.has(twin) || oaDois.has(twin)) { reject(`German edition of ${twin}`); continue; }
    }
    toVerify.push(w);
  }
  for (const d of (policy.add ?? []).map(normDoi)) {
    if (d && !byDoi.has(d) && !exclude.has(d) && !toVerify.some((w) => w.doi === d)) toVerify.push({ doi: d, title: '', type: 'manual', manual: true });
  }

  // 3) OpenAlex·수동 추가분은 Crossref 저자 목록으로 본인 여부 확인
  for (const w of toVerify) {
    let cr = null;
    try {
      cr = await fetchCrossref(w.doi);
    } catch (e) {
      degraded.push(`crossref ${w.doi}: ${e.message}`);
    }
    await sleep(120);
    if (!cr) { candidates.push({ doi: w.doi, title: w.title, source: w.manual ? 'policy.add' : 'openalex', reason: 'crossref metadata unavailable' }); continue; }
    if (cr.isUpdateNotice || NOTICE_TITLE.test(cr.title)) { candidates.push({ doi: w.doi, title: cr.title, reason: 'correction/retraction notice' }); continue; }
    const orcidHit = cr.authors.some((a) => a.orcid && a.orcid.endsWith(ORCID_ID));
    const nameHit = cr.authors.some((a) => isProfessor(a.given, a.family));
    if (!w.manual && !orcidHit && !nameHit) {
      candidates.push({ doi: w.doi, title: cr.title, journal: cr.journal, reason: 'professor not in publisher byline' });
      continue;
    }
    byDoi.set(w.doi, {
      putCode: null,
      title: cr.title || w.title,
      authors: cr.authorString,
      journal: cr.journal,
      year: cr.year ?? w.year ?? null,
      doi: w.doi,
      link: `https://doi.org/${w.doi}`,
      source: w.manual ? 'policy.add' : 'openalex+crossref',
    });
    console.log(`   ➕ ${w.manual ? '수동' : 'OpenAlex'} 채택: ${w.doi}`);
  }

  // 4) 기존 목록 보존 — 이번에 안 잡혔다고 지우지 않는다(제외 목록만 예외)
  for (const [doi, w] of prevByDoi) {
    if (exclude.has(doi) || byDoi.has(doi) || aliases[doi]) continue;
    byDoi.set(doi, { ...w, doi, link: w.link ?? `https://doi.org/${doi}`, source: w.source ?? 'retained' });
    console.log(`   ↺ 기존 목록 보존: ${doi}`);
  }

  // 5) 빈 저자는 기존 값으로 채움(수동 입력 보존)
  const works = [...byDoi.values(), ...noDoi];
  for (const w of works) {
    if (!w.authors || !w.authors.trim()) {
      const p = w.doi && prevByDoi.get(w.doi);
      if (p?.authors?.trim()) w.authors = p.authors;
    }
  }

  works.sort((a, b) => ((b.year ?? 0) - (a.year ?? 0)) || a.title.localeCompare(b.title));

  // 변경이 없으면 syncedAt 도 그대로 둬서 불필요한 커밋을 만들지 않는다
  const sameSet = JSON.stringify(works) === JSON.stringify(prev.works ?? []);
  const output = {
    syncedAt: sameSet && prev.syncedAt ? prev.syncedAt : new Date().toISOString(),
    orcidId: ORCID_ID,
    count: works.length,
    works,
  };
  await fs.writeFile(OUTPUT_PATH, JSON.stringify(output, null, 2) + '\n', 'utf-8');

  candidates.sort((a, b) => (a.doi ?? '').localeCompare(b.doi ?? ''));
  const prevCand = await readJson(CANDIDATES_PATH, null);
  const candBody = { degraded, candidates };
  if (!prevCand || JSON.stringify({ degraded: prevCand.degraded, candidates: prevCand.candidates }) !== JSON.stringify(candBody)) {
    await fs.writeFile(CANDIDATES_PATH, JSON.stringify({ checkedAt: new Date().toISOString(), ...candBody }, null, 2) + '\n', 'utf-8');
  }

  console.log(`✅ ${works.length}편 저장 (제외 후보 ${candidates.length}건${degraded.length ? `, 부분 실패 ${degraded.length}건` : ''})`);
}

main().catch((err) => {
  console.error('❌ 오류:', err);
  process.exit(1);
});
