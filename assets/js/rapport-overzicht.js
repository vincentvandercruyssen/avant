/**
 * Avant Rapportoverzicht (DW1 / DW2-EX1 per periode)
 * - Ontsleutelt leerlingnamen lokaal uit leerlingen_enc.json (AES-256-GCM)
 * - Aggregeert punten en opdrachtfeedback per vak binnen de gekozen periode
 * - Bewerkbare rapportcommentaar-boxjes voor de 3 vakken per leerling met live auto-save (poort 1315)
 */
(() => {
  const DEFAULT_PASSPHRASE = 'avant2026';
  const SAVE_SERVER_URL = `${window.location.protocol}//${window.location.hostname || 'localhost'}:1315`;

  const VAKKEN = [
    { key: 'beeld', label: 'Beeldanalyse en -bewerking', short: 'Beeld' },
    { key: 'motion', label: 'Motion', short: 'Motion' },
    { key: 'web-story', label: 'Webdesign en storytelling', short: 'Web & story' }
  ];

  const CLUSTERS = [
    { id: '4.1', name: '4.1 Analyse & workflow' },
    { id: '4.2', name: '4.2 Design & lay-out' },
    { id: '4.3', name: '4.3 Multimediaproductie' },
    { id: '4.4', name: '4.4 Release & presentatie' },
    { id: '4.5', name: '4.5 Kwaliteit & context' },
    { id: '4.6', name: '4.6 Professionele competenties' }
  ];

  const state = {
    klas: '5CRM',
    schooljaar: '2026-2027',
    title: '',
    periodeLabel: '',
    van: '',
    tot: '',
    afsluiting: '',
    datafile: '',
    students: [],
    assignments: [],
    comments: {}, // hash -> { beeld: '', motion: '', 'web-story': '' }
    activeView: 'student', // 'student' | 'klas' | 'commentaren'
    activeStudentIndex: 0,
    onlyFinal: false,
    isServerConnected: false
  };

  let autoSaveTimer = null;
  let hasPendingSave = false;

  // Voorkom dat Hugo LiveReload de pagina ververst tijdens het typen wanneer data/*.json wordt opgeslagen
  function disableLiveReload() {
    const shutDown = () => {
      try {
        if (window.LiveReload && typeof window.LiveReload.shutDown === 'function') {
          window.LiveReload.shutDown();
        }
        document.dispatchEvent(new Event('LiveReloadShutDown'));
      } catch {
        // Negeer als LiveReload niet geladen is
      }
    };
    shutDown();
    document.addEventListener('LiveReloadConnect', shutDown);
  }

  function safeParseJson(el) {
    if (!el) return null;
    let val = (el.textContent || '').trim();
    if (!val) return null;
    let depth = 0;
    while (typeof val === 'string' && depth < 5) {
      depth++;
      try {
        val = JSON.parse(val);
      } catch {
        break;
      }
    }
    return val;
  }

  function escapeHtml(str) {
    return String(str ?? '').replace(/[&<>"']/g, (m) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    }[m]));
  }

  function sanitizeSmartschool(text) {
    return String(text ?? '')
      .replace(/<\/([a-zA-Z0-9_-]+)>/g, '$1')
      .replace(/<([a-zA-Z0-9_-]+)>/g, '$1')
      .replace(/[<>]/g, '')
      .trim();
  }

  function countWords(text) {
    const t = String(text ?? '').trim();
    return t ? t.split(/\s+/).length : 0;
  }

  function base64ToUint8(str) {
    const bin = atob(str);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function getLocalIsoString(date = new Date()) {
    const pad = (n, w = 2) => String(n).padStart(w, '0');
    const offsetMinutes = -date.getTimezoneOffset();
    const sign = offsetMinutes >= 0 ? '+' : '-';
    const absOffset = Math.abs(offsetMinutes);
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}${sign}${pad(Math.floor(absOffset / 60))}:${pad(absOffset % 60)}`;
  }

  async function decryptStudents(encData, classGroup) {
    const rawList = encData?.classes?.[classGroup] || [];
    const students = rawList.map((item, idx) => ({
      index: idx,
      hash: item.hash,
      enc: item.enc,
      name: `Leerling ${idx + 1} (${item.hash})`
    }));

    const meta = encData?.metadata;
    if (!meta?.salt || !window.crypto?.subtle) return students;

    try {
      const salt = base64ToUint8(meta.salt);
      const iterations = meta.iterations || 100000;
      const keyMaterial = await window.crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(DEFAULT_PASSPHRASE),
        'PBKDF2',
        false,
        ['deriveKey']
      );
      const key = await window.crypto.subtle.deriveKey(
        { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
        keyMaterial,
        { name: 'AES-GCM', length: 256 },
        false,
        ['decrypt']
      );

      const dec = new TextDecoder();
      for (const s of students) {
        if (!s.enc) continue;
        try {
          const bytes = base64ToUint8(s.enc);
          if (bytes.length < 28) continue;
          const plain = await window.crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: bytes.slice(0, 12) },
            key,
            bytes.slice(12)
          );
          const name = dec.decode(plain).trim();
          if (name) s.name = name;
        } catch {
          // Behoud fallback-label bij decryptiefout
        }
      }
    } catch (err) {
      console.warn('[RapportOverzicht] Decryptie overgeslagen:', err);
    }

    return students;
  }

  function getCommentObj(hash) {
    if (!state.comments[hash] || typeof state.comments[hash] !== 'object') {
      state.comments[hash] = { beeld: '', motion: '', 'web-story': '' };
    }
    for (const v of VAKKEN) {
      if (typeof state.comments[hash][v.key] !== 'string') {
        state.comments[hash][v.key] = '';
      }
    }
    return state.comments[hash];
  }

  function countFilledComments(hash) {
    const obj = state.comments[hash];
    if (!obj) return 0;
    return VAKKEN.filter((v) => String(obj[v.key] || '').trim().length > 0).length;
  }

  function isFinalSubmission(sub) {
    const id = String(sub.id || '').toLowerCase();
    const title = String(sub.title || '').toLowerCase();
    if (
      id.includes('onderzoek') ||
      id.includes('voorbereiding') ||
      id.includes('wireframe') ||
      id.includes('storyboard') ||
      id.includes('interview') ||
      id.includes('pinboard')
    ) return false;
    if (
      title.includes('onderzoek') ||
      title.includes('voorbereiding') ||
      title.includes('wireframe') ||
      title.includes('storyboard') ||
      title.includes('interview')
    ) return false;
    return true;
  }

  function shortSubLabel(sub) {
    const id = String(sub.id || '').toLowerCase();
    if (id === 'oplevering') return 'Oplevering';
    if (id === 'onderzoek') return 'Onderzoek';
    if (id === 'voorbereiding') return 'Voorbereiding';
    if (id === 'wireframe') return 'Wireframe';
    if (id === 'storyboards') return 'Storyboards';
    return sub.title || sub.id;
  }

  function getScoreLevel(pct) {
    if (pct === null || Number.isNaN(pct)) return '';
    if (pct >= 90) return '3';
    if (pct >= 70) return '2';
    if (pct >= 50) return '1';
    return '0';
  }

  function formatNum(n) {
    if (n === null || n === undefined || Number.isNaN(n)) return '—';
    const rounded = Math.round(n * 10) / 10;
    return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1).replace('.', ',');
  }

  function hasPriorPeriods() {
    return state.assignments.some((a) => (a.submissions || []).some((s) => s.inPeriode === false));
  }

  function getVisibleSubmissions(assignment, scope = 'periode') {
    let subs = assignment.submissions || [];
    if (scope === 'periode') {
      subs = subs.filter((s) => s.inPeriode !== false);
    }
    return state.onlyFinal ? subs.filter(isFinalSubmission) : subs;
  }

  function getPairsForVak(vakKey, scope = 'periode') {
    const pairs = [];
    for (const a of state.assignments) {
      if (vakKey && a.vak !== vakKey) continue;
      for (const sub of getVisibleSubmissions(a, scope)) {
        pairs.push({ assignment: a, sub });
      }
    }
    pairs.sort((x, y) => String(x.sub.isoDeadline || '').localeCompare(String(y.sub.isoDeadline || '')));
    return pairs;
  }

  function calcSubmissionStats(sub, hash) {
    const ev = sub.evaluations?.[hash];
    const scores = ev?.scores || {};
    const weight = Number(sub.weight) || 0;
    const activeClusterIds = (sub.clusters || []).map((c) => c.id);

    let sum = 0;
    let count = 0;
    for (const cid of activeClusterIds) {
      if (scores[cid] !== undefined && scores[cid] !== null) {
        sum += Number(scores[cid]);
        count++;
      }
    }

    if (count === 0 || weight <= 0) {
      return { avg: null, pct: null, level: '', isZero: false, scores, feedback: ev?.feedback || '', activeClusterIds };
    }

    const avg = sum / count;
    const pct = Math.round((avg / weight) * 100);
    return {
      avg,
      pct,
      level: getScoreLevel(pct),
      isZero: sum === 0,
      scores,
      feedback: ev?.feedback || '',
      activeClusterIds
    };
  }

  function calcStudentTotals(hash, vakKey = null, scope = 'jaar') {
    const clusterTotals = {};
    for (const c of CLUSTERS) {
      clusterTotals[c.id] = { earned: 0, max: 0 };
    }

    let totalEarned = 0;
    let totalMax = 0;
    let zeroCount = 0;

    for (const { sub } of getPairsForVak(vakKey, scope)) {
      const weight = Number(sub.weight) || 0;
      const ev = sub.evaluations?.[hash];
      const scores = ev?.scores || {};
      let subSum = 0;
      let subCount = 0;
      for (const c of sub.clusters || []) {
        if (scores[c.id] !== undefined && scores[c.id] !== null && weight > 0) {
          const val = Number(scores[c.id]);
          subSum += val;
          subCount++;
          if (clusterTotals[c.id]) {
            clusterTotals[c.id].earned += val;
            clusterTotals[c.id].max += weight;
          }
          totalEarned += val;
          totalMax += weight;
        }
      }
      if (subCount > 0 && subSum === 0) zeroCount++;
    }

    const overallPct = totalMax > 0 ? Math.round((totalEarned / totalMax) * 100) : null;
    const clusterPcts = {};
    for (const c of CLUSTERS) {
      const t = clusterTotals[c.id];
      clusterPcts[c.id] = t.max > 0 ? Math.round((t.earned / t.max) * 100) : null;
    }

    return {
      overallPct,
      overallLevel: getScoreLevel(overallPct),
      clusterPcts,
      zeroCount
    };
  }

  function calcClassAveragePct(vakKey = null, scope = 'jaar') {
    let sum = 0;
    let count = 0;
    for (const s of state.students) {
      const t = calcStudentTotals(s.hash, vakKey, scope);
      if (t.overallPct !== null) {
        sum += t.overallPct;
        count++;
      }
    }
    return count > 0 ? Math.round(sum / count) : null;
  }

  function setSaveStatus(status, text) {
    const el = document.getElementById('rapport-save-status');
    if (!el) return;
    el.dataset.status = status;
    el.textContent = text;
  }

  async function checkSaveServer() {
    try {
      const res = await fetch(`${SAVE_SERVER_URL}/api/status`, { method: 'GET' });
      if (res.ok) {
        state.isServerConnected = true;
        setSaveStatus('saved', 'Lokaal verbonden');
        return true;
      }
    } catch {
      // Offline
    }
    state.isServerConnected = false;
    setSaveStatus('offline', 'Alleen-lezen (start npm run dev)');
    return false;
  }

  function buildPayload() {
    const cleanComments = {};
    for (const s of state.students) {
      const obj = getCommentObj(s.hash);
      cleanComments[s.hash] = {
        beeld: String(obj.beeld || '').trim(),
        motion: String(obj.motion || '').trim(),
        'web-story': String(obj['web-story'] || '').trim()
      };
    }

    return {
      source: 'Avant Rapportoverzicht',
      version: '1.0.0',
      id: state.datafile,
      classGroup: state.klas,
      schoolYear: state.schooljaar,
      title: state.title,
      afsluiting: state.afsluiting,
      van: state.van,
      tot: state.tot,
      lastUpdated: getLocalIsoString(),
      comments: cleanComments
    };
  }

  async function saveToServer() {
    if (!state.datafile) return;
    hasPendingSave = false;
    setSaveStatus('saving', 'Opslaan…');
    try {
      const res = await fetch(`${SAVE_SERVER_URL}/api/save-rubriek`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename: `${state.datafile}.json`,
          data: buildPayload()
        })
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      state.isServerConnected = true;
      setSaveStatus('saved', `Opgeslagen ${json.displayTime || ''}`.trim());
    } catch (err) {
      console.warn('[RapportOverzicht] Opslaan mislukt:', err);
      state.isServerConnected = false;
      setSaveStatus('error', 'Opslaan mislukt (poort 1315)');
    }
  }

  function scheduleSave() {
    hasPendingSave = true;
    setSaveStatus('dirty', 'Wijzigingen…');
    clearTimeout(autoSaveTimer);
    autoSaveTimer = setTimeout(() => {
      saveToServer();
    }, 650);
  }

  function autoResizeTextarea(ta) {
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.max(88, ta.scrollHeight + 2)}px`;
  }

  async function copyText(text, btn) {
    const clean = sanitizeSmartschool(text);
    if (!clean) return;
    try {
      await navigator.clipboard.writeText(clean);
      if (btn) {
        const orig = btn.textContent;
        btn.textContent = 'Gekopieerd';
        btn.dataset.copied = 'true';
        setTimeout(() => {
          btn.textContent = orig;
          delete btn.dataset.copied;
        }, 1400);
      }
    } catch {
      // Negeer als klembord niet beschikbaar is
    }
  }

  function renderSidebar() {
    const nav = document.getElementById('RapportNav');
    if (!nav) return;

    const classAvg = calcClassAveragePct();
    const classLevel = getScoreLevel(classAvg);
    const totalFilled = state.students.reduce((acc, s) => acc + countFilledComments(s.hash), 0);
    const totalSlots = state.students.length * VAKKEN.length;

    const topItems = `
      <ul>
        <li>
          <a href="#klas"${state.activeView === 'klas' ? ' aria-current="page"' : ''} data-view="klas">
            <span>Klasoverzicht</span>
            <strong${classLevel ? ` data-level="${classLevel}"` : ''}>${classAvg !== null ? `${classAvg}%` : '—'}</strong>
          </a>
        </li>
        <li>
          <a href="#commentaren"${state.activeView === 'commentaren' ? ' aria-current="page"' : ''} data-view="commentaren">
            <span>Alle commentaren</span>
            <strong>${totalFilled}/${totalSlots}</strong>
          </a>
        </li>
      </ul>
    `;

    const studentItems = state.students.map((s, idx) => {
      const t = calcStudentTotals(s.hash, null, 'jaar');
      const tPer = calcStudentTotals(s.hash, null, 'periode');
      const isActive = state.activeView === 'student' && state.activeStudentIndex === idx;
      const zeroMark = tPer.zeroCount > 0 ? `<em title="${tPer.zeroCount} nulscore(s) in periode">0</em>` : '';
      return `
        <li>
          <a href="#${s.hash}"${isActive ? ' aria-current="page"' : ''} data-student-index="${idx}">
            <span>${escapeHtml(s.name)}</span>
            <span>${zeroMark}<strong${t.overallLevel ? ` data-level="${t.overallLevel}"` : ''} title="Jaartotaal t/m ${escapeHtml(state.tot)}">${t.overallPct !== null ? `${t.overallPct}%` : '—'}</strong></span>
          </a>
        </li>
      `;
    }).join('');

    nav.innerHTML = `${topItems}<ul>${studentItems}</ul>`;

    nav.querySelectorAll('a[data-view]').forEach((a) => {
      a.addEventListener('click', (e) => {
        e.preventDefault();
        openView(a.dataset.view, true);
      });
    });

    nav.querySelectorAll('a[data-student-index]').forEach((a) => {
      a.addEventListener('click', (e) => {
        e.preventDefault();
        openStudentView(Number(a.dataset.studentIndex), true);
      });
    });
  }

  function renderStudentSelect() {
    const sel = document.getElementById('rapport-student-select');
    if (!sel) return;

    const opts = [
      `<option value="klas"${state.activeView === 'klas' ? ' selected' : ''}>Klasoverzicht</option>`,
      `<option value="commentaren"${state.activeView === 'commentaren' ? ' selected' : ''}>Alle commentaren</option>`,
      ...state.students.map((s, idx) => {
        const selected = state.activeView === 'student' && state.activeStudentIndex === idx ? ' selected' : '';
        return `<option value="${idx}"${selected}>${escapeHtml(s.name)}</option>`;
      })
    ];
    sel.innerHTML = opts.join('');
  }

  function updateHeaderControls() {
    const heading = document.getElementById('rapport-heading');
    const totalEl = document.getElementById('rapport-total');
    const prevBtn = document.getElementById('rapport-prev');
    const nextBtn = document.getElementById('rapport-next');

    if (state.activeView === 'klas') {
      const avg = calcClassAveragePct();
      const lvl = getScoreLevel(avg);
      if (heading) heading.textContent = `Klasoverzicht · ${state.klas} ${state.title}`;
      if (totalEl) {
        totalEl.hidden = avg === null;
        totalEl.textContent = avg !== null ? `Gem. ${avg}%` : '';
        if (lvl) totalEl.dataset.level = lvl;
        else delete totalEl.dataset.level;
      }
      if (prevBtn) prevBtn.disabled = true;
      if (nextBtn) nextBtn.disabled = state.students.length === 0;
    } else if (state.activeView === 'commentaren') {
      if (heading) heading.textContent = `Alle rapportcommentaren · ${state.klas} ${state.title}`;
      if (totalEl) totalEl.hidden = true;
      if (prevBtn) prevBtn.disabled = true;
      if (nextBtn) nextBtn.disabled = state.students.length === 0;
    } else {
      const student = state.students[state.activeStudentIndex];
      const totals = student ? calcStudentTotals(student.hash) : null;
      if (heading) heading.textContent = student ? student.name : `${state.klas} · ${state.periodeLabel}`;
      if (totalEl) {
        if (totals && totals.overallPct !== null) {
          totalEl.hidden = false;
          totalEl.textContent = `${totals.overallPct}%`;
          totalEl.dataset.level = totals.overallLevel;
        } else {
          totalEl.hidden = true;
        }
      }
      if (prevBtn) prevBtn.disabled = state.activeStudentIndex <= 0;
      if (nextBtn) nextBtn.disabled = state.activeStudentIndex >= state.students.length - 1;
    }
  }

  function renderStudentView() {
    const container = document.getElementById('rapport-content');
    const student = state.students[state.activeStudentIndex];
    if (!container || !student) return;

    const commentObj = getCommentObj(student.hash);
    const showPeriodeSplit = hasPriorPeriods();

    // 1. Rapportcommentaar-boxjes voor de drie vakken
    const commentCards = VAKKEN.map((vak) => {
      const vakJaar = calcStudentTotals(student.hash, vak.key, 'jaar');
      const vakPeriode = calcStudentTotals(student.hash, vak.key, 'periode');
      const val = commentObj[vak.key] || '';
      const words = countWords(val);
      const chars = val.trim().length;
      const pctBadge = vakJaar.overallPct !== null
        ? `<strong data-level="${vakJaar.overallLevel}" title="Jaartotaal (JE) t/m ${escapeHtml(state.tot)}">${vakJaar.overallPct}%</strong>`
        : '<strong>—</strong>';
      const periodeBadge = showPeriodeSplit && vakPeriode.overallPct !== null
        ? `<small data-periode-pct title="Enkel periode ${escapeHtml(state.van)} t.e.m. ${escapeHtml(state.tot)}">periode ${vakPeriode.overallPct}%</small>`
        : '';
      const zeroBadge = vakPeriode.zeroCount > 0
        ? `<span data-zero-pill title="Nulscore(s) in deze periode">${vakPeriode.zeroCount}× nul</span>`
        : '';

      return `
        <section data-comment-card data-vak="${vak.key}">
          <div>
            <div>
              <h3><a href="#vak-${vak.key}">${escapeHtml(vak.label)}</a></h3>
              <span>${pctBadge}${periodeBadge}${zeroBadge}</span>
            </div>
            <div>
              <small data-word-count="${vak.key}">${words} woorden · ${chars} tekens</small>
              <button type="button" data-copy-vak="${vak.key}">Kopieer</button>
            </div>
          </div>
          <textarea
            id="rapport-comment-${escapeHtml(student.hash)}-${vak.key}"
            name="rapport-comment-${escapeHtml(student.hash)}-${vak.key}"
            autocomplete="off"
            data-student-hash="${escapeHtml(student.hash)}"
            data-comment-input="${vak.key}"
            rows="3"
            placeholder="Schrijf rapportcommentaar voor ${escapeHtml(vak.label)}…">${escapeHtml(val)}</textarea>
        </section>
      `;
    }).join('');

    const commentsSection = `
      <section data-rapport-commentaren>
        <h2>Rapportcommentaren <small>${escapeHtml(state.periodeLabel)}</small></h2>
        <div>${commentCards}</div>
      </section>
    `;

    // 2. Puntentabel per vak binnen deze periode
    const clusterHeaders = CLUSTERS.map((c) => `<th title="${escapeHtml(c.name)}">${c.id}</th>`).join('');
    const periodeTotals = calcStudentTotals(student.hash, null, 'periode');
    const jaarTotals = calcStudentTotals(student.hash, null, 'jaar');

    const tableBodyHtml = VAKKEN.map((vak) => {
      const pairs = getPairsForVak(vak.key, 'periode');
      if (pairs.length === 0) return '';
      const vakJaar = calcStudentTotals(student.hash, vak.key, 'jaar');
      const vakPeriode = calcStudentTotals(student.hash, vak.key, 'periode');
      const vakSubScore = showPeriodeSplit && vakPeriode.overallPct !== null
        ? `<small data-periode-pct>per. ${vakPeriode.overallPct}%</small> `
        : '';

      const groupHeader = `
        <tr data-vak-row>
          <td colspan="${CLUSTERS.length + 3}"><strong>${escapeHtml(vak.label)}</strong></td>
          <td${vakJaar.overallLevel ? ` data-level="${vakJaar.overallLevel}"` : ''} title="Jaartotaal (JE)">${vakSubScore}${vakJaar.overallPct !== null ? `${vakJaar.overallPct}%` : '—'}</td>
        </tr>
      `;

      const rows = pairs.map(({ assignment, sub }) => {
        const st = calcSubmissionStats(sub, student.hash);
        const isFinal = isFinalSubmission(sub);
        const anchorId = `fb-${assignment.slug}-${sub.id}`;

        const clusterCells = CLUSTERS.map((c) => {
          if (!st.activeClusterIds.includes(c.id)) return '<td data-empty>—</td>';
          const val = st.scores[c.id];
          if (val === undefined || val === null) return '<td data-empty>—</td>';
          const cellPct = sub.weight > 0 ? Math.round((Number(val) / Number(sub.weight)) * 100) : null;
          const lvl = getScoreLevel(cellPct);
          return `<td${lvl ? ` data-level="${lvl}"` : ''}>${formatNum(Number(val))}</td>`;
        }).join('');

        return `
          <tr data-kind="${isFinal ? 'oplevering' : 'proces'}"${st.isZero ? ' data-zero' : ''} data-clickable data-target="${anchorId}">
            <td><strong>${escapeHtml(assignment.title)}</strong><small>${escapeHtml(shortSubLabel(sub))}${sub.deadline ? ` · ${escapeHtml(sub.deadline)}` : ''}</small></td>
            <td>/${sub.weight}</td>
            ${clusterCells}
            <td>${formatNum(st.avg)}</td>
            <td${st.level ? ` data-level="${st.level}"` : ''}>${st.pct !== null ? `${st.pct}%` : '—'}</td>
          </tr>
        `;
      }).join('');

      return groupHeader + rows;
    }).join('');

    const footPeriodeCells = CLUSTERS.map((c) => {
      const pct = periodeTotals.clusterPcts[c.id];
      if (pct === null) return '<td data-empty>—</td>';
      return `<td data-level="${getScoreLevel(pct)}">${pct}%</td>`;
    }).join('');

    const footJaarCells = CLUSTERS.map((c) => {
      const pct = jaarTotals.clusterPcts[c.id];
      if (pct === null) return '<td data-empty>—</td>';
      return `<td data-level="${getScoreLevel(pct)}">${pct}%</td>`;
    }).join('');

    const jaarFootRow = showPeriodeSplit ? `
      <tr data-jaar-row>
        <td>Jaartotaal (JE t/m ${escapeHtml(state.tot)})</td>
        <td></td>
        ${footJaarCells}
        <td></td>
        <td${jaarTotals.overallLevel ? ` data-level="${jaarTotals.overallLevel}"` : ''}>${jaarTotals.overallPct !== null ? `${jaarTotals.overallPct}%` : '—'}</td>
      </tr>
    ` : '';

    const tableHtml = `
      <section data-puntentabel>
        <h2>Overzicht opdrachten <small>${escapeHtml(state.van)} t.e.m. ${escapeHtml(state.tot)}</small></h2>
        <div data-scroll-table>
          <table>
            <thead>
              <tr>
                <th>Opdracht</th>
                <th>Max</th>
                ${clusterHeaders}
                <th>Gem.</th>
                <th>%</th>
              </tr>
            </thead>
            <tbody>
              ${tableBodyHtml}
            </tbody>
            <tfoot>
              <tr>
                <td>Periode-totaal ${state.onlyFinal ? '(opleveringen)' : '(gewogen)'}</td>
                <td></td>
                ${footPeriodeCells}
                <td></td>
                <td${periodeTotals.overallLevel ? ` data-level="${periodeTotals.overallLevel}"` : ''}>${periodeTotals.overallPct !== null ? `${periodeTotals.overallPct}%` : '—'}</td>
              </tr>
              ${jaarFootRow}
            </tfoot>
          </table>
        </div>
      </section>
    `;

    // 3. Feedback per vak en opdracht
    const feedbackByVak = VAKKEN.map((vak) => {
      const pairs = getPairsForVak(vak.key, 'periode');
      if (pairs.length === 0) return '';
      const vakJaar = calcStudentTotals(student.hash, vak.key, 'jaar');
      const vakPeriode = calcStudentTotals(student.hash, vak.key, 'periode');
      const perSuffix = showPeriodeSplit && vakPeriode.overallPct !== null
        ? ` · periode ${vakPeriode.overallPct}%`
        : '';

      const subBlocks = pairs.map(({ assignment, sub }) => {
        const st = calcSubmissionStats(sub, student.hash);
        const isFinal = isFinalSubmission(sub);
        const anchorId = `fb-${assignment.slug}-${sub.id}`;
        const rubriekHref = assignment.puntenverdelingUrl
          ? `${assignment.puntenverdelingUrl}#${encodeURIComponent(sub.id)}/${encodeURIComponent(student.hash)}`
          : '';
        const deadlineStr = sub.deadline ? `<small>${escapeHtml(sub.deadline)}</small>` : '';
        const scoreText = st.avg !== null
          ? `<strong data-level="${st.level}">${formatNum(st.avg)} / ${sub.weight} · ${st.pct}%</strong>`
          : '<strong>—</strong>';
        const rubriekLink = rubriekHref
          ? `<a href="${rubriekHref}" target="_blank" rel="noopener">Rubriek ↗</a>`
          : '';
        const fbHtml = st.feedback.trim()
          ? `<p>${escapeHtml(st.feedback.trim())}</p>`
          : '<p><em>Geen feedback ingevuld.</em></p>';

        return `
          <article id="${anchorId}" data-indiening data-kind="${isFinal ? 'oplevering' : 'proces'}"${st.level ? ` data-level="${st.level}"` : ''}${st.isZero ? ' data-zero' : ''}>
            <div>
              <h3>${escapeHtml(assignment.title)} — ${escapeHtml(shortSubLabel(sub))}${deadlineStr}</h3>
              <span>${scoreText}${rubriekLink}</span>
            </div>
            ${fbHtml}
          </article>
        `;
      }).join('');

      return `
        <section id="vak-${vak.key}" data-opdracht>
          <h2>
            <span>${escapeHtml(vak.label)}</span>
            <small${vakJaar.overallLevel ? ` data-level="${vakJaar.overallLevel}"` : ''}>${vakJaar.overallPct !== null ? `${vakJaar.overallPct}%` : '—'}${perSuffix}</small>
          </h2>
          ${subBlocks}
        </section>
      `;
    }).join('');

    container.innerHTML = commentsSection + tableHtml + feedbackByVak;

    // Bind textareas & copy-knoppen
    container.querySelectorAll('textarea[data-comment-input]').forEach((ta) => {
      const vakKey = ta.dataset.commentInput;
      ta.value = commentObj[vakKey] || '';
      autoResizeTextarea(ta);
      ta.addEventListener('input', () => {
        const activeStudent = state.students[state.activeStudentIndex];
        if (!ta.isConnected || !activeStudent || ta.dataset.studentHash !== activeStudent.hash) return;
        const obj = getCommentObj(activeStudent.hash);
        obj[vakKey] = ta.value;
        autoResizeTextarea(ta);
        const counter = container.querySelector(`[data-word-count="${vakKey}"]`);
        if (counter) {
          counter.textContent = `${countWords(ta.value)} woorden · ${ta.value.trim().length} tekens`;
        }
        scheduleSave();
      });
      ta.addEventListener('blur', () => {
        if (hasPendingSave) {
          clearTimeout(autoSaveTimer);
          saveToServer();
        }
      });
    });

    container.querySelectorAll('button[data-copy-vak]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const vakKey = btn.dataset.copyVak;
        const val = getCommentObj(student.hash)[vakKey] || '';
        copyText(val, btn);
      });
    });

    container.querySelectorAll('tr[data-target]').forEach((row) => {
      row.addEventListener('click', () => {
        const target = document.getElementById(row.dataset.target);
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });
  }

  function renderKlasView() {
    const container = document.getElementById('rapport-content');
    if (!container) return;

    const showPeriodeSplit = hasPriorPeriods();
    const vakHeaders = VAKKEN.map((v) => `<th>${escapeHtml(v.short)}</th>`).join('');
    const rows = state.students.map((s, idx) => {
      const tAll = calcStudentTotals(s.hash, null, 'jaar');
      const vakCells = VAKKEN.map((v) => {
        const t = calcStudentTotals(s.hash, v.key, 'jaar');
        const tPer = calcStudentTotals(s.hash, v.key, 'periode');
        if (t.overallPct === null) return '<td data-empty>—</td>';
        const perNote = showPeriodeSplit && tPer.overallPct !== null
          ? `<small title="Periode ${escapeHtml(state.title)}">(${tPer.overallPct}%)</small>`
          : '';
        const zeroTag = tPer.zeroCount > 0 ? `<small data-zero-pill title="${tPer.zeroCount} nulscore(s) in periode">${tPer.zeroCount}×0</small>` : '';
        return `<td data-level="${t.overallLevel}">${t.overallPct}%${perNote}${zeroTag}</td>`;
      }).join('');
      const filled = countFilledComments(s.hash);

      return `
        <tr data-clickable data-student-index="${idx}">
          <td>${escapeHtml(s.name)}</td>
          ${vakCells}
          <td>${filled}/${VAKKEN.length}</td>
          <td${tAll.overallLevel ? ` data-level="${tAll.overallLevel}"` : ''}>${tAll.overallPct !== null ? `${tAll.overallPct}%` : '—'}</td>
        </tr>
      `;
    }).join('');

    const vakAvgs = VAKKEN.map((v) => {
      const avg = calcClassAveragePct(v.key, 'jaar');
      if (avg === null) return '<td data-empty>—</td>';
      return `<td data-level="${getScoreLevel(avg)}">${avg}%</td>`;
    }).join('');
    const classAvg = calcClassAveragePct(null, 'jaar');
    const classLvl = getScoreLevel(classAvg);

    container.innerHTML = `
      <div data-scroll-table>
        <table data-klas-tabel>
          <thead>
            <tr>
              <th>Leerling</th>
              ${vakHeaders}
              <th>Comm.</th>
              <th>Jaartotaal</th>
            </tr>
          </thead>
          <tbody>
            ${rows}
          </tbody>
          <tfoot>
            <tr>
              <td>Klasgemiddelde</td>
              ${vakAvgs}
              <td></td>
              <td${classLvl ? ` data-level="${classLvl}"` : ''}>${classAvg !== null ? `${classAvg}%` : '—'}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    `;

    container.querySelectorAll('tr[data-student-index]').forEach((row) => {
      row.addEventListener('click', () => {
        openStudentView(Number(row.dataset.studentIndex), true);
      });
    });
  }

  function renderAllCommentsView() {
    const container = document.getElementById('rapport-content');
    if (!container) return;

    const showPeriodeSplit = hasPriorPeriods();
    const blocks = state.students.map((s, idx) => {
      const obj = getCommentObj(s.hash);
      const vakRows = VAKKEN.map((v) => {
        const val = String(obj[v.key] || '').trim();
        const t = calcStudentTotals(s.hash, v.key, 'jaar');
        const tPer = calcStudentTotals(s.hash, v.key, 'periode');
        const pct = t.overallPct !== null
          ? `<strong data-level="${t.overallLevel}" title="Jaartotaal (JE)">${t.overallPct}%</strong>`
          : '<strong>—</strong>';
        const perNote = showPeriodeSplit && tPer.overallPct !== null
          ? ` <small data-periode-pct>periode ${tPer.overallPct}%</small>`
          : '';
        const words = countWords(val);
        return `
          <article data-comm-item>
            <div>
              <h3>${escapeHtml(v.label)} ${pct}${perNote}</h3>
              <span>
                <small>${words} w</small>
                <button type="button" data-copy-student="${s.hash}" data-copy-vak="${v.key}">Kopieer</button>
              </span>
            </div>
            <p>${val ? escapeHtml(val) : '<em>Nog geen commentaar ingevuld.</em>'}</p>
          </article>
        `;
      }).join('');

      return `
        <section data-student-comm-block>
          <h2>
            <a href="#${s.hash}" data-open-student="${idx}">${escapeHtml(s.name)}</a>
          </h2>
          ${vakRows}
        </section>
      `;
    }).join('');

    container.innerHTML = blocks;

    container.querySelectorAll('a[data-open-student]').forEach((a) => {
      a.addEventListener('click', (e) => {
        e.preventDefault();
        openStudentView(Number(a.dataset.openStudent), true);
      });
    });

    container.querySelectorAll('button[data-copy-student]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const h = btn.dataset.copyStudent;
        const v = btn.dataset.copyVak;
        copyText(getCommentObj(h)[v] || '', btn);
      });
    });
  }

  function syncSwitchLinks() {
    const hash = state.activeView === 'student'
      ? (state.students[state.activeStudentIndex]?.hash || '')
      : state.activeView;
    document.querySelectorAll('a[data-rapport-switch]').forEach((a) => {
      const base = a.dataset.baseHref || a.getAttribute('href').split('#')[0];
      a.dataset.baseHref = base;
      a.setAttribute('href', hash ? `${base}#${hash}` : base);
    });
  }

  function renderAll() {
    renderSidebar();
    renderStudentSelect();
    updateHeaderControls();
    syncSwitchLinks();
    if (state.activeView === 'klas') {
      renderKlasView();
    } else if (state.activeView === 'commentaren') {
      renderAllCommentsView();
    } else {
      renderStudentView();
    }
  }

  function openStudentView(index, pushHash = false) {
    if (index < 0 || index >= state.students.length) return;
    if (hasPendingSave) {
      clearTimeout(autoSaveTimer);
      saveToServer();
    }
    state.activeView = 'student';
    state.activeStudentIndex = index;
    if (pushHash) {
      history.replaceState(null, '', `#${state.students[index].hash}`);
    }
    renderAll();
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  function openView(viewName, pushHash = false) {
    if (hasPendingSave) {
      clearTimeout(autoSaveTimer);
      saveToServer();
    }
    state.activeView = viewName;
    if (pushHash) {
      history.replaceState(null, '', `#${viewName}`);
    }
    renderAll();
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  function applyHashRoute() {
    const raw = (window.location.hash || '').replace(/^#/, '').trim();
    if (raw === 'klas' || raw === 'commentaren') {
      state.activeView = raw;
      return;
    }
    if (raw) {
      const idx = state.students.findIndex((s) => s.hash === raw);
      if (idx !== -1) {
        state.activeView = 'student';
        state.activeStudentIndex = idx;
        return;
      }
    }
    state.activeView = 'student';
    state.activeStudentIndex = 0;
  }

  async function init() {
    disableLiveReload();

    const root = document.querySelector('[data-rapport-overzicht]');
    if (!root) return;

    state.klas = root.dataset.klas || '5CRM';
    state.schooljaar = root.dataset.schooljaar || '2026-2027';
    state.title = root.dataset.title || '';
    state.periodeLabel = root.dataset.periodeLabel || state.title;
    state.van = root.dataset.van || '';
    state.tot = root.dataset.tot || '';
    state.afsluiting = root.dataset.afsluiting || '';
    state.datafile = root.dataset.datafile || '';

    const encData = safeParseJson(document.getElementById('rapport-encrypted-students'));
    const assignments = safeParseJson(document.getElementById('rapport-assignments-data'));
    const savedData = safeParseJson(document.getElementById('rapport-saved-data'));

    state.assignments = Array.isArray(assignments) ? assignments : [];
    state.comments = (savedData && typeof savedData.comments === 'object') ? savedData.comments : {};
    state.students = await decryptStudents(encData, state.klas);

    applyHashRoute();
    renderAll();
    checkSaveServer();

    document.getElementById('rapport-only-final')?.addEventListener('change', (e) => {
      state.onlyFinal = Boolean(e.target.checked);
      renderAll();
    });

    document.getElementById('rapport-prev')?.addEventListener('click', () => {
      if (state.activeView === 'student' && state.activeStudentIndex > 0) {
        openStudentView(state.activeStudentIndex - 1, true);
      }
    });

    document.getElementById('rapport-next')?.addEventListener('click', () => {
      if (state.activeView !== 'student' && state.students.length > 0) {
        openStudentView(0, true);
      } else if (state.activeView === 'student' && state.activeStudentIndex < state.students.length - 1) {
        openStudentView(state.activeStudentIndex + 1, true);
      }
    });

    document.getElementById('rapport-student-select')?.addEventListener('change', (e) => {
      if (e.target.value === 'klas' || e.target.value === 'commentaren') {
        openView(e.target.value, true);
      } else {
        openStudentView(Number(e.target.value), true);
      }
    });

    document.getElementById('rapport-print')?.addEventListener('click', () => {
      window.print();
    });

    window.addEventListener('keydown', (e) => {
      if (['input', 'textarea', 'select'].includes(document.activeElement?.tagName?.toLowerCase())) return;
      if (e.key === 'ArrowLeft' && state.activeView === 'student' && state.activeStudentIndex > 0) {
        e.preventDefault();
        openStudentView(state.activeStudentIndex - 1, true);
      } else if (e.key === 'ArrowRight') {
        if (state.activeView !== 'student' && state.students.length > 0) {
          e.preventDefault();
          openStudentView(0, true);
        } else if (state.activeView === 'student' && state.activeStudentIndex < state.students.length - 1) {
          e.preventDefault();
          openStudentView(state.activeStudentIndex + 1, true);
        }
      }
    });

    window.addEventListener('hashchange', () => {
      applyHashRoute();
      renderAll();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
