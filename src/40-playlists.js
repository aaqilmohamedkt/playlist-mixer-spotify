  // ---------------------------------------------------------------------------
  // Playlist anlegen und Übergänge schreiben
  // ---------------------------------------------------------------------------
  async function createMixedPlaylist(name, onProgress) {
    const uris = state.ordered.map((t) => t.uri);
    const pl = await P.RootlistAPI.createPlaylist(name, { before: "start" });
    for (let i = 0; i < uris.length; i += 100) await P.PlaylistAPI.add(pl, uris.slice(i, i + 100), { after: "end" });
    let items = [];
    for (let k = 0; k < 15; k++) {
      await sleep(800);
      items = await playlistItems(pl);
      if (items.length >= uris.length) break;
    }
    await MIX.setMixState(pl, true);
    const jobs = [];
    let skipped = 0;
    for (let i = 0; i < items.length - 1; i++) {
      const p = state.plan[i];
      const a = state.ordered[i], b = state.ordered[i + 1];
      if (!p || items[i].uri !== a.uri || items[i + 1].uri !== b.uri) { skipped++; continue; }
      if (p.kept && !p.orig) continue; // war schon vorher ohne eigenen Übergang
      const tr = p.kept ? clone(p.orig) : compose(p);
      if (!tr) { skipped++; continue; }
      jobs.push({ a: { uid: items[i].uid, uri: a.uri }, b: { uid: items[i + 1].uid, uri: b.uri }, tr, prev: p.tmpl });
    }
    const r = await writeAll(pl, jobs, onProgress);
    return { pl, ok: r.ok, skipped: skipped + r.failed };
  }


  // ---------------------------------------------------------------------------
  // Bestehende Playlist: neu sortieren, Übergänge verbessern, Songs hinzufügen/entfernen
  // ---------------------------------------------------------------------------
  const isKept = (a, b) => !!(a?.keepNext && b?.uid && a.keepNext === b.uid);
  const sig = (tr) => `${tr?.preset?.id}|${tr?.overlap?.durationBars}|${tr?.overlap?.startAMs}`;

  async function ownPlaylists() {
    const root = await P.RootlistAPI.getContents();
    const out = [];
    const walk = (arr) => arr.forEach((i) => (i.type === "folder" ? walk(i.items || []) : i.type === "playlist" && i.isOwnedBySelf && out.push({ uri: i.uri, name: i.name, n: i.totalLength })));
    walk(root.items || []);
    return out;
  }

  async function playlistItems(uri) {
    return (await P.PlaylistAPI.getContents(uri, { limit: 1000 }))?.items || [];
  }
  function itemsToTracks(items) {
    return items
      .map((i) => {
        const t = trackFromItem(i);
        if (!t) return null;
        t.uid = i.uid;
        t.hasAttr = !!i.formatListAttributes?.[RECIPE];
        return t;
      })
      .filter(Boolean);
  }

  async function albumTracks(uri, image) {
    const r = await safe(() => G.Request(G.Definitions.queryAlbumTracks, { uri, offset: 0, limit: 50 }));
    return (r?.data?.albumUnion?.tracksV2?.items || [])
      .map((x) => {
        const t = trackFromGql(x.track);
        if (t && !t.image) t.image = image || "";
        return t;
      })
      .filter(Boolean);
  }

  async function loadSource(uri) {
    const raw = await playlistItems(uri);
    const meta = await safe(() => P.PlaylistAPI.getMetadata(uri));
    const written = store("written") || {};
    const items = itemsToTracks(raw).slice(0, 150);
    const keepLink = new Set();
    // vorhandene Übergänge prüfen: gültig? von dir gebaut oder von der Erweiterung?
    await pool(items.slice(0, -1).map((_, i) => i), 4, async (i) => {
      const a = items[i], b = items[i + 1];
      if (!a.hasAttr) return;
      const t = await safe(() => withTimeout(MIX.getCustomTransitionForTrackPair(uri, a.uri, b.uri, { trackAUid: a.uid, trackBUid: b.uid }), 8000));
      if (!t) { a.customState = "broken"; return; }
      a.customTr = t;
      a.customState = written[`${uri}|${a.uid}`] === sig(t) ? "ours" : "yours";
      if (a.customState === "yours") keepLink.add(a.uid); // von dir gebaute Übergänge bleiben standardmäßig
    });
    if (state.suggFor !== uri) {
      state.suggFor = uri;
      state.suggSeen = new Set();
      state.suggSeenKeys = new Set();
    }
    state.src = {
      uri, name: meta?.name || "Playlist", items, keepPos: new Set(), keepLink, removed: new Set(), added: [],
      skipped: raw.length - items.length,
    };
    state.songSugg = null;
  }

  function workingTracks() {
    const s = state.src;
    return [...s.items.filter((t) => !s.removed.has(t.uid)), ...s.added];
  }

  // Gruppen (zusammenbleibende Songs) und feste Plätze aus deiner Auswahl
  function sourceConstraints(tracks) {
    const s = state.src;
    tracks.forEach((t, i) => {
      const nx = tracks[i + 1];
      const origNext = t.isNew ? null : s.items[s.items.indexOf(t) + 1];
      t.keepNext = !t.isNew && s.keepLink.has(t.uid) && nx && origNext === nx ? nx.uid : null;
    });
    const blocks = [];
    tracks.forEach((t, i) => (i > 0 && tracks[i - 1].keepNext === t.uid ? blocks[blocks.length - 1].push(i) : blocks.push([i])));
    const pinned = new Map();
    tracks.forEach((t, i) => !t.isNew && s.keepPos.has(t.uid) && pinned.set(i, i));
    return { blocks, pinned, initial: blocks.map((_, k) => k) };
  }

  const pairCostQuick = (a, b) => pairEval(a.ana, b.ana, { coarse: true })?.cost ?? fallbackCost(a, b);
  function bestGap(order, t) {
    let best = order.length, bc = Infinity;
    for (let g = 0; g <= order.length; g++) {
      const prev = order[g - 1], next = order[g];
      if (prev && next && isKept(prev, next)) continue; // nicht zwischen zusammengehörige Songs
      const c = (prev ? pairCostQuick(prev, t) : 0) + (next ? pairCostQuick(t, next) : 0) - (prev && next ? pairCostQuick(prev, next) : 0);
      if (c < bc) { bc = c; best = g; }
    }
    return best;
  }
  // Reihenfolge behalten, neue Songs an der jeweils besten Stelle einfügen
  function keepOrder(tracks) {
    sourceConstraints(tracks);
    const order = tracks.filter((t) => !t.isNew);
    for (const t of tracks.filter((x) => x.isNew)) order.splice(bestGap(order, t), 0, t);
    return order;
  }

  // schreibt Übergänge, liest sie zur Kontrolle zurück und schreibt Fehlendes erneut
  async function writeAll(uri, jobs, onProgress, record = true) {
    const put = async (j) => {
      for (let k = 0; k < 3; k++) {
        try {
          await withTimeout(MIX.setTransitionForTrack(uri, j.a.uid, j.tr, j.prev ? { previousTransition: { type: "auto", transition: j.prev } } : undefined), 15000);
          return true;
        } catch (e) {
          console.warn("[PlaylistMixer] Übergang schreiben", e);
          await sleep(500 * (k + 1));
        }
      }
      return false;
    };
    let n = 0;
    for (const j of jobs) { onProgress?.(`Schreibe Übergänge … ${++n}/${jobs.length}`); await put(j); }
    for (let pass = 0; pass < 3; pass++) {
      await sleep(900);
      MIX.invalidateTransitionCache(uri);
      const bad = [];
      await pool(jobs, 4, async (j) => {
        let t;
        try {
          t = await withTimeout(MIX.getCustomTransitionForTrackPair(uri, j.a.uri, j.b.uri, { trackAUid: j.a.uid, trackBUid: j.b.uid }), 6000);
        } catch {
          j.ok = j.ok ?? true; // keine Antwort: gilt als geschrieben, wird nicht endlos wiederholt
          return;
        }
        j.ok = !!t && t.preset?.id === j.tr.preset?.id;
        if (!j.ok) bad.push(j);
      });
      if (!bad.length) break;
      onProgress?.(`Korrigiere ${bad.length} Übergänge …`);
      for (const j of bad) await put(j);
    }
    if (record) {
      const written = store("written") || {};
      jobs.forEach((j) => j.ok && (written[`${uri}|${j.a.uid}`] = sig(j.tr)));
      store("written", written);
    }
    return { ok: jobs.filter((j) => j.ok).length, failed: jobs.filter((j) => !j.ok).length };
  }

  async function reorderPlaylist(uri, desiredUids, onProgress) {
    for (let pass = 0; pass < 3; pass++) {
      const cur = (await playlistItems(uri)).map((i) => i.uid);
      const want = desiredUids.filter((u) => cur.includes(u));
      for (let k = 0; k < want.length; k++) {
        if (cur[k] === want[k]) continue;
        onProgress?.(`Sortiere um … ${k + 1}/${want.length}`);
        await P.PlaylistAPI.move(uri, [{ uid: want[k] }], k === 0 ? { before: "start" } : { after: { uid: want[k - 1] } });
        cur.splice(cur.indexOf(want[k]), 1);
        cur.splice(k, 0, want[k]);
      }
      await sleep(700);
      const now = (await playlistItems(uri)).map((i) => i.uid).filter((u) => want.includes(u));
      if (now.join() === want.join()) return true;
    }
    throw new Error("Die neue Reihenfolge konnte nicht vollständig übernommen werden.");
  }

  async function addAndAssign(uri, tracks, location = { after: "end" }) {
    const before = new Set((await playlistItems(uri)).map((i) => i.uid));
    await P.PlaylistAPI.add(uri, tracks.map((t) => t.uri), location);
    let fresh = [];
    for (let k = 0; k < 12; k++) {
      await sleep(700);
      fresh = (await playlistItems(uri)).filter((i) => !before.has(i.uid));
      if (fresh.length >= tracks.length) break;
    }
    for (const t of tracks) {
      const f = fresh.find((i) => i.uri === t.uri && !i._used);
      if (f) { f._used = true; t.uid = f.uid; }
    }
  }

  async function applyToExisting(onProgress) {
    const s = state.src, uri = s.uri;
    const backups = store("backups") || {};
    backups[uri] = {
      at: new Date().toISOString(),
      order: s.items.map((t) => ({ uid: t.uid, uri: t.uri })),
      customs: s.items.filter((t) => t.customTr).map((t) => ({ uid: t.uid, tr: t.customTr })),
      added: [],
    };
    store("backups", backups);
    const rem = s.items.filter((t) => s.removed.has(t.uid));
    if (rem.length) { onProgress?.("Entferne Songs …"); await P.PlaylistAPI.remove(uri, rem.map((t) => ({ uid: t.uid, uri: t.uri }))); }
    const newOnes = state.ordered.filter((t) => t.isNew);
    if (newOnes.length) {
      onProgress?.("Füge Songs hinzu …");
      await addAndAssign(uri, newOnes);
      backups[uri].added = newOnes.map((t) => t.uid).filter(Boolean);
      store("backups", backups);
    }
    await reorderPlaylist(uri, state.ordered.map((t) => t.uid).filter(Boolean), onProgress);
    await MIX.setMixState(uri, true);
    const jobs = [];
    let kept = 0, skipped = 0;
    for (let i = 0; i < state.ordered.length - 1; i++) {
      const p = state.plan[i];
      if (p?.kept) { kept++; continue; }
      const tr = compose(p);
      const a = state.ordered[i], b = state.ordered[i + 1];
      if (!tr || !a.uid || !b.uid) { skipped++; continue; }
      jobs.push({ a, b, tr, prev: p.tmpl });
    }
    const r = await writeAll(uri, jobs, onProgress);
    s.added.forEach((t) => (t.isNew = false));
    return { pl: uri, ok: r.ok, kept, skipped: skipped + r.failed };
  }

  async function restoreOrder(uri, onProgress) {
    const backups = store("backups") || {};
    const b = backups[uri];
    if (!b) return false;
    let items = await playlistItems(uri);
    const addedNow = items.filter((i) => b.added?.includes(i.uid));
    if (addedNow.length) await P.PlaylistAPI.remove(uri, addedNow.map((i) => ({ uid: i.uid, uri: i.uri })));
    items = await playlistItems(uri);
    const present = new Set(items.map((i) => i.uid));
    const missing = b.order.filter((o) => !present.has(o.uid));
    const map = {};
    if (missing.length) {
      const objs = missing.map((m) => ({ uri: m.uri }));
      await addAndAssign(uri, objs);
      missing.forEach((m, k) => objs[k].uid && (map[m.uid] = objs[k].uid));
    }
    const order = b.order.map((o) => ({ uid: map[o.uid] || o.uid, uri: o.uri }));
    await reorderPlaylist(uri, order.map((o) => o.uid), onProgress);
    const jobs = [];
    for (const c of b.customs || []) {
      const idx = b.order.findIndex((o) => o.uid === c.uid);
      if (idx < 0 || !order[idx + 1]) continue;
      jobs.push({ a: order[idx], b: order[idx + 1], tr: c.tr });
    }
    if (jobs.length) await writeAll(uri, jobs, onProgress, false);
    delete backups[uri];
    store("backups", backups);
    return true;
  }

  const IMPROVE_VARIANTS = ["long", "balanced", "xlong", "short"];
  async function improveTransition(plUri, a, b, variant = 0) {
    if (!a || !b) throw new Error("Songs nicht gefunden");
    await pool([a, b], 2, (t) => features(t));
    await analyzeTracks([a, b]);
    // aktuelle Vorlage auslesen: weitere Klicks sollen etwas anderes ausprobieren
    const cur = a.uid && b.uid ? await safe(() => MIX.getCustomTransitionForTrackPair(plUri, a.uri, b.uri, { trackAUid: a.uid, trackBUid: b.uid })) : null;
    const prevPref = state.lenPref;
    state.lenPref = IMPROVE_VARIANTS[variant % IMPROVE_VARIANTS.length];
    let p;
    try {
      const tmpl = await templateFor(a, b);
      const beat = tmpl?.overlap ? tmpl.overlap.isBeatmatched !== false : false;
      const overrides = variant > 0 ? { bars: beat ? [16, 4, 32, 8][(variant - 1) % 4] : [6, 3, 8, 2][(variant - 1) % 4] } : {};
      const recent = variant > 0 && cur?.preset?.id ? [cur.preset.id, cur.preset.id, cur.preset.id, cur.preset.id] : [];
      p = await planPair(a, b, overrides, recent);
    } finally { state.lenPref = prevPref; }
    const tr = compose(p);
    if (!tr) throw new Error("Spotify kann diese zwei Songs nicht mixen");
    await MIX.setMixState(plUri, true);
    const r = await writeAll(plUri, [{ a, b, tr, prev: p.tmpl }]);
    if (!r.ok) throw new Error("Übergang konnte nicht gespeichert werden");
    const len = p.beat ? `${p.cand?.bars} Takte` : `${Math.round(p.cand?.D || 0)} s`;
    return `${presetName(p.presetId)}, ${len}${p.fxId ? ", " + FX[p.fxId] : ""}${p.loopStyle ? ", " + LOOPS[p.loopStyle] : ""} · Qualität ${p.quality}/100`;
  }

  // ---------------------------------------------------------------------------
  // Passende Songs für eine bestehende Playlist
  // ---------------------------------------------------------------------------
  async function playlistProfile(tracks) {
    const sample = tracks.slice(0, 60);
    await pool(sample, 6, (t) => features(t));
    const fs = sample.map((t) => t.feat).filter((f) => f?.known);
    if (!fs.length) return { m: null, bpms: [], threshold: 1 };
    const avg = (k) => fs.reduce((s, f) => s + f[k], 0) / fs.length;
    const m = { energy: avg("energy"), valence: avg("valence"), dance: avg("dance"), acoustic: avg("acoustic") };
    const prof = { m, bpms: fs.map((f) => f.bpm).filter(Boolean) };
    const ds = sample.filter((t) => t.feat?.known).map((t) => fitDistance(t, prof)).sort((a, b) => a - b);
    // etwa so "weit weg" wie die äußersten Songs der Playlist selbst (bei kleinen Playlists nicht zu streng)
    prof.threshold = Math.max(0.3, (ds[Math.floor(ds.length * 0.9)] || 0.35) + 0.08);
    return prof;
  }
  function fitDistance(t, prof) {
    const f = t.feat;
    if (!f?.known || !prof.m) return 0.3;
    const m = prof.m;
    const d = Math.hypot(f.energy - m.energy, f.valence - m.valence, f.dance - m.dance, (f.acoustic - m.acoustic) * 0.7);
    const tempoOk = prof.bpms.some((b) => Math.abs(b - f.bpm) / b <= 0.08);
    return d + (tempoOk ? 0 : 0.12);
  }

  async function suggestForPlaylist(tracks, n = 15) {
    const inPl = new Set(tracks.map((t) => t.uri));
    const freq = new Map();
    tracks.forEach((t) => t.artists.forEach((a) => a.uri && freq.set(a.uri, { name: a.name, n: (freq.get(a.uri)?.n || 0) + 1 })));
    const topArtists = [...freq.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, 5);
    const cands = new Map();
    const add = (t, s, reason) => {
      if (!t || inPl.has(t.uri) || state.suggSeen?.has(t.uri)) return; // schon gezeigte Vorschläge nicht wiederholen
      const e = cands.get(t.uri) || { track: t, score: 0, reasons: new Set() };
      e.score += s;
      e.reasons.add(reason);
      cands.set(t.uri, e);
    };
    const sample = tracks.slice().sort(() => Math.random() - 0.5).slice(0, 3);
    await Promise.all([
      ...sample.map((t) => safe(async () => (await radioTracks(t.uri, 40)).forEach((x) => add(x, 2, `Radio: ${t.name}`)))),
      ...topArtists.map(([uri, a]) =>
        safe(async () => {
          const info = await artistInfo(uri);
          info.top.slice(0, 5).forEach((x) => add(x, 1.5, a.name));
          const rel = await Promise.all(info.related.slice(0, 4).map((r) => artistInfo(r.uri)));
          rel.forEach((ri, k) => ri.top.slice(0, 3).forEach((x) => add(x, 1.3, `ähnlich wie ${a.name}`)));
        })
      ),
    ]);
    const prof = await playlistProfile(tracks);
    const list = [...cands.values()].sort((a, b) => b.score - a.score).slice(0, 70);
    await pool(list.map((c) => c.track), 6, (t) => features(t));
    list.forEach((c) => (c.score -= fitDistance(c.track, prof) * 5 - Math.random() * 0.3));
    list.sort((a, b) => b.score - a.score);
    const picked = pickDiverse(list, n).picked;
    picked.forEach((c) => (state.suggSeen ||= new Set()).add(c.track.uri));
    return picked;
  }

  // ---------------------------------------------------------------------------
  // Künstler-Vorschläge (neu / eigener Geschmack)
  // ---------------------------------------------------------------------------
  async function knownArtists() {
    const cache = store("known");
    if (cache && Date.now() - cache.at < 864e5) return { known: new Set(cache.known), taste: cache.taste };
    const freq = new Map();
    const bump = (uri, name, image, w) => {
      if (!uri) return;
      const e = freq.get(uri) || { uri, name, image: image || "", n: 0 };
      e.n += w;
      if (!e.image && image) e.image = image;
      freq.set(uri, e);
    };
    const lib = await safe(() => P.LibraryAPI.getContents({ filters: ["1"], limit: 300 }));
    (lib?.items || []).forEach((a) => bump(a.uri, a.name, a.images?.[0]?.url, 3));
    for (const pl of (await ownPlaylists()).slice(0, 50)) {
      const items = (await safe(() => playlistItems(pl.uri))) || [];
      items.slice(0, 150).forEach((i) => (i.artists || []).forEach((a) => bump(a.uri, a.name, "", 1)));
    }
    const all = [...freq.values()].sort((a, b) => b.n - a.n);
    const res = { at: Date.now(), known: all.map((a) => a.uri), taste: all.slice(0, 25) };
    store("known", res);
    return { known: new Set(res.known), taste: res.taste };
  }

  async function suggestArtists(filter) {
    const { known, taste } = await knownArtists();
    const seedUris = new Set(state.seeds.map((s) => s.uri));
    const cand = new Map();
    const add = (a, s, why) => {
      if (!a?.uri || seedUris.has(a.uri)) return;
      const e = cand.get(a.uri) || { uri: a.uri, name: a.name, image: a.image || "", s: 0, why: new Set() };
      e.s += s;
      e.why.add(why);
      if (!e.image && a.image) e.image = a.image;
      cand.set(a.uri, e);
    };
    const seedArtists = state.seeds.filter((s) => s.type === "artist");
    const theme = state.theme.trim();
    await Promise.all(seedArtists.map((s) => safe(async () => (await artistInfo(s.uri)).related.forEach((r, i) => add(r, 3 - i * 0.1, `ähnlich wie ${s.name}`)))));
    if (theme) {
      const r = await safe(() => search(theme, 20));
      const lists = await Promise.all((r?.playlists || []).slice(0, 6).map((p) => playlistTracks(p.uri, 80)));
      const f = new Map();
      lists.flat().forEach((t) => t.artists.forEach((a) => a.uri && f.set(a.uri, { a, n: (f.get(a.uri)?.n || 0) + 1 })));
      [...f.values()].filter((x) => x.n >= 2).forEach((x) => add(x.a, Math.min(4, x.n * 0.5), `typisch für „${theme}“`));
    }
    // dein Geschmack: ähnliche Künstler deiner meistgehörten Künstler
    await Promise.all(
      taste.slice(0, 8).map((a) =>
        safe(async () => {
          (await artistInfo(a.uri)).related.slice(0, 8).forEach((r) => add(r, seedArtists.length || theme ? 0.8 : 2, `passt zu deinem Geschmack (${a.name})`));
          if (filter === "taste") add(a, seedArtists.length || theme ? 0.5 : 1.5, "hörst du oft");
        })
      )
    );
    let list = [...cand.values()];
    list.forEach((c) => {
      c.isKnown = known.has(c.uri);
      if (c.why.size > 1) c.s += c.why.size * 0.8; // mehrere Gründe = passt besser
    });
    if (filter === "new") list = list.filter((c) => !c.isKnown);
    if (filter === "taste") list = list.filter((c) => c.isKnown || [...c.why].some((w) => w.startsWith("passt zu deinem")));
    list.sort((a, b) => b.s - a.s);
    const top = list.slice(0, 14);
    await pool(top.filter((c) => !c.image), 4, async (c) => (c.image = (await artistInfo(c.uri)).image || ""));
    return top;
  }

