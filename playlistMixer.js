// NAME: Playlist Mixer
// DESCRIPTION: Erstellt Playlists zu einem Thema (mit Song-/Künstler-Vorlagen), lässt dich jeden Vorschlag
//              annehmen oder ablehnen, sortiert sie wie ein DJ und schreibt die Übergänge direkt in Spotifys Mix.
//              Lernt aus echten Mix-Übergängen (deinen eigenen und gespeicherten Mixen).
// VERSION: 2.0

(function PlaylistMixer() {
  if (
    !(window.Spicetify && Spicetify.Player && Spicetify.PopupModal && Spicetify.GraphQL?.Definitions &&
      Spicetify.Platform?.PlaylistAPI && Spicetify.Platform?.PlaylistMixingAPI && Spicetify.Topbar)
  ) {
    setTimeout(PlaylistMixer, 500);
    return;
  }

  const P = Spicetify.Platform;
  // GraphQL erst beim Aufruf holen: Spotify stellt Request manchmal erst nach dem Start der Erweiterung bereit
  const G = { get Request() { return Spicetify.GraphQL.Request; }, get Definitions() { return Spicetify.GraphQL.Definitions; } };
  const MIX = P.PlaylistMixingAPI;
  const RECIPE = "automix.auto_transition_recipe";

  // ---------------------------------------------------------------------------
  // Hilfsfunktionen
  // ---------------------------------------------------------------------------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const notify = (msg, isError) => Spicetify.showNotification?.(msg, isError);
  const esc = (s) =>
    String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmtTime = (sec) => {
    sec = Math.max(0, Math.round(sec));
    return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
  };
  const img = (u) => (u && u.startsWith("spotify:image:") ? "https://i.scdn.co/image/" + u.slice(14) : u || "");
  const idOf = (uri) => uri.split(":").pop();
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const songKey = (t) => {
    let title = (t.name || "").trim().toLowerCase();
    const suffix = /(?:\s+-\s+.+|\s*\([^()]*\)|\s*\[[^[\]]*\])$/;
    // Auch kombinierte Versionszusätze abtrennen, ohne den Titel zu leeren.
    while (true) {
      const base = title.replace(suffix, "").trimEnd();
      if (!base || base === title) break;
      title = base;
    }
    return `${title}|${(t.artists?.[0]?.name || "").toLowerCase()}`;
  };

  // bricht nach ms ab (Spotify antwortet direkt nach Änderungen manchmal sehr langsam)
  const withTimeout = (promise, ms) => Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(new Error("Zeitüberschreitung")), ms))]);

  // Anfrage an Spotifys interne Dienste (CosmosAsync gibt es in neueren Spotify-Versionen nicht mehr)
  async function spGet(url, headers = {}) {
    if (Spicetify.CosmosAsync?.get) return Spicetify.CosmosAsync.get(url, null, headers);
    const tok = P.AuthorizationAPI?.getState?.()?.token?.accessToken;
    const r = await fetch(url, { headers: { authorization: "Bearer " + tok, accept: "application/json", ...headers } });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return r.json();
  }

  // Abspielen – mit Ausweichweg, falls Spicetify.Player.playUri (noch) nicht bereit ist
  async function playUri(uri) {
    try { return await Spicetify.Player.playUri(uri); }
    catch { return P.PlayerAPI?.play?.({ uri }, { featureIdentifier: "playlist-mixer" }, {}); }
  }

  // Fenster nur schließen, wenn wirklich eines offen ist (sonst wirft Spotify "React error #40")
  function closeModal() {
    try { if (document.querySelector(".GenericModal__overlay, .GenericModal")) Spicetify.PopupModal.hide(); } catch {}
  }

  async function safe(fn) {
    try {
      return await fn();
    } catch (e) {
      console.warn("[PlaylistMixer]", e);
      return null;
    }
  }

  // führt fn für alle items mit begrenzter Parallelität aus
  async function pool(items, n, fn) {
    const queue = items.map((it, i) => [it, i]);
    const worker = async () => {
      while (queue.length) {
        const [it, i] = queue.shift();
        await fn(it, i);
      }
    };
    await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  }

  function store(key, value) {
    try {
      if (value === undefined) return JSON.parse(localStorage.getItem("playlistMixer:" + key) || "null");
      localStorage.setItem("playlistMixer:" + key, JSON.stringify(value));
    } catch (e) {
      console.warn("[PlaylistMixer] storage", e);
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Spotify-Daten (nur interne Schnittstellen des Clients – die Web-API ist für Erweiterungen gesperrt)
  // ---------------------------------------------------------------------------
  function artistsFromGql(t) {
    const artists = (t?.artists?.items || []).map((a) => ({ name: a.profile?.name || "", uri: a.uri })).filter((a) => a.name);
    if (!artists.length) {
      const first = t?.firstArtist?.items?.[0];
      if (first?.profile?.name) artists.push({ name: first.profile.name, uri: first.uri });
    }
    return artists;
  }

  function trackFromGql(t) {
    if (!t?.uri?.startsWith("spotify:track:")) return null;
    return {
      uri: t.uri,
      id: idOf(t.uri),
      name: t.name,
      artists: artistsFromGql(t),
      image: t.albumOfTrack?.coverArt?.sources?.slice().sort((a, b) => (a.width || 0) - (b.width || 0))[0]?.url || "",
      duration: (t.duration?.totalMilliseconds || 0) / 1000,
    };
  }

  function trackFromItem(i) {
    if (!i?.uri?.startsWith("spotify:track:") || i.isLocal) return null;
    const imgs = i.album?.images || [];
    return {
      uri: i.uri,
      id: idOf(i.uri),
      name: i.name,
      artists: (i.artists || []).map((a) => ({ name: a.name, uri: a.uri })),
      image: img((imgs.find((x) => x.label === "small") || imgs[0])?.url),
      duration: (i.duration?.milliseconds || 0) / 1000,
    };
  }

  async function search(term, n = 20) {
    const r = await G.Request(G.Definitions.searchModalResults, {
      searchTerm: term, offset: 0, limit: n, numberOfTopResults: n, includeAudiobooks: false, includePreReleases: false,
      includeLocalConcertsField: false, includeArtistHasConcertsField: false, includeAuthors: false, includeEpisodeContentRatingsV2: false,
    });
    const items = r?.data?.searchV2?.topResultsV2?.itemsV2 || [];
    const out = { artists: [], tracks: [], playlists: [] };
    for (const { item } of items) {
      const d = item?.data;
      if (!d?.uri) continue;
      if (item.__typename === "ArtistResponseWrapper")
        out.artists.push({
          type: "artist", uri: d.uri, id: idOf(d.uri), name: d.profile?.name, sub: "Künstler",
          image: d.visuals?.avatarImage?.sources?.slice().sort((a, b) => (a.width || 0) - (b.width || 0))[0]?.url || "",
        });
      else if (item.__typename === "TrackResponseWrapper") {
        const t = trackFromGql(d);
        if (t) out.tracks.push(t);
      } else if (item.__typename === "PlaylistResponseWrapper") out.playlists.push({ uri: d.uri, name: d.name });
    }
    return out;
  }

  async function playlistTracks(uri, limit = 80) {
    const r = await safe(() => P.PlaylistAPI.getContents(uri, { limit }));
    return (r?.items || []).map(trackFromItem).filter(Boolean);
  }

  const artistCache = new Map();
  async function artistInfo(uri) {
    if (artistCache.has(uri)) return artistCache.get(uri);
    const r = await safe(() => G.Request(G.Definitions.queryArtistOverview, { uri, locale: "", includePrerelease: false }));
    const a = r?.data?.artistUnion;
    const small = (src) => src?.slice().sort((p, q) => (p.width || 0) - (q.width || 0))[0]?.url || "";
    const d = a?.discography || {};
    const rels = [...(d.latest ? [d.latest] : []), ...(d.singles?.items || []).flatMap((x) => x.releases?.items || []), ...(d.albums?.items || []).flatMap((x) => x.releases?.items || [])];
    const cities = a?.stats?.topCities?.items || [];
    const byCountry = new Map();
    cities.forEach((c) => c.country && byCountry.set(c.country, (byCountry.get(c.country) || 0) + (c.numberOfListeners || 1)));
    const info = {
      discovered: (a?.relatedContent?.discoveredOnV2?.items || []).map((x) => x?.data?.name).filter(Boolean),
      country: [...byCountry.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] || "",
      name: a?.profile?.name || "",
      image: small(a?.visuals?.avatarImage?.sources),
      top: (d.topTracks?.items || []).map((x) => trackFromGql(x.track)).filter(Boolean),
      related: (a?.relatedContent?.relatedArtists?.items || []).map((x) => ({ uri: x.uri, name: x.profile?.name, image: small(x.visuals?.avatarImage?.sources) })),
      releases: rels
        .filter((r) => r?.uri)
        .map((r) => ({ uri: r.uri, name: r.name, image: small(r.coverArt?.sources), date: r.date?.year ? new Date(r.date.year, (r.date.month || 1) - 1, r.date.day || 1).getTime() : 0 }))
        .filter((r, i, arr) => arr.findIndex((x) => x.uri === r.uri) === i),
    };
    artistCache.set(uri, info);
    return info;
  }

  async function radioTracks(seedUri, limit = 50) {
    const r = await safe(() =>
      spGet(`https://spclient.wg.spotify.com/inspiredby-mix/v2/seed_to_playlist/${seedUri}?response-format=json`)
    );
    const pl = r?.mediaItems?.[0]?.uri;
    return pl ? playlistTracks(pl, limit) : [];
  }

  // BPM, Tonart, Energie …
  const featCache = new Map();
  function camelot(key, mode) {
    if (key == null || key < 0) return null;
    const num = mode === 1 ? ((key * 7 + 7) % 12) + 1 : ((key * 7 + 4) % 12) + 1;
    return { num, letter: mode === 1 ? "B" : "A", label: `${num}${mode === 1 ? "B" : "A"}` };
  }
  async function features(track) {
    if (featCache.has(track.id)) return (track.feat = featCache.get(track.id));
    const f = await safe(() =>
      spGet(`https://spclient.wg.spotify.com/audio-attributes/v1/audio-features/${track.id}?format=json`)
    );
    const feat = {
      known: !!f?.tempo,
      bpm: f?.tempo || null,
      key: f?.key ?? null,
      mode: f?.mode ?? null,
      energy: f?.energy ?? 0.5,
      valence: f?.valence ?? 0.5,
      dance: f?.danceability ?? 0.5,
      acoustic: f?.acousticness ?? 0.3,
      loudness: f?.loudness ?? -8,
    };
    feat.cam = camelot(feat.key, feat.mode);
    if (f?.duration_ms && !track.duration) track.duration = f.duration_ms / 1000;
    featCache.set(track.id, feat);
    return (track.feat = feat);
  }

  // ---------------------------------------------------------------------------
  // Musikalische Bewertung
  // ---------------------------------------------------------------------------
  const KEY_NAMES = ["C", "C♯", "D", "E♭", "E", "F", "F♯", "G", "A♭", "A", "B♭", "B"];

  function keyCost(a, b) {
    if (!a.cam || !b.cam) return 1.5;
    const d = Math.min(Math.abs(a.cam.num - b.cam.num), 12 - Math.abs(a.cam.num - b.cam.num));
    if (a.cam.letter === b.cam.letter) return d === 0 ? 0 : d === 1 ? 0.5 : d === 2 ? 2 : 3 + d * 0.3;
    return d === 0 ? 0.5 : d === 1 ? 2.5 : 3.5;
  }

  function bpmDiff(a, b) {
    if (!a.bpm || !b.bpm) return { pct: 6, ratio: 1 };
    let best = { pct: Infinity, ratio: 1 };
    for (const r of [1, 2, 0.5]) {
      const pct = (Math.abs(a.bpm - b.bpm * r) / a.bpm) * 100;
      if (pct < best.pct) best = { pct, ratio: r };
    }
    return best;
  }

  // ---------------------------------------------------------------------------
  // Zustand
  // ---------------------------------------------------------------------------
  const state = {
    step: "setup", // setup | review | mix
    theme: "",
    name: "",
    count: 30,
    maxPerArtist: 3, // max. Songs pro Künstler (99 = egal)
    energyMode: "rise",
    depth: 20, // Sekunden für die Suche nach der besten Reihenfolge (180 = extrem gründlich)
    bpmMode: "fit", // fit = im Takt, wenn es passt · strict = möglichst alles im Takt
    lenPref: "long", // Vorliebe für die Übergangslänge
    mode: "new", // new | existing
    target: "keep", // keep | inplace | copy (bestehende Playlist)
    artistFilter: "all",
    suggMode: "similar",
    artistSugg: null,
    songSugg: null,
    src: null,
    ownLists: null,
    themeMix: 50, // Anteil typischer Themen-Songs in %, wenn auch Vorlagen gewählt sind
    seeds: [], // {type, uri, id, name, sub, image}
    candidates: [], // {track, score, reasons:Set, accepted}
    rejected: new Set(),
    pool: [],
    ordered: [],
    plan: [],
    busy: "",
  };

  // ---------------------------------------------------------------------------
  // Vorschläge sammeln
  // ---------------------------------------------------------------------------
  const MAX_PER_ARTIST = 3;
  const artistKey = (t) => (t.artists[0]?.name || "").toLowerCase();
  function seedTrackToTrack(s) {
    const artists = Array.isArray(s?.artists)
      ? s.artists.map((a) => typeof a === "string" ? { name: a } : a).filter((a) => a?.name)
      : [];
    return {
      uri: s?.uri,
      id: s?.id,
      name: s?.name,
      artists: artists.length ? artists : (s?.sub ? [{ name: s.sub }] : []),
      image: s?.image,
      duration: 0,
    };
  }

  const seedTrackArtists = (s) => seedTrackToTrack(s).artists.map((a) => a.name);

  async function collectCandidates() {
    const pool_ = new Map();
    const entry = (t) => {
      if (!t || state.rejected.has(t.uri)) return null;
      let e = pool_.get(t.uri);
      if (!e) pool_.set(t.uri, (e = { track: t, seedScore: 0, themeScore: 0, themeLists: 0, reasons: new Set() }));
      return e;
    };
    const addSeed = (t, s, reason) => { const e = entry(t); if (e) { e.seedScore += s; e.reasons.add(reason); } };
    const addTheme = (t, s, list) => { const e = entry(t); if (e) { e.themeScore += s; if (list) e.themeLists++; } };

    const seedArtists = state.seeds.filter((s) => s.type === "artist");
    const theme = state.theme.trim();
    const hasSeeds = state.seeds.length > 0;
    // "Umfeld" der Vorlagen: Vorlage-Künstler, ähnliche Künstler und Künstler aus dem Radio
    const sphere = new Set(seedArtists.map((a) => a.name.toLowerCase()));
    state.seeds.filter((s) => s.type === "track").forEach((s) => seedTrackArtists(s).forEach((n) => sphere.add(n.toLowerCase())));
    const inSphere = (t) => t.artists.some((a) => sphere.has((a.name || "").toLowerCase()));

    // 1) Vorlagen: Radio, Top-Songs, ähnliche Künstler
    await Promise.all([
      ...state.seeds.map((s) =>
        safe(async () =>
          (await radioTracks(s.uri)).forEach((t) => {
            addSeed(t, 3, `Radio: ${s.name}`);
            t.artists.forEach((a) => a.name && sphere.add(a.name.toLowerCase()));
          })
        )
      ),
      ...seedArtists.map((a) =>
        safe(async () => {
          const info = await artistInfo(a.uri);
          info.top.forEach((t) => addSeed(t, 2.5, "Künstler"));
          if (a.want > 0) {
            const key = a.name.toLowerCase();
            const have = new Set(info.top.map((t) => t.uri));
            const rs = await Promise.all([`artist:"${a.name}"`, a.name].map((q) => safe(() => search(q, 30))));
            rs.filter(Boolean).forEach((r) => r.tracks.forEach((t) => {
              if (have.has(t.uri) || !t.artists.some((x) => (x.name || "").toLowerCase() === key)) return;
              have.add(t.uri);
              addSeed(t, 3, `Mehr von ${a.name}`);
            }));
          }
          info.related.forEach((r) => r.name && sphere.add(r.name.toLowerCase()));
          const rel = await Promise.all(info.related.slice(0, 8).map((r) => artistInfo(r.uri)));
          rel.forEach((ri, k) => ri.top.slice(0, 4).forEach((t) => addSeed(t, 2, `Ähnlich: ${info.related[k].name}`)));
        })
      ),
    ]);

    // 2) Thema: typische Songs = Songs, die in vielen Playlists zum Thema vorkommen
    if (theme) {
      const results = (await Promise.all([theme, `${theme} songs`].map((q) => safe(() => search(q, 30))))).filter(Boolean);
      results.forEach((r) => r.tracks.forEach((t) => addTheme(t, 0.5, false)));
      const seen = new Set();
      const pls = results.flatMap((r) => r.playlists).filter((p) => !seen.has(p.uri) && seen.add(p.uri)).slice(0, 10);
      const lists = await Promise.all(pls.map((p) => playlistTracks(p.uri, 100)));
      lists.forEach((ts) => {
        const uniq = new Set();
        ts.forEach((t) => {
          if (uniq.has(t.uri)) return;
          uniq.add(t.uri);
          addTheme(t, 1, true);
          if (hasSeeds && inSphere(t)) addSeed(t, 1.5, "Thema + Künstler");
        });
      });
      // Thema + Vorlage-Künstler kombiniert (nur Playlists, die wirklich zum Umfeld passen)
      await Promise.all(
        seedArtists.slice(0, 3).map((a) =>
          safe(async () => {
            const r = await search(`${theme} ${a.name}`, 12);
            const ls = await Promise.all(r.playlists.slice(0, 3).map((p) => playlistTracks(p.uri, 80)));
            ls.filter((ts) => ts.some(inSphere)).forEach((ts) => ts.forEach((t) => { addSeed(t, 2, "Thema + Künstler"); addTheme(t, 0.5, false); }));
          })
        )
      );
    }

    const seedTrackUris = new Set(state.seeds.filter((s) => s.type === "track").map((s) => s.uri));
    const all = [...pool_.values()].filter((c) => !seedTrackUris.has(c.track.uri));
    for (const c of all) {
      if (hasSeeds && inSphere(c.track) && c.seedScore > 0) c.seedScore += 1.5;
      if (c.themeLists >= 1) c.reasons.add(`${theme} · in ${c.themeLists} Playlist${c.themeLists > 1 ? "s" : ""}`);
      else if (c.themeScore > 0) c.reasons.add(theme);
      c.rand = Math.random() * 0.5;
    }

    // Stimmung abgleichen: Audio-Merkmale der besten Kandidaten mit den Vorlagen vergleichen
    const n2 = Math.max(40, state.count * 2);
    const bySeed = all.filter((c) => c.seedScore > 0).sort((a, b) => b.seedScore - a.seedScore).slice(0, n2);
    const byTheme = all.filter((c) => c.themeScore > 0).sort((a, b) => b.themeScore - a.themeScore).slice(0, n2);
    const top = [...new Set([...bySeed, ...byTheme])];
    const refTracks = [];
    for (const s of state.seeds) {
      if (s.type === "track") refTracks.push({ uri: s.uri, id: s.id, artists: [], name: s.name });
      else (await artistInfo(s.uri)).top.slice(0, 3).forEach((t) => refTracks.push(t));
    }
    await pool([...top.map((c) => c.track), ...refTracks], 6, (t) => features(t));
    const ref = (refTracks.length ? refTracks : byTheme.slice(0, 15).map((c) => c.track)).map((t) => t.feat).filter((f) => f?.known);
    if (ref.length) {
      const avg = (k) => ref.reduce((s, f) => s + f[k], 0) / ref.length;
      const m = { energy: avg("energy"), valence: avg("valence"), dance: avg("dance"), acoustic: avg("acoustic"), bpm: avg("bpm") };
      for (const x of top) {
        const f = x.track.feat;
        if (f?.known) x.vibe = Math.hypot(f.energy - m.energy, f.valence - m.valence, f.dance - m.dance, (f.acoustic - m.acoustic) * 0.7, (f.bpm - m.bpm) / 80);
      }
    }
    // Mix-freundlich: Songs bevorzugen, deren Tempo zum Kern der Auswahl passt (Spotify mischt nur bei ähnlichem Tempo im Takt)
    const bpms = (ref.length ? ref : top.map((c) => c.track.feat).filter((f) => f?.known)).map((f) => f.bpm).filter(Boolean).sort((a, b) => a - b);
    const coreBpm = bpms.length ? bpms[Math.floor(bpms.length / 2)] : null;
    for (const c of all) {
      const b = c.track.feat?.known ? c.track.feat.bpm : null;
      const pct = coreBpm && b ? (Math.abs(b - coreBpm) / coreBpm) * 100 : 0;
      const strict = state.bpmMode === "strict";
      c.tempoPen = Math.min(pct, 40) * 0.04 * (strict ? 3 : 1) + (strict && pct > 7 ? 1.5 : 0); // > ~8 %: kein Mix im Takt möglich
    }
    for (const c of all) {
      const v = (c.vibe || 0) + c.tempoPen / 4;
      c.sScore = c.seedScore - v * 4 + c.rand;
      // Thema: wie oft in Themen-Playlists + Bonus, wenn der Song auch zu den Vorlagen passt
      c.tScore = c.themeScore - v * (hasSeeds ? 1.5 : 3) + c.rand + (c.seedScore > 0 ? 1 : 0);
    }

    // beide Töpfe nach eingestelltem Verhältnis mischen
    const ratio = !theme ? 0 : !hasSeeds ? 1 : state.themeMix / 100;
    const S = all.filter((c) => c.seedScore > 0).sort((a, b) => b.sScore - a.sScore);
    const T = all.filter((c) => c.themeScore > 0).sort((a, b) => b.tScore - a.tScore);
    const out = [], used = new Set();
    let si = 0, ti = 0, tCount = 0;
    const next = (list, idx) => { while (idx < list.length && used.has(list[idx])) idx++; return idx; };
    while (true) {
      si = next(S, si);
      ti = next(T, ti);
      if (si >= S.length && ti >= T.length) break;
      const wantTheme = ti < T.length && (si >= S.length || tCount < ratio * (out.length + 1));
      const c = wantTheme ? T[ti] : S[si];
      used.add(c);
      out.push(c);
      if (wantTheme) tCount++;
    }
    return out;
  }

  // focus: [{name (lowercase), want}] – Wunschanzahl pro Künstler; diese werden zuerst und ohne Max-Limit bis "want" aufgenommen
  function pickDiverse(sorted, n, existing = [], maxPer = MAX_PER_ARTIST, focus = []) {
    const per = new Map();
    const bump = (c) => per.set(artistKey(c.track), (per.get(artistKey(c.track)) || 0) + 1);
    existing.forEach(bump);
    const has = (c, name) => c.track.artists.some((a) => (a.name || "").toLowerCase() === name);
    const taken = new Set(), picked = [], short = [];
    // Bedarf je Künstler (Song-Vorlagen zählen mit); bei Überschuss anteilig kürzen
    const fs_ = focus.filter((f) => f.want > 0).map((f) => ({ ...f, need: Math.max(0, f.want - existing.filter((c) => has(c, f.name)).length) }));
    const total = fs_.reduce((a, f) => a + f.need, 0);
    if (total > n) {
      fs_.forEach((f) => { f.need = Math.floor((f.need * n) / total); });
      let left = n - fs_.reduce((a, f) => a + f.need, 0);
      for (const f of fs_) if (left > 0 && f.need < f.want) { f.need++; left--; }
    }
    for (const f of fs_) {
      let got = 0;
      for (const c of sorted) {
        if (got >= f.need || picked.length >= n) break;
        if (taken.has(c) || !has(c, f.name)) continue;
        taken.add(c); picked.push(c); bump(c); got++;
      }
      if (got < f.need) short.push({ name: f.name, want: f.need, got });
    }
    const rest = [];
    for (const c of sorted) {
      if (taken.has(c)) continue;
      const k = artistKey(c.track);
      if (picked.length < n && (per.get(k) || 0) < maxPer) {
        taken.add(c); picked.push(c); bump(c);
      } else rest.push(c);
    }
    picked.sort((a, b) => sorted.indexOf(a) - sorted.indexOf(b));
    return { picked, rest, short };
  }

  // ---------------------------------------------------------------------------
  // Vorlagen (Presets) von Spotifys Mix
  // ---------------------------------------------------------------------------
  const PRESETS = {
    2: "Überblendung (Blend)",
    4: "Fließend (Melt)",
    17: "Welle (Wave)",
    1: "Ausblende (Fade)",
    3: "Einblende (Rise)",
    21: "Anstieg (Surge)",
    11: "Harter Übergang (Slam)",
    20: "Auflösen (Dissolve)",
    22: "Nachglühen (Afterglow)",
    10: "Filter ein und aus",
    19: "Tiefpass ein und aus",
    8: "Filter-Ausblende",
  };
  const MORE_PRESETS = {
    5: "Bass-Wechsel + Filter aus",
    6: "Bass-Wechsel + Echo",
    7: "Bass- und Mitten-Wechsel",
    9: "Filter-Einblende",
    12: "Hall-Schnitt",
    13: "Riser-Schnitt",
    14: "Hall + Riser-Schnitt",
    15: "Echo-Schnitt",
    16: "Bass-Wechsel am Ende",
    18: "Bass-Wechsel + Tiefpass aus",
  };
  const presetName = (id) => PRESETS[id] || MORE_PRESETS[id] || `Vorlage #${id}`;
  const BEAT_PRESETS = [2, 4, 17, 3, 21, 22, 10, 19, 13, 6, 7, 16, 15, 18];
  const NOBEAT_PRESETS = [1, 20, 11, 8, 22, 15, 12, 13, 14, 9];
  // Lautstärke folgt dem Gesang: singt ein Song allein, wird er kurz lauter und der andere leiser.
  // outC/inC: Spotifys Lautstärkekurven der Vorlage ({curves:[{points:[{x,y}], start, end}], …}), x lokal 0..1
  const CUT_PRESETS = [11, 12, 13, 14, 15]; // harte Schnitte – Kurve nicht verändern
  function curveAt(cv, x) {
    for (const seg of cv.curves || []) {
      if (x < seg.start - 1e-9 || x > seg.end + 1e-9) continue;
      const u = seg.end > seg.start ? (x - seg.start) / (seg.end - seg.start) : 0, pts = seg.points || [];
      if (!pts.length) return null;
      for (let k = 1; k < pts.length; k++)
        if (u <= pts[k].x + 1e-9) { const a = pts[k - 1], b = pts[k], f = b.x > a.x ? (u - a.x) / (b.x - a.x) : 1; return (a.y ?? 0) + f * ((b.y ?? 0) - (a.y ?? 0)); }
      return pts[pts.length - 1].y ?? 0;
    }
    return null;
  }
  function shapeVolume(outC, inC, c, A, B) {
    if (!outC?.curves?.length || !inC?.curves?.length || !c || !A?.voc || !B?.voc) return null;
    const ys = [outC, inC].flatMap((cv) => cv.curves.flatMap((g) => (g.points || []).map((q) => q.y ?? 0)));
    if (ys.some((y) => y < -1e-6 || y > 1 + 1e-6)) return null; // unbekannte Werte-Skala: lieber nichts ändern
    const D = c.D, sp = c.speedB || 1, dt = 0.1, N = Math.floor(D / dt) + 1;
    const def = c.loopId ? LOOP_DEF[c.loopId] : null;
    const segs = def ? loopSegs(def, c.sA, D, A.barLen / 4) : null;
    const posA = (t) => { if (!segs) return c.sA + t; for (const g of segs) if (t <= g.t1 + 1e-6) return g.len ? g.p0 + ((t - g.t0) % g.len) : g.p0 + (t - g.t0); return c.endA; };
    const solo = new Int8Array(N); // 1 = nur A singt, 2 = nur B singt
    for (let k = 0; k < N; k++) {
      const t = k * dt, va = at(A.voc, posA(t)), vb = at(B.voc, c.sB + t * sp);
      solo[k] = va > 0.55 && vb < 0.25 ? 1 : vb > 0.55 && va < 0.25 ? 2 : 0;
    }
    // zusammenhängende Gesangsstellen (kurze Pausen zwischen Wörtern überbrücken)
    const wins = [];
    for (let k = 0; k < N; ) {
      if (!solo[k]) { k++; continue; }
      const who = solo[k];
      let e = k, gap = 0;
      for (let j = k + 1; j < N; j++) { if (solo[j] === who) { e = j; gap = 0; } else if (solo[j] && solo[j] !== who) break; else if (++gap > 4) break; }
      const t0 = k * dt, t1 = e * dt;
      if (t1 - t0 >= 1.5 && t0 / D > 0.08 && t1 / D < 0.95) wins.push({ who, t0, t1 });
      k = e + 1;
    }
    const gainOf = (cv, x) => clamp(curveAt(cv, x) ?? 0, 0, 1);
    const env = new Float32Array(N), whoAt = new Int8Array(N);
    let used = 0;
    for (const w of wins.sort((x, y) => y.t1 - y.t0 - (x.t1 - x.t0))) {
      if (used >= 2) break;
      // lohnt sich nur, wenn der Sänger dort spürbar leiser ist, als er werden kann
      const xm = (w.t0 + w.t1) / 2 / D, g = gainOf(w.who === 1 ? outC : inC, xm);
      if ((1 - g) * 0.6 < 0.12) continue;
      used++;
      for (let k = 0; k < N; k++) {
        const t = k * dt;
        const e = t < w.t0 ? clamp(1 - (w.t0 - t) / 0.5, 0, 1) : t > w.t1 ? clamp(1 - (t - w.t1) / 0.8, 0, 1) : 1;
        const sm = e * e * (3 - 2 * e);
        if (sm > env[k]) { env[k] = sm; whoAt[k] = w.who; }
      }
    }
    if (!used) return null;
    const P = 64, outPts = [], inPts = [];
    for (let k = 0; k < P; k++) {
      const x = k / (P - 1), i = Math.min(N - 1, Math.round((x * D) / dt)), e = env[i], who = whoAt[i];
      let go = gainOf(outC, x), gi = gainOf(inC, x);
      if (e > 0) {
        if (who === 1) { go += (1 - go) * 0.6 * e; gi *= 1 - 0.35 * e; }
        else { gi += (1 - gi) * 0.6 * e; go *= 1 - 0.35 * e; }
      }
      outPts.push({ x, y: +go.toFixed(4) });
      inPts.push({ x, y: +gi.toFixed(4) });
    }
    return { out: { ...clone(outC), curves: [{ points: outPts, start: 0, end: 1 }] }, in: { ...clone(inC), curves: [{ points: inPts, start: 0, end: 1 }] }, count: used };
  }
  const volStyleCache = new Map();
  function volumeStyleFor(presetId, vidOverride) {
    const k = presetId + "|" + (vidOverride ?? "");
    if (!volStyleCache.has(k))
      volStyleCache.set(k, (async () => {
        let vid = vidOverride;
        if (vid == null) vid = (await MIX.getStylesForPresetIds([presetId]))?.presetStyles?.[0]?.volumeStyle?.id;
        if (!vid) return null;
        return (await MIX.getVolumeStylesForVolumeStyleIds([vid]))?.volumeStyles?.[0] || null;
      })().catch(() => null));
    return volStyleCache.get(k);
  }
  async function vocalVolume(p, A, B) {
    if (!p.cand || CUT_PRESETS.includes(p.presetId)) return null;
    const po = p.presetObj?.id === p.presetId ? p.presetObj : null;
    const st = await volumeStyleFor(p.presetId, po?.volumeStyleOverride?.id);
    const outC = po?.volumeOutCurveOverride || st?.fadeOutCurves, inC = po?.volumeInCurveOverride || st?.fadeInCurves;
    try { return shapeVolume(outC, inC, p.cand, A, B); } catch (e) { console.warn("[PMX] Lautstärkekurve", e); return null; }
  }

  // kurze Erklärung zu besonderen Übergängen (Vorlage + Situation)
  function specialNote(p) {
    const c = p.cand;
    if (!c) return "";
    if (p.presetId === 13 && c.dropHit) return p.beat ? "✦ Drop-Landung: Spannung baut sich auf, der neue Song setzt genau im Drop ein" : "✦ Riser-Schnitt direkt in den Drop des neuen Songs";
    return { 15: "✦ Echo-Schnitt: der alte Song friert als Echo ein, der neue startet kraftvoll", 12: "✦ Hall-Abgang in den ruhigeren Song",
      14: "✦ Hall und Riser: der alte Song verhallt, Spannung baut sich auf, dann setzt der neue ein",
      6: "✦ Bass-Wechsel mit Echo – kaschiert den Satzschnitt", 7: "✦ Bass und Mitten wechseln getrennt – die Tonarten reiben sich nicht",
      16: "✦ Der Bass des neuen Songs setzt erst am Ende ein", 18: "✦ Refrain läuft weiter, der neue Song übernimmt mit dem Bass",
      9: "✦ Filter-Einblende in ein leises Intro" }[p.presetId] || "";
  }

  // ---------------------------------------------------------------------------
  // Audio-Analyse: Beats, Gesang, Wellenform, typische Übergangspunkte (Spotify-intern)
  // ---------------------------------------------------------------------------
  const KIND = { BEATS: 217, VOCALS: 218, ATTR: 222, WAVE: 237, POINTS: 247 };
  const STEP = 0.1; // Raster der Analyse in Sekunden
  const anaCache = new Map();

  function pbFields(u8) {
    const out = [];
    let p = 0;
    const varint = () => {
      let r = 0, s = 0;
      while (p < u8.length) {
        const b = u8[p++];
        r += (b & 0x7f) * 2 ** s; s += 7;
        if (!(b & 0x80)) return r;
      }
      return null;
    };
    // A damaged block can still contain complete fields; stop at the first incomplete one.
    // Check the length of the view, not the backing buffer (a nested field may be a subarray).
    while (p < u8.length) {
      const key = varint();
      if (key === null) break;
      const f = Math.floor(key / 8), wt = key & 7;
      if (wt === 0) {
        const v = varint();
        if (v === null) break;
        out.push({ f, v });
      }
      else if (wt === 1) {
        if (u8.length - p < 8) break;
        out.push({ f, v: new DataView(u8.buffer, u8.byteOffset + p, 8).getFloat64(0, true) }); p += 8;
      }
      else if (wt === 5) {
        if (u8.length - p < 4) break;
        out.push({ f, v: new DataView(u8.buffer, u8.byteOffset + p, 4).getFloat32(0, true) }); p += 4;
      }
      else if (wt === 2) {
        const len = varint();
        if (!Number.isSafeInteger(len) || len > u8.length - p) break;
        out.push({ f, v: u8.subarray(p, p + len) }); p += len;
      }
      else break;
    }
    return out;
  }
  const asBytes = (v) => (v instanceof Uint8Array ? v : v?.value instanceof Uint8Array ? v.value : null);

  function resample(arr, period, N) {
    const out = new Float32Array(N);
    if (!arr?.length || !period) return out;
    for (let i = 0; i < N; i++) {
      const a = Math.floor((i * STEP) / period), b = Math.max(a, Math.floor(((i + 1) * STEP) / period) - 1);
      let m = 0, c = 0;
      for (let k = a; k <= b && k < arr.length; k++) { m += arr[k]; c++; }
      out[i] = c ? m / c : 0;
    }
    return out;
  }
  function normalize(a) {
    const s = Array.from(a).filter((_, i) => i % 7 === 0).sort((x, y) => x - y);
    const p = s[Math.floor(s.length * 0.95)] || 1;
    for (let i = 0; i < a.length; i++) a[i] = Math.min(1, a[i] / p);
    return a;
  }

  function buildAnalysis(t, d) {
    const A = { ok: false, uri: t.uri };
    const attr = d?.[KIND.ATTR];
    A.bpm = attr?.bpm || t.feat?.bpm || null;
    const cv = attr?.key?.camelotKey?.value;
    A.cam = cv ? { num: parseInt(cv, 10), letter: cv.slice(-1), label: cv } : t.feat?.cam || null;
    const beats = d?.[KIND.BEATS]?.beats || [];
    A.dur = t.duration || (beats.length ? beats[beats.length - 1].time + 2 : 0);
    if (!A.dur || beats.length < 32 || !A.bpm) return A;
    A.downbeats = beats.filter((b) => b.value === 1).map((b) => b.time);
    if (A.downbeats.length < 8) return A;
    const N = Math.ceil(A.dur / STEP) + 2;
    A.N = N;

    // Gesangsaktivität (0..1)
    A.voc = new Float32Array(N);
    const vb = asBytes(d?.[KIND.VOCALS]);
    if (vb) {
      const f = pbFields(vb);
      const sr = f.find((x) => x.f === 1)?.v, hop = f.find((x) => x.f === 4)?.v, data = f.find((x) => x.f === 5)?.v;
      if (sr && hop && data instanceof Uint8Array) {
        const v = resample(Array.from(data, (x) => x / 100), hop / sr, N);
        for (let i = 0; i < N; i++) A.voc[i] = Math.min(1, v[i]);
        A.hasVoc = true;
      }
    }
    // Wellenform: Bass / Mitten / Höhen (0..1)
    const w = d?.[KIND.WAVE];
    const per = (w?.sampleWindowSizeMs || 20) / 1000;
    A.low = normalize(resample(w?.lows, per, N));
    A.mid = normalize(resample(w?.mids, per, N));
    A.high = normalize(resample(w?.highs, per, N));
    A.en = new Float32Array(N);
    let sum = 0;
    for (let i = 0; i < N; i++) { A.en[i] = (A.low[i] + A.mid[i] + A.high[i]) / 3; sum += A.en[i]; }
    A.enMean = sum / N || 0.3;
    A.hasWave = !!w?.lows?.length;
    // typische Übergangspunkte aus echten Nutzer-Mixen: Typ 1/2 = Ausstieg (Start/Ende), 3/4 = Einstieg (Start/Ende)
    A.points = [];
    const pb = asBytes(d?.[KIND.POINTS]);
    if (pb)
      for (const e of pbFields(pb)) {
        if (e.f !== 1 || !(e.v instanceof Uint8Array)) continue;
        const g = pbFields(e.v);
        if (!g.length) continue;
        A.points.push({ type: g.find((x) => x.f === 1)?.v, t: (g.find((x) => x.f === 2)?.v || 0) / 1000, w: g.find((x) => x.f === 3)?.v || 0 });
      }
    // Phrasen: Taktanfänge im 4er-/8er-Raster + Stellen, an denen sich die Energie deutlich ändert
    const barLen = 240 / A.bpm;
    A.barLen = barLen;
    A.phrase = A.downbeats.map((tm, i) => {
      const before = meanOf(A.en, tm - 4 * barLen, tm), after = meanOf(A.en, tm, tm + 4 * barLen);
      const nov = Math.min(1, (Math.abs(after - before) / (A.enMean || 0.3)) * 1.5);
      const grid = i % 16 === 0 ? 1 : i % 8 === 0 ? 0.8 : i % 4 === 0 ? 0.45 : 0.1;
      return Math.min(1, grid * 0.6 + nov * 0.7);
    });
    const near = (tm, types) => A.points.some((p) => types.includes(p.type) && Math.abs(p.t - tm) < 1.5);
    A.outIdx = [], A.inIdx = [];
    A.downbeats.forEach((tm, i) => {
      const good = i % 4 === 0 || A.phrase[i] > 0.55;
      if (tm >= Math.max(A.dur * 0.45, A.dur - 150) && tm <= A.dur - 3 && (good || near(tm, [1, 2]))) A.outIdx.push(i);
      if (tm <= Math.min(A.dur * 0.4, 70) && (good || i === 0 || near(tm, [3, 4]))) A.inIdx.push(i);
    });
    // Drops: Energie und Bass setzen nach einem leiseren Teil stark ein (nur erste Hälfte – dort steigt der neue Song ein)
    A.dropIdx = [];
    A.downbeats.forEach((tm, i) => {
      if (tm < 6 || tm > A.dur * 0.55 || !(i % 4 === 0 || A.phrase[i] > 0.6) || (t.feat?.known && t.feat.energy < 0.5)) return;
      if (A.dropIdx.length && tm - A.downbeats[A.dropIdx[A.dropIdx.length - 1]] < 4 * barLen) return; // nur ein Drop pro Stelle
      const bE = meanOf(A.en, tm - 2 * barLen, tm), aE = meanOf(A.en, tm, tm + 2 * barLen);
      const bL = meanOf(A.low, tm - 2 * barLen, tm), aL = meanOf(A.low, tm, tm + 2 * barLen);
      if (aE > A.enMean * 1.05 && aE > bE * 1.35 && aL > bL * 1.4 + 0.05) A.dropIdx.push(i);
    });
    A.drops = A.dropIdx.map((i) => A.downbeats[i]);
    // Refrain: 8-Takt-Stücke, die sich im Song wiederholen und voll klingen
    A.hook = new Float32Array(A.downbeats.length);
    const H = 8, cands = [];
    for (let i = 0; i + H < A.downbeats.length; i += 2) cands.push(i);
    const vecs = cands.map((i) => {
      const v = [], t0 = A.downbeats[i];
      for (let k = 0; k < H * 2; k++) {
        const x = t0 + (k * barLen) / 2, y = x + barLen / 2;
        v.push(meanOf(A.en, x, y), meanOf(A.voc, x, y) * 0.8, meanOf(A.low, x, y) * 0.6, meanOf(A.high, x, y) * 0.6);
      }
      const m = v.reduce((q, z) => q + z, 0) / v.length;
      const c = v.map((z) => z - m), nrm = Math.hypot(...c) || 1;
      return c.map((z) => z / nrm);
    });
    cands.forEach((i, a) => {
      let best = 0;
      cands.forEach((j, b) => {
        if (Math.abs(A.downbeats[j] - A.downbeats[i]) < 14 * barLen) return;
        let d = 0;
        for (let k = 0; k < vecs[a].length; k++) d += vecs[a][k] * vecs[b][k];
        if (d > best) best = d;
      });
      const t0 = A.downbeats[i], t1 = t0 + H * barLen;
      const en = meanOf(A.en, t0, t1) / (A.enMean || 0.3);
      const vc = A.hasVoc ? Math.min(1, Math.max(0.3, meanOf(A.voc, t0, t1) * 1.6)) : 0.8;
      A.hook[i] = clamp((best - 0.6) / 0.35, 0, 1) * clamp((en - 0.8) / 0.5, 0, 1) * vc;
    });
    A.hookIdx = cands
      .filter((i) => A.hook[i] > 0.4 && A.downbeats[i] >= A.dur * 0.35 && A.downbeats[i] + H * barLen <= A.dur - 8)
      .sort((x, y) => A.hook[y] - A.hook[x])
      .slice(0, 8);
    A.ok = A.outIdx.length > 0 && A.inIdx.length > 0;
    return A;
  }

  function meanOf(arr, t0, t1) {
    if (!arr) return 0;
    const a = Math.max(0, Math.floor(t0 / STEP)), b = Math.min(arr.length - 1, Math.ceil(t1 / STEP));
    let m = 0, c = 0;
    for (let i = a; i <= b; i++) { m += arr[i]; c++; }
    return c ? m / c : 0;
  }
  const at = (arr, t) => arr[Math.min(arr.length - 1, Math.max(0, Math.round(t / STEP)))];

  async function analyzeTracks(tracks, onProgress) {
    const me = MIX._metadataExtensionsAPI;
    const todo = tracks.filter((t) => !anaCache.has(t.uri));
    let done = tracks.length - todo.length;
    for (let i = 0; i < todo.length; i += 8) {
      const chunk = todo.slice(i, i + 8);
      const res = await safe(() =>
        Promise.race([
          me.fetch(...chunk.map((t) => [t.uri, KIND.BEATS, KIND.VOCALS, KIND.ATTR, KIND.WAVE, KIND.POINTS])),
          sleep(30000).then(() => null),
        ])
      );
      for (const t of chunk) {
        anaCache.set(t.uri, buildAnalysis(t, res?.[t.uri]));
        onProgress?.(++done, tracks.length);
      }
    }
    for (const t of tracks) t.ana = anaCache.get(t.uri);
  }

  // ---------------------------------------------------------------------------
  // Bewertung eines Übergangs – Kern der Optimierung
  // ---------------------------------------------------------------------------
  function camCost(a, b) {
    if (!a || !b) return 1.5;
    const d = Math.min(Math.abs(a.num - b.num), 12 - Math.abs(a.num - b.num));
    if (a.letter === b.letter) return d === 0 ? 0 : d === 1 ? 0.5 : d === 2 ? 2 : 3 + d * 0.3;
    return d === 0 ? 0.5 : d === 1 ? 2.5 : 3.5;
  }
  function bpmMatch(a, b) {
    let best = { pct: 99, ratio: 1 };
    if (!a || !b) return best;
    for (const r of [1, 2, 0.5]) {
      const pct = (Math.abs(a - b * r) / a) * 100;
      if (pct < best.pct) best = { pct, ratio: r };
    }
    return best;
  }
  function crowd(A, types, tm, tol) {
    let s = 0;
    for (const p of A.points) if (types.includes(p.type) && Math.abs(p.t - tm) <= tol) s += p.w;
    return Math.min(1, s * 2);
  }

  // Effekte (auf den ausklingenden Song) und Loops – IDs aus Spotifys Mix
  const FX = {
    0: "Kein Effekt",
    5: "Echo ½ Beat (ausklingen)",
    11: "Echo 1 Beat (ausklingen)",
    4: "Echo ½ Beat (mit Schnitt)",
    3: "Hall (ausklingen)",
    2: "Hall (mit Schnitt)",
    8: "Delay ½ Beat (mit Schnitt)",
  };
  const LOOPS = {
    0: "Kein Loop", 2: "Loop 4 Beats", 3: "Loop 8 Beats", 4: "Loop 16 Beats", 5: "Loop-Rolle (Aufbau)",
    32: "Phrasen-Loop (8 Takte)", 33: "Später Loop (Song läuft erst weiter)", 34: "Loop-Aufbau 16 → 2 Beats",
    35: "Refrain-Loop (8 Takte)", 36: "Refrain-Loop (4 Takte)",
  };
  // Ablauf eines Loops: Blöcke mit Länge in Beats, start/end = Anteil der Übergangsdauer.
  // 2–4 sind Spotifys eigene Loops; ab 32 eigene Block-Folgen (loopingOutBlocksOverride).
  const LOOP_DEF = {
    2: { blocks: [{ beats: 4, start: 0, end: 1 }], cost: 0.9 },
    3: { blocks: [{ beats: 8, start: 0, end: 1 }], cost: 0.7 },
    4: { blocks: [{ beats: 16, start: 0, end: 1 }], cost: 0.45 },
    32: { style: 4, blocks: [{ beats: 32, start: 0, end: 1 }], cost: 0.3,
      note: "Phrasen-Loop: eine ganze 8-Takt-Phrase des alten Songs läuft unter dem neuen weiter" },
    33: { style: 4, blocks: [{ beats: 16, start: 0.45, end: 1 }], cost: 0.3,
      note: "Später Loop: der alte Song läuft erst normal weiter, dann wiederholt sich seine letzte Phrase" },
    34: { style: 4, build: true, cost: 0.55,
      blocks: [{ beats: 16, start: 0.15, end: 0.55 }, { beats: 8, start: 0.55, end: 0.75 }, { beats: 4, start: 0.75, end: 0.9 }, { beats: 2, start: 0.9, end: 1 }],
      note: "Loop-Aufbau: die Wiederholung wird immer kürzer und baut Spannung auf" },
    35: { style: 4, hook: true, blocks: [{ beats: 32, start: 0, end: 1 }], cost: 0.5,
      note: "Refrain-Loop: der Refrain des alten Songs läuft als Loop über das Intro des neuen" },
    36: { style: 4, hook: true, blocks: [{ beats: 16, start: 0, end: 1 }], cost: 0.6,
      note: "Refrain-Loop: ein Stück aus dem Refrain des alten Songs läuft als Loop weiter" },
  };
  const AUTO_LOOPS = [0, 4, 32, 33, 34, 35, 36];
  // Abschnitte im alten Song während des Übergangs: frei (Song läuft) oder Loop (Stück wird wiederholt)
  function loopSegs(def, sA, D, beatLen) {
    const segs = [];
    let t = 0, cur = sA, L = null;
    for (const b of def.blocks) {
      const s0 = b.start * D, e0 = b.end * D;
      if (s0 > t + 1e-6) { segs.push({ t0: t, t1: s0, p0: cur }); cur += s0 - t; L = null; }
      if (L == null) L = cur; // der Loop greift an der Stelle, an der der Song gerade ist
      segs.push({ t0: s0, t1: e0, p0: L, len: b.beats * beatLen });
      t = e0;
    }
    return segs;
  }
  const LEN_BIAS = { short: 0.3, balanced: 0, long: -0.3, xlong: -0.6 };

  // bewertet einen konkreten Übergang; kleinere Kosten = besser
  // loopId: Teil des alten Songs wird wiederholt (nur im Takt), siehe LOOP_DEF
  function evalCand(A, B, iA, iB, bars, ctx, loopId = 0) {
    const sA = A.downbeats[iA], sB = B.downbeats[iB];
    if (sA == null || sB == null) return null;
    const D = ctx.beat ? bars * A.barLen : bars;
    const sp = ctx.speedB;
    const def = loopId ? LOOP_DEF[loopId] : null;
    if (loopId && !def) return null;
    let segs = null, loops = [], endA = sA + D;
    if (def) {
      segs = loopSegs(def, sA, D, A.barLen / 4);
      loops = segs.filter((g) => g.len);
      if (!loops.length || loops[0].t1 - loops[0].t0 < loops[0].len * 1.25) return null; // Loop muss sich hörbar wiederholen
      endA = Math.max(...segs.map((g) => g.p0 + (g.len ? Math.min(g.len, g.t1 - g.t0) : g.t1 - g.t0)));
    }
    const endB = sB + D * sp;
    if (endA > A.dur - 0.2 || endB > B.dur * 0.7) return null;
    const posA = (t) => {
      if (!segs) return sA + t;
      for (const g of segs) if (t <= g.t1 + 1e-6) return g.len ? g.p0 + ((t - g.t0) % g.len) : g.p0 + (t - g.t0);
      return endA;
    };
    let vo = 0, both = 0, bass = 0, mid = 0, n = 0;
    for (let t = 0; t <= D; t += 0.25) {
      const ta = posA(t), tb = sB + t * sp;
      const va = at(A.voc, ta), vb = at(B.voc, tb);
      const x = t / D, w = 1 - Math.abs(x - 0.5) * 1.2; // in der Mitte sind beide Songs am lautesten
      vo += Math.min(va, vb) * w;
      if (va > 0.5 && vb > 0.5) both += 0.25;
      bass += Math.min(at(A.low, ta), at(B.low, tb)) * w;
      mid += Math.min(at(A.mid, ta), at(B.mid, tb)) * w;
      n += w;
    }
    vo /= n; bass /= n; mid /= n;
    const tailA = A.dur - endA;
    let cutA, loopCost = 0;
    if (def) {
      // Nahtstellen des Loops: läuft dort gerade Gesang, hört man den Sprung
      const L = loops[0].p0, Lend = L + loops[0].len;
      cutA = Math.max(meanOf(A.voc, Lend - 0.4, Lend + 0.2), meanOf(A.voc, L - 0.3, L + 0.3)) * 1.5;
      const vocLoop = meanOf(A.voc, L, Lend);
      const loopEn = meanOf(A.en, L, Lend) / (A.enMean || 0.3);
      loopCost += def.cost + vocLoop * (def.hook ? 0.4 : 1.6);
      if (!def.hook) loopCost += Math.max(0, 0.75 - loopEn) * 2.2; // ausgedünntes Outro-Ende klingt als Loop leer
      if (def.hook) loopCost -= (A.hook?.[iA] || 0) * 1.8;
    } else cutA = tailA > 3 ? meanOf(A.voc, endA - 0.3, endA + 1.5) : 0;
    const midSentenceB = sB > 1.5 ? meanOf(B.voc, sB - 1.2, sB) : 0; // neuer Song setzt mitten im Satz ein
    const outroA = meanOf(A.en, sA, endA) / (A.enMean || 0.3);
    const tol = Math.max(0.6, A.barLen / 4);
    const crowdBonus =
      crowd(A, [1], sA, tol) * 1.6 + crowd(A, [2], sA + D, tol) * 0.8 + crowd(B, [3], sB, tol) * 1.6 + crowd(B, [4], endB, tol) * 0.8;
    // Drop des neuen Songs: Übergang endet genau dort (im Takt) bzw. neuer Song startet im Drop (ohne Takt)
    const dTol = Math.max(0.3, (B.barLen || 2) / 8);
    const dropHit = !!B.drops?.some((d) => Math.abs((ctx.beat ? endB : sB) - d) < dTol);
    const startEnB = meanOf(B.en, sB, sB + Math.min(4, D * sp * 0.3)) / (B.enMean || 0.3);
    const introBass = meanOf(B.low, sB, sB + D * sp * 0.5);
    // übersprungener Gesang: Sekunden mit Gesang am Ende von A bzw. am Anfang von B, die man durch den Übergang nie hört
    let lostA = 0, lostB = 0;
    if (tailA > 3) for (let t = endA + 1.5; t < A.dur - 0.5 && lostA < 20; t += 0.5) if (at(A.voc, t) > 0.5) lostA += 0.5;
    if (sB > 3) for (let t = 0.5; t < sB - 1.2 && lostB < 20; t += 0.5) if (at(B.voc, t) > 0.5) lostB += 0.5;
    const midB = Math.max(0, midSentenceB - 0.15); // 0.15 ist das Grundrauschen der Gesangserkennung

    let cost = 0;
    cost += vo * 9 + Math.min(both, 12) * 0.35; // Gesang überlagert sich
    cost += cutA * (ctx.echoOk ? 2.2 : 3.5) + midB * (ctx.beat ? 2.4 : 4.5); // ein Echo-Out kann einen Schnitt kaschieren
    cost += bass * (ctx.beat ? 1.3 : 3) + (ctx.kc > 1 ? mid * ctx.kc * 1.3 : 0);
    // nicht zu viel von den Songs überspringen – Loops dürfen früher aussteigen (Refrain-Loop am meisten)
    cost += (Math.max(0, tailA - 15) / 25) * 2 * (def?.hook ? 0.15 : def ? 0.55 : 1) + (Math.max(0, sB - 25) / 25) * 2 * (dropHit && !ctx.beat ? 0.4 : 1);
    if (!def) cost += Math.max(0, outroA - 0.9) * 1.2; // ohne Loop besser im Outro aussteigen
    if (ctx.beat) cost += (1 - A.phrase[iA]) * 0.9 + (1 - B.phrase[iB]) * 0.9 + (bars === 4 ? 0.35 : 0);
    cost += loopCost;
    cost += lostA * 0.2 + lostB * 0.2;
    if (ctx.beat) {
      // starke Tempo-Anpassung hört man am Gesang – je länger der Übergang, desto mehr
      if (ctx.stretch > 3) cost += (ctx.stretch - 3) * (D / 30) * 0.5;
    } else {
      cost += (Math.max(0, tailA - 6) / 20) * 1.5;                              // ohne Takt nah am Liedende aussteigen
      if (sB > 3) cost += (Math.min(sB, 30) / 30) * (dropHit ? 0.5 : 1.2);        // und das neue Lied möglichst von vorn
      cost += Math.max(0, D - 4) * 0.15 * Math.min(1, outroA) * Math.min(1, startEnB); // zwei volle Rhythmen ohne Takt nur kurz mischen
    }
    if (dropHit && (ctx.beat || midSentenceB < 0.3)) cost -= ctx.beat ? (def?.build ? 1.7 : 1.0) : 1.2;
    // Längen-Vorliebe (deine Einstellung + gelernte Länge)
    const lenUnits = ctx.beat ? Math.log2(bars / 4) : Math.log2(D / 2);
    cost += (LEN_BIAS[state.lenPref] ?? 0) * lenUnits;
    if (ctx.prefBars) cost += Math.abs(Math.log2(bars) - Math.log2(ctx.prefBars)) * 0.2;
    cost -= crowdBonus;
    cost += ctx.base;
    return { cost, iA, iB, sA, sB, D, bars, endA, endB, vo, both, bass, mid, cutA, midSentenceB, crowd: crowdBonus, loopId, tailA, dropHit, startEnB, introBass, lostA, lostB };
  }

  // sucht den besten Übergang für ein Song-Paar (coarse = schneller Durchlauf für die Reihenfolge)
  function pairEval(A, B, opt = {}) {
    if (!A?.ok || !B?.ok) return null;
    // Spotify gleicht das Tempo nur direkt an (kein halbes/doppeltes Tempo), etwa bis ±8 %
    const bm = { pct: (Math.abs(A.bpm - B.bpm) / A.bpm) * 100, ratio: 1 };
    const beat = opt.beat ?? bm.pct <= 8;
    const speedB = opt.speedB ?? (beat ? A.bpm / B.bpm : 1);
    const kc = camCost(A.cam, B.cam);
    const ctx = {
      beat, speedB, kc, pct: bm.pct, prefBars: opt.prefBars, echoOk: true, stretch: beat ? Math.abs(1 - speedB) * 100 : 0,
      base: (beat ? bm.pct * 0.08 : 2.5 + Math.min(bm.pct, 40) * 0.03) + kc * 0.45,
    };
    const maxD = maxLenMs / 1000 - 0.5;
    const barsList = opt.bars ? [opt.bars] : beat ? [4, 8, 16, 32] : [2, 3, 4, 6, 8];
    const loops = beat && !opt.coarse && opt.loops !== false ? (opt.loopId != null ? [opt.loopId] : AUTO_LOOPS) : [beat ? opt.loopId || 0 : 0];
    const step = opt.coarse ? 2 : 1;
    const drops = B.dropIdx || [];
    // Festpunkte (opt.ancA / opt.ancB = { t, end }): die Stelle im alten bzw. neuen Lied, an der sich der Übergang festhält.
    // end = der Übergang soll dort enden, sonst dort beginnen. Abweichung kostet je Takt 10 (mehr, als die Regeln je ausgleichen) – alles Übrige bleibt frei.
    const ancTarget = (anc, D, sp) => (anc.end ? anc.t - D * sp : anc.t);
    const ancPen = (c) =>
      (opt.ancA ? (Math.abs(c.sA - ancTarget(opt.ancA, c.D, 1)) / A.barLen) * 10 : 0) + (opt.ancB ? (Math.abs(c.sB - ancTarget(opt.ancB, c.D, speedB)) / B.barLen) * 10 : 0);
    const nearIdx = (S, tm) => { let b = 0; for (let i = 1; i < S.downbeats.length; i++) if (Math.abs(S.downbeats[i] - tm) < Math.abs(S.downbeats[b] - tm)) b = i; return [b - 1, b, b + 1].filter((i) => i >= 0 && i < S.downbeats.length); };
    const pick = (c) => {
      if (!c) return;
      c.sel = c.cost + ancPen(c);
      if (!best || c.sel < best.sel) best = c;
    };
    let best = null;
    for (const bars of barsList) {
      if ((beat ? bars * A.barLen : bars) > maxD) continue;
      // Einstiege: übliche Punkte + so, dass der Drop des neuen Songs genau am Ende des Übergangs kommt
      const Dn = beat ? bars * A.barLen : bars;
      const ins = opt.ancB ? nearIdx(B, ancTarget(opt.ancB, Dn, speedB)) : [...new Set([...B.inIdx, ...(beat ? drops.map((k) => k - bars).filter((i) => i >= 0) : drops)])];
      for (const lp of loops) {
        const outs = opt.ancA ? nearIdx(A, ancTarget(opt.ancA, Dn, 1)) : LOOP_DEF[lp]?.hook ? A.hookIdx || [] : A.outIdx;
        for (let a = 0; a < outs.length; a += opt.ancA ? 1 : step)
          for (let b = 0; b < ins.length; b += opt.ancB ? 1 : step) {
            pick(evalCand(A, B, outs[a], ins[b], bars, ctx, lp));
          }
      }
    }
    if (!best && opt.loopId) return pairEval(A, B, { ...opt, loopId: 0 }); // gewählter Loop passt hier nicht
    if (best && !opt.coarse) {
      // Feinsuche: jeden Takt rund um den besten Kandidaten prüfen
      const base = best, fr = state.depth >= 180 ? 8 : 4;
      for (const bars of barsList)
        for (let da = -fr; da <= fr; da++)
          for (let db = -fr; db <= fr; db++) {
            const iA = base.iA + da, iB = base.iB + db;
            if (iA < 0 || iB < 0 || iA >= A.downbeats.length || iB >= B.downbeats.length) continue;
            if ((beat ? bars * A.barLen : bars) > maxD) continue;
            pick(evalCand(A, B, iA, iB, bars, ctx, base.loopId));
          }
    }
    if (best) Object.assign(best, { beat, speedB, kc, bpmPct: bm.pct });
    return best;
  }

  // Festpunkte zur Auswahl in der Oberfläche: markante Stellen des alten (out) bzw. neuen Lieds (in)
  function anchorOptions(S, side, beat) {
    if (!S?.ok) return [];
    const L = [], add = (label, t, end, kind) => { if (t >= 0 && t <= S.dur && !L.some((x) => Math.abs(x.t - t) < 2.5 && x.end === end)) L.push({ label, t: Math.round(t * 10) / 10, end, kind }); };
    const top = (types) => S.points.filter((q) => types.includes(q.type)).sort((x, y) => y.w - x.w).slice(0, 3).sort((x, y) => x.t - y.t);
    if (side === "out") {
      add("Liedende", S.dur - 0.5, 1, "ende");
      (S.hookIdx || []).map((i) => S.downbeats[i] + 8 * S.barLen).filter((t) => t > S.dur * 0.45).sort((x, y) => y - x).slice(0, 2).reverse().forEach((t) => add("nach Refrain " + fmtTime(t), t, 0, "refrain"));
      let lastVoc = 0; for (let t = S.dur * 0.5; t < S.dur; t += 0.5) if (at(S.voc, t) > 0.5) lastVoc = t;
      if (S.hasVoc && lastVoc && lastVoc < S.dur - 6) add("nach letztem Gesang " + fmtTime(lastVoc + 1), lastVoc + 1, 0, "gesangAus");
      top([1]).forEach((q) => add("beliebter Ausstieg " + fmtTime(q.t), q.t, 0, "beliebtAus"));
    } else {
      add("Liedanfang", 0, 0, "anfang");
      (S.drops || []).filter((t) => t < 75).slice(0, 2).forEach((t) => add("Drop " + fmtTime(t), t, beat ? 1 : 0, "drop"));
      let first = -1; for (let t = 0; t < S.dur * 0.5; t += 0.5) if (at(S.voc, t) > 0.5) { first = t; break; }
      if (S.hasVoc && first > 4) add("vor erstem Gesang " + fmtTime(first), beat ? first : Math.max(0, first - 2), beat ? 1 : 0, "gesangEin");
      top([3]).forEach((q) => add("beliebter Einstieg " + fmtTime(q.t), q.t, 0, "beliebtEin"));
    }
    return L;
  }

  // Effekt und Loop passend zur Situation
  function chooseFxLoop(c, a, b) {
    const de = (b.feat?.energy ?? 0.5) - (a.feat?.energy ?? 0.5);
    const eA = a.feat?.energy ?? 0.5;
    let fx = 0, loop = c.loopId || 0;
    if (!c.beat) {
      // Tempo passt nicht: Echo-/Hall-Out statt einfachem Ausblenden
      fx = c.cutA > 0.25 ? 11 : eA >= 0.5 ? 5 : 3;
    } else if (!loop) {
      if (c.cutA > 0.3) fx = 11; // abgeschnittenen Satz mit Echo ausklingen lassen
      else if (de < -0.2) fx = 3; // sanft mit Hall in einen ruhigeren Song
      if ((c.dropHit || de > 0.2) && c.bars >= 8 && c.cutA < 0.2 && meanOf(b.ana.en, c.endB - 2, c.endB + 2) > (b.ana.enMean || 0.3) * 1.1) loop = 5; // Aufbau vor dem Einsatz
    }
    return { fxId: fx, loopStyle: loop };
  }

  // Ersatzbewertung, wenn Spotify für einen Song keine Analyse-Daten hat
  function fallbackCost(a, b) {
    const fa = a.feat || {}, fb = b.feat || {};
    return 4 + keyCost(fa, fb) * 0.8 + Math.min(bpmDiff(fa, fb).pct, 15) * 0.2;
  }

  // ---------------------------------------------------------------------------
  // Lernen aus echten Mixen (k-nächste-Nachbarn)
  // ---------------------------------------------------------------------------
  function pairVec(fa, fb, beat) {
    return { kc: keyCost(fa, fb), bpm: Math.min(bpmDiff(fa, fb).pct, 15), de: (fb.energy ?? 0.5) - (fa.energy ?? 0.5), ea: fa.energy ?? 0.5, eb: fb.energy ?? 0.5, beat: beat ? 1 : 0 };
  }
  const vecDist = (a, b) =>
    Math.abs(a.kc - b.kc) / 2 + Math.abs(a.bpm - b.bpm) / 5 + Math.abs(a.de - b.de) * 3 + Math.abs(a.ea - b.ea) * 1.5 + Math.abs(a.eb - b.eb) + Math.abs(a.beat - b.beat) * 2;

  let profile = store("profile") || { samples: [], updated: null };

  function weightedMedian(vals) {
    const v = vals.slice().sort((a, b) => a[0] - b[0]);
    const total = v.reduce((s, x) => s + x[1], 0);
    let acc = 0;
    for (const [val, w] of v) if ((acc += w) >= total / 2) return val;
    return v.length ? v[v.length - 1][0] : 0;
  }

  function predict(x) {
    const S = profile.samples;
    if (S.length < 6) return null;
    const nn = S.map((s) => ({ s, d: vecDist(x, s.x) })).sort((a, b) => a.d - b.d).slice(0, 9);
    const votes = new Map();
    let total = 0;
    for (const { s, d } of nn) {
      const w = s.w / (0.3 + d);
      votes.set(s.preset.id, (votes.get(s.preset.id) || 0) + w);
      total += w;
    }
    const bars = weightedMedian(nn.map(({ s, d }) => [s.bars, s.w / (0.3 + d)]));
    const objs = new Map();
    for (const { s } of nn) if (!objs.has(s.preset.id)) objs.set(s.preset.id, s.preset);
    return { votes, total, bars: [4, 8, 16, 32].reduce((p, c) => (Math.abs(c - bars) < Math.abs(p - bars) ? c : p), 8), objs, near: nn[0].d };
  }

  // wählt die Vorlage passend zur Situation – Regeln + gelernte Vorlieben
  function choosePreset(c, A, B, a, b, pred, recent = []) {
    const de = (b.feat?.energy ?? 0.5) - (a.feat?.energy ?? 0.5);
    const score = new Map();
    const add = (id, v) => score.set(id, (score.get(id) || 0) + v);
    if (c.beat) {
      add(2, 1 + (c.bass > 0.3 ? 0.4 : 0));
      add(4, 0.9 + (Math.abs(de) < 0.1 ? 0.3 : 0));
      add(17, 0.55 + (c.bars >= 16 ? 0.45 : 0));
      add(3, 0.5 + (de > 0.1 ? 0.8 : 0));
      add(21, 0.2 + (de > 0.25 ? 0.9 : 0));
      add(22, 0.2 + (de < -0.15 ? 0.8 : 0));
      add(19, 0.45 + c.vo * 2.5 + (c.kc > 1 ? 0.3 : 0));
      add(10, 0.35 + c.vo * 2 + (c.kc > 1 ? 0.2 : 0));
      // besondere Übergänge – nur wenn die zwei Songs dafür gemacht sind
      if (c.dropHit && de > -0.15) { add(13, 1.35 + (LOOP_DEF[c.loopId]?.build || c.loopId === 5 ? 0.5 : 0)); add(21, 0.5); }
      if (c.cutA > 0.3) add(6, 0.75 + c.cutA);
      if (c.kc > 1.2 && c.mid > 0.35) add(7, 0.8 + c.mid);
      if (c.bars >= 16 && c.introBass < 0.3) add(16, 1.2);
      if (LOOP_DEF[c.loopId]?.hook) { add(18, 1.4); add(19, 0.4); }
      if (!c.loopId && !c.dropHit && c.bars <= 8 && c.startEnB > 1.15 && de > 0.08) add(15, 1.5);
    } else {
      // Ohne Takt ist die reine Ausblende nur der Notnagel: Jede Vorlage mit eigenem Charakter hat einen Grundwert,
      // die Situation (Energie, Einstieg des neuen Lieds, abgeschnittener Gesang) hebt die passende hervor.
      const strong = c.startEnB > 1.1, soft = c.startEnB < 0.7;
      add(1, 0.8);
      add(20, 0.75 + (de < 0 ? 0.3 : 0));
      add(8, 0.75 + c.cutA * 1.5 + (soft ? 0.2 : 0));
      add(22, 0.45 + (de < -0.2 ? 0.6 : 0));
      add(11, 0.3 + (de > 0.15 ? 0.8 : 0) + (c.cutA < 0.2 ? 0.2 : 0) + (strong ? 0.2 : 0));
      add(15, 0.65 + (strong ? 0.55 : soft ? -0.3 : 0) + (c.cutA > 0.2 ? 0.35 : 0)); // Echo-Schnitt: am besten in einen kräftigen Einstieg
      add(12, 0.55 + (de < -0.25 || c.startEnB < 0.55 ? 0.75 : 0) + (strong ? -0.2 : 0)); // Hall-Schnitt: am besten in ein ruhigeres Lied
      add(9, 0.4 + (soft ? 0.5 : 0) + (soft && (a.feat?.energy ?? 0.5) > 0.6 ? 0.4 : 0)); // Filter-Einblende in ein leises Intro
      if (c.dropHit && de > -0.15) add(13, 1.6); // Riser-Schnitt direkt in den Drop
      else if (de > 0.15 && strong) { add(13, 0.9); add(14, 0.8); } // Spannung aufbauen, wenn es deutlich kräftiger weitergeht
    }
    const allowed = c.beat ? BEAT_PRESETS : NOBEAT_PRESETS;
    if (c.loopId) { add(2, 0.3); add(4, 0.3); } // Loop + Bass-Wechsel klingt sauber
    for (const id of [1, 2, 4, 20]) add(id, -0.35); // reine Lautstärke-Blenden nur, wenn nichts anderes besser passt
    // Abwechslung: Die Vorlagen der letzten drei Übergänge kosten am meisten (der direkte Vorgänger am stärksten),
    // dazu kostet jede Vorlage umso mehr, je größer ihr Anteil an der bisherigen Liste schon ist.
    recent.slice(-3).reverse().forEach((id, k) => add(id, -[0.55, 0.35, 0.2][k]));
    if (recent.length >= 6) {
      const cnt = new Map(); for (const id of recent) cnt.set(id, (cnt.get(id) || 0) + 1);
      for (const [id, n] of cnt) add(id, -Math.max(0, n / recent.length - 0.1) * 2.5);
    }
    if (pred && pred.near < 3)
      for (const [id, v] of pred.votes) if (allowed.includes(id)) add(id, (v / pred.total) * ([1, 2, 4, 20].includes(id) ? 0.5 : 1.8)); // gelernte Vorliebe; reine Blenden zählen wenig, sonst gewinnt immer die Ausblende
    const [id] = [...score.entries()].filter(([k]) => allowed.includes(k)).sort((x, y) => y[1] - x[1])[0];
    const obj = pred?.objs.get(id);
    return { presetId: id, presetObj: obj ? clone(obj) : null, learned: !!(pred && pred.near < 3 && pred.votes.has(id)) };
  }

  // ---------------------------------------------------------------------------
  // Reihenfolge nach echter Übergangsqualität optimieren
  // ---------------------------------------------------------------------------
  function arcCost(seq) {
    // Energieverlauf (aus Spotifys Audio-Merkmalen) + gleicher Künstler direkt hintereinander
    let c = 0;
    const n = seq.length;
    for (let i = 0; i < n - 1; i++) {
      const a = seq[i], b = seq[i + 1];
      const de = (b.feat?.energy ?? 0.5) - (a.feat?.energy ?? 0.5);
      c += Math.abs(de) * 1.5;
      if (state.energyMode === "rise") {
        if (i < n * 0.8 && de < -0.05) c += -de * 3;
        if (i >= n * 0.85 && de > 0.1) c += de * 1.5;
      } else if (state.energyMode === "steady") c += Math.abs(de) * 2;
      if (artistKey(a) && artistKey(a) === artistKey(b)) c += 1.5;
    }
    return c;
  }

  // cons.blocks: Gruppen von Songs (Indizes), die in dieser Reihenfolge zusammenbleiben müssen
  // cons.pinned: Map Song-Index -> Position, an der der Song bleiben soll
  // cons.initial: Ausgangsreihenfolge der Gruppen (z. B. bisherige Reihenfolge der Playlist)
  // cons.real: [i][j] echte Kosten einzelner Paare (ersetzen die Schätzung)
  async function optimizeMix(tracks, seconds, onProgress, cons = {}) {
    const n = tracks.length;
    const M = Array.from({ length: n }, () => new Float64Array(n));
    let done = 0;
    const total = n * (n - 1);
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        if (i === j) continue;
        const c = pairEval(tracks[i].ana, tracks[j].ana, { coarse: !(seconds >= 180 && n <= 60) });
        const real = cons.real?.[i]?.[j]; // echte Plan-Kosten (mit Spotifys Vorlage), wo schon berechnet
        if (real != null) { M[i][j] = real; done++; continue; }
        M[i][j] = (cons.real ? 0.8 : 0) + (c ? c.cost : fallbackCost(tracks[i], tracks[j])) + (c && !c.beat ? (state.bpmMode === "strict" ? 4 : state.bpmMode === "prefer" ? 1.5 : 0) : 0); // prefer: ohne Schalter in der Oberfläche
        done++;
      }
      onProgress?.(`Bewerte alle möglichen Übergänge … ${Math.round((done / total) * 100)} %`);
      await sleep(0);
    }
    const units = cons.blocks?.length ? cons.blocks : tracks.map((_, i) => [i]);
    const pinned = cons.pinned || new Map();
    const U = units.length;
    const expand = (p) => p.flatMap((u) => units[u]);
    const cost = (p) => {
      const seq = expand(p);
      let c = 0;
      for (let k = 0; k < seq.length - 1; k++) c += M[seq[k]][seq[k + 1]];
      if (pinned.size)
        for (let pos = 0; pos < seq.length; pos++) {
          const tgt = pinned.get(seq[pos]);
          if (tgt != null && tgt !== pos) c += 30 + Math.abs(pos - tgt) * 10;
        }
      return c + arcCost(seq.map((k) => tracks[k]));
    };
    const improve = (p) => {
      let best = cost(p), better = true;
      while (better) {
        better = false;
        for (let i = 0; i < U - 1; i++)
          for (let j = i + 1; j < U; j++) {
            const q = p.slice(0, i).concat(p.slice(i, j + 1).reverse(), p.slice(j + 1)); // 2-opt
            const cq = cost(q);
            if (cq + 1e-9 < best) { p = q; best = cq; better = true; continue; }
            const r = p.slice(); // Or-opt
            const [x] = r.splice(i, 1);
            r.splice(j, 0, x);
            const cr = cost(r);
            if (cr + 1e-9 < best) { p = r; best = cr; better = true; }
          }
      }
      return [p, best];
    };
    const first = (u) => units[u][0], last = (u) => units[u][units[u].length - 1];
    const idx = [...Array(U).keys()];
    const starts = [];
    if (cons.initial) starts.push(cons.initial.slice());
    const byEnergy = idx.slice().sort((a, b) => (tracks[first(a)].feat?.energy ?? 0.5) - (tracks[first(b)].feat?.energy ?? 0.5));
    for (const s of byEnergy.slice(0, Math.min(U, 5))) {
      const p = [s], left = new Set(idx.filter((k) => k !== s));
      while (left.size) {
        const l = last(p[p.length - 1]);
        let nb = -1, nc = Infinity;
        for (const k of left) if (M[l][first(k)] < nc) { nc = M[l][first(k)]; nb = k; }
        p.push(nb);
        left.delete(nb);
      }
      starts.push(p);
    }
    let bestP = null, bestC = Infinity;
    for (const s of starts) {
      const [q, c] = improve(s);
      if (c < bestC) { bestC = c; bestP = q; }
      await sleep(0);
    }
    // Iterierte lokale Suche: zufällig stören, wieder verbessern – solange Zeit ist
    const t0 = Date.now();
    let cur = bestP, curC = bestC, rounds = 0;
    while (Date.now() - t0 < seconds * 1000 && U > 4) {
      const p = cur.slice();
      const k = 2 + Math.floor(Math.random() * 3);
      for (let s = 0; s < k; s++) {
        const i = Math.floor(Math.random() * U), j = Math.floor(Math.random() * U);
        [p[i], p[j]] = [p[j], p[i]];
      }
      const [q, c] = improve(p);
      if (c < curC || Math.random() < 0.05) { cur = q; curC = c; }
      if (c < bestC) { bestC = c; bestP = q; }
      if (++rounds % 3 === 0) {
        onProgress?.(`Suche die beste Reihenfolge … ${Math.min(100, Math.round(((Date.now() - t0) / (seconds * 1000)) * 100))} %`);
        await sleep(0);
      }
    }
    return expand(bestP).map((k) => tracks[k]);
  }

  // ---------------------------------------------------------------------------
  // Plan für die finalen Übergänge (mit Spotifys Vorlage als Grundlage)
  // ---------------------------------------------------------------------------
  const tmplCache = new Map(), rawCache = new Map();
  // noBeat: Vorlage ohne Taktangleich (Spotifys eigene, sonst aus der taktgenauen abgeleitet)
  async function templateFor(a, b, noBeat) {
    const k = a.uri + "|" + b.uri;
    if (noBeat) {
      const t = await templateFor(a, b), au = rawCache.get(k);
      const src = au?.overlap && au.overlap.isBeatmatched === false ? au : t;
      if (!src?.overlap || src.overlap.isBeatmatched === false) return src?.overlap ? src : null;
      const n = clone(src);
      Object.assign(n.overlap, { isBeatmatched: false, speedA: 1, speedB: 1, durationBars: 0 });
      return n;
    }
    if (!tmplCache.has(k)) {
      const r = await safe(() => MIX.getAutoTransitionCandidatesForTrackPair(a.uri, b.uri));
      let t = r?.autoTransition?.overlap?.isBeatmatched ? r.autoTransition : r?.beatmatchedCandidate || r?.autoTransition || null;
      if (!t) t = await safe(() => MIX.getAutoTransitionForTrackPair(a.uri, b.uri));
      tmplCache.set(k, t);
      rawCache.set(k, r?.autoTransition || null);
    }
    return tmplCache.get(k);
  }
  const autoFor = templateFor;
  let maxLenMs = 35000;
  safe(async () => (maxLenMs = (await MIX.getMaxTransitionLength()) || 35000));

  async function planPair(a, b, overrides = {}, recent = []) {
    let tmpl = await templateFor(a, b);
    const A = a.ana, B = b.ana;
    let beat = tmpl?.overlap ? tmpl.overlap.isBeatmatched !== false : !!(A?.bpm && B?.bpm && Math.abs(A.bpm - B.bpm) / A.bpm <= 0.08);
    const x = pairVec(a.feat || {}, b.feat || {}, beat);
    const pred = predict(x);
    const anc = { a: overrides.ancA, b: overrides.ancB };
    const run = (bt, tp, bars) => pairEval(A, B, {
      ancA: anc.a, ancB: anc.b,
      beat: bt,
      speedB: bt && tp?.overlap?.speedB ? tp.overlap.speedB : bt ? undefined : 1,
      bars,
      loopId: overrides.loopStyle != null ? (LOOP_DEF[overrides.loopStyle] ? overrides.loopStyle : 0) : undefined,
      prefBars: bt && pred && pred.near < 3 ? pred.bars : undefined,
    });
    let c = run(beat, tmpl, overrides.bars);
    if (!c && (anc.a || anc.b)) { anc.a = anc.b = undefined; c = run(beat, tmpl, overrides.bars); } // Festpunkt hier nicht möglich (z. B. zu nah am Liedende): frei planen
    // Spotifys "taktgenauer" Kandidat trifft das Tempo manchmal gar nicht (off) oder nur mit starker Dehnung:
    // dann auch ohne Takt rechnen und das Bessere nehmen
    const spT = beat ? tmpl?.overlap?.speedB || 1 : 1;
    const off = beat && A?.bpm && B?.bpm ? Math.abs((B.bpm * spT) / A.bpm - 1) : 0;
    const weak = beat && c && c.cost > 4.4; // taktgenau, aber schlecht bewertet: ohne Takt nur nehmen, wenn es klar besser ist
    if (beat && (off > 0.03 || Math.abs(spT - 1) > 0.085 || weak)) {
      const t2 = await templateFor(a, b, true);
      const c2 = t2 ? run(false, t2, overrides.bars ? Math.min(8, overrides.bars) : undefined) : null;
      if (c2 && (off > 0.03 || !c || c2.cost < c.cost - (off > 0.03 || Math.abs(spT - 1) > 0.085 ? 0 : 1))) { c = c2; tmpl = t2; beat = false; }
    }
    if (c && !beat && overrides.bars > 8) c = run(beat, tmpl, 8) || c; // ohne Takt höchstens 8 Sekunden
    const p = { tmpl, cand: c, beat, userPreset: overrides.presetId != null, ancA: anc.a, ancB: anc.b };
    if (c) {
      Object.assign(p, choosePreset(c, A, B, a, b, pred, recent));
      Object.assign(p, chooseFxLoop(c, a, b));
      p.quality = clamp(Math.round(100 - Math.max(0, c.cost) * 9), 3, 100);
    } else {
      p.presetId = beat ? 2 : 1;
      p.presetObj = null;
      p.quality = 40;
    }
    if (overrides.presetId != null) {
      p.presetId = overrides.presetId;
      if (p.presetObj?.id !== p.presetId) p.presetObj = null;
    }
    if (overrides.fxId != null) { p.fxId = overrides.fxId; p.userFx = true; }
    if (overrides.loopStyle != null) { p.loopStyle = overrides.loopStyle; p.userFx = true; }
    p.fxId ??= 0;
    p.loopStyle ??= 0;
    if (!p.userFx && [15, 12, 6, 14].includes(p.presetId)) p.fxId = 0; // Vorlage bringt Echo/Hall schon mit
    p.special = specialNote(p);
    p.vol = await vocalVolume(p, A, B);
    return p;
  }

  // Übergang an Position i planen – behaltene Übergänge (🔗) bleiben unverändert
  async function planAt(i, overrides = {}, recent = []) {
    const a = state.ordered[i], b = state.ordered[i + 1];
    if (isKept(a, b) && state.src) {
      const orig = a.hasCustom
        ? await safe(() => MIX.getCustomTransitionForTrackPair(state.src.uri, a.uri, b.uri, { trackAUid: a.uid, trackBUid: b.uid }))
        : null;
      return { kept: true, orig };
    }
    return planPair(a, b, overrides, recent);
  }

  async function planAll(onProgress) {
    const o = state.ordered;
    const plan = new Array(Math.max(0, o.length - 1));
    await pool(Array.from({ length: plan.length }, (_, i) => i), 4, (i) => (isKept(o[i], o[i + 1]) ? null : templateFor(o[i], o[i + 1])));
    for (let i = 0; i < plan.length; i++) {
      const recent = plan.slice(0, i).map((x) => x.presetId).filter(Boolean); // ganze bisherige Liste: für die Abwechslung
      plan[i] = await planAt(i, {}, recent);
      onProgress?.(i + 1, plan.length);
      if (i % 3 === 2) await sleep(0);
    }
    state.plan = plan;
  }

  // Festpunkte automatisch wählen: Je Übergang werden alle angebotenen Festpunkte durchgeplant. Genommen wird ein markanter
  // Punkt (Drop, Refrain, Gesangsgrenze …), wenn der Übergang damit höchstens ANC_TOL Punkte schlechter ist als frei geplant –
  // und möglichst ein anderer als bei den Übergängen davor, damit nicht alle gleich ablaufen. Von dir gesetzte Punkte bleiben.
  const ANC_BONUS = { drop: 6, refrain: 5, gesangEin: 4, gesangAus: 4, beliebtEin: 2, beliebtAus: 2, anfang: 0, ende: 0 };
  const ANC_TOL = 5;
  async function autoAnchors(onProgress) {
    const o = state.ordered, plan = state.plan;
    let n = 0;
    for (let i = 0; i < plan.length; i++) {
      onProgress?.(i + 1, plan.length);
      const p = plan[i], a = o[i], b = o[i + 1];
      if (!p?.cand || p.kept || ((p.ancA || p.ancB) && !p.ancAuto) || !a.ana?.ok || !b.ana?.ok) continue;
      const recent = plan.slice(0, i).map((x) => x?.presetId).filter(Boolean);
      const seen = plan.slice(Math.max(0, i - 2), i).flatMap((x) => x?.ancKinds || []);
      const base = p.ancAuto ? await planPair(a, b, {}, recent) : p; // Vergleich immer mit dem frei geplanten Übergang
      if (!base.cand) continue;
      const score = (q, kinds) => q.quality + kinds.reduce((s, k) => s + (ANC_BONUS[k] || 0) - (seen.includes(k) ? 5 : 0), 0);
      let best = base, bestS = base.quality, bestK = [];
      const tryIt = async (ov, kinds) => {
        const q = await planPair(a, b, ov, recent);
        if (!q.cand || q.beat !== base.beat || q.quality < Math.max(50, base.quality - ANC_TOL)) return null;
        const s = score(q, kinds);
        if (s > bestS + 0.5) { best = q; bestS = s; bestK = kinds; }
        return q;
      };
      const outs = anchorOptions(a.ana, "out", base.beat), ins = anchorOptions(b.ana, "in", base.beat);
      let bo = null, bi = null, so = -1e9, si = -1e9;
      for (const x of outs) { const q = await tryIt({ ancA: { t: x.t, end: x.end } }, [x.kind]); if (q && score(q, [x.kind]) > so) { so = score(q, [x.kind]); bo = x; } }
      for (const x of ins) { const q = await tryIt({ ancB: { t: x.t, end: x.end } }, [x.kind]); if (q && score(q, [x.kind]) > si) { si = score(q, [x.kind]); bi = x; } }
      if (bo && bi) await tryIt({ ancA: { t: bo.t, end: bo.end }, ancB: { t: bi.t, end: bi.end } }, [bo.kind, bi.kind]);
      best.ancAuto = best !== base; best.ancKinds = bestK;
      if (best !== p) plan[i] = best;
      if (best.ancAuto) n++;
      if (i % 2 === 1) await sleep(0);
    }
    return n;
  }

  // fertiger Übergang im Format von Spotifys Mix
  function compose(p) {
    if (!p?.tmpl?.overlap) return null;
    const tr = clone(p.tmpl);
    const o = tr.overlap;
    const c = p.cand;
    if (c) {
      o.startAMs = Math.round(c.sA * 1000);
      o.startBMs = Math.round(c.sB * 1000);
      o.durationMs = Math.round(Math.min(c.D * 1000, maxLenMs));
      o.durationBars = p.beat ? c.bars : 0;
    }
    tr.preset = p.presetObj && p.presetObj.id === p.presetId ? clone(p.presetObj) : { id: p.presetId, type: 0 };
    if (p.fxId || p.userFx) {
      tr.preset.fxStyleOverride = { id: p.fxId || 0 };
      delete tr.preset.fxOutCurveOverrides;
      delete tr.preset.fxInCurveOverrides;
    }
    if (p.loopStyle || p.userFx) {
      const def = LOOP_DEF[p.loopStyle];
      tr.preset.loopingStyleOverride = { id: def?.style ?? (p.loopStyle || 0) };
      if (def?.style) tr.preset.loopingOutBlocksOverride = { blocks: def.blocks.map((b) => ({ type: 1, ...b })) };
      else delete tr.preset.loopingOutBlocksOverride;
    }
    if (p.vol) {
      tr.preset.volumeOutCurveOverride = clone(p.vol.out);
      tr.preset.volumeInCurveOverride = clone(p.vol.in);
    }
    tr.isOverlapOverride = true;
    tr.isPresetIdOverride = true;
    return tr;
  }

  async function learn(includePublic, onProgress) {
    const written = store("written") || {};
    const lists = [];
    const root = await P.RootlistAPI.getContents();
    const walk = (arr) => arr.forEach((i) => (i.type === "folder" ? walk(i.items || []) : i.type === "playlist" && lists.push({ uri: i.uri, own: i.owner?.username === P.username })));
    walk(root.items || []);
    if (includePublic) {
      for (const term of ["spotify mixed playlist", "spotify mix transitions", "dj mix playlist mixed"]) {
        const r = await safe(() => search(term, 15));
        (r?.playlists || []).forEach((p) => !lists.some((l) => l.uri === p.uri) && lists.push({ uri: p.uri, own: false }));
      }
    }
    const pairs = [];
    for (const [li, l] of lists.slice(0, 120).entries()) {
      onProgress?.(`Durchsuche Playlists … ${li + 1}/${Math.min(lists.length, 120)}`);
      const c = await safe(() => P.PlaylistAPI.getContents(l.uri));
      const items = c?.items || [];
      for (let i = 0; i < items.length - 1; i++)
        if (items[i].formatListAttributes?.[RECIPE] && items[i + 1]?.uri?.startsWith("spotify:track:"))
          pairs.push({ l, a: items[i], b: items[i + 1] });
      if (pairs.length >= 1500) break;
    }
    const samples = [];
    let done = 0;
    await pool(pairs, 6, async ({ l, a, b }) => {
      onProgress?.(`Lerne aus echten Übergängen … ${++done}/${pairs.length}`);
      const custom = await safe(() => MIX.getCustomTransitionForTrackPair(l.uri, a.uri, b.uri, { trackAUid: a.uid, trackBUid: b.uid }));
      const o = custom?.overlap;
      if (!o || !custom.preset) return;
      const key = `${l.uri}|${a.uid}`;
      let w = l.own ? 2 : 1;
      if (written[key]) {
        if (written[key] === `${custom.preset.id}|${o.durationBars}|${o.startAMs}`) return; // unverändert von uns – nichts zu lernen
        w = 3; // du hast unseren Vorschlag korrigiert
      }
      const ta = trackFromItem(a), tb = trackFromItem(b);
      if (!ta || !tb) return;
      const [fa, fb] = [await features(ta), await features(tb)];
      const barA = 240000 / ((o.bpmA || fa.bpm || 120) * (o.speedA || 1));
      samples.push({
        x: pairVec(fa, fb, o.isBeatmatched),
        preset: clone(custom.preset),
        bars: o.durationBars || Math.max(1, Math.round(o.durationMs / barA)),
        w,
        own: l.own,
      });
    });
    profile = { samples, updated: new Date().toISOString() };
    store("profile", profile);
    return profile;
  }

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

  // ---------------------------------------------------------------------------
  // Neue Songs beobachten (läuft, solange Spotify offen ist)
  // ---------------------------------------------------------------------------
  let checking = false;
  async function insertTrack(uri, t) {
    const items = await playlistItems(uri);
    const tracks = itemsToTracks(items);
    if (tracks.some((x) => x.uri === t.uri)) return false;
    const all = [...tracks, t];
    await pool(all, 6, (x) => features(x));
    await analyzeTracks(all);
    const g = bestGap(tracks, t);
    await addAndAssign(uri, [t], g === 0 ? { before: "start" } : { after: { uid: tracks[g - 1].uid } });
    if (!t.uid) return false;
    if (tracks.some((x) => x.hasAttr)) {
      const jobs = [];
      for (const [a, b] of [[tracks[g - 1], t], [t, tracks[g]]]) {
        if (!a || !b) continue;
        const p = await planPair(a, b);
        const tr = compose(p);
        if (tr) jobs.push({ a, b, tr, prev: p.tmpl });
      }
      if (jobs.length) await writeAll(uri, jobs);
    }
    return g + 1; // Position (1-basiert)
  }

  async function checkWatches(onProgress) {
    if (checking) return 0;
    checking = true;
    let found = 0;
    try {
      const watches = store("watches") || {};
      for (const [uri, w] of Object.entries(watches)) {
        if (!w.mode || w.mode === "off") continue;
        const tracks = itemsToTracks((await safe(() => playlistItems(uri))) || []);
        if (!tracks.length) continue;
        const inPl = new Set(tracks.map((t) => t.uri));
        const seen = new Set(w.seen || []);
        const freq = new Map();
        tracks.forEach((t) => t.artists.forEach((a) => a.uri && freq.set(a.uri, (freq.get(a.uri) || 0) + 1)));
        const artists = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25).map((x) => x[0]);
        const since = Math.max(Date.now() - 21 * 864e5, (w.since || Date.now()) - 14 * 864e5);
        const fresh = [];
        for (const [k, a] of artists.entries()) {
          onProgress?.(`Prüfe „${w.name}“ … ${k + 1}/${artists.length}`);
          artistCache.delete(a);
          const info = await artistInfo(a);
          for (const rel of info.releases.filter((r) => r.date >= since)) {
            const ts = await albumTracks(rel.uri, rel.image);
            ts.filter((t) => t.artists.some((x) => x.uri === a) && !inPl.has(t.uri) && !seen.has(t.uri) && !fresh.some((f) => f.uri === t.uri)).forEach((t) => fresh.push(t));
          }
        }
        if (fresh.length) {
          const prof = await playlistProfile(tracks);
          await pool(fresh, 6, (t) => features(t));
          for (const t of fresh) {
            seen.add(t.uri);
            // neue Songs von Künstlern, die schon in der Playlist sind, bekommen einen kleinen Bonus
            if (fitDistance(t, prof) - 0.08 > prof.threshold) continue;
            found++;
            if (w.mode === "auto") {
              if (await safe(() => insertTrack(uri, t))) notify(`„${t.name}“ von ${t.artists[0]?.name} zu „${w.name}“ hinzugefügt.`);
            } else {
              const pending = store("pending") || [];
              if (!pending.some((p) => p.pl === uri && p.track.uri === t.uri)) pending.push({ pl: uri, plName: w.name, track: t, at: Date.now() });
              store("pending", pending);
            }
          }
        }
        const ws = store("watches") || {};
        if (ws[uri]) { ws[uri].seen = [...seen].slice(-3000); ws[uri].lastCheck = Date.now(); store("watches", ws); }
      }
      const pend = (store("pending") || []).length;
      updateBadge();
      if (found && pend) notify(`🎵 Neue passende Songs gefunden – im Playlist Mixer unter „Neue Songs“ bestätigen (${pend}).`);
    } finally {
      checking = false;
    }
    return found;
  }
  setTimeout(() => safe(() => checkWatches()), 90 * 1000);
  setInterval(() => safe(() => checkWatches()), 6 * 3600 * 1000);

  function setWatch(uri, name, mode) {
    const ws = store("watches") || {};
    if (mode === "off") delete ws[uri];
    else ws[uri] = { ...(ws[uri] || { since: Date.now(), seen: [] }), name, mode };
    store("watches", ws);
  }

  // ---------------------------------------------------------------------------
  // Einzelne Songs direkt einfügen/entfernen (ohne die Playlist umzusortieren)
  // ---------------------------------------------------------------------------
  // entfernt einen Song und setzt einen neuen Übergang zwischen seinen bisherigen Nachbarn
  async function removeTrackSmart(uri, t) {
    const tracks = itemsToTracks(await playlistItems(uri));
    const i = tracks.findIndex((x) => x.uid === t.uid);
    if (i < 0) return false;
    const prev = tracks[i - 1], next = tracks[i + 1];
    await P.PlaylistAPI.remove(uri, [{ uid: t.uid, uri: t.uri }]);
    if (prev && next && tracks.some((x) => x.hasAttr)) {
      await pool([prev, next], 2, (x) => features(x));
      await analyzeTracks([prev, next]);
      await sleep(800);
      const p = await planPair(prev, next);
      const tr = compose(p);
      if (tr) await writeAll(uri, [{ a: prev, b: next, tr, prev: p.tmpl }]);
    }
    return true;
  }

  // Song-/Künstler-Suche: beim Tippen erscheinen Songs und Künstler, ein Künstler klappt seine Songs auf
  function bindSongArtistSearch(input, drop, onPick) {
    let rows = [], sel = 0, timer, req = 0, artistView = null, lastQuery = "";
    const pickable = () => rows.filter((r) => r.kind === "track" || r.kind === "artist" || r.kind === "back");
    const show = () => {
      const pk = pickable();
      drop.innerHTML = rows
        .map((r) => {
          if (r.kind === "head") return `<h4>${esc(r.text)}</h4>`;
          const i = pk.indexOf(r);
          if (r.kind === "back") return `<div class="res ${i === sel ? "sel" : ""}" data-i="${i}"><div class="meta"><div>← zurück zu „${esc(lastQuery)}“</div></div></div>`;
          if (r.kind === "artist")
            return `<div class="res ${i === sel ? "sel" : ""}" data-i="${i}"><img class="cov round" src="${esc(r.a.image)}"><div class="meta"><div>${esc(r.a.name)}</div><div class="muted">Künstler · Songs anzeigen ›</div></div></div>`;
          const t = r.t;
          return `<div class="res ${i === sel ? "sel" : ""}" data-i="${i}"><img class="cov" src="${esc(t.image)}"><div class="meta"><div>${esc(t.name)}</div><div class="muted">${esc(t.artists.map((a) => a.name).join(", "))}</div></div><span class="tag">+ hinzufügen</span></div>`;
        })
        .join("");
      drop.querySelectorAll(".res").forEach((el) => el.addEventListener("mousedown", (e) => { e.preventDefault(); const i = +el.dataset.i; setTimeout(() => pick(i), 0); }));
    };
    // Schließen macht auch eine laufende Suche ungültig, sonst öffnet die späte Antwort die Liste wieder.
    const close = () => { clearTimeout(timer); req++; rows = []; show(); };
    const runSearch = async (q) => {
      const my = ++req;
      const r = await safe(() => search(q, 25));
      if (my !== req || !r) return;
      artistView = null;
      rows = [];
      if (r.tracks.length) rows.push({ kind: "head", text: "Songs" }, ...r.tracks.slice(0, 6).map((t) => ({ kind: "track", t })));
      if (r.artists.length) rows.push({ kind: "head", text: "Künstler" }, ...r.artists.slice(0, 4).map((a) => ({ kind: "artist", a })));
      if (!rows.length) rows.push({ kind: "head", text: "Nichts gefunden" });
      sel = 0;
      show();
    };
    const openArtist = async (a) => {
      const my = ++req;
      rows = [{ kind: "head", text: `Songs von ${a.name} – lädt …` }];
      show();
      const info = await artistInfo(a.uri);
      if (my !== req) return;
      artistView = a;
      rows = [{ kind: "back" }, { kind: "head", text: `Beliebte Songs von ${a.name}` }, ...info.top.slice(0, 10).map((t) => ({ kind: "track", t }))];
      sel = 1;
      show();
    };
    const pick = (i) => {
      const r = pickable()[i];
      if (!r) return;
      if (r.kind === "artist") return openArtist(r.a);
      if (r.kind === "back") return runSearch(lastQuery);
      input.value = "";
      close();
      onPick(r.t);
    };
    input.addEventListener("input", () => {
      clearTimeout(timer);
      const q = input.value.trim();
      if (q.length < 2) return close();
      lastQuery = q;
      timer = setTimeout(() => runSearch(q), 220);
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Escape") return close();
      const n = pickable().length;
      if (!n) return;
      if (e.key === "ArrowDown") { sel = (sel + 1) % n; show(); e.preventDefault(); }
      else if (e.key === "ArrowUp") { sel = (sel - 1 + n) % n; show(); e.preventDefault(); }
      else if (e.key === "Enter") { pick(sel); e.preventDefault(); }
    });
    input.addEventListener("blur", () => setTimeout(() => { if (document.activeElement !== input) close(); }, 200));
  }

  // ---------------------------------------------------------------------------
  // Vorschläge mit mehr Abwechslung: neue Künstler, andere Sprachen/Länder
  // ---------------------------------------------------------------------------
  const SUGG_MODES = {
    similar: "Ähnlich wie die Playlist",
    newartists: "Neue Künstler, gleicher Stil",
    otherlang: "Andere Sprachen/Länder, gleicher Stil",
  };
  // Künstler aus dem "Umfeld" der Playlist: ähnliche Künstler und deren ähnliche Künstler
  async function relatedCircle(topArtists, perArtist = 8, second = 5) {
    const out = new Map();
    const first = await Promise.all(topArtists.map(([uri]) => artistInfo(uri)));
    first.forEach((info, k) => info.related.slice(0, perArtist).forEach((r) => !out.has(r.uri) && out.set(r.uri, { ...r, via: topArtists[k][1].name, hop: 1 })));
    const hop1 = [...out.values()].sort(() => Math.random() - 0.5).slice(0, 12);
    const secondInfos = await Promise.all(hop1.map((r) => artistInfo(r.uri)));
    secondInfos.forEach((info, k) => info.related.slice(0, second).forEach((r) => !out.has(r.uri) && out.set(r.uri, { ...r, via: hop1[k].name, hop: 2 })));
    return [...out.values()];
  }

  // Genre aus den Playlists ablesen, in denen die Künstler entdeckt werden, und dasselbe Genre in anderen Sprachen suchen
  const LANG_OF = { DE: "de", AT: "de", CH: "de", FR: "fr", BE: "fr", GB: "en", US: "en", CA: "en", AU: "en", IE: "en", IT: "it", ES: "es", MX: "es", AR: "es", CO: "es", CL: "es", TR: "tr", NL: "nl", PL: "pl", BR: "pt", PT: "pt", SE: "sv", NO: "no", DK: "da", RU: "ru", GR: "el", RO: "ro", MA: "ar", DZ: "ar", EG: "ar", JP: "ja", KR: "ko" };
  const LANG_NAME = { de: "Deutsch", fr: "Französisch", en: "Englisch", it: "Italienisch", es: "Spanisch", tr: "Türkisch", nl: "Niederländisch", pl: "Polnisch", pt: "Portugiesisch", ko: "Koreanisch", ja: "Japanisch" };
  const GENRES = [
    [/rap(?![a-z])|hip[ -]?hop|trap|drill|modus mio|straße|street/i, "rap"],
    [/r&b|rnb|soul/i, "rnb"],
    [/techno|house|edm|dance|electro|\brave\b/i, "electronic"],
    [/indie|alternative|\balt\b/i, "indie"],
    [/rock|punk|metal/i, "rock"],
    [/schlager/i, "schlager"],
    [/pop|hits|charts/i, "pop"],
  ];
  const GENRE_QUERIES = {
    rap: { fr: "rap français", en: "uk rap", it: "rap italiano", es: "trap español", tr: "türkçe rap", nl: "nederlandse hiphop", pl: "polski rap", pt: "trap brasil", de: "deutschrap" },
    rnb: { fr: "rnb français", en: "r&b", it: "rnb italiano", es: "r&b latino", tr: "türkçe r&b", nl: "nederlandse r&b", de: "deutscher r&b" },
    electronic: { fr: "électro française", en: "uk house", it: "dance italiana", es: "electrónica española", nl: "nederlandse dance", de: "deutsche elektronische musik" },
    indie: { fr: "indie français", en: "uk indie", it: "indie italiano", es: "indie español", nl: "nederlandse indie", pl: "polski indie", de: "deutsch indie" },
    rock: { fr: "rock français", en: "uk rock", it: "rock italiano", es: "rock en español", de: "deutschrock" },
    schlager: { nl: "nederlandstalig", it: "canzoni italiane", fr: "chanson française", es: "canciones en español" },
    pop: { fr: "pop française", en: "uk pop", it: "pop italiano", es: "pop latino", tr: "türkçe pop", nl: "nederlandse pop", pl: "polski pop", ko: "k-pop", de: "deutschpop" },
  };

  async function otherLanguageCandidates(tracks, topArtists, inPl, seen) {
    const infos = await Promise.all(topArtists.map(([uri]) => artistInfo(uri)));
    const langs = new Map(), genreVotes = new Map();
    infos.forEach((i) => {
      const l = LANG_OF[i.country];
      if (l) langs.set(l, (langs.get(l) || 0) + 1);
      (i.discovered || []).forEach((name) => {
        const g = GENRES.find(([re]) => re.test(name));
        if (g) genreVotes.set(g[1], (genreVotes.get(g[1]) || 0) + 1);
      });
    });
    const home = new Set([...langs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 1).map((x) => x[0]));
    const genre = [...genreVotes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || "pop";
    const queries = Object.entries(GENRE_QUERIES[genre] || GENRE_QUERIES.pop).filter(([l]) => !home.has(l)).sort(() => Math.random() - 0.5).slice(0, 6);
    const out = [];
    await Promise.all(
      queries.map(([lang, q]) =>
        safe(async () => {
          const r = await search(q, 10);
          const lists = await Promise.all(r.playlists.slice(0, 2).map((p) => playlistTracks(p.uri, 60)));
          lists.flat().sort(() => Math.random() - 0.5).slice(0, 25).forEach((t) => {
            if (inPl.has(t.uri) || seen.has(t.uri) || out.some((o) => o.track.uri === t.uri)) return;
            out.push({ track: t, score: 1, reasons: new Set([`${LANG_NAME[lang] || lang} · ${genre}`]) });
          });
        })
      )
    );
    // Herkunft jedes Künstlers prüfen: Songs in der eigenen Sprache aussortieren, Sprache richtig benennen
    const firstArtists = [...new Set(out.map((c) => c.track.artists[0]?.uri).filter(Boolean))].slice(0, 60);
    const ainfo = new Map();
    await pool(firstArtists, 6, async (u) => ainfo.set(u, await artistInfo(u)));
    const checked = out.filter((c) => {
      const l = LANG_OF[ainfo.get(c.track.artists[0]?.uri)?.country];
      if (l && home.has(l)) return false;
      if (l) c.reasons = new Set([`${LANG_NAME[l] || l} · ${genre}`]);
      return true;
    });
    return { cands: checked, genre, home: [...home] };
  }

  async function suggestForPlaylistMode(tracks, mode = "similar", n = 15) {
    if (mode === "similar") return suggestForPlaylist(tracks, n);
    const inPl = new Set(tracks.map((t) => t.uri));
    const seen = (state.suggSeen ||= new Set());
    const plArtists = new Set();
    const freq = new Map();
    tracks.forEach((t) => t.artists.forEach((a) => { if (!a.uri) return; plArtists.add(a.uri); freq.set(a.uri, { name: a.name, n: (freq.get(a.uri)?.n || 0) + 1 }); }));
    const topArtists = [...freq.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, 8);
    let cands = [];
    if (mode === "otherlang") {
      cands = (await otherLanguageCandidates(tracks, topArtists, inPl, seen)).cands;
    } else {
      let circle = (await relatedCircle(topArtists)).filter((a) => !plArtists.has(a.uri));
      const { known } = await knownArtists();
      const fresh = circle.filter((a) => !known.has(a.uri));
      if (fresh.length >= 8) circle = fresh; // wenn möglich nur Künstler, die du noch nicht hörst
      const pick = circle.sort(() => Math.random() - 0.5).slice(0, 40);
      const infos = await Promise.all(pick.map((a) => artistInfo(a.uri)));
      pick.forEach((a, k) =>
        infos[k].top.slice(0, 4).forEach((t) => {
          if (inPl.has(t.uri) || seen.has(t.uri) || cands.some((c) => c.track.uri === t.uri)) return;
          cands.push({ track: t, score: a.hop === 1 ? 1.5 : 1, reasons: new Set([`neu · ähnlich wie ${a.via}`]) });
        })
      );
    }
    const prof = await playlistProfile(tracks);
    await pool(cands.map((c) => c.track), 6, (t) => features(t));
    // andere Sprachen klingen oft etwas anders – Stil-Abgleich etwas lockerer
    const w = mode === "otherlang" ? 3.5 : 5;
    cands.forEach((c) => (c.score -= fitDistance(c.track, prof) * w - Math.random() * 0.4));
    const seenKeys = (state.suggSeenKeys ||= new Set());
    tracks.forEach((t) => seenKeys.add(songKey(t)));
    cands = cands.filter((c) => !seenKeys.has(songKey(c.track)));
    cands.sort((a, b) => b.score - a.score);
    const out = pickDiverse(cands, n).picked;
    out.forEach((c) => { seen.add(c.track.uri); seenKeys.add(songKey(c.track)); });
    return out;
  }

  // ---------------------------------------------------------------------------
  // In Spotifys Mix-Ansicht: "Alle Übergänge verbessern" + ✨ an jedem Übergang
  // ---------------------------------------------------------------------------
  const mixBusy = new Set();
  async function quickImproveAll(uri, onProgress) {
    await loadSource(uri);
    const tracks = state.src.items;
    let d = 0;
    await pool(tracks, 6, async (t) => { await features(t); onProgress?.(`Analysiere … ${++d}/${tracks.length}`); });
    await analyzeTracks(tracks, (k, n) => onProgress?.(`Analysiere … ${k}/${n}`));
    state.ordered = keepOrder(tracks);
    await planAll((k, n) => onProgress?.(`Berechne Übergänge … ${k}/${n}`));
    const prevTarget = state.target;
    state.target = "keep";
    try {
      return await applyToExisting((m) => onProgress?.(m.replace("Schreibe Übergänge … ", "Speichere ")));
    } finally {
      state.target = prevTarget;
    }
  }

  // Index des ersten Songs eines Übergangs aus seiner Position in der Songliste
  function pairIndexFor(el) {
    const grid = el.closest('[role="grid"]');
    if (!grid) return null;
    const box = el.getBoundingClientRect();
    const cy = box.top + box.height / 2;
    let best = null, bd = Infinity;
    grid.querySelectorAll('[role="row"][aria-rowindex]').forEach((r) => {
      const idx = +r.getAttribute("aria-rowindex");
      if (idx < 2) return; // Kopfzeile
      const d = Math.abs(r.getBoundingClientRect().bottom - cy);
      if (d < bd) { bd = d; best = idx - 2; }
    });
    return best;
  }

  function injectMixUI() {
    const uri = playlistFromPath();
    if (!uri || !state.ownLists?.some((l) => l.uri === uri)) return;
    // 1) neben Spotifys "Mixen"-Button
    const mixBtn = [...document.querySelectorAll("main button")].find((b) => b.getAttribute("aria-label") === "Mixen");
    if (mixBtn && !mixBtn.parentElement.parentElement.querySelector(".pmx-mixall")) {
      const tpl = [...mixBtn.parentElement.parentElement.querySelectorAll("button")].find((b) => b !== mixBtn) || mixBtn;
      const b = document.createElement("button");
      b.className = tpl.className + " pmx-mixall";
      b.title = "Ersetzt Spotifys automatische Übergänge durch die des Playlist Mixers (deine eigenen bleiben, Reihenfolge bleibt)";
      b.innerHTML = `<span class="pmx-mixall-ic">${MIXER_ICON}</span><span class="pmx-mixall-txt">Mit Mixer verbessern</span>`;
      b.addEventListener("click", async () => {
        const u = playlistFromPath();
        if (!u || mixBusy.has(u)) return;
        mixBusy.add(u);
        const txt = b.querySelector(".pmx-mixall-txt");
        b.disabled = true;
        try {
          const r = await quickImproveAll(u, (m) => (txt.textContent = m));
          notify(`${r.ok} Übergänge verbessert${r.kept ? `, ${r.kept} eigene behalten` : ""}${r.skipped ? `, ${r.skipped} übersprungen` : ""}.`);
        } catch (e) {
          console.error(e);
          notify("Verbessern fehlgeschlagen: " + e.message, true);
        }
        txt.textContent = "Mit Mixer verbessern";
        b.disabled = false;
        mixBusy.delete(u);
      });
      mixBtn.parentElement.insertAdjacentElement("afterend", b);
    }
    // 2) ✨ an jedem Übergang in der Songliste
    document.querySelectorAll('main button[aria-label="Übergang abspielen"]').forEach((play) => {
      if (play.parentElement.querySelector(".pmx-tr-btn")) return;
      const b = document.createElement("button");
      b.className = "pmx-tr-btn";
      b.title = "Diesen Übergang mit dem Playlist Mixer berechnen (nochmal klicken = andere Variante)";
      b.textContent = "✨";
      b.addEventListener("click", async (e) => {
        e.stopPropagation();
        const u = playlistFromPath();
        const i = pairIndexFor(b);
        if (!u || i == null) return notify("Übergang nicht gefunden.", true);
        // Die Zeilennummer zählt auch lokale Dateien und Episoden. Erst das Paar wählen, dann filtern.
        const items = await playlistItems(u);
        const [a, c] = itemsToTracks(items.slice(i, i + 2));
        if (!a || !c) return notify("Übergang nicht gefunden.", true);
        const key = `${u}|${a.uid}`;
        (state.trImprove ||= {})[key] = (state.trImprove[key] || 0) + 1;
        b.textContent = "…";
        try {
          // ist schon ein Mixer-Übergang gesetzt, gleich eine andere Variante probieren
          const cur = a.hasAttr ? await safe(() => MIX.getCustomTransitionForTrackPair(u, a.uri, c.uri, { trackAUid: a.uid, trackBUid: c.uid })) : null;
          const txt = await improveTransition(u, a, c, state.trImprove[key] - (cur ? 0 : 1));
          notify(`„${a.name}“ → „${c.name}“: ${txt}`);
        } catch (err) {
          console.error(err);
          notify("Übergang konnte nicht berechnet werden: " + err.message, true);
        }
        b.textContent = "✨";
      });
      play.insertAdjacentElement("afterend", b);
    });
  }

  // ---------------------------------------------------------------------------
  // Oberfläche: Reiter, bestehende Playlist, neue Songs
  // ---------------------------------------------------------------------------
  function modeTabs() {
    const pend = (store("pending") || []).length;
    return `<div class="tabs">
      <button class="tab ${state.mode === "new" ? "on" : ""}" data-mode="new">Neue Playlist</button>
      <button class="tab ${state.mode === "existing" ? "on" : ""}" data-mode="existing">Bestehende Playlist</button>
      <button class="tab ${state.mode === "pending" ? "on" : ""}" data-mode="pending">Neue Songs${pend ? ` <span class="badge">${pend}</span>` : ""}</button>
    </div>`;
  }
  function bindModeTabs() {
    root.querySelectorAll("[data-mode]").forEach((b) => b.addEventListener("click", () => {
      state.mode = b.dataset.mode;
      if (state.mode === "existing") state.ownLists = null; // Liste neu laden (neue Playlists sollen sofort auftauchen)
      render();
    }));
  }

  // kleine Song-Suche mit Vorschlägen beim Tippen
  function bindTrackSearch(input, drop, onPick) {
    let results = [], sel = 0, timer, req = 0;
    const show = () => {
      drop.innerHTML = results
        .map((t, i) => `<div class="res ${i === sel ? "sel" : ""}" data-i="${i}"><img class="cov" src="${esc(t.image)}"><div class="meta"><div>${esc(t.name)}</div><div class="muted">${esc(t.artists.map((a) => a.name).join(", "))}</div></div></div>`)
        .join("");
      drop.querySelectorAll(".res").forEach((el) => el.addEventListener("mousedown", (e) => { e.preventDefault(); const i = +el.dataset.i; setTimeout(() => pick(i), 0); }));
    };
    const pick = (i) => { const t = results[i]; if (!t) return; results = []; input.value = ""; show(); onPick(t); };
    input.addEventListener("input", () => {
      clearTimeout(timer);
      const q = input.value.trim();
      if (q.length < 2) { results = []; return show(); }
      timer = setTimeout(async () => {
        const my = ++req;
        const r = await safe(() => search(q, 12));
        if (my !== req || !r) return;
        results = r.tracks.slice(0, 7);
        sel = 0;
        show();
      }, 220);
    });
    input.addEventListener("keydown", (e) => {
      if (!results.length) return;
      if (e.key === "ArrowDown") { sel = (sel + 1) % results.length; show(); e.preventDefault(); }
      else if (e.key === "ArrowUp") { sel = (sel - 1 + results.length) % results.length; show(); e.preventDefault(); }
      else if (e.key === "Enter") { pick(sel); e.preventDefault(); }
      else if (e.key === "Escape") { results = []; show(); }
    });
    input.addEventListener("blur", () => setTimeout(() => { results = []; show(); }, 150));
  }

  function renderExisting() {
    const src = state.src;
    const lists = state.ownLists;
    const backup = src && (store("backups") || {})[src.uri];
    const watch = src && (store("watches") || {})[src.uri];
    let html = modeTabs() + `<div>
        <label for="pmx-pl">Playlist</label>
        <select id="pmx-pl"><option value="">${lists ? "– auswählen –" : "Lade deine Playlists …"}</option>
          ${(lists || []).map((l) => `<option value="${esc(l.uri)}" ${src?.uri === l.uri ? "selected" : ""}>${esc(l.name)} (${l.n ?? "?"})</option>`).join("")}
          ${src && lists && !lists.some((l) => l.uri === src.uri) ? `<option value="${esc(src.uri)}" selected>${esc(src.name)} (nicht deine – wird als Kopie gespeichert)</option>` : ""}
        </select>
      </div>`;
    if (src) {
      const cnt = { yours: 0, ours: 0, broken: 0, auto: 0 };
      src.items.slice(0, -1).forEach((t) => cnt[t.customState || "auto"]++);
      const stateTxt = { yours: "dein eigener Übergang", ours: "Übergang von der Erweiterung", broken: "⚠ Übergang passt nicht mehr (Spotify spielt Automatik)", auto: "" };
      html += `<div class="note">📌 Song bleibt auf seinem Platz · 🔗 die zwei Songs bleiben zusammen, ihr Übergang bleibt · ✕ Song entfernen.<br>
          Übergänge jetzt: ${cnt.yours} von dir · ${cnt.ours} von der Erweiterung · ${cnt.broken + cnt.auto} automatisch/kaputt.
          ${src.skipped ? `<br>${src.skipped} Einträge (Podcasts, lokale Dateien oder mehr als 150 Songs) bleiben unverändert.` : ""}</div>
        <div class="list">${src.items
          .map((t, i) => {
            const pin = src.keepPos.has(t.uid), link = src.keepLink.has(t.uid), rm = src.removed.has(t.uid);
            const row = `<div class="trk ${rm ? "rm" : ""}">
              <span class="muted" style="width:22px;text-align:right;flex:none">${i + 1}</span>
              ${trackMeta(t)}
              <button class="ib ${pin ? "yes" : ""}" data-pin="${i}" title="Platz behalten" ${rm ? "disabled" : ""}>📌</button>
              <button class="ib ${src.confirmRm === t.uid ? "no wide" : ""}" data-rm="${i}" title="Aus der Playlist entfernen">${src.confirmRm === t.uid ? "Entfernen?" : "✕"}</button>
            </div>`;
            const between = i < src.items.length - 1
              ? `<div class="lnk"><button class="lb ${link ? "on" : ""}" data-link="${i}" title="Diese zwei Songs zusammen lassen">🔗 ${link ? "bleibt zusammen" : ""}</button><button class="lb" data-improve="${i}" title="Nur diesen Übergang neu berechnen (mehrmals = andere Variante)">✨ verbessern</button><span class="muted">${esc(stateTxt[t.customState || "auto"])}</span></div>`
              : "";
            return row + between;
          })
          .join("")}</div>
        <div class="ac">
          <label for="pmx-addsearch">Song hinzufügen</label>
          <input type="text" id="pmx-addsearch" placeholder="Song oder Künstler eingeben – Vorschläge erscheinen beim Tippen" autocomplete="off">
          <div class="drop" id="pmx-adddrop"></div>
          <div class="hint">Der Song wird sofort an der Stelle mit den besten Übergängen eingefügt – der Rest der Playlist bleibt, wie er ist.</div>
        </div>
        <div class="actions" style="justify-content:flex-start;align-items:center">
          <select id="pmx-suggmode" aria-label="Art der Song-Vorschläge" style="width:auto">${Object.entries(SUGG_MODES).map(([v, l]) => `<option value="${v}" ${state.suggMode === v ? "selected" : ""}>${l}</option>`).join("")}</select>
          <button class="btn sec" id="pmx-songsugg">${state.songSugg ? "Andere Vorschläge" : "Passende Songs vorschlagen"}</button>
        </div>
        ${state.songSugg ? `<div class="list" style="max-height:30vh">${state.songSugg.map((c, i) => `<div class="trk"><button class="ib" data-play-sugg="${i}" aria-label="Anhören" title="Anhören">▶</button>${trackMeta(c.track)}<div class="side" style="max-width:30%">${[...c.reasons].slice(0, 1).map((r) => `<span class="tag">${esc(r)}</span>`).join("")}</div><button class="ib yes" data-addsugg="${i}" title="An der besten Stelle einfügen">+</button></div>`).join("") || `<div class="muted">Keine Vorschläge gefunden.</div>`}</div>` : ""}
        <div class="grid">
          <div><label for="pmx-target">Ergebnis</label>
            <select id="pmx-target">
              ${!lists || lists.some((l) => l.uri === src.uri) ? `<option value="keep" ${state.target === "keep" ? "selected" : ""}>Reihenfolge behalten – nur Übergänge verbessern</option>
              <option value="inplace" ${state.target === "inplace" ? "selected" : ""}>Neu sortieren und mixen</option>` : ""}
              <option value="copy" ${state.target === "copy" ? "selected" : ""}>Neu sortiert als neue Playlist</option>
            </select></div>
          <div><label for="pmx-energy">Energieverlauf</label>
            <select id="pmx-energy">
              <option value="rise" ${state.energyMode === "rise" ? "selected" : ""}>Aufbauend (DJ-Set)</option>
              <option value="steady" ${state.energyMode === "steady" ? "selected" : ""}>Gleichmäßig</option>
              <option value="free" ${state.energyMode === "free" ? "selected" : ""}>Nur beste Übergänge</option>
            </select></div>
          <div><label for="pmx-len">Übergangslänge</label>
            <select id="pmx-len">
              ${[["short", "Eher kurz"], ["balanced", "Ausgewogen"], ["long", "Eher länger"], ["xlong", "Möglichst lang"]].map(([v, l]) => `<option value="${v}" ${state.lenPref === v ? "selected" : ""}>${l}</option>`).join("")}
            </select></div>
          <div><label for="pmx-depth">Gründlichkeit</label>
            <select id="pmx-depth">
              ${[[5, "Schnell"], [20, "Gründlich"], [60, "Sehr gründlich"], [180, "Extrem gründlich (dauert)"]].map(([v, l]) => `<option value="${v}" ${state.depth === v ? "selected" : ""}>${l}</option>`).join("")}
            </select></div>
            <div><label for="pmx-bpm">Tempo (BPM)</label>
              <select id="pmx-bpm" title="Spotify mischt im Takt, wenn sich das Tempo um höchstens etwa 8 % unterscheidet">
                ${[["fit", "Im Takt, wenn es passt"], ["strict", "Möglichst alles im Takt"]].map(([v, l]) => `<option value="${v}" ${state.bpmMode === v ? "selected" : ""}>${l}</option>`).join("")}
              </select></div>
          <div><label for="pmx-watch">Neue Songs der Künstler</label>
            <select id="pmx-watch">
              <option value="off" ${!watch ? "selected" : ""}>Nicht beobachten</option>
              <option value="ask" ${watch?.mode === "ask" ? "selected" : ""}>Vorschlagen (mit Bestätigung)</option>
              <option value="auto" ${watch?.mode === "auto" ? "selected" : ""}>Automatisch hinzufügen</option>
            </select></div>
        </div>
        <div class="actions">
          ${backup ? `<button class="btn sec" id="pmx-restore" title="Stand vom ${esc(new Date(backup.at).toLocaleString())}">Vorherigen Stand wiederherstellen</button>` : ""}
          <button class="btn" id="pmx-remix" ${workingTracks().length >= 2 ? "" : "disabled"}>${state.target === "keep" ? "Übergänge verbessern" : "Neu sortieren & mixen"}</button>
        </div>`;
    }
    const y = $(".list")?.scrollTop || 0;
    root.innerHTML = html;
    if ($(".list")) $(".list").scrollTop = y;
    bindModeTabs();

    if (!lists) safe(async () => { state.ownLists = await ownPlaylists(); render(); });
    const saveOpts = () => {
      if (!$("#pmx-energy")) return;
      state.energyMode = $("#pmx-energy").value;
      state.lenPref = $("#pmx-len").value;
      state.depth = +$("#pmx-depth").value;
      state.bpmMode = $("#pmx-bpm")?.value || state.bpmMode;
      state.target = $("#pmx-target").value;
    };
    $("#pmx-pl").addEventListener("change", async (e) => {
      const uri = e.target.value;
      if (!uri) return;
      saveOpts();
      setBusy("Lade Playlist und prüfe die vorhandenen Übergänge …");
      try { await loadSource(uri); } catch (err) { console.error(err); notify("Playlist konnte nicht geladen werden.", true); }
      setBusy("");
    });
    if (!src) return;
    const toggle = (set, u) => (set.has(u) ? set.delete(u) : set.add(u));
    root.querySelectorAll("[data-pin]").forEach((b) => b.addEventListener("click", () => { saveOpts(); toggle(src.keepPos, src.items[+b.dataset.pin].uid); render(); }));
    root.querySelectorAll("[data-link]").forEach((b) => b.addEventListener("click", () => { saveOpts(); toggle(src.keepLink, src.items[+b.dataset.link].uid); render(); }));
    root.querySelectorAll("[data-rm]").forEach((b) => b.addEventListener("click", async () => {
      saveOpts();
      const t = src.items[+b.dataset.rm];
      if (src.confirmRm !== t.uid) { src.confirmRm = t.uid; return render(); } // erst nachfragen
      src.confirmRm = null;
      if (!state.ownLists?.some((l) => l.uri === src.uri)) return notify("Das ist nicht deine Playlist – hier kann nichts entfernt werden.", true);
      setBusy(`Entferne „${t.name}“ und passe den Übergang an …`);
      try {
        const keep = { keepPos: src.keepPos, keepLink: src.keepLink, improveN: src.improveN };
        await removeTrackSmart(src.uri, t);
        await loadSource(src.uri);
        Object.assign(state.src, keep);
        notify(`„${t.name}“ entfernt.`);
      } catch (e) { console.error(e); notify("Entfernen fehlgeschlagen: " + e.message, true); }
      setBusy("");
    }));
    root.querySelectorAll("[data-improve]").forEach((b) => b.addEventListener("click", async () => {
      saveOpts();
      const i = +b.dataset.improve;
      src.improveN = src.improveN || {};
      const n = (src.improveN[i] = (src.improveN[i] || 0) + 1);
      setBusy(`Verbessere den Übergang „${src.items[i].name}“ → „${src.items[i + 1].name}“ …`);
      try {
        const txt = await improveTransition(src.uri, src.items[i], src.items[i + 1], n - 1);
        const keep = { keepPos: src.keepPos, keepLink: src.keepLink, removed: src.removed, added: src.added, improveN: src.improveN };
        await loadSource(src.uri);
        Object.assign(state.src, keep);
        notify("Übergang verbessert: " + txt);
      } catch (e) { console.error(e); notify("Übergang konnte nicht verbessert werden: " + e.message, true); }
      setBusy("");
    }));
    root.querySelectorAll("[data-unadd]").forEach((b) => b.addEventListener("click", () => { saveOpts(); src.added.splice(+b.dataset.unadd, 1); render(); }));
    root.querySelectorAll("[data-play-add]").forEach((b) => b.addEventListener("click", () => playUri(src.added[+b.dataset.playAdd].uri)));
    root.querySelectorAll("[data-play-sugg]").forEach((b) => b.addEventListener("click", () => playUri(state.songSugg[+b.dataset.playSugg].track.uri)));
    // Song sofort an der besten Stelle einfügen (nur die zwei betroffenen Übergänge werden neu gesetzt)
    const addTrack = async (t) => {
      if (src.items.some((x) => x.uri === t.uri)) return notify("Der Song ist schon in der Playlist.");
      if (!state.ownLists?.some((l) => l.uri === src.uri)) return notify("Das ist nicht deine Playlist – hier kann nichts eingefügt werden.", true);
      setBusy(`Suche die beste Stelle für „${t.name}“ …`);
      try {
        const keep = { keepPos: src.keepPos, keepLink: src.keepLink, improveN: src.improveN };
        const pos = await insertTrack(src.uri, { ...t, uid: null });
        await loadSource(src.uri);
        Object.assign(state.src, keep, { lastAdded: t.uri });
        notify(pos ? `„${t.name}“ an Position ${pos} eingefügt – mit passenden Übergängen.` : "Der Song ist schon in der Playlist.");
      } catch (e) { console.error(e); notify("Einfügen fehlgeschlagen: " + e.message, true); }
      setBusy("");
    };
    root.querySelectorAll("[data-addsugg]").forEach((b) => b.addEventListener("click", () => {
      saveOpts();
      const [c] = state.songSugg.splice(+b.dataset.addsugg, 1);
      addTrack(c.track);
    }));
    bindSongArtistSearch($("#pmx-addsearch"), $("#pmx-adddrop"), (t) => { saveOpts(); addTrack(t); });
    $("#pmx-suggmode").addEventListener("change", (e) => (state.suggMode = e.target.value));
    $("#pmx-songsugg").addEventListener("click", async () => {
      saveOpts();
      state.suggMode = $("#pmx-suggmode").value;
      setBusy(state.suggMode === "otherlang" ? "Suche ähnlich klingende Songs aus anderen Ländern …" : state.suggMode === "newartists" ? "Suche neue Künstler im gleichen Stil …" : "Suche passende Songs für diese Playlist …");
      try {
        // bereits gezeigte Vorschläge nicht noch einmal anzeigen
        const before = (state.songSugg || []).map((c) => c.track.uri);
        (state.suggSeen ||= new Set());
        before.forEach((u) => state.suggSeen.add(u));
        let list = await suggestForPlaylistMode(workingTracks(), state.suggMode);
        list = list.filter((c) => !before.includes(c.track.uri));
        state.songSugg = list;
      } catch (err) { console.error(err); notify("Keine Vorschläge möglich.", true); }
      setBusy("");
    });
    $("#pmx-target").addEventListener("change", () => { saveOpts(); render(); });
    $("#pmx-watch").addEventListener("change", (e) => {
      setWatch(src.uri, src.name, e.target.value);
      notify(e.target.value === "off" ? "Beobachtung beendet." : "Wird beobachtet – neue Songs der Künstler werden alle 6 Stunden geprüft.");
      if (e.target.value !== "off") setTimeout(() => safe(() => checkWatches()), 3000);
    });
    $("#pmx-restore")?.addEventListener("click", async () => {
      setBusy("Stelle den vorherigen Stand wieder her …");
      try {
        await restoreOrder(src.uri, (m) => { state.busy = m; render(); });
        await loadSource(src.uri);
        notify("Vorheriger Stand wiederhergestellt.");
      } catch (err) { console.error(err); notify("Wiederherstellen fehlgeschlagen: " + err.message, true); }
      setBusy("");
    });
    $("#pmx-remix").addEventListener("click", async () => {
      saveOpts();
      const tracks = workingTracks();
      setBusy("Lade Audio-Merkmale …");
      try {
        let d = 0;
        await pool(tracks, 6, async (t) => { await features(t); state.busy = `Lade Audio-Merkmale … ${++d}/${tracks.length}`; render(); });
        await analyzeTracks(tracks, (k, n) => { state.busy = `Analysiere Beats, Gesang und Wellenformen … ${k}/${n}`; render(); });
        state.missing = tracks.filter((t) => !t.ana?.ok).length;
        state.ordered = state.target === "keep"
          ? keepOrder(tracks)
          : await optimizeMix(tracks, state.depth, (m) => { state.busy = m; render(); }, sourceConstraints(tracks));
        await planAll((k, n) => { state.busy = `Feinabstimmung der Übergänge … ${k}/${n}`; render(); });
        state.name = src.name + " (Mix)";
        state.step = "mix";
      } catch (err) {
        console.error(err);
        notify("Fehler beim Mixen: " + err.message, true);
      }
      setBusy("");
    });
  }

  function renderPending() {
    const pending = store("pending") || [];
    const watches = store("watches") || {};
    const wl = Object.entries(watches);
    let html = modeTabs() + `<div class="note">Für beobachtete Playlists prüft die Erweiterung alle 6 Stunden (solange Spotify läuft), ob Künstler aus der Playlist
      neue Songs veröffentlicht haben und ob diese vom Klang her zur Playlist passen. Passende Songs landen hier – oder direkt in der Playlist,
      an der Stelle mit den besten Übergängen. Beobachten stellst du unter „Bestehende Playlist“ ein.</div>`;
    html += wl.length
      ? `<div role="group" aria-labelledby="pmx-watched-label"><label id="pmx-watched-label">Beobachtet</label>${wl.map(([uri, w]) => `<div class="trk"><div class="meta"><div>${esc(w.name)}</div><div class="muted">${w.mode === "auto" ? "automatisch hinzufügen" : "mit Bestätigung"} · zuletzt geprüft: ${w.lastCheck ? new Date(w.lastCheck).toLocaleString() : "noch nie"}</div></div><button class="ib no" data-unwatch="${esc(uri)}" title="Nicht mehr beobachten">✕</button></div>`).join("")}</div>`
      : `<div class="muted">Noch keine Playlist wird beobachtet.</div>`;
    html += `<div role="group" aria-labelledby="pmx-pending-label"><label id="pmx-pending-label">Gefundene Songs (${pending.length})</label><div class="list">${pending
      .map((p, i) => `<div class="trk"><button class="ib" data-pplay="${i}" aria-label="Anhören" title="Anhören">▶</button>${trackMeta(p.track)}<div class="side">für „${esc(p.plName)}“</div>
        <button class="ib yes" data-paccept="${i}" title="Hinzufügen">✓</button><button class="ib no" data-preject="${i}" title="Ablehnen">✕</button></div>`)
      .join("") || `<div class="muted">Nichts Neues.</div>`}</div></div>
      <div class="actions"><button class="btn sec" id="pmx-checknow" ${wl.length ? "" : "disabled"}>Jetzt prüfen</button></div>`;
    root.innerHTML = html;
    bindModeTabs();
    const drop = (i) => { const pd = store("pending") || []; const [x] = pd.splice(i, 1); store("pending", pd); updateBadge(); return x; };
    root.querySelectorAll("[data-pplay]").forEach((b) => b.addEventListener("click", () => playUri(pending[+b.dataset.pplay].track.uri)));
    root.querySelectorAll("[data-preject]").forEach((b) => b.addEventListener("click", () => { drop(+b.dataset.preject); render(); }));
    root.querySelectorAll("[data-paccept]").forEach((b) => b.addEventListener("click", async () => {
      const p = pending[+b.dataset.paccept];
      setBusy(`Füge „${p.track.name}“ an der besten Stelle ein …`);
      try {
        const ok = await insertTrack(p.pl, p.track);
        drop(+b.dataset.paccept);
        notify(ok ? `„${p.track.name}“ zu „${p.plName}“ hinzugefügt.` : "Der Song ist schon in der Playlist.");
      } catch (err) { console.error(err); notify("Hinzufügen fehlgeschlagen: " + err.message, true); }
      setBusy("");
    }));
    root.querySelectorAll("[data-unwatch]").forEach((b) => b.addEventListener("click", () => { setWatch(b.dataset.unwatch, "", "off"); render(); }));
    $("#pmx-checknow")?.addEventListener("click", async () => {
      setBusy("Prüfe neue Veröffentlichungen …");
      try {
        const n = await checkWatches((m) => { state.busy = m; render(); });
        notify(n ? `${n} neue passende Songs gefunden.` : "Keine neuen passenden Songs gefunden.");
      } catch (err) { console.error(err); notify("Prüfen fehlgeschlagen: " + err.message, true); }
      setBusy("");
    });
  }

  // ---------------------------------------------------------------------------
  // Styles
  // ---------------------------------------------------------------------------
  const style = document.createElement("style");
  style.textContent = `
  .pmx { width:min(860px, 100%); box-sizing:border-box; overflow-x:hidden; font-size:14px; color:var(--spice-text);
    display:flex; flex-direction:column; gap:14px; }
  .pmx * { box-sizing:border-box; }
  .pmx label { font-weight:700; display:block; margin-bottom:4px; }
  .pmx input[type=text], .pmx input[type=number], .pmx select {
    width:100%; padding:8px 10px; border-radius:6px; border:1px solid var(--spice-button-disabled);
    background:var(--spice-main-elevated, #242424); color:var(--spice-text); font-size:14px; }
  .pmx .grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(170px, 1fr)); gap:12px; }
  .pmx .hint, .pmx .muted { color:var(--spice-subtext); font-size:12px; }
  .pmx .hint { margin-top:3px; }
  .pmx .ac { position:relative; }
  .pmx .drop { position:absolute; left:0; right:0; top:100%; z-index:10; margin-top:4px; border-radius:8px; max-height:300px; overflow:auto;
    background:var(--spice-main-elevated, #282828); box-shadow:0 8px 24px rgba(0,0,0,.5); }
  .pmx .drop:empty { display:none; }
  .pmx .drop h4 { margin:8px 10px 2px; font-size:11px; text-transform:uppercase; color:var(--spice-subtext); letter-spacing:.05em; }
  .pmx .res { display:flex; gap:10px; align-items:center; padding:6px 10px; cursor:pointer; }
  .pmx .res:hover, .pmx .res.sel { background:var(--spice-highlight, rgba(255,255,255,.1)); }
  .pmx .res .round { border-radius:50%; }
  .pmx .chips { display:flex; flex-wrap:wrap; gap:6px; margin-top:8px; }
  .pmx .chip { background:var(--spice-button-disabled); border-radius:999px; padding:3px 6px 3px 3px; display:flex; gap:6px; align-items:center; max-width:100%; }
  .pmx .chip img { width:22px; height:22px; border-radius:50%; object-fit:cover; }
  .pmx .chip span { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .pmx .chip select.want { width:auto; min-width:0; height:auto; padding:0 2px; font-size:11px; border-radius:999px; background:transparent; color:inherit; border:1px solid var(--spice-button-disabled, #666); cursor:pointer; }
  .pmx .chip button { background:none; border:none; color:inherit; cursor:pointer; font-size:13px; padding:0 4px; }
  .pmx img.cov { width:40px; height:40px; border-radius:4px; object-fit:cover; flex:none; background:#333; }
  .pmx .btn { background:var(--spice-button, #1db954); color:var(--spice-main, #000); border:none; border-radius:999px;
    padding:9px 18px; font-weight:700; cursor:pointer; font-size:14px; white-space:nowrap; }
  .pmx .btn.sec { background:transparent; color:var(--spice-text); border:1px solid var(--spice-subtext); }
  .pmx .btn:disabled { opacity:.5; cursor:default; }
  .pmx .actions { display:flex; gap:8px; justify-content:flex-end; flex-wrap:wrap; }
  .pmx .list { display:flex; flex-direction:column; gap:2px; max-height:50vh; overflow-y:auto; overflow-x:hidden; }
  .pmx .trk { display:flex; gap:10px; align-items:center; padding:6px 8px; border-radius:6px; min-width:0; }
  .pmx .trk:hover { background:var(--spice-highlight, rgba(255,255,255,.05)); }
  .pmx .trk.off { opacity:.4; }
  .pmx .meta { flex:1; min-width:0; }
  .pmx .meta div { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .pmx .side { text-align:right; flex:none; font-size:12px; color:var(--spice-subtext); }
  .pmx .ib { background:none; border:1px solid var(--spice-button-disabled); color:var(--spice-text); border-radius:6px;
    width:30px; height:30px; cursor:pointer; flex:none; font-size:13px; padding:0; }
  .pmx .ib.yes { background:var(--spice-button, #1db954); color:var(--spice-main, #000); border-color:transparent; }
  .pmx .ib.no { background:#e2554f; color:#fff; border-color:transparent; }
  .pmx .ib:disabled { opacity:.3; cursor:default; }
  .pmx .tag { display:inline-block; font-size:11px; padding:1px 6px; border-radius:4px; background:var(--spice-button-disabled); margin:2px 4px 0 0; }
  .pmx .tr { margin:2px 0 6px 28px; padding:8px 10px; border-left:3px solid var(--q); border-radius:0 6px 6px 0;
    background:var(--spice-main-elevated, rgba(255,255,255,.04)); font-size:12.5px; display:flex; flex-direction:column; gap:6px; }
  .pmx .tr .ctl { display:flex; gap:8px; flex-wrap:wrap; align-items:center; }
  .pmx .tr select { width:auto; padding:4px 8px; font-size:12.5px; }
  .pmx .bar { display:inline-block; width:36px; height:5px; border-radius:3px; background:var(--spice-button-disabled); vertical-align:middle; }
  .pmx .bar i { display:block; height:100%; border-radius:3px; background:var(--spice-button, #1db954); }
  .pmx .busy { padding:40px 20px; text-align:center; color:var(--spice-subtext); }
  .pmx .note { background:var(--spice-main-elevated, rgba(255,255,255,.05)); border-radius:8px; padding:10px 12px; font-size:12.5px; line-height:1.45; }
  .pmx .learn { display:flex; gap:12px; align-items:center; flex-wrap:wrap; justify-content:space-between; }
  .pmx .tabs { display:flex; gap:6px; }
  .pmx .tab { background:transparent; border:1px solid var(--spice-button-disabled); color:var(--spice-text); border-radius:999px; padding:6px 14px; cursor:pointer; font-size:13px; }
  .pmx .tab.on { background:var(--spice-text); color:var(--spice-main, #000); border-color:transparent; font-weight:700; }
  .pmx .lnk { display:flex; gap:8px; align-items:center; margin:-2px 0 -2px 34px; }
  .pmx .lb { background:none; border:1px dashed var(--spice-button-disabled); color:var(--spice-subtext); border-radius:999px; padding:1px 10px; cursor:pointer; font-size:12px; }
  .pmx .lb.on { border-style:solid; border-color:var(--spice-button, #1db954); color:var(--spice-text); }
  .pmx .trk.rm .meta { text-decoration:line-through; opacity:.45; }
  .pmx .badge { background:var(--spice-button, #1db954); color:var(--spice-main, #000); border-radius:999px; padding:0 6px; font-size:11px; margin-left:4px; }
  .pmx .achip { border:none; cursor:pointer; color:var(--spice-text); font-size:13px; }
  .pmx .achip:hover { background:var(--spice-highlight, rgba(255,255,255,.15)); }
  .pmx .achip .tag { margin:0; }
  .pmx-page { padding:24px 32px 80px; }
  .pmx-head { display:flex; gap:16px; align-items:center; margin-bottom:20px; color:var(--spice-text); }
  .pmx-head h1 { font-size:2rem; font-weight:800; margin:0; }
  .pmx-sub { color:var(--spice-subtext); font-size:14px; }
  .pmx.page { width:100%; max-width:1100px; }
  .pmx.page .list { max-height:none; }
  .pmx.page .grid { grid-template-columns:repeat(auto-fit, minmax(200px, 1fr)); }
  .pmx-bar-btn svg { display:block; }
  .pmx-top { position:relative; }
  .pmx-top[data-pmx-count]:not([data-pmx-count=""])::after { content:attr(data-pmx-count); position:absolute; top:-2px; right:-2px; min-width:16px; height:16px;
    border-radius:8px; background:var(--spice-button, #1db954); color:var(--spice-main, #000); font-size:10px; font-weight:700; line-height:16px; text-align:center; padding:0 3px; }
  .pmx-viz { position:fixed; top:0; left:0; width:100%; height:100%; z-index:100; background:#000; cursor:default; color:#f2efe9; overflow:hidden; border-radius:8px;
    font-family:"Spotify Mix","CircularSp",system-ui,sans-serif; --mono:ui-monospace,"JetBrains Mono","SF Mono",Menlo,Consolas,monospace; }
  .pmx-viz .pmx-viz-gl { position:absolute; inset:0; width:100%; height:100%; display:block; }
  .pmx-viz-grain { position:absolute; inset:-50%; pointer-events:none; opacity:.09; mix-blend-mode:overlay; animation:pmxGrain 1s steps(6) infinite;
    background-image:url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='220' height='220'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='.85' numOctaves='3' stitchTiles='stitch'/></filter><rect width='100%' height='100%' filter='url(%23n)'/></svg>"); }
  @keyframes pmxGrain { 0%{transform:translate(0,0)} 20%{transform:translate(-4%,3%)} 40%{transform:translate(3%,-2%)} 60%{transform:translate(-2%,-4%)} 80%{transform:translate(4%,2%)} 100%{transform:translate(0,0)} }
  .pmx-viz-lines i { position:absolute; background:rgba(242,239,233,.07); pointer-events:none; }
  .pmx-viz-lines i:nth-child(1) { left:33.333%; top:0; bottom:0; width:1px; }
  .pmx-viz-lines i:nth-child(2) { left:66.666%; top:0; bottom:0; width:1px; }
  .pmx-viz-lines i:nth-child(3) { top:96px; left:0; right:0; height:1px; }
  .pmx-viz-lines i:nth-child(4) { display:none; } /* lief quer über Zeitangabe und Fortschrittsleiste */
  .pmx-viz-top { position:absolute; top:0; left:0; right:0; padding:30px 40px; display:grid; grid-template-columns:1fr auto 1fr; align-items:start;
    font:500 11px/1.3 var(--mono); letter-spacing:.14em; text-transform:uppercase; text-shadow:0 1px 12px rgba(0,0,0,.7); pointer-events:none;
    background:linear-gradient(rgba(0,0,0,.35), transparent); }
  .pmx-viz-brand span { display:block; }
  .pmx-viz-dim { opacity:.5; }
  .pmx-viz-scene { text-align:center; font-size:12px; }
  .pmx-viz-num { opacity:.5; margin-right:12px; }
  .pmx-viz-sname { display:inline-block; }
  .pmx-viz-sname.in { animation:pmxIn .9s cubic-bezier(.2,.8,.2,1); }
  @keyframes pmxIn { from { opacity:0; transform:translateY(8px); letter-spacing:.4em; } }
  .pmx-viz-stats { justify-self:end; display:flex; gap:24px; align-items:flex-end; }
  .pmx-viz-stats b { display:block; font-size:20px; font-weight:500; letter-spacing:.02em; margin-top:4px; font-variant-numeric:tabular-nums; }
  .pmx-viz-meter { display:flex; gap:3px; height:30px; align-items:flex-end; }
  .pmx-viz-meter i { width:3px; height:100%; background:#f2efe9; transform-origin:bottom; transform:scaleY(.05); transition:transform .05s linear; }
  .pmx-viz-lyrics { position:absolute; left:6%; right:26%; top:15%; bottom:38%; overflow:hidden; pointer-events:none; text-align:left;
    -webkit-mask-image:linear-gradient(transparent, #000 16%, #000 80%, transparent); mask-image:linear-gradient(transparent, #000 16%, #000 80%, transparent); transition:opacity .5s; }
  .pmx-viz.nolyrics .pmx-viz-lyrics { opacity:0; }
  /* weicher, dunkler Verlauf hinter den Lyrics (nur so stark wie nötig, je Stil) */
  .pmx-viz-lyshade { position:absolute; left:0; right:14%; top:8%; bottom:32%; pointer-events:none; transition:opacity .6s;
    background:radial-gradient(ellipse 85% 75% at 28% 50%, rgba(0,0,0,var(--sh,.34)), rgba(0,0,0,calc(var(--sh,.34) * .45)) 45%, transparent 78%); }
  .pmx-viz.nolyrics .pmx-viz-lyshade, .pmx-viz.dock .pmx-viz-lyshade { opacity:0; }
  .pmx-viz[data-style="lava"] { --sh:.62; } .pmx-viz[data-style="retro"] { --sh:.66; } .pmx-viz[data-style="mosaik"] { --sh:.5; }
  .pmx-viz[data-style="regen"] { --sh:.4; } .pmx-viz[data-style="glut"], .pmx-viz[data-style="feuer"] { --sh:.42; }
  .pmx-viz[data-style="lava"] .pv-lines .ly, .pmx-viz[data-style="retro"] .pv-lines .ly { text-shadow:0 2px 18px rgba(0,0,0,.7); color:rgba(242,239,233,.55); }
  .pmx-viz[data-style="lava"] .pv-lines .ly.past, .pmx-viz[data-style="retro"] .pv-lines .ly.past { color:rgba(242,239,233,.68); }
  .pmx-viz[data-style="mosaik"] .pmx-viz-lyrics { right:48%; }
  /* Hinweis auf den nächsten Titel beim Mix-Übergang */
  .pmx-viz-next { position:absolute; left:50%; top:74px; transform:translate(-50%,-16px); opacity:0; pointer-events:none; z-index:2; display:flex; align-items:center; gap:12px;
    padding:7px 20px 7px 7px; border:1px solid rgba(242,239,233,.3); border-radius:999px; background:rgba(8,8,8,.58); backdrop-filter:blur(14px);
    font:500 10px/1.35 var(--mono); letter-spacing:.14em; text-transform:uppercase; max-width:min(680px,88%);
    transition:opacity .7s, transform .9s cubic-bezier(.2,.8,.2,1); }
  .pmx-viz-next.on { opacity:1; transform:translate(-50%,0); }
  .pmx-viz-next img { width:38px; height:38px; border-radius:50%; object-fit:cover; flex:none; }
  .pmx-viz-next .pn-t { min-width:0; display:flex; flex-direction:column; gap:1px; }
  .pmx-viz-next .pn-t b { font:700 14px "Spotify Mix","CircularSp",system-ui,sans-serif; letter-spacing:0; text-transform:none; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .pmx-viz-next .pn-t span { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .pmx-viz-next .pn-cd { flex:none; font-size:13px; font-variant-numeric:tabular-nums; padding-left:14px; border-left:1px solid rgba(242,239,233,.3); }
  .pmx-viz.dock .pmx-viz-next { display:none; }
  .pmx-viz-toast { position:absolute; left:50%; bottom:150px; transform:translate(-50%,10px); opacity:0; pointer-events:none; z-index:4; padding:9px 18px; border-radius:999px;
    background:rgba(8,8,8,.62); backdrop-filter:blur(12px); border:1px solid rgba(242,239,233,.28); font:500 11px var(--mono); letter-spacing:.14em; text-transform:uppercase;
    transition:opacity .3s, transform .4s cubic-bezier(.2,.8,.2,1); }
  .pmx-viz-toast.on { opacity:1; transform:translate(-50%,0); }
  .pmx-viz-help { position:absolute; inset:0; z-index:6; display:flex; align-items:center; justify-content:center; background:rgba(0,0,0,.55); backdrop-filter:blur(10px);
    opacity:0; pointer-events:none; transition:opacity .35s; }
  .pmx-viz.help .pmx-viz-help { opacity:1; pointer-events:auto; cursor:pointer; }
  .pmx-viz-help .ph-box { min-width:min(420px,86%); padding:28px 34px; border:1px solid rgba(242,239,233,.3); border-radius:18px; background:rgba(10,10,10,.7); }
  .pmx-viz-help h2 { margin:0 0 18px; font:900 34px/1 "Spotify Mix","CircularSp",system-ui,sans-serif; letter-spacing:-.03em; text-transform:uppercase; }
  .pmx-viz-help dl { display:grid; grid-template-columns:auto 1fr; gap:10px 28px; margin:0; font:500 11px var(--mono); letter-spacing:.12em; text-transform:uppercase; }
  .pmx-viz-help dt { opacity:.95; border:1px solid rgba(242,239,233,.4); border-radius:6px; padding:3px 9px; justify-self:start; }
  .pmx-viz-help dd { margin:0; align-self:center; opacity:.75; }
  .pmx-viz-coverwrap { will-change:transform; }
  @media (prefers-reduced-motion: reduce) { .pmx-viz-next, .pmx-viz-toast { transition:opacity .2s; } .pmx-viz-grain { animation:none; } }
  .pv-lines { position:absolute; left:0; right:0; top:0; transition:transform .75s cubic-bezier(.2,.8,.2,1); will-change:transform; }
  .pv-lines .ly { font-size:clamp(22px,3.7cqw,74px); font-weight:800; letter-spacing:-.025em; line-height:1.1; margin:0 0 .5em; color:rgba(242,239,233,.42);
    opacity:var(--o,.5); filter:blur(var(--b,0px)); transform-origin:left center; transform:scale(.97);
    transition:opacity .55s, filter .55s, color .45s, transform .7s cubic-bezier(.2,.8,.2,1); text-shadow:0 2px 24px rgba(0,0,0,.35); }
  .pv-lines .ly .w { display:inline-block; transform:translateY(.06em); transition:transform .5s cubic-bezier(.2,.8,.2,1), text-shadow .5s; }
  .pv-lines .ly.cur .w.on { transform:none; text-shadow:0 0 26px rgba(255,255,255,.28), 0 0 2px rgba(255,255,255,.35); }
  .pv-lines .ly:not(.cur) .w { transform:none; }
  .pv-lines .ly.cur { transform:scale(1.02); text-shadow:none; filter:drop-shadow(0 6px 30px rgba(0,0,0,.35)); }
  .pv-lines .ly.past { transform:scale(.96) translateY(-.05em); }
  .pv-lines .ly.cur .w { color:transparent; -webkit-background-clip:text; background-clip:text;
    background-image:linear-gradient(90deg, #fff calc(var(--p,0%) - 6%), rgba(242,239,233,.38) calc(var(--p,0%) + 6%)); }
  .pv-lines .ly.cur.done .w { --p:112%; }
  .pv-lines .ly.past { color:rgba(242,239,233,.55); }
  .pmx-viz.calm .pv-lines .ly { font-weight:650; letter-spacing:-.015em; }
  .pmx-viz-bottom { position:absolute; left:0; right:0; bottom:118px; padding:0 40px; display:flex; justify-content:space-between; align-items:flex-end; gap:24px;
    text-shadow:0 2px 40px rgba(0,0,0,.6); pointer-events:none; }
  .pmx-viz-titlewrap { min-width:0; flex:1; filter:drop-shadow(0 4px 26px rgba(0,0,0,.45)); }
  .pmx-viz-coverwrap { flex:none; align-self:flex-end; perspective:800px; }
  .pmx-viz-cover { display:block; width:clamp(84px,11cqw,190px); aspect-ratio:1; object-fit:cover; border-radius:6px; margin-right:6px;
    box-shadow:0 18px 50px rgba(0,0,0,.55), 0 0 0 1px rgba(242,239,233,.12); opacity:0; transform:translateY(16px) rotateX(8deg) scale(.96); }
  .pmx-viz-cover.in { animation:pmxCover 1.1s cubic-bezier(.2,.8,.2,1) forwards; }
  @keyframes pmxCover { to { opacity:1; transform:none; } }
  .pmx-viz.calm .pmx-viz-cover { opacity:.9; }
  .pmx-viz-title { margin:0; font-weight:900; line-height:.95; letter-spacing:-.04em; text-transform:uppercase; white-space:normal; text-wrap:balance; }
  .pmx-viz-title .w { text-shadow:none; display:inline-block; white-space:nowrap; overflow:hidden; vertical-align:top; padding:.08em .02em .06em 0; margin:-.08em 0 -.06em; }
  .pmx-viz-title .w span { display:inline-block; transform:translateY(110%); animation:pmxUp 1s cubic-bezier(.2,.8,.2,1) forwards; }
  .pmx-viz-title:not([data-anim="rise"]) .w { overflow:visible; }
  .pmx-viz-title[data-anim="blur"] .w span { opacity:0; filter:blur(18px); transform:scale(1.5); animation:pmxBlur 1.3s cubic-bezier(.2,.8,.2,1) forwards; }
  @keyframes pmxBlur { to { opacity:1; filter:none; transform:none; } }
  .pmx-viz-title[data-anim="wave"] .w span { opacity:0; transform:translateY(.6em) rotate(8deg); animation:pmxSet 1.1s cubic-bezier(.3,1.4,.4,1) forwards; }
  .pmx-viz-title[data-anim="split"] .w span { opacity:0; transform:translateY(-.8em); animation:pmxSet 1s cubic-bezier(.2,.8,.2,1) forwards; }
  .pmx-viz-title[data-anim="split"] .w span.odd { transform:translateY(.8em); }
  @keyframes pmxSet { to { opacity:1; transform:none; } }
  .pmx-viz-title[data-anim="drop"] .w span { opacity:0; transform:translateY(-1.6em); animation:pmxDrop 1.4s cubic-bezier(.3,0,.3,1) forwards; }
  @keyframes pmxDrop { 0% { opacity:0; transform:translateY(-1.6em) scaleY(1.25); } 55% { opacity:1; transform:translateY(.06em) scaleY(.92); } 75% { transform:translateY(-.03em); } 100% { opacity:1; transform:none; } }
  .pmx-viz-title[data-anim="flicker"] .w span { opacity:0; transform:none; animation:pmxFlick 1.7s steps(1) forwards; }
  @keyframes pmxFlick { 0% { opacity:0; } 10% { opacity:.85; text-shadow:0 0 34px rgba(255,170,90,.9); } 16% { opacity:.1; } 24% { opacity:1; } 32% { opacity:.3; } 40% { opacity:1; text-shadow:0 0 44px rgba(255,140,60,.8); } 100% { opacity:1; text-shadow:0 0 22px rgba(255,150,80,.3); } }
  .pmx-viz-title[data-anim="pulse"] .w span { opacity:0; transform:scale(.3); animation:pmxPulse 1.25s cubic-bezier(.2,1.6,.4,1) forwards; }
  @keyframes pmxPulse { 60% { opacity:1; transform:scale(1.14); } 100% { opacity:1; transform:none; } }
  .pmx-viz-title[data-anim="float"] .w span { opacity:0; transform:translateY(.5em); filter:blur(6px); animation:pmxFloat 2.1s cubic-bezier(.2,.8,.2,1) forwards; }
  @keyframes pmxFloat { to { opacity:1; transform:none; filter:none; } }
  .pmx-viz-title[data-anim="decode"] .w span { transform:none; animation:none; font-variant-numeric:tabular-nums; }
  .pmx-viz[data-style="skulptur"] .pmx-viz-lyrics { right:47%; }
  @keyframes pmxUp { to { transform:translateY(0); } }
  .pmx-viz-artist { font:500 12px var(--mono); letter-spacing:.16em; text-transform:uppercase; margin-top:16px; opacity:.85; }
  .pmx-viz-mood { display:flex; flex-direction:column; align-items:flex-end; gap:6px; font:500 11px var(--mono); letter-spacing:.14em; text-transform:uppercase; flex:none; }
  .pmx-viz-mood span { border:1px solid currentColor; border-radius:999px; padding:5px 11px; background:rgba(0,0,0,.25); backdrop-filter:blur(8px); }
  .pmx-viz-mood .acc { background:#f2efe9; color:#000; border-color:#f2efe9; }
  .pmx-viz-mood .dim { opacity:.5; border-style:dashed; }
  .pmx-hidebar [data-testid="now-playing-bar"], .pmx-hidebar .Root__now-playing-bar { display:none !important; }
  .pmx-viz-player { position:absolute; left:0; right:0; bottom:0; padding:14px 40px 18px; z-index:3;
    background:linear-gradient(transparent, rgba(0,0,0,.55) 45%); font:500 11px var(--mono); letter-spacing:.08em; }
  .pv-time { display:flex; align-items:center; gap:14px; font-variant-numeric:tabular-nums; }
  .pv-track { position:relative; flex:1; height:22px; cursor:pointer; }
  .pv-track::before { content:""; position:absolute; left:0; right:0; top:10px; height:2px; background:rgba(242,239,233,.22); border-radius:2px; }
  .pv-fill { position:absolute; left:0; right:0; top:10px; height:2px; background:#f2efe9; transform-origin:left; transform:scaleX(0); border-radius:2px; }
  .pv-knob { position:absolute; top:6px; width:10px; height:10px; margin-left:-5px; border-radius:50%; background:#f2efe9; opacity:0; transition:opacity .2s; }
  .pv-track:hover .pv-knob { opacity:1; }
  .pv-sections i { position:absolute; top:5px; width:1px; height:12px; background:#f2efe9; opacity:.55; }
  .pv-trans { position:absolute; inset:0; overflow:hidden; pointer-events:none; }
  .pv-trans i { pointer-events:auto; position:absolute; top:7px; height:8px; border-radius:4px; background:linear-gradient(90deg, rgba(242,239,233,.15), rgba(242,239,233,.55)); }
  .pv-trans i.in { background:linear-gradient(90deg, rgba(242,239,233,.55), rgba(242,239,233,.15)); }
  .pv-trans i.auto { background:repeating-linear-gradient(90deg, rgba(242,239,233,.35) 0 3px, transparent 3px 6px); }
  .pv-row { display:grid; grid-template-columns:1fr auto 1fr; align-items:center; gap:16px; margin-top:6px; }
  .pv-next { display:flex; align-items:center; gap:10px; min-width:0; cursor:pointer; opacity:.85; }
  .pv-next:hover { opacity:1; }
  .pv-nimg { width:40px; height:40px; border-radius:4px; object-fit:cover; flex:none; }
  .pv-ntext { display:flex; flex-direction:column; min-width:0; gap:2px; }
  .pv-ntext b, .pv-ntext span { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .pv-ntext b { font:700 13px "Spotify Mix","CircularSp",system-ui,sans-serif; letter-spacing:0; }
  .pv-ctl { display:flex; align-items:center; gap:14px; }
  .pv-ctl button, .pv-right button { background:none; border:none; color:#f2efe9; opacity:.75; cursor:pointer; padding:4px; display:flex; align-items:center; gap:6px; font:inherit; }
  .pv-ctl button:hover, .pv-right button:hover, .pv-ctl button.on, .pv-right button.on { opacity:1; }
  .pv-ctl button.on svg, .pv-right button.on svg { fill:#1ed760; }
  .pv-ctl button.one::after { content:"1"; font-size:9px; margin-left:-6px; color:#1ed760; }
  .pv-ctl svg, .pv-right svg { width:20px; height:20px; fill:#f2efe9; }
  .pv-ctl .pv-play { width:44px; height:44px; border-radius:50%; background:#f2efe9; justify-content:center; opacity:1; }
  .pv-ctl .pv-play svg { fill:#000; width:22px; height:22px; }
  .pv-ctl .pv-play:hover { transform:scale(1.05); }
  .pv-right { display:flex; align-items:center; justify-content:flex-end; gap:10px; }
  .pv-improve { border:1px solid rgba(242,239,233,.3) !important; border-radius:999px; padding:5px 11px 5px 8px !important; text-transform:uppercase; letter-spacing:.1em; }
  .pv-improve.off { display:none !important; }
  .pv-improve.busy { opacity:.4 !important; pointer-events:none; }
  .pv-improve svg { width:14px; height:14px; }
  .pv-vol { width:90px; accent-color:#f2efe9; cursor:pointer; }
  .pmx-viz.opts-closed .pmx-viz-ctl > :not(.pmx-viz-opt) { display:none; }
  .pmx-viz.dock .pmx-viz-player { display:none; }
  .pmx-viz-ctl { position:absolute; top:112px; right:40px; display:flex; gap:8px; flex-wrap:wrap; justify-content:flex-end; opacity:.35;
    transition:opacity .35s; pointer-events:auto; z-index:2; }
  .pmx-viz.ui .pmx-viz-ctl, .pmx-viz-ctl:hover, .pmx-viz-ctl:focus-within { opacity:1; }
  .pmx-viz-pill, .pmx-viz-sel { font:500 11px var(--mono); letter-spacing:.12em; text-transform:uppercase; color:#f2efe9; background:rgba(10,10,10,.5);
    backdrop-filter:blur(12px); border:1px solid rgba(242,239,233,.25); border-radius:999px; padding:9px 15px; cursor:pointer; }
  .pmx-viz-pill:hover, .pmx-viz-sel:hover { border-color:#f2efe9; }
  .pmx-viz-pill.on { background:#f2efe9; color:#000; }
  .pmx-viz-sel option { background:#111; color:#f2efe9; }
  .pmx-viz-ctl, .pmx-viz-ctl * { cursor:pointer; }
  .pmx-viz:not(.style3d) [data-c="scene"] { display:none; }
  .pmx-viz:fullscreen, .pmx-viz.win { border-radius:0; }
  .pmx-viz.win { z-index:9999; }
  .pmx-viz.dock [data-c="win"] { display:none; }
  .pmx-viz { container-type:size; }
  @container (max-width: 900px) {
    .pmx-viz-top { padding:22px 24px; }
    .pmx-viz-bottom { padding:0 24px; flex-direction:column; align-items:flex-start; gap:12px; }
    .pmx-viz-mood { flex-direction:row; flex-wrap:wrap; align-items:flex-start; }
    .pmx-viz-player { padding:12px 24px 14px; }
    .pv-row { grid-template-columns:auto 1fr; }
    .pv-next { display:none; }
    .pv-right { justify-content:flex-end; }
    .pv-vol { width:64px; }
    .pmx-viz-ctl { top:96px; right:24px; left:24px; justify-content:flex-start; }
    .pmx-viz-pill, .pmx-viz-sel { padding:7px 11px; font-size:10px; }
    .pmx-viz-stats { gap:14px; }
    .pmx-viz-stats b { font-size:16px; }
    .pmx-viz-lyrics { left:5%; right:5%; top:20%; bottom:42%; }
  }
  .pmx-viz .pmx-viz-gl { cursor:default; }
  .pmx-viz.dock { border-radius:0; pointer-events:none; background:transparent;
    -webkit-mask-image:linear-gradient(transparent, #000 45%); mask-image:linear-gradient(transparent, #000 45%); }
  .pmx-viz.dock .pmx-viz-top, .pmx-viz.dock .pmx-viz-bottom, .pmx-viz.dock .pmx-viz-lyrics, .pmx-viz.dock .pmx-viz-lines,
  .pmx-viz.dock .pmx-viz-grain { display:none; }
  .pmx-viz.dock .pmx-viz-ctl { top:auto; bottom:10px; right:16px; opacity:.25; pointer-events:auto; }
  .pmx-viz.dock .pmx-viz-ctl:hover { opacity:1; }
  .pmx-viz.dock .pmx-viz-ctl .pmx-viz-sel[data-c="scene"], .pmx-viz.dock .pmx-viz-ctl .pmx-viz-sel[data-c="theme"], .pmx-viz.dock [data-c="lyrics"], .pmx-viz.dock [data-c="fs"] { display:none; }
  .pmx-viz:not(.haslyrics) [data-c="sync"] { display:none; }
  .pmx-viz.calm .pmx-viz-title { opacity:.85; }
  .pmx .ib.wide { width:auto; padding:0 8px; font-size:12px; }
  .pmx-tr-btn { background:none; border:1px solid var(--spice-button-disabled, #535353); color:var(--spice-text, #fff); border-radius:999px;
    font-size:12px; line-height:18px; padding:0 6px; margin-left:6px; cursor:pointer; opacity:.75; }
  .pmx-tr-btn:hover { opacity:1; border-color:var(--spice-button, #1db954); }
  .pmx-mixall { margin-left:8px; display:inline-flex; align-items:center; gap:6px; }
  .pmx-mixall-ic svg { display:block; }
  .pmx .chk { display:flex; gap:6px; align-items:center; font-weight:400; margin:0; font-size:12.5px; }
  `;
  document.head.appendChild(style);

  // ---------------------------------------------------------------------------
  // Oberfläche
  // ---------------------------------------------------------------------------
  let root = null;

  // Neuzeichnen erst nach dem laufenden Klick: Würde das geklickte Element sofort ersetzt,
  // hielte Spotify den Klick für einen Klick außerhalb des Fensters und schlösse es.
  let renderTimer = null;
  function render() {
    if (renderTimer) return;
    renderTimer = setTimeout(() => {
      renderTimer = null;
      if (!root) return;
      if (state.busy) return (root.innerHTML = `<div class="busy">${esc(state.busy)}</div>`);
      ({ setup: renderSetup, review: renderReview, mix: renderMix })[state.step]();
    }, 0);
  }
  function setBusy(msg) {
    state.busy = msg;
    render();
  }
  const $ = (s) => root.querySelector(s);
  const trackMeta = (t) =>
    `<img class="cov" src="${esc(t.image)}"><div class="meta"><div>${esc(t.name)}</div><div class="muted">${esc(t.artists.map((a) => a.name).join(", "))}</div></div>`;

  function learnSummary() {
    const s = profile.samples;
    if (!s.length) return "Noch nichts gelernt – die Übergänge folgen DJ-Regeln.";
    const own = s.filter((x) => x.own).length;
    return `${s.length} echte Übergänge gelernt (${own} aus deinen Playlists, ${s.length - own} aus anderen Mixen).`;
  }

  function renderSetup() {
    if (state.mode === "existing") return renderExisting();
    if (state.mode === "pending") return renderPending();
    root.innerHTML = modeTabs() + `
      <div>
        <label for="pmx-theme">Thema</label>
        <input type="text" id="pmx-theme" placeholder="z. B. Herbst, Sommerabend am See, Deep House" value="${esc(state.theme)}">
        <div class="hint">Damit werden passende Playlists und Songs gesucht.</div>
      </div>
      <div class="ac">
        <label for="pmx-search">Künstler oder Songs als Vorlage (optional)</label>
        <input type="text" id="pmx-search" placeholder="Namen tippen – Vorschläge erscheinen automatisch" autocomplete="off">
        <div class="drop" id="pmx-drop"></div>
        <div class="chips" id="pmx-chips"></div>
      </div>
      <div class="note">
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;justify-content:space-between">
          <b>Künstler-Vorschläge</b>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <select id="pmx-afilter" aria-label="Künstler-Vorschläge filtern" style="width:auto">
              ${[["all", "Alle passenden"], ["new", "Nur neue Künstler"], ["taste", "Aus meinem Geschmack"]].map(([v, l]) => `<option value="${v}" ${state.artistFilter === v ? "selected" : ""}>${l}</option>`).join("")}
            </select>
            <button class="btn sec" id="pmx-asugg">Vorschlagen</button>
          </div>
        </div>
        <div class="chips" id="pmx-asl"></div>
      </div>
      <div class="grid">
        <div><label for="pmx-name">Name der Playlist</label><input type="text" id="pmx-name" placeholder="z. B. Herbst Mix" value="${esc(state.name)}"></div>
        <div><label for="pmx-count">Anzahl Songs</label><input type="number" id="pmx-count" min="5" max="100" value="${state.count}"></div>
        <div><label for="pmx-maxart">Max. pro Künstler</label>
          <select id="pmx-maxart" title="Wie viele Songs desselben Künstlers höchstens vorkommen">
            ${[[1, "1"], [2, "2"], [3, "3"], [5, "5"], [8, "8"], [99, "egal"]].map(([v, l]) => `<option value="${v}" ${state.maxPerArtist === v ? "selected" : ""}>${l}</option>`).join("")}
          </select></div>
        <div><label for="pmx-energy">Energieverlauf</label>
          <select id="pmx-energy">
            <option value="rise" ${state.energyMode === "rise" ? "selected" : ""}>Aufbauend (DJ-Set)</option>
            <option value="steady" ${state.energyMode === "steady" ? "selected" : ""}>Gleichmäßig</option>
            <option value="free" ${state.energyMode === "free" ? "selected" : ""}>Nur beste Übergänge</option>
          </select></div>
        <div><label for="pmx-len">Übergangslänge</label>
          <select id="pmx-len">
            ${[["short", "Eher kurz"], ["balanced", "Ausgewogen"], ["long", "Eher länger"], ["xlong", "Möglichst lang"]].map(([v, l]) => `<option value="${v}" ${state.lenPref === v ? "selected" : ""}>${l}</option>`).join("")}
          </select></div>
        <div><label for="pmx-depth">Gründlichkeit</label>
          <select id="pmx-depth">
            ${[[5, "Schnell"], [20, "Gründlich"], [60, "Sehr gründlich"], [180, "Extrem gründlich (dauert)"]].map(([v, l]) => `<option value="${v}" ${state.depth === v ? "selected" : ""}>${l}</option>`).join("")}
          </select></div>
          <div><label for="pmx-bpm">Tempo (BPM)</label>
            <select id="pmx-bpm" title="Spotify mischt im Takt, wenn sich das Tempo um höchstens etwa 8 % unterscheidet">
              ${[["fit", "Im Takt, wenn es passt"], ["strict", "Möglichst alles im Takt"]].map(([v, l]) => `<option value="${v}" ${state.bpmMode === v ? "selected" : ""}>${l}</option>`).join("")}
            </select></div>
      </div>
      <div>
        <label for="pmx-ratio">Mischung: <span id="pmx-mixlbl"></span></label>
        <input type="range" id="pmx-ratio" min="0" max="100" step="10" value="${state.themeMix}" style="width:100%">
        <div class="hint">Links: Songs passend zu deinen Künstlern · Rechts: typische Songs zum Thema</div>
      </div>
      <div class="note learn">
        <div><b>Dein Mix-Stil</b><br><span class="muted">${esc(learnSummary())}</span></div>
        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
          <label class="chk" for="pmx-public"><input type="checkbox" id="pmx-public"> auch öffentliche Mixe</label>
          <button class="btn sec" id="pmx-learn">Aus Mixen lernen</button>
        </div>
      </div>
      <div class="actions"><button class="btn" id="pmx-go">Vorschläge suchen</button></div>`;

    bindModeTabs();
    const saveFields = () => {
      state.theme = $("#pmx-theme").value;
      state.name = $("#pmx-name").value;
      state.count = clamp(parseInt($("#pmx-count").value, 10) || 30, 5, 100);
      state.energyMode = $("#pmx-energy").value;
      state.maxPerArtist = +$("#pmx-maxart").value || 3;
      state.themeMix = +$("#pmx-ratio").value;
      state.depth = +$("#pmx-depth").value;
      state.bpmMode = $("#pmx-bpm")?.value || state.bpmMode;
      state.lenPref = $("#pmx-len").value;
    };
    const mixLbl = () => {
      const v = +$("#pmx-ratio").value;
      $("#pmx-mixlbl").textContent = `${100 - v} % Künstler-Richtung · ${v} % typisch „${$("#pmx-theme").value.trim() || "Thema"}“`;
    };
    mixLbl();
    $("#pmx-ratio").addEventListener("input", mixLbl);
    $("#pmx-theme").addEventListener("input", mixLbl);

    const renderChips = () => {
      $("#pmx-chips").innerHTML = state.seeds
        .map((s, i) => `<span class="chip">${s.image ? `<img src="${esc(s.image)}">` : s.type === "artist" ? "🎤" : "🎵"}<span>${esc(s.name)}</span>${s.type === "artist" ? `<select class="want" data-want="${i}" title="Wie viele Songs von diesem Künstler">${[null, 3, 5, 8, 12, 20, ...(s.want && ![3, 5, 8, 12, 20].includes(s.want) ? [s.want] : [])].map((v) => `<option value="${v || ""}" ${(s.want || null) === v ? "selected" : ""}>${v ? v + " Songs" : "normal"}</option>`).join("")}</select>` : ""}<button data-rm="${i}" title="Entfernen">✕</button></span>`)
        .join("");
      root.querySelectorAll("[data-want]").forEach((sel) => sel.addEventListener("change", () => setTimeout(() => { state.seeds[+sel.dataset.want].want = sel.value ? +sel.value : null; renderChips(); }, 0)));
      root.querySelectorAll("[data-rm]").forEach((b) => b.addEventListener("click", () => setTimeout(() => { state.seeds.splice(+b.dataset.rm, 1); renderChips(); }, 0)));
    };
    renderChips();

    // Künstler-Vorschläge: anklicken = als Vorlage übernehmen
    const renderArtistSugg = () => {
      const box = $("#pmx-asl");
      if (!box) return;
      const list = state.artistSugg;
      box.innerHTML = !list ? `<span class="muted">Passend zu Thema und Vorlagen – auch Künstler, die du noch nicht kennst.</span>`
        : !list.length ? `<span class="muted">Keine Vorschläge gefunden – gib ein Thema oder Künstler ein.</span>`
        : list.map((c, i) => `<button class="chip achip" data-as="${i}" title="${esc([...c.why].join(" · "))}">${c.image ? `<img src="${esc(c.image)}">` : "🎤"}<span>${esc(c.name)}</span><span class="tag">${c.isKnown ? "kennst du" : "neu"}</span></button>`).join("");
      box.querySelectorAll("[data-as]").forEach((b) => b.addEventListener("click", () => setTimeout(() => {
        const [c] = state.artistSugg.splice(+b.dataset.as, 1);
        if (!state.seeds.some((x) => x.uri === c.uri)) state.seeds.push({ type: "artist", uri: c.uri, id: idOf(c.uri), name: c.name, sub: "Künstler", image: c.image });
        renderChips();
        renderArtistSugg();
      }, 0)));
    };
    renderArtistSugg();
    $("#pmx-asugg").addEventListener("click", async () => {
      saveFields();
      state.artistFilter = $("#pmx-afilter").value;
      const btn = $("#pmx-asugg");
      btn.disabled = true;
      btn.textContent = "Suche …";
      try { state.artistSugg = await suggestArtists(state.artistFilter); } catch (e) { console.error(e); notify("Keine Vorschläge möglich.", true); }
      btn.disabled = false;
      btn.textContent = "Vorschlagen";
      renderArtistSugg();
    });

    // Autovervollständigung
    const input = $("#pmx-search"), drop = $("#pmx-drop");
    let results = [], sel = 0, timer, reqId = 0;
    const showDrop = () => {
      const artists = results.filter((r) => r.type === "artist"), tracks = results.filter((r) => r.type === "track");
      const row = (r) => {
        const i = results.indexOf(r);
        return `<div class="res ${i === sel ? "sel" : ""}" data-i="${i}"><img class="cov ${r.type === "artist" ? "round" : ""}" src="${esc(r.image)}">
          <div class="meta"><div>${esc(r.name)}</div><div class="muted">${esc(r.sub)}</div></div></div>`;
      };
      drop.innerHTML = results.length
        ? (artists.length ? `<h4>Künstler</h4>${artists.map(row).join("")}` : "") + (tracks.length ? `<h4>Songs</h4>${tracks.map(row).join("")}` : "")
        : "";
      drop.querySelectorAll(".res").forEach((el) => el.addEventListener("mousedown", (e) => { e.preventDefault(); const i = +el.dataset.i; setTimeout(() => choose(i), 0); }));
    };
    const closeDrop = () => { clearTimeout(timer); reqId++; results = []; showDrop(); };
    const choose = (i) => {
      const r = results[i];
      if (!r) return;
      if (!state.seeds.some((s) => s.uri === r.uri)) state.seeds.push(r);
      input.value = "";
      closeDrop();
      renderChips();
      input.focus();
    };
    input.addEventListener("input", () => {
      clearTimeout(timer);
      const q = input.value.trim();
      if (q.length < 2) return closeDrop();
      timer = setTimeout(async () => {
        const my = ++reqId;
        const r = await safe(() => search(q, 15));
        if (my !== reqId || !r) return;
        results = [
          ...r.artists.slice(0, 5),
          ...r.tracks.slice(0, 5).map((t) => ({ type: "track", uri: t.uri, id: t.id, name: t.name, sub: t.artists.map((a) => a.name).join(", "), artists: t.artists, image: t.image })),
        ];
        sel = 0;
        showDrop();
      }, 220);
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Escape") return closeDrop();
      if (!results.length) return;
      if (e.key === "ArrowDown") { sel = (sel + 1) % results.length; showDrop(); e.preventDefault(); }
      else if (e.key === "ArrowUp") { sel = (sel - 1 + results.length) % results.length; showDrop(); e.preventDefault(); }
      else if (e.key === "Enter") { choose(sel); e.preventDefault(); }
    });
    input.addEventListener("blur", () => setTimeout(() => { if (document.activeElement !== input) closeDrop(); }, 150));

    $("#pmx-learn").addEventListener("click", async () => {
      saveFields();
      const pub = $("#pmx-public").checked;
      setBusy("Suche gemixte Playlists …");
      try {
        const pr = await learn(pub, (m) => { state.busy = m; render(); });
        notify(pr.samples.length ? `${pr.samples.length} Übergänge gelernt.` : "Keine eigenen Mix-Übergänge gefunden.");
      } catch (e) {
        console.error(e);
        notify("Lernen fehlgeschlagen: " + e.message, true);
      }
      setBusy("");
    });

    $("#pmx-go").addEventListener("click", async () => {
      saveFields();
      if (!state.theme.trim() && !state.seeds.length) return notify("Bitte ein Thema oder mindestens einen Künstler/Song angeben.", true);
      setBusy("Suche passende Songs …");
      try {
        state.rejected = new Set();
        const sorted = await collectCandidates();
        const seedTracks = state.seeds
          .filter((s) => s.type === "track")
          .map((s) => ({ track: seedTrackToTrack(s), score: 99, reasons: new Set(["Deine Vorlage"]), accepted: true }));
        const focus = state.seeds.filter((x) => x.type === "artist" && x.want > 0).map((x) => ({ name: x.name.toLowerCase(), want: x.want }));
        const { picked, rest, short } = pickDiverse(sorted, Math.max(0, state.count - seedTracks.length), seedTracks, state.maxPerArtist, focus);
        if (short.length) notify("Weniger Songs gefunden als gewünscht: " + short.map((x) => `${state.seeds.find((y) => y.name.toLowerCase() === x.name)?.name || x.name} (${x.got} von ${x.want})`).join(", "));
        state.candidates = [...seedTracks, ...picked.map((c) => ({ ...c, accepted: true }))];
        state.pool = rest;
        if (!picked.length) notify("Keine Vorschläge gefunden – versuch ein anderes Thema.", true);
        else state.step = "review";
      } catch (e) {
        console.error(e);
        notify("Fehler beim Suchen: " + e.message, true);
      }
      setBusy("");
    });
  }

  function renderReview() {
    const acc = state.candidates.filter((c) => c.accepted).length;
    const y = $(".list")?.scrollTop || 0;
    root.innerHTML = `
      <div class="note">▶ reinhören · ✓ behalten · ✕ rauswerfen. Mit „Abgelehnte ersetzen“ kommen neue Vorschläge.</div>
      <div class="list">${state.candidates
        .map((c, i) => `<div class="trk ${c.accepted ? "" : "off"}">
            <button class="ib" data-play="${i}" title="Anhören">▶</button>
            ${trackMeta(c.track)}
            <div class="side" style="max-width:34%">${[...c.reasons].slice(0, 2).map((r) => `<span class="tag">${esc(r)}</span>`).join("")}</div>
            <button class="ib ${c.accepted ? "yes" : ""}" data-yes="${i}" title="Behalten">✓</button>
            <button class="ib ${c.accepted ? "" : "no"}" data-no="${i}" title="Ablehnen">✕</button>
          </div>`)
        .join("")}</div>
      <div class="actions">
        <button class="btn sec" id="pmx-back">Zurück</button>
        <button class="btn sec" id="pmx-more" ${state.pool.length ? "" : "disabled"}>Abgelehnte ersetzen</button>
        <button class="btn" id="pmx-mix" ${acc >= 2 ? "" : "disabled"}>Weiter zum Mix (${acc})</button>
      </div>`;

    $(".list").scrollTop = y;
    const keepScroll = (fn) => fn;
    root.querySelectorAll("[data-play]").forEach((b) => b.addEventListener("click", () => playUri(state.candidates[+b.dataset.play].track.uri)));
    root.querySelectorAll("[data-yes]").forEach((b) => b.addEventListener("click", keepScroll(() => { state.candidates[+b.dataset.yes].accepted = true; render(); })));
    root.querySelectorAll("[data-no]").forEach((b) => b.addEventListener("click", keepScroll(() => { state.candidates[+b.dataset.no].accepted = false; render(); })));
    $("#pmx-back").addEventListener("click", () => { state.step = "setup"; render(); });
    $("#pmx-more").addEventListener("click", () => {
      const rejected = state.candidates.filter((c) => !c.accepted);
      rejected.forEach((c) => state.rejected.add(c.track.uri));
      const kept = state.candidates.filter((c) => c.accepted);
      const { picked, rest } = pickDiverse(state.pool.filter((c) => !state.rejected.has(c.track.uri)), rejected.length, kept, state.maxPerArtist);
      state.candidates = [...kept, ...picked.map((c) => ({ ...c, accepted: true }))];
      state.pool = rest;
      if (!picked.length) notify("Keine weiteren Vorschläge – ergänze Thema oder Vorlagen.");
      render();
    });
    $("#pmx-mix").addEventListener("click", async () => {
      const tracks = state.candidates.filter((c) => c.accepted).map((c) => c.track);
      setBusy("Lade Audio-Merkmale …");
      try {
        let d = 0;
        await pool(tracks, 6, async (t) => { await features(t); state.busy = `Lade Audio-Merkmale … ${++d}/${tracks.length}`; render(); });
        await analyzeTracks(tracks, (k, n) => { state.busy = `Analysiere Beats, Gesang und Wellenformen … ${k}/${n}`; render(); });
        const missing = tracks.filter((t) => !t.ana?.ok).length;
        state.ordered = await optimizeMix(tracks, state.depth, (m) => { state.busy = m; render(); });
        await planAll((k, n) => { state.busy = `Feinabstimmung der Übergänge … ${k}/${n}`; render(); });
        state.missing = missing;
        state.step = "mix";
      } catch (e) {
        console.error(e);
        notify("Fehler bei der Analyse: " + e.message, true);
      }
      setBusy("");
    });
  }

  const qColor = (q) => (q >= 75 ? "#1db954" : q >= 50 ? "#e8b430" : "#e2554f");

  function transitionInfo(p, a, b) {
    if (p.kept)
      return `<div>🔗 <b>Übergang bleibt wie bisher</b>${p.orig ? ` · eigener Übergang (${esc(presetName(p.orig.preset?.id))}, ${(p.orig.overlap?.durationMs / 1000 || 0).toFixed(1)} s)` : " · Spotify-Standard"}</div>`;
    const c = p.cand;
    const tr = compose(p);
    if (!tr) return `<div class="muted">Spotify kann diese zwei Songs nicht mixen – hier gibt es keinen Übergang.</div>`;
    const o = tr.overlap;
    const notes = [];
    if (c) {
      notes.push(c.both < 0.5 && c.vo < 0.15 ? "✓ kein Gesang übereinander" : c.both < 2 ? `Gesang überlagert kaum (${c.both.toFixed(1)} s)` : `⚠ Gesang überlagert ${c.both.toFixed(1)} s`);
      if (c.cutA > 0.4) notes.push("⚠ Satz im alten Song wird abgeschnitten");
      if (c.midSentenceB > 0.4) notes.push("⚠ neuer Song setzt im Satz ein");
      if (c.crowd > 0.5) notes.push("✓ an Punkten, die echte Nutzer für diese Songs wählen");
      if (c.bass > 0.45) notes.push("Bässe überlagern sich – Vorlage mit Bass-Wechsel");
      if (p.special) notes.unshift(p.special);
      if (p.vol) notes.push(`♪ Lautstärke folgt dem Gesang (${p.vol.count}×): wer allein singt, wird kurz lauter`);
      if (LOOP_DEF[p.loopStyle]?.note) notes.push(LOOP_DEF[p.loopStyle].note);
      else if (LOOP_DEF[p.loopStyle]) notes.push("Loop: ein Stück des alten Songs läuft weiter");
      if (c.dropHit && p.presetId !== 13) notes.push("✓ neuer Song setzt im Drop ein");
      if (p.loopStyle === 5) notes.push("Loop-Rolle baut Spannung vor dem Einsatz auf");
      if (p.fxId) notes.push(`${FX[p.fxId] || "Effekt"} am Ende des alten Songs`);
    } else notes.push("Keine Analyse-Daten – Spotifys Standardpunkte");
    const fa = a.ana, fb = b.ana;
    const keyTxt = fa?.cam && fb?.cam ? `${fa.cam.label} → ${fb.cam.label}` : "";
    const bpmTxt = fa?.bpm && fb?.bpm ? `${Math.round(fa.bpm)} → ${Math.round(fb.bpm)} BPM${p.beat ? "" : " · ohne Beatmatch"}` : "";
    const ids = Object.keys(PRESETS).map(Number);
    if (!ids.includes(p.presetId)) ids.push(p.presetId);
    const lenOpts = p.beat ? [4, 8, 16, 32] : [2, 3, 4, 6, 8];
    const curLen = c ? c.bars : null;
    const ancSel = (side, S, cur, auto) => {
      const L = anchorOptions(S, side, p.beat);
      if (cur && !L.some((x) => x.t === cur.t && x.end === cur.end)) L.push({ label: fmtTime(cur.t), ...cur });
      return L.length ? `<select data-anc="${side}" title="${side === "out" ? "Festpunkt im alten Lied: Hier steigt der Übergang aus" : "Festpunkt im neuen Lied: Hier steigt der Übergang ein"}"><option value="">${auto}</option>${L.map((x) => `<option value="${x.t}|${x.end}" ${cur && x.t === cur.t && x.end === cur.end ? "selected" : ""}>${esc((side === "out" ? "Aus: " : "Ein: ") + x.label)}</option>`).join("")}</select>` : "";
    };
    return `<div class="ctl">
        <select data-preset="${esc(String(ids.indexOf(p.presetId)))}" data-i>${ids.map((id) => `<option value="${id}" ${id === p.presetId ? "selected" : ""}>${esc(presetName(id))}</option>`).join("")}</select>
        <select data-len>${lenOpts.map((v) => `<option value="${v}" ${v === curLen ? "selected" : ""}>${v} ${p.beat ? "Takte" : "Sek."}</option>`).join("")}</select>
        <select data-fx>${Object.entries(FX).map(([v, l]) => `<option value="${v}" ${+v === p.fxId ? "selected" : ""}>${esc(l)}</option>`).join("")}</select>
        ${p.beat ? `<select data-loop>${Object.entries(LOOPS).map(([v, l]) => `<option value="${v}" ${+v === p.loopStyle ? "selected" : ""}>${esc(l)}</option>`).join("")}</select>` : ""}
        ${c ? ancSel("out", fa, p.ancA, "Ausstieg: frei") + ancSel("in", fb, p.ancB, "Einstieg: frei") : ""}
        ${p.learned ? `<span class="tag">gelernt</span>` : ""}${p.ancAuto ? `<span class="tag">Festpunkt automatisch</span>` : p.userPreset || p.userFx || p.ancA || p.ancB ? `<span class="tag">von dir</span>` : ""}
        <span class="muted">Qualität ${p.quality}/100</span>
      </div>
      <div>Ab <b>${fmtTime(o.startAMs / 1000)}</b> im alten Song · ${(o.durationMs / 1000).toFixed(1)} s · neuer Song ab <b>${fmtTime(o.startBMs / 1000)}</b>${keyTxt ? " · " + esc(keyTxt) : ""}${bpmTxt ? " · " + esc(bpmTxt) : ""}</div>
      <div class="muted">${esc(notes.join(" · "))}</div>`;
  }

  function renderMix() {
    const scored = state.plan.filter((p) => !p.kept);
    const avg = scored.length ? Math.round(scored.reduce((s, p) => s + p.quality, 0) / scored.length) : 0;
    const clean = scored.filter((p) => p.cand && p.cand.both < 0.5 && p.cand.vo < 0.15).length;
    const inplace = state.mode === "existing" && state.src && state.target !== "copy";
    let html = `<div class="note">Reihenfolge und Übergänge nach Gesang, Takt, Phrasen, Bass, Tonart und Energie optimiert ·
      Ø Qualität <b>${avg}/100</b> · ${clean}/${scored.length} neue Übergänge ohne Gesang übereinander${scored.length < state.plan.length ? ` · ${state.plan.length - scored.length} behalten` : ""}.
      ${state.missing ? `<br>⚠ Für ${state.missing} Song(s) hat Spotify keine Detail-Analyse – dort gelten einfachere Regeln.` : ""}</div><div class="list">`;
    state.ordered.forEach((t, i) => {
      const A = t.ana;
      html += `<div class="trk">
        <span class="muted" style="width:20px;text-align:right;flex:none">${i + 1}</span>
        ${trackMeta(t)}
        ${state.src?.keepPos?.has(t.uid) ? `<span title="Platz behalten">📌</span>` : ""}
        <div class="side">${A?.bpm ? Math.round(A.bpm) + " BPM" : "– BPM"} · ${A?.cam ? A.cam.label : "–"}<br>
          Energie <span class="bar"><i style="width:${Math.round((t.feat?.energy ?? 0.5) * 100)}%"></i></span></div>
        <button class="ib" data-up="${i}" ${i === 0 ? "disabled" : ""} title="Nach oben">↑</button>
        <button class="ib" data-down="${i}" ${i === state.ordered.length - 1 ? "disabled" : ""} title="Nach unten">↓</button>
      </div>`;
      const p = state.plan[i];
      if (p) html += `<div class="tr" data-tr="${i}" style="--q:${p.kept ? "var(--spice-subtext)" : qColor(p.quality)}">${transitionInfo(p, t, state.ordered[i + 1])}</div>`;
    });
    html += `</div>
      <div class="actions">
        <button class="btn sec" id="pmx-back">Zurück</button>
        <button class="btn sec" id="pmx-reopt">Nochmal optimieren</button>
        <button class="btn sec" id="pmx-anc" title="Wählt je Übergang einen markanten Punkt (Drop, Refrain, Gesangsgrenze), wenn er dadurch nicht schlechter wird – und wechselt dabei ab">Festpunkte automatisch</button>
        ${inplace ? `<div class="muted" style="align-self:center">Die bisherige Reihenfolge wird gesichert und lässt sich wiederherstellen.</div>` : ""}
        <button class="btn" id="pmx-create">${inplace ? "Änderungen in „" + esc(state.src.name) + "“ übernehmen" : "Playlist mit Mix erstellen"}</button>
      </div>`;
    const y = $(".list")?.scrollTop || 0;
    root.innerHTML = html;
    $(".list").scrollTop = y;

    const replan = async (i, overrides) => {
      state.plan[i] = await planAt(i, overrides);
      render();
    };
    const move = async (i, d) => {
      const o = state.ordered;
      [o[i], o[i + d]] = [o[i + d], o[i]];
      const lo = Math.max(0, Math.min(i, i + d) - 1), hi = Math.min(o.length - 2, Math.max(i, i + d));
      for (let k = lo; k <= hi; k++) state.plan[k] = await planAt(k);
      render();
    };
    root.querySelectorAll("[data-up]").forEach((b) => b.addEventListener("click", () => move(+b.dataset.up, -1)));
    root.querySelectorAll("[data-down]").forEach((b) => b.addEventListener("click", () => move(+b.dataset.down, 1)));
    root.querySelectorAll(".tr[data-tr]").forEach((box) => {
      const i = +box.dataset.tr;
      const p = state.plan[i];
      box.querySelector("select[data-preset]")?.addEventListener("change", (e) => {
        p.presetId = +e.target.value;
        if (p.presetObj?.id !== p.presetId) p.presetObj = null;
        p.userPreset = true;
        render();
      });
      const keep = () => ({ presetId: p.userPreset ? p.presetId : undefined, fxId: p.userFx ? p.fxId : undefined, loopStyle: p.userFx ? p.loopStyle : undefined, ancA: p.ancA, ancB: p.ancB });
      box.querySelectorAll("select[data-anc]").forEach((sel) => sel.addEventListener("change", (e) => {
        const [t, end] = e.target.value.split("|").map(Number), anc = e.target.value ? { t, end } : undefined;
        replan(i, { ...keep(), [sel.dataset.anc === "out" ? "ancA" : "ancB"]: anc }); // Länge und Stelle sucht der Planer um den Festpunkt neu
      }));
      box.querySelector("select[data-len]")?.addEventListener("change", (e) => replan(i, { ...keep(), bars: +e.target.value }));
      box.querySelector("select[data-fx]")?.addEventListener("change", (e) => { p.fxId = +e.target.value; p.userFx = true; render(); });
      box.querySelector("select[data-loop]")?.addEventListener("change", (e) =>
        replan(i, { ...keep(), bars: p.cand?.bars, loopStyle: +e.target.value, fxId: p.fxId })
      );
    });
    $("#pmx-back").addEventListener("click", () => { state.step = state.mode === "existing" ? "setup" : "review"; render(); });
    $("#pmx-anc").addEventListener("click", async () => {
      setBusy("Suche markante Festpunkte …");
      try {
        const n = await autoAnchors((k, m) => { state.busy = `Suche markante Festpunkte … ${k}/${m}`; render(); });
        Spicetify.showNotification(n ? `${n} Übergänge halten sich jetzt an einem markanten Punkt fest.` : "Kein Festpunkt war besser als die freie Planung.");
      } catch (e) { console.warn("[PlaylistMixer] Festpunkte", e); }
      state.busy = ""; render();
    });
    $("#pmx-reopt").addEventListener("click", async () => {
      setBusy("Suche eine bessere Reihenfolge …");
      try {
        const ex = state.mode === "existing" && state.src;
        const wt = ex ? workingTracks() : null;
        state.ordered = !ex
          ? await optimizeMix(state.ordered, state.depth, (m) => { state.busy = m; render(); })
          : state.target === "keep"
            ? keepOrder(wt)
            : await optimizeMix(wt, state.depth, (m) => { state.busy = m; render(); }, sourceConstraints(wt));
        await planAll((k, n) => { state.busy = `Feinabstimmung der Übergänge … ${k}/${n}`; render(); });
      } catch (e) {
        console.error(e);
        notify("Fehler: " + e.message, true);
      }
      setBusy("");
    });
    $("#pmx-create").addEventListener("click", async () => {
      const name = state.name.trim() || `${state.theme.trim() || "Mein"} Mix`;
      setBusy(inplace ? "Sortiere die Playlist um …" : "Erstelle Playlist …");
      try {
        const r = inplace
          ? await applyToExisting((m) => { state.busy = m; render(); })
          : await createMixedPlaylist(name, (m) => { state.busy = m; render(); });
        notify(inplace
          ? `„${state.src.name}“ neu sortiert – ${r.ok} Übergänge gesetzt${r.kept ? `, ${r.kept} behalten` : ""}${r.skipped ? `, ${r.skipped} übersprungen` : ""}.`
          : `„${name}“ erstellt – ${r.ok} Übergänge gesetzt${r.skipped ? `, ${r.skipped} übersprungen` : ""}.`);
        if (inplace) state.src = null;
        closeModal();
        P.History.push(`/playlist/${idOf(r.pl)}`);
        root = null;
        state.busy = "";
        state.step = "setup";
        return;
      } catch (e) {
        console.error(e);
        notify("Playlist konnte nicht erstellt werden: " + e.message, true);
      }
      setBusy("");
    });
  }

  // ---------------------------------------------------------------------------
  // Song-Visualizer – abstrakt (WebGL, Rückkopplung wie die Xbox-360-/PS2-Visualizer), Oberfläche im Awwwards-Stil.
  // Reagiert auf Bass/Mitten/Höhen (20 ms), Beats/Taktanfänge, Gesang, Lyrics und Songteile (Drops),
  // Farben aus Stimmung, Thema und Cover.
  // ---------------------------------------------------------------------------
  const VIZ_SCENES = ["crystal", "tunnel", "gyroid", "blob", "terrain", "rings"];
  const VIZ_SCENE_NAMES = { crystal: "Kristall", tunnel: "Röhrenflug", gyroid: "Gyroid", blob: "Morph", terrain: "Klanglandschaft", rings: "Neon-Ringe" };
  const VIZ_CALM_SCENES = ["gyroid", "blob", "terrain", "rings"];
  const VIZ_MODES = { full: "Voll", calm: "Ruhig", dock: "Leiste unten" };
  // Themen: Farbstimmung (hues, wird mit den Coverfarben gemischt), flache Stil-Pools (styles), Wörter für die Erkennung
  // und eine eigene flache Effekt-Ebene (siehe FS_THEME)
  const VIZ_THEMES = {
    herbst: { label: "Herbst", hues: [24, 36, 10, 48], scenes: ["gyroid", "blob"], styles: ["feuer", "glut", "lava", "mosaik"], words: ["herbst", "autumn", "fall", "oktober", "october", "november", "laub", "leaves", "blätter", "cozy", "kürbis", "pumpkin"] },
    winter: { label: "Winter", hues: [205, 215, 190, 235], scenes: ["crystal", "terrain"], styles: ["regen", "lava", "mosaik", "neon"], words: ["winter", "schnee", "snow", "weihnacht", "christmas", "xmas", "dezember", "december", "frost", "ice", "eis", "kalt", "cold", "snowflake", "schneeflocke"] },
    sommer: { label: "Sommer", hues: [42, 28, 178, 190], scenes: ["blob", "tunnel"], styles: ["lava", "glut", "feuer", "mosaik"], words: ["sommer", "summer", "strand", "beach", "sun", "sonne", "sonnenschein", "urlaub", "vacation", "juli", "august", "tropical", "pool", "holiday"] },
    fruehling: { label: "Frühling", hues: [335, 95, 310, 55], scenes: ["blob", "gyroid"], styles: ["lava", "mosaik", "neon", "regen"], words: ["frühling", "fruehling", "spring", "blumen", "flower", "flowers", "blüte", "bloom", "april", "mai", "blossom", "petal"] },
    nacht: { label: "Nacht", hues: [238, 262, 215, 285], scenes: ["tunnel", "terrain"], styles: ["neon", "regen", "glut", "retro"], words: ["nacht", "night", "midnight", "mitternacht", "moon", "mond", "moonlight", "stars", "sterne", "late", "dunkel", "dark", "insomnia", "nachts", "tonight", "darkwave"] },
    regen: { label: "Regen", hues: [212, 200, 228, 190], scenes: ["gyroid", "terrain"], styles: ["regen", "glut", "lava"], words: ["regen", "rain", "sad", "traurig", "tränen", "tears", "grau", "grey", "storm", "sturm", "lonely", "einsam", "raindrop", "tropfen"] },
    party: { label: "Party", hues: [300, 185, 330, 200], scenes: ["tunnel", "rings"], styles: ["neon", "retro", "mosaik", "feuer"], words: ["party", "club", "rave", "techno", "house", "dance", "turn up", "hype", "workout", "gym", "banger", "festival", "edm", "tanzen", "feiern"] },
    liebe: { label: "Liebe", hues: [342, 352, 320, 12], scenes: ["blob", "rings"], styles: ["lava", "mosaik", "glut", "regen"], words: ["liebe", "love", "herz", "heart", "valentin", "crush", "romance", "kiss", "baby", "küssen", "verliebt"] },
    chill: { label: "Chill", hues: [165, 195, 140, 38], scenes: ["gyroid", "blob"], styles: ["lava", "regen", "glut", "mosaik"], words: ["chill", "lofi", "lo-fi", "relax", "sleep", "schlaf", "study", "focus", "calm", "acoustic", "morning", "sunday", "ambient", "entspannt"] },
    meer: { label: "Meer", hues: [195, 185, 210, 170], scenes: ["blob", "terrain"], styles: ["regen", "lava", "glut", "mosaik"], words: ["meer", "ocean", "sea", "ozean", "wellen", "waves", "tide", "ebbe", "flut", "anker", "anchor", "sail", "segel", "island", "insel", "tauchen", "diver", "küste", "coast", "surf"] },
    stadt: { label: "Stadt", hues: [290, 190, 330, 45], scenes: ["tunnel", "rings"], styles: ["neon", "retro", "mosaik", "glut"], words: ["city", "stadt", "urban", "street", "straße", "strasse", "downtown", "taxi", "metro", "berlin", "hood", "block", "highway", "autobahn", "traffic", "skyline", "hip hop", "rap", "trap", "drill"] },
    wald: { label: "Wald", hues: [120, 95, 150, 60], scenes: ["gyroid", "blob"], styles: ["lava", "regen", "glut", "mosaik"], words: ["wald", "forest", "tree", "baum", "bäume", "nature", "natur", "wolf", "moos", "fox", "fuchs", "pine", "wild", "mountain", "berg", "camp", "folk", "country"] },
    weltraum: { label: "Weltraum", hues: [265, 300, 225, 185], scenes: ["tunnel", "crystal"], styles: ["neon", "glut", "lava", "mosaik"], words: ["space", "weltall", "galaxy", "galaxie", "planet", "orbit", "astronaut", "rocket", "rakete", "cosmos", "kosmos", "universe", "universum", "mars", "alien", "moonwalk", "starship"] },
    wut: { label: "Wut & Feuer", hues: [8, 22, 0, 40], scenes: ["crystal", "tunnel"], styles: ["feuer", "glut", "neon", "retro"], words: ["feuer", "fire", "flame", "flamme", "burn", "brenn", "rage", "wut", "angry", "hass", "hate", "inferno", "hölle", "hell", "devil", "teufel", "glut", "furious", "metal"] },
    retro: { label: "Retro 80er", hues: [320, 45, 275, 190], scenes: ["tunnel", "rings"], styles: ["retro", "neon", "mosaik", "glut"], words: ["80s", "80er", "retro", "synthwave", "vhs", "arcade", "cassette", "kassette", "1984", "disco", "funk", "miami", "vaporwave", "pixel", "newwave", "eighties"] },
  };
  const VIZ_THEME_KEYS = Object.keys(VIZ_THEMES);

  // Trefferzahl: kurze Wörter nur als ganzes Wort, ab 5 Buchstaben auch als Wortanfang ("schneeflocken" trifft "schnee")
  function vizThemeCount(text, words) {
    const low = (text || "").toLowerCase();
    if (!low) return 0;
    const toks = low.split(/[^a-zäöüß0-9]+/).filter(Boolean);
    let n = 0;
    for (const w of words) {
      if (w.includes(" ") || w.includes("-")) { let i = -1; while ((i = low.indexOf(w, i + 1)) >= 0) n++; }
      else { const long = w.length >= 5; for (const t of toks) if (t === w || (long && t.startsWith(w))) n++; }
    }
    return n;
  }
  // texts: [{ text, w, cap }] – Playlistname zählt am stärksten, dann Titel, Genres, Album, Lyrics (viele kleine Treffer), Künstler
  function vizDetectTheme(texts) {
    let best = null, bestScore = 0.85;
    for (const [key, th] of Object.entries(VIZ_THEMES)) {
      let sc = 0;
      for (const { text, w, cap } of texts) sc += Math.min(cap || 3, vizThemeCount(text, th.words)) * w;
      if (sc > bestScore) { bestScore = sc; best = key; }
    }
    return best;
  }
  const hexToHsl = (hex) => {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
    if (!m) return null;
    const n = parseInt(m[1], 16), r = (n >> 16) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2;
    let h = 0, s = 0;
    if (mx !== mn) {
      const dd = mx - mn;
      s = l > 0.5 ? dd / (2 - mx - mn) : dd / (mx + mn);
      h = (mx === r ? (g - b) / dd + (g < b ? 6 : 0) : mx === g ? (b - r) / dd + 2 : (r - g) / dd + 4) * 60;
    }
    return { h, s: s * 100, l: l * 100 };
  };
  const hueMix = (a, b, t) => { const dd = ((((b - a) % 360) + 540) % 360) - 180; return (a + dd * t + 360) % 360; };
  function hsl(h, s, l) { // -> [r,g,b] 0..1
    h = ((h % 360) + 360) % 360 / 360; s = Math.max(0, Math.min(1, s / 100)); l = Math.max(0, Math.min(1, l / 100));
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
    const f = (t) => { t = (t + 1) % 1; return t < 1 / 6 ? p + (q - p) * 6 * t : t < 0.5 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p; };
    return [f(h + 1 / 3), f(h), f(h - 1 / 3)];
  }

  function vizPalette(f, themeKey, albumHex) {
    const v = f?.valence ?? 0.5, e = f?.energy ?? 0.5;
    let h = (v < 0.5 ? 250 + (v / 0.5) * 70 : 320 + ((v - 0.5) / 0.5) * 85) % 360; // melancholisch blau → fröhlich gold
    const th = themeKey && VIZ_THEMES[themeKey];
    if (th) h = hueMix(h, th.hues[0], 0.75);
    const alb = hexToHsl(albumHex);
    if (alb && alb.s > 15) h = hueMix(h, alb.h, th ? 0.4 : 0.3); // Thema und Cover mischen
    return {
      h, h2: th ? hueMix(h, th.hues[1], 0.6) : (h + 40) % 360, h3: th ? th.hues[2] : (h + 180) % 360, h4: th ? th.hues[3] : (h + 300) % 360,
      s: 55 + e * 40, l: 50 + v * 8, energy: e, valence: v, dance: f?.dance ?? 0.5, acoustic: f?.acoustic ?? 0.3,
    };
  }
  function vizMoodWords(f) {
    if (!f?.known) return [];
    const w = [f.energy > 0.72 ? "energiegeladen" : f.energy < 0.38 ? "ruhig" : "lebendig", f.valence > 0.62 ? "fröhlich" : f.valence < 0.35 ? "melancholisch" : "nachdenklich"];
    if (f.dance > 0.72) w.push("tanzbar");
    if (f.acoustic > 0.6) w.push("akustisch");
    return w;
  }

  // Lyrics: Schlüsselwörter lösen abstrakte Effekte aus, Stimmung der Zeile färbt kurz um
  const LYRIC_FX = [
    { fx: "cool", words: ["regen", "rain", "träne", "tears", "tear", "wein", "weinen", "weint", "cry", "storm", "sturm", "schnee", "snow", "kalt", "cold", "eis", "ice"] },
    { fx: "warm", words: ["liebe", "love", "herz", "heart", "kuss", "kiss", "kisses", "feuer", "fire", "flamme", "brenn", "burn", "burning", "heiß", "hot", "sonne", "sun"] },
    { fx: "sky", words: ["stern", "star", "stars", "nacht", "night", "mond", "moon", "moonlight", "himmel", "sky", "galaxy", "fly", "flying", "flieg"] },
    { fx: "gold", words: ["geld", "money", "cash", "gold", "racks", "rich", "reich", "diamant", "diamond", "euro", "dollar"] },
    { fx: "flash", words: ["blitz", "lightning", "boom", "bang", "explo", "crash", "shot", "knall"] },
  ];
  const LYRIC_POS = ["glück", "happy", "lach", "lachen", "lacht", "smile", "schön", "beautiful", "frei", "freiheit", "free", "party", "feiern", "good", "love", "liebe", "high"];
  const LYRIC_NEG = ["traurig", "sad", "allein", "alone", "schmerz", "pain", "dunkel", "dark", "tot", "dead", "hass", "hate", "lonely", "einsam", "verloren", "lost"];
  function lyricEvents(text) {
    const toks = (text || "").toLowerCase().split(/[^\p{L}]+/u).filter(Boolean);
    const hit = (words) => words.some((w) => {
      const long = w.length >= 5;
      return toks.some((t) => t === w || (long && t.startsWith(w)));
    });
    const fx = LYRIC_FX.filter((g) => hit(g.words)).map((g) => g.fx);
    const pos = LYRIC_POS.filter((w) => hit([w])).length, neg = LYRIC_NEG.filter((w) => hit([w])).length;
    return { fx, mood: Math.max(-1, Math.min(1, (pos - neg) * 0.5)) };
  }

  let vizGenreCache = null;
  async function vizLoadTrack(item, opt = {}) {
    const uri = item?.uri;
    // direkt nach einem Liedwechsel fehlen dem Player manchmal noch Titel und Cover: kurz darauf warten statt ein Lied ohne Namen zu zeigen
    for (let i = 0; uri && !item.name && i < 12; i++) { const cur = Spicetify.Player.data?.item; if (cur?.uri === uri && cur.name) item = cur; else await sleep(250); }
    const d = { uri, ok: false, beats: [], beatIdx: 0, lyrics: [], sections: [] };
    if (!uri?.startsWith("spotify:track:")) return d;
    const me = MIX._metadataExtensionsAPI;
    const r = await safe(() => withTimeout(me.fetch([uri, KIND.BEATS, KIND.VOCALS, KIND.ATTR, KIND.WAVE]), 15000));
    const ext = r?.[uri] || {};
    const w = ext[KIND.WAVE];
    if (w?.lows?.length) {
      d.per = (w.sampleWindowSizeMs || 20) / 1000;
      d.low = normalize(Float32Array.from(w.lows));
      d.mid = normalize(Float32Array.from(w.mids));
      d.high = normalize(Float32Array.from(w.highs));
      d.ok = true;
    }
    d.beats = (ext[KIND.BEATS]?.beats || []).map((b) => ({ t: b.time, down: b.value === 1 }));
    const vb = asBytes(ext[KIND.VOCALS]);
    if (vb) {
      const f = pbFields(vb);
      const sr = f.find((x) => x.f === 1)?.v, hop = f.find((x) => x.f === 4)?.v, data = f.find((x) => x.f === 5)?.v;
      if (sr && hop && data instanceof Uint8Array) { d.voc = data; d.vocPer = hop / sr; }
    }
    d.bpm = ext[KIND.ATTR]?.bpm || null;
    d.key = ext[KIND.ATTR]?.key?.camelotKey?.value || "";
    d.dur = (item.duration?.milliseconds || Spicetify.Player.data?.duration || 0) / 1000 || (d.low ? d.low.length * d.per : 0);
    // Songteile: Energie pro 8 Takte vergleichen – große Sprünge (Drop, Refrain) = neuer Teil
    if (d.ok) {
      const downs = d.beats.filter((b) => b.down).map((b) => b.t);
      const block = d.bpm ? (240 / d.bpm) * 8 : 15;
      const n = Math.max(1, Math.floor(d.dur / block));
      const en = [];
      for (let k = 0; k < n; k++) {
        const a = Math.floor((k * block) / d.per), b = Math.floor(((k + 1) * block) / d.per);
        let s = 0, c = 0;
        for (let i = a; i < b && i < d.low.length; i++) { s += d.low[i] * 0.6 + d.mid[i] * 0.4; c++; }
        en.push(c ? s / c : 0);
      }
      let last = 0;
      for (let k = 1; k < n; k++) {
        if (Math.abs(en[k] - en[k - 1]) > 0.12 || k - last >= 4) {
          let t = k * block;
          const near = downs.reduce((p, q) => (Math.abs(q - t) < Math.abs(p - t) ? q : p), t);
          d.sections.push({ t: near, up: en[k] > en[k - 1] + 0.12 });
          last = k;
        }
      }
    }
    const t = { uri, id: idOf(uri), artists: [] };
    d.feat = await safe(() => features(t));
    const ly = await safe(() =>
      withTimeout(spGet(`https://spclient.wg.spotify.com/color-lyrics/v2/track/${idOf(uri)}?format=json&vocalRemoval=false&market=from_token`, { "app-platform": "WebPlayer" }), 10000)
    );
    const rawLines = (ly?.lyrics?.lines || []).map((l) => {
      const o = { t: +l.startTimeMs / 1000, text: (l.words || "").trim() };
      if (l.syllables?.length) o.syl = l.syllables.map((x) => [+x.startTimeMs / 1000, +x.numChars || 0]);
      if (+l.endTimeMs > 0) o.end = +l.endTimeMs / 1000;
      return o;
    }).filter((l) => l.text && l.text !== "♪");
    if (ly?.lyrics?.syncType && ly.lyrics.syncType !== "UNSYNCED") d.lyrics = rawLines;
    else if (rawLines.length && d.voc) {
      // Lyrics ohne Zeitangaben: Zeilen auf die Stellen verteilen, an denen laut Gesangserkennung gesungen wird
      const segs = [];
      let start = null;
      for (let i = 0; i <= d.voc.length; i++) {
        const on = i < d.voc.length && d.voc[i] > 50;
        const tt = i * d.vocPer;
        if (on && start == null) start = tt;
        if (!on && start != null) {
          if (segs.length && start - segs[segs.length - 1][1] < 0.6) segs[segs.length - 1][1] = tt;
          else segs.push([start, tt]);
          start = null;
        }
      }
      const sung = segs.filter(([a, b]) => b - a > 0.8);
      const total = sung.reduce((x, [a, b]) => x + b - a, 0);
      const words = rawLines.map((l) => l.text.split(/\s+/).length);
      const allWords = words.reduce((a, b) => a + b, 0);
      if (total > 10 && allWords) {
        let acc = 0;
        d.lyrics = rawLines.map((l, k) => {
          let pos = (acc / allWords) * total;
          acc += words[k];
          for (const [a, b] of sung) { if (pos <= b - a) return { t: a + pos, text: l.text }; pos -= b - a; }
          return { t: sung[sung.length - 1][1], text: l.text };
        });
        d.lyricsEstimated = true;
      }
    }
    const lc = ly?.colors?.background;
    d.albumHex = lc != null ? "#" + ((lc >>> 0) & 0xffffff).toString(16).padStart(6, "0") : null; // Spotifys Lyrics-Farbe passt zum Cover
    if (!d.albumHex) d.albumHex = (await safe(() => Spicetify.colorExtractor?.(uri)))?.VIBRANT || null;
    const ctxUri = Spicetify.Player.data?.context?.uri || Spicetify.Player.data?.context_uri || "";
    d.ctxName = ctxUri.startsWith("spotify:playlist:") ? (await safe(() => P.PlaylistAPI.getMetadata(ctxUri)))?.name || "" : "";
    // Genres des ersten Künstlers (gemerkt, damit nicht jedes Mal gefragt wird)
    const aid = (item.artists?.[0]?.uri || "").split(":")[2];
    if (aid) {
      vizGenreCache = vizGenreCache || new Map();
      if (!vizGenreCache.has(aid)) vizGenreCache.set(aid, (await safe(() => withTimeout(spGet(`https://api.spotify.com/v1/artists/${aid}`), 4000)))?.genres?.join(" , ") || "");
      d.genres = vizGenreCache.get(aid);
    }
    d.autoTheme = vizDetectTheme([
      { text: d.ctxName, w: 3, cap: 2 }, { text: item.name, w: 2, cap: 2 }, { text: d.genres, w: 1.5, cap: 2 }, { text: item.album?.name, w: 1, cap: 2 },
      { text: (d.lyrics || []).map((l) => l.text).join(" "), w: 0.25, cap: 5 }, { text: (item.artists || []).map((a) => a.name).join(" "), w: 0.5, cap: 1 },
    ]);
    d.title = item.name || "";
    d.artist = (item.artists || []).map((a) => a.name).join(", ");
    const imgs = item.album?.images || item.images || [];
    d.coverUrl = img((imgs.find((x) => x.label === "xlarge" || x.label === "large") || imgs[imgs.length - 1] || imgs[0])?.url);
    if (!opt.noCover) d.coverInfo = await safe(() => vizCover(d.coverUrl));
    return d;
  }

  // ---------------------------------------------------------------------------
  // WebGL-Grundlagen
  // ---------------------------------------------------------------------------
  const VS_QUAD = "attribute vec2 p;varying vec2 uv;void main(){uv=p*.5+.5;gl_Position=vec4(p,0.,1.);}";
  const FS_FEEDBACK = `precision mediump float;varying vec2 uv;uniform sampler2D tex;uniform vec2 aspect;
    uniform float zoom,rot,decay,warp,time,hueShift;
    vec3 hueRot(vec3 c,float a){const vec3 k=vec3(.57735);float ca=cos(a);return c*ca+cross(k,c)*sin(a)+k*dot(k,c)*(1.-ca);}
    void main(){vec2 c=(uv-.5)*aspect;float cr=cos(rot),sr=sin(rot);c=mat2(cr,-sr,sr,cr)*c;c/=zoom;
      c+=warp*.012*vec2(sin(c.y*7.+time*1.3),cos(c.x*7.-time*1.1));vec2 u=c/aspect+.5;
      vec3 col=texture2D(tex,u).rgb*decay;col=hueRot(col,hueShift);
      float edge=step(0.,u.x)*step(u.x,1.)*step(0.,u.y)*step(u.y,1.);gl_FragColor=vec4(col*edge,1.);}`;
  const FS_COMPOSITE = `precision mediump float;varying vec2 uv;uniform sampler2D tex;uniform vec2 aspect;uniform float segs,chroma,flash,time,grain,glowAmt;uniform vec3 tint;uniform vec2 res0;
    float h(vec2 p){return fract(sin(dot(p,vec2(12.9898,78.233)))*43758.5453);}
    vec2 kal(vec2 q){if(segs<1.5)return q;vec2 c=(q-.5)*aspect;float a=atan(c.y,c.x),r=length(c),s=6.2831853/segs;a=mod(a,s);a=abs(a-s*.5);return vec2(cos(a),sin(a))*r/aspect+.5;}
    void main(){vec2 u=kal(uv);vec2 dd=(u-.5)*chroma;vec3 col=vec3(texture2D(tex,u+dd).r,texture2D(tex,u).g,texture2D(tex,u-dd).b);
      vec3 g=vec3(0.);for(int i=0;i<8;i++){float a=float(i)*.785398;g+=texture2D(tex,u+vec2(cos(a),sin(a))*.007).rgb;}col+=g/8.*.5*glowAmt;
      col=1.-exp(-col*1.15);col+=flash*tint*.22;
      float v=smoothstep(1.25,.25,length((uv-.5)*aspect));col*=mix(.72,1.,v);
      col+=(h(floor(uv*res0*.5)+time)-.5)*grain;gl_FragColor=vec4(col,1.);}`;
  const VS_GEO = "attribute vec2 pos;attribute vec4 col;uniform float aspect;varying vec4 vc;void main(){vc=col;gl_Position=vec4(pos.x/aspect,pos.y,0.,1.);}";
  const FS_GEO = "precision mediump float;varying vec4 vc;void main(){gl_FragColor=vec4(vc.rgb*vc.a,vc.a);}";

  function glProgram(gl, vs, fs) {
    const mk = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, mk(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const u = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) { const name = gl.getActiveUniform(p, i).name; u[name] = gl.getUniformLocation(p, name); }
    return { p, u };
  }
  function glTarget(gl, w, h) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    return { tex, fb, w, h };
  }

  // Geometrie-Puffer: dicke Linien und weiche Punkte als Dreiecke (x, y, r, g, b, a)
  const GEO_MAX = 240000;
  const geo = { data: new Float32Array(GEO_MAX * 6), n: 0 };
  function gv(x, y, c) {
    if (geo.n >= GEO_MAX) return;
    const o = geo.n++ * 6;
    geo.data[o] = x; geo.data[o + 1] = y; geo.data[o + 2] = c[0]; geo.data[o + 3] = c[1]; geo.data[o + 4] = c[2]; geo.data[o + 5] = c[3];
  }
  function gSeg(x1, y1, x2, y2, w, c1, c2 = c1) {
    let nx = y1 - y2, ny = x2 - x1;
    const l = Math.hypot(nx, ny) || 1;
    nx = (nx / l) * w * 0.5; ny = (ny / l) * w * 0.5;
    gv(x1 + nx, y1 + ny, c1); gv(x1 - nx, y1 - ny, c1); gv(x2 + nx, y2 + ny, c2);
    gv(x2 + nx, y2 + ny, c2); gv(x1 - nx, y1 - ny, c1); gv(x2 - nx, y2 - ny, c2);
  }
  function gLine(pts, w, colorAt, closed = false) {
    const n = pts.length;
    for (let i = 0; i < n - (closed ? 0 : 1); i++) {
      const a = pts[i], b = pts[(i + 1) % n];
      gSeg(a[0], a[1], b[0], b[1], typeof w === "function" ? w(i / n) : w, colorAt(i / n), colorAt(((i + 1) % n) / n));
    }
  }
  function gDot(x, y, r, c) {
    const z = [c[0], c[1], c[2], 0];
    for (let k = 0; k < 8; k++) {
      const a1 = (k / 8) * Math.PI * 2, a2 = ((k + 1) / 8) * Math.PI * 2;
      gv(x, y, c); gv(x + Math.cos(a1) * r, y + Math.sin(a1) * r, z); gv(x + Math.cos(a2) * r, y + Math.sin(a2) * r, z);
    }
  }
  const col = (h, s, l, a) => { const c = hsl(h, s, l); return [c[0], c[1], c[2], a]; };

  // ---------------------------------------------------------------------------
  // 3D-Szenen per Raymarching (jeder Bildpunkt = Blick in einen abstrakten 3D-Raum)
  // ---------------------------------------------------------------------------
  const FS_RAY = `precision highp float;varying vec2 uv;
uniform vec2 res,jitter;uniform float time,low,mid,high,voc,pulse,shock,energy,sceneVar;uniform int scene;
uniform vec3 c1,c2,c3;uniform sampler2D hist;
mat2 r2(float a){float c=cos(a),s=sin(a);return mat2(c,-s,s,c);}
float sdBox(vec3 p,vec3 b){vec3 q=abs(p)-b;return length(max(q,0.))+min(max(q.x,max(q.y,q.z)),0.);}
float sdTorus(vec3 p,vec2 t){vec2 q=vec2(length(p.xz)-t.x,p.y);return length(q)-t.y;}
vec2 path(float z){return vec2(sin(z*.13)*1.6+sin(z*.07)*1.,cos(z*.11)*1.2);}
float glowD;
float crystal(vec3 p){
  p.xz*=r2(time*.12);p.xy*=r2(time*.07);
  float s=1.;
  for(int i=0;i<6;i++){
    p=abs(p)-vec3(.85+.3*low,.45+.35*mid,.35+.2*sceneVar);
    p.xy*=r2(.55+sceneVar*.8+.15*sin(time*.2));p.yz*=r2(.35+.25*high);
    p*=1.32;s*=1.32;
  }
  float d=sdBox(p,vec3(.55+.25*pulse))/s;glowD=d;return d;}
float tunnel(vec3 p){
  vec2 c=p.xy-path(p.z);float a=atan(c.y,c.x);
  float r=2.1+.35*mid*sin(p.z*.6+time*2.)+.2*sin(a*5.+p.z*.4);
  float tube=r-length(c);
  tube+=.12*sin(p.z*2.+a*6.+time*3.)*(.3+high);
  float zz=mod(p.z,3.)-1.5;
  float ring=length(vec2(length(c)-(r-.25),zz))-(.05+.12*low+.1*pulse);
  glowD=ring;return min(tube,ring);}
float gyroid(vec3 p){
  p.xy*=r2(p.z*.05+time*.05);
  float sc=1.1+.35*low;vec3 q=p*sc;
  float g=dot(sin(q),cos(q.zxy+time*.2));
  float d=(abs(g)-.08-.25*mid)/sc*.7;
  glowD=abs(g)/sc*.7;return d;}
float blob(vec3 p){
  vec3 q=p;q.xz*=r2(time*.35);q.xy*=r2(time*.21);
  float d=length(q)-1.25-.45*low-.25*pulse;
  d+=.22*(.3+mid)*sin(q.x*3.5+time*1.9)*sin(q.y*3.7+time*1.6)*sin(q.z*3.3+time*1.3);
  d+=.07*high*sin(q.x*11.+time*6.)*sin(q.y*12.-time*5.);
  d*=.55;
  vec3 r=p;r.xy*=r2(time*.5);float t1=sdTorus(r,vec2(2.3+.3*voc,.025+.05*pulse));
  r=p;r.yz*=r2(1.2+time*.4);float t2=sdTorus(r,vec2(2.7,.02+.04*low));
  float rings=min(t1,t2);glowD=rings;return min(d,rings);}
float terrain(vec3 p){
  vec2 id=floor(p.xz/.5);vec2 q=mod(p.xz,.5)-.25;
  float age=clamp((id.y+2.)/34.,0.,1.);
  vec4 h=texture2D(hist,vec2(age,.5));
  float band=clamp(abs(id.x)/12.,0.,1.);
  float v=mix(h.r,mix(h.g,h.b,smoothstep(.4,1.,band)),smoothstep(0.,.5,band));
  float height=.05+v*(2.+energy*1.5)*(1.-age*.4);
  float d=sdBox(vec3(q.x,p.y-height*.5,q.y),vec3(.19,height*.5,.19));
  glowD=max(d,0.)+(1.-v)*.3;return d*.8;}
float rings(vec3 p){
  float d=1e3,g=1e3;
  for(int i=0;i<6;i++){
    float fi=float(i);vec3 q=p;
    q.xy*=r2(time*(.2+fi*.07)+fi);q.yz*=r2(time*(.15+fi*.05)+fi*1.7+sceneVar);
    float r=.8+fi*.42+.15*sin(time+fi)+.2*low;
    float t=sdTorus(q,vec2(r,.018+.03*pulse+.02*high));
    d=min(d,t);}
  glowD=d;return d;}
float map(vec3 p){
  if(scene==0)return crystal(p);
  if(scene==1)return tunnel(p);
  if(scene==2)return gyroid(p);
  if(scene==3)return blob(p);
  if(scene==4)return terrain(p);
  return rings(p);}
vec3 nrm(vec3 p){vec2 e=vec2(.002,-.002);
  return normalize(e.xyy*map(p+e.xyy)+e.yyx*map(p+e.yyx)+e.yxy*map(p+e.yxy)+e.xxx*map(p+e.xxx));}
void main(){
  vec2 q=(uv+jitter-.5)*vec2(res.x/res.y,1.)*2.;
  vec3 ro,ta;float fov=1.6;
  float sh=shock*.12;
  if(scene==1||scene==2){float z=time*(2.2+energy*1.2)*(scene==2?.5:1.);
    vec2 pp=scene==1?path(z):vec2(sin(z*.2),cos(z*.17))*.6;vec2 pt=scene==1?path(z+3.):vec2(sin((z+3.)*.2),cos((z+3.)*.17))*.6;
    ro=vec3(pp,z);ta=vec3(pt,z+3.);fov=1.1;}
  else if(scene==4){float z=time*.6;ro=vec3(sin(time*.15)*2.,3.2+low*.6,-3.);ta=vec3(0.,.6,8.);fov=1.4;}
  else{float a=time*.18;ro=vec3(sin(a)*5.2,1.4*sin(time*.11),cos(a)*5.2);ta=vec3(0.);fov=1.5;}
  ro+=vec3(sin(time*31.),cos(time*27.),0.)*sh;
  vec3 fw=normalize(ta-ro),rt=normalize(cross(vec3(0.,1.,0.),fw)),up=cross(fw,rt);
  vec3 rd=normalize(fw*fov+q.x*rt+q.y*up);
  rd.xy*=r2(sin(time*.21)*.12*(scene==1?2.:1.));
  float t=.05,glow=0.;bool hit=false;
  for(int i=0;i<110;i++){
    vec3 p=ro+rd*t;float d=map(p);
    glow+=exp(-max(glowD,0.)*14.)*.035/(1.+t*.08);
    if(d<.0009*t){hit=true;break;}
    t+=d*.75;if(t>40.)break;}
  vec3 col=vec3(0.);
  if(hit){vec3 p=ro+rd*t;vec3 n=nrm(p);
    float fres=pow(1.-max(dot(n,-rd),0.),3.);
    float dif=max(dot(n,normalize(vec3(.4,.8,-.5))),0.);
    float spec=pow(max(dot(reflect(rd,n),normalize(vec3(.4,.8,-.5))),0.),24.);
    vec3 base=mix(c1,c2,.5+.5*sin(p.y*1.5+p.z*.3+time*.5));
    float ao=0.,sc=1.;for(int k=1;k<=5;k++){float hk=.05*float(k);ao+=(hk-map(p+n*hk))*sc;sc*=.6;}ao=clamp(1.-ao*2.5,0.,1.);
    vec3 env=mix(c1*.12,c3*.7,.5+.5*reflect(rd,n).y);
    col=(base*(.05+.6*dif)+env*.45+c3*fres*(.6+pulse))*ao+spec*.7;}
  float fogK=scene==2?.12:scene==1?.07:scene==4?.05:.04;
  float fog=exp(-t*fogK);
  vec3 gc=mix(c2,c3,.5+.5*sin(t*.25+time*.7));
  col=col*fog+glow*gc*(.55+low*.9+pulse*.6)+c1*.06*(1.-fog);
  col+=c3*voc*.08*(1.-fog);
  gl_FragColor=vec4(col,1.);}`;

  const VIZ_RAY_SCENES = ["crystal", "tunnel", "gyroid", "blob", "terrain", "rings"];

  // Rückkopplung (Bewegungsspuren) pro Szene
  const SCENE_FB = {
    crystal: { zoom: 1.006, rot: 0.002, warp: 0.25 },
    tunnel: { zoom: 1.012, rot: 0.0, warp: 0.15 },
    gyroid: { zoom: 1.004, rot: 0.001, warp: 0.35 },
    blob: { zoom: 1.008, rot: -0.002, warp: 0.3 },
    terrain: { zoom: 1.0, rot: 0.0, warp: 0.1 },
    rings: { zoom: 1.01, rot: 0.003, warp: 0.4 },
  };

  // ---------------------------------------------------------------------------
  // Weitere Visualizer-Stile (je ein eigener Shader)
  // ---------------------------------------------------------------------------
  const VIZ_STYLES = { neon: "Neon · Auto", neonr: "Neon · Röhren", neong: "Neon · Laser-Gitter", neonz: "Neon · Zeichen", neonk: "Neon · Kreise", lava: "Lava", regen: "Regen am Fenster", glut: "Glut-Wellen", feuer: "Feuer", retro: "Retro-Equalizer", mosaik: "Cover-Mosaik", wirbel: "Sternwirbel", strahlen: "Lichtsturm", netz: "Sternennetz", oszi: "Ring-Oszilloskop", spektrum: "Spektrum", tunnel: "Neon-Tunnel", horizont: "Horizont", traum: "Traum", skulptur: "Chrom-Skulptur", "3d": "3D-Räume" };
  // Nur flache Stile kommen in die Auto-Auswahl, in den Stilwechsel bei Drops und als Ziel bei Übergängen (Skulptur und 3D nur manuell)
  const NEON_VARS = ["neonr", "neong", "neonz", "neonk"]; // "Neon · Auto" wählt pro Song eine Variante aus dem Seed
  const isNeon = (st) => st === "neon" || NEON_VARS.includes(st);
  const VIZ_AUTO_STYLES = ["neon", "lava", "regen", "glut", "feuer", "retro", "mosaik", "wirbel", "strahlen", "netz", "oszi", "spektrum", "tunnel", "horizont", "traum"];
  // Gruppen im Stil-Menü
  const VIZ_GROUPS = [["Neon", ["neon", "neonr", "neong", "neonz", "neonk"]], ["Stimmung", ["lava", "regen", "glut", "feuer", "mosaik"]], ["Licht & Partikel", ["wirbel", "strahlen", "netz"]],
    ["Signal", ["oszi", "spektrum", "retro"]], ["Reise", ["tunnel", "horizont"]], ["Traum", ["traum"]], ["Experimentell", ["skulptur", "3d"]]];
  // trail = Länge der Bewegungsspur, warp/zoom/rot/hue = Rückkopplung, kal = Kaleidoskop erlaubt, overlay = Linien/Effekte darüber,
  // maxW = höchste Rechenbreite in Pixeln (Regen in voller Auflösung bis 4K)
  const STYLE_CFG = {
    "3d": { trail: 0.15, kal: false, overlay: false, maxW: 1900 },
    neon: { trail: 0.3, zoom: 1, rot: 0, warp: 0, hue: 0, kal: false, overlay: false, noChroma: true, glow: 0.9, fx: true, maxW: 1700 },
    mosaik: { trail: 0, zoom: 1, rot: 0, warp: 0, hue: 0, kal: false, overlay: false, noChroma: true, maxW: 1900 },
    lava: { trail: 0, zoom: 1, rot: 0, warp: 0, hue: 0, kal: false, overlay: false, noChroma: true, noGlow: true, maxW: 1900 },
    regen: { trail: 0, zoom: 1, rot: 0, warp: 0, hue: 0, kal: false, overlay: false, noChroma: true, noGlow: true, maxW: 3840 },
    glut: { trail: 0.1, zoom: 1.0, rot: 0, warp: 0, hue: 0, kal: false, overlay: false, glow: 0.55, maxW: 2200 },
    feuer: { trail: 0.08, zoom: 1.0, rot: 0, warp: 0, hue: 0, kal: false, overlay: false, maxW: 1900 },
    retro: { trail: 0, zoom: 1, rot: 0, warp: 0, hue: 0, kal: false, overlay: false, noChroma: true, maxW: 2200 },
    skulptur: { trail: 0, zoom: 1, rot: 0, warp: 0, hue: 0, kal: false, overlay: false, noChroma: true, maxW: 2000 },
  };
  Object.assign(STYLE_CFG, {
    wirbel: { trail: 0.3, zoom: 1.006, rot: 0.003, warp: 0, hue: 0, kal: false, overlay: false, glow: 0.8, fx: true, maxW: 1700 },
    strahlen: { trail: 0.34, zoom: 1.03, rot: 0, warp: 0, hue: 0, kal: false, overlay: false, glow: 0.9, fx: true, maxW: 1700 },
    netz: { trail: 0.22, zoom: 1, rot: 0, warp: 0, hue: 0, kal: false, overlay: false, noChroma: true, glow: 0.8, maxW: 1900 },
    oszi: { trail: 0.4, zoom: 1.02, rot: 0, warp: 0, hue: 0, kal: false, overlay: false, glow: 0.8, fx: true, maxW: 1900 },
    spektrum: { trail: 0, zoom: 1, rot: 0, warp: 0, hue: 0, kal: false, overlay: false, noChroma: true, glow: 0.8, maxW: 2200 },
    tunnel: { trail: 0.08, zoom: 1, rot: 0, warp: 0, hue: 0, kal: false, overlay: false, glow: 0.9, fx: true, maxW: 1700 },
    horizont: { trail: 0, zoom: 1, rot: 0, warp: 0, hue: 0, kal: false, overlay: false, noChroma: true, glow: 0.7, maxW: 2200 },
    traum: { trail: 0.12, zoom: 1.006, rot: 0.001, warp: 0.3, hue: 0, kal: false, overlay: false, noChroma: true, glow: 0.6, fx: true, maxW: 1700 },
  });
  for (const k of NEON_VARS) STYLE_CFG[k] = STYLE_CFG.neon;
  STYLE_CFG.glut.fx = true; STYLE_CFG.feuer.fx = true;
  const FS_STYLE_HEAD = `precision highp float;varying vec2 uv;
uniform vec2 res;uniform float time,low,mid,high,voc,pulse,shock,energy,rainAmt;uniform vec3 c1,c2,c3,cbg;
uniform sampler2D hist;uniform sampler2D spec;uniform sampler2D cover;uniform sampler2D coverBlur;uniform vec4 blobs[10];uniform vec4 shape;
float hash(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}
vec2 hash2(vec2 p){return fract(sin(vec2(dot(p,vec2(127.1,311.7)),dot(p,vec2(269.5,183.3))))*43758.5453);}
float noise(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(hash(i),hash(i+vec2(1.,0.)),f.x),mix(hash(i+vec2(0.,1.)),hash(i+1.),f.x),f.y);}
float fbm(vec2 p){float v=0.,a=.5;mat2 m=mat2(1.6,1.2,-1.2,1.6);for(int i=0;i<6;i++){v+=a*noise(p);p=m*p;a*=.5;}return v;}
`;
  const FS_STYLES = {
    // Chrom-Skulptur: flüssige Chromform (Bass = große Wellen, Mitten = mittlere, Höhen = Kräuseln), spiegelt das Cover wie im
    // Fotostudio; ringsum Frequenzbalken, außen die Bass-Spur der letzten Sekunden, Beats senden eine Lichtwelle aus.
    skulptur: `mat2 rot(float a){float c=cos(a),s=sin(a);return mat2(c,-s,s,c);}
float T;
float sdf(vec3 p){
  p.y-=.06*sin(T*1.3);
  p.xz*=rot(T*.5*shape.z);p.xy*=rot(T*.21);
  p.xz*=rot(p.y*shape.y*1.3);
  float f=shape.x;
  float a1=sin(p.x*2.1*f+T*1.7)*sin(p.y*2.3*f-T*1.3)*sin(p.z*1.9*f+T);
  float a2=sin(p.x*4.6*f-T*2.1)*sin(p.y*5.1*f+T*1.6)*sin(p.z*4.3*f+T*2.4);
  float a3=sin(p.x*9.*f+T*4.)*sin(p.y*9.5*f-T*3.2)*sin(p.z*8.7*f+T*5.);
  return length(p)-.62-a1*(.09+.2*low+.08*pulse)-a2*(.025+.08*mid)-a3*(.004+.016*high);}
vec3 nrm(vec3 p){vec2 e=vec2(.002,-.002);
  return normalize(e.xyy*sdf(p+e.xyy)+e.yyx*sdf(p+e.yyx)+e.yxy*sdf(p+e.yxy)+e.xxx*sdf(p+e.xxx));}
vec3 pal(float x){return mix(mix(c1,c2,smoothstep(0.,.55,x)),c3,smoothstep(.5,1.,x));}
vec3 env(vec3 d){
  vec2 m=vec2(atan(d.z,d.x)/6.2832+.5,d.y*.5+.5);
  vec3 col=cbg*.1+texture2D(coverBlur,m).rgb*.2*smoothstep(-.4,.7,d.y);
  col+=vec3(1.)*smoothstep(.07,0.,abs(d.x+.45))*smoothstep(-.15,.45,d.y)*1.7;
  col+=vec3(1.,.96,.9)*smoothstep(.82,.97,d.y)*1.5;
  col+=c2*smoothstep(.05,0.,abs(d.x-.6))*smoothstep(-.25,.3,d.y)*1.4;
  col+=c1*smoothstep(.22,0.,abs(d.y+.05))*(.2+low*.9);
  col+=c3*pow(max(-d.z,0.),6.)*.45;
  return col;}
vec3 shade(vec3 pp,vec3 rd){
  vec3 n=nrm(pp),v=-rd;float nv=max(dot(n,v),0.);
  float fr=.04+.96*pow(1.-nv,5.);
  vec3 base=env(reflect(rd,n));
  vec3 film=pal(fract(nv*1.4+n.y*.25+time*.02));
  vec3 c=base*mix(vec3(.78),film*1.3,.28+.25*voc)*(.55+.45*fr)+base*fr*.6;
  float ao=clamp(.5+.5*sdf(pp+n*.12)/.12,0.,1.);
  c*=.4+.6*ao;
  c+=c1*pow(1.-nv,3.)*(.2+low*.7);
  return c;}
float hitSculpt(vec3 ro,vec3 rd,out float t){
  t=0.;float b=dot(ro,rd),cc=dot(ro,ro)-1.44,disc=b*b-cc;
  if(disc<0.)return 0.;
  t=max(0.,-b-sqrt(disc));float te=-b+sqrt(disc);
  for(int i=0;i<84;i++){float d=sdf(ro+rd*t);if(d<.0007*(1.+t))return 1.;t+=d*.7;if(t>te)break;}
  return 0.;}
void main(){
  float A=res.x/res.y;T=time*.3;
  vec2 q=(uv-.5)*vec2(A,1.);
  vec2 c0=vec2(A>1.3?A*.5-.56:0.,.02);
  vec2 p=q-c0;float r=length(p),ang=atan(p.y,p.x);
  vec2 drift=vec2(sin(time*.07),cos(time*.053))*.035;
  vec3 col=mix(cbg*.16,cbg*.38,uv.y)+vec3(.004,.004,.01);
  col+=mix(c3,c1,.3)*.16*exp(-length(p-vec2(0.,.08))*2.4)*(.7+.3*low);
  for(int L=0;L<3;L++){float fl=float(L);vec2 g=(q+drift*(1.+fl*2.))*(9.-fl*2.5)+vec2(0.,time*(.015+fl*.012));
    vec2 id=floor(g),fp=fract(g)-.5;vec2 h=hash2(id+fl*17.);
    if(h.x>.8){float rr=.06+.16*h.y+fl*.08;float bk=smoothstep(rr,rr*(.15+fl*.35),length(fp-(h-.5)*.4));
      col+=pal(h.y)*bk*(.03+fl*.02)*(.65+.35*sin(time*.4+h.x*40.));}}
  vec3 ro=vec3(drift*2.,3.4)+vec3(0.,.3,0.);
  vec3 ww=normalize(vec3(0.,-.06,0.)-ro),uu=normalize(cross(ww,vec3(0.,1.,0.))),vv=cross(uu,ww);
  vec3 rd=normalize(p.x*uu+p.y*vv+1.25*ww);
  float tf=rd.y<-.001?(-.92-ro.y)/rd.y:1e9;
  if(tf<30.){
    vec3 fp=ro+rd*tf;float dist=length(fp.xz);
    vec3 fl=cbg*.07+vec3(.006);
    fl*=.35+.65*smoothstep(.1,1.3,dist);
    vec3 rr=reflect(rd,vec3(0.,1.,0.));float t2;
    if(hitSculpt(fp,rr,t2)>.5)fl+=shade(fp+rr*t2,rr)*.32*exp(-dist*.3);
    fl+=mix(c1,c3,.5)*.06*exp(-abs(dist-1.45)*2.5)*(.4+low);
    fl+=pal(fract(dist*.12))*.018*smoothstep(.02,0.,abs(fract(dist*1.6)-.5)-.47)*exp(-dist*.25);
    col=mix(col,fl,exp(-tf*.1)*.92);}
  float R0=.25,N=96.;
  float u=ang/6.2832+.5;float bi=floor(u*N),bf=fract(u*N);
  float sidx=abs(fract((bi+.5)/N+.25)*2.-1.);
  vec4 sp=texture2D(spec,vec2((floor(sidx*19.99)+.5)/32.,.5));
  float r1=R0+.05,len=.008+sp.r*.11;
  float wbar=smoothstep(.36,.24,abs(bf-.5));
  float inBar=wbar*smoothstep(r1-.002,r1+.002,r)*smoothstep(r1+len+.002,r1+len-.002,r);
  float along=clamp((r-r1)/max(len,1e-3),0.,1.);
  col+=mix(c3*.5,pal(sidx)*1.2,along)*inBar*(.45+.75*along)*(.75+.45*energy);
  col+=pal(sidx)*.14*exp(-abs(r-(r1+len))*110.)*step(r1,r)*wbar;
  col+=vec3(.95)*wbar*exp(-abs(r-(r1+.006+sp.g*.11))*700.)*.4;
  col+=mix(c1,c2,sidx)*.22*exp(-abs(r-(R0+.034))*420.);
  float idx=abs(fract(u+.25)*2.-1.);vec4 hh=texture2D(hist,vec2(idx*.98+.01,.5));
  float wr=R0+.2+hh.r*.045;
  col+=mix(c2,c1,idx)*(exp(-abs(r-wr)*320.)*.5+exp(-abs(r-wr)*40.)*.05);
  col+=c3*exp(-abs(r-(R0+.06+(1.-pulse)*.5))*90.)*pulse*pulse*.45;
  float t;
  if(hitSculpt(ro,rd,t)>.5){vec3 pp=ro+rd*t;if(pp.y>-.92)col=shade(pp,rd);}
  col*=1.-.4*smoothstep(.5,1.3,length(q*vec2(.8,1.)));
  col=col*(2.51*col+.03)/(col*(2.43*col+.59)+.14);
  gl_FragColor=vec4(col,1.);}`,
    // Feuer: verwirbeltes (domain-warped) Rauschen statt gestapelter Ebenen, scharfe Flammenzungen, Glut und Funken
    feuer: `void main(){
  vec2 p=uv;float A=res.x/res.y;vec2 q=vec2((p.x-.5)*A,p.y);float t=time*2.4;
  vec2 w=vec2(fbm(q*1.8+vec2(0.,-t*.9)),fbm(q*1.8+vec2(5.2,-t*1.1)));
  vec2 r=q*vec2(2.6,1.5)+w*1.6+vec2(0.,-t*1.5);
  float n=fbm(r);
  float tongue=1.-abs(fbm(r*1.6+3.7)*2.-1.);
  float h=.5+.38*low+.12*pulse;
  float f=n*.8+tongue*.5-p.y*(1.3/h)+.2;
  f=max(f,0.);
  vec3 col=vec3(.45,.03,0.)*smoothstep(0.,.3,f)+vec3(1.25,.48,.08)*pow(min(f,1.2),1.6)+vec3(1.,.86,.55)*pow(max(f-.55,0.),1.6)*2.2;
  col+=vec3(.55,.12,.01)*pow(1.-p.y,3.)*(.25+low*.5);
  for(int k=0;k<3;k++){float fk=float(k);vec2 g=q*(12.+fk*8.);g.y-=t*(1.1+fk*.5);g.x+=sin(g.y*.35+fk*2.)*.6;
    vec2 id=floor(g),fr=fract(g)-.5;vec2 o=(hash2(id+fk*13.)-.5)*.7;float r0=hash(id+fk*7.);
    float e=step(.82-.06*high,r0)*smoothstep(.07+.025*fk,0.,length(fr-o))*(.55+.45*sin(time*11.+r0*50.));
    col+=vec3(1.,.58,.18)*e*smoothstep(1.,.15,p.y)*(1.-fk*.25)*(.5+high);}
  col*=.9+.25*pulse;col=mix(col,col*c1*1.5,.12);
  gl_FragColor=vec4(col,1.);}`,
    // Retro-Equalizer ohne Rahmen, Farben aus dem Cover, luftiger
    retro: `void main(){
  vec2 p=uv;float A=res.x/res.y;
  vec2 s=vec2((p.x-.06)/.88,(p.y-.1)/.8);
  vec3 col=cbg*.35+vec3(.012);
  col+=cbg*.25*smoothstep(.9,0.,length((p-vec2(.5,.35))*vec2(A,1.)));
  if(s.x>0.&&s.x<1.&&s.y>0.&&s.y<1.){
    float N=20.,S=18.;float bi=floor(s.x*N),fx=fract(s.x*N),si=floor(s.y*S),fy=fract(s.y*S);
    vec4 sp=texture2D(spec,vec2((bi+.5)/32.,.5));
    float led=smoothstep(.16,.22,fx)*smoothstep(.84,.78,fx)*smoothstep(.16,.22,fy)*smoothstep(.84,.78,fy);
    float lit=step(si+.5,sp.r*S);
    float pk=step(abs(si-floor(sp.g*S-.001)),.4)*step(.04,sp.g);
    vec3 lc=mix(c2,c3,si/S)*1.3;
    col+=led*lc*(lit*1.1+pk*.9)+led*lc*.035;
    col+=led*lc*lit*.25*smoothstep(.5,0.,length(vec2(fx,fy)-.5));}
  gl_FragColor=vec4(col,1.);}`,
    // Glut-Wellen: Landschaft aus dichten, senkrechten Glutlinien mit hellen Kämmen (vorne verdeckt hinten)
    glut: `float surf(float x,float z){
  vec4 h=texture2D(hist,vec2(z*.8+.02,.5));
  float s=h.r*1.05*exp(-pow((x+.12*sin(z*3.+time*.25))*1.3,2.))+h.g*.8*exp(-pow((x-.85)*1.8,2.))+h.g*.75*exp(-pow((x+.9)*2.,2.))
    +h.b*.22*sin(x*5.+z*7.+time*.8)*exp(-x*x*.5);
  return s*(.6+energy*.3)+.04*sin(x*1.7+z*5.+time*.4);}
void main(){
  vec2 p=uv;float A=res.x/res.y;float sx=(p.x-.5)*A*2.;vec3 col=vec3(0.);float occ=0.;
  for(int i=0;i<40;i++){float z=float(i)/39.;float ps=1./(1.+z*2.4);
    float x=sx/ps*.55;float h=surf(x,z);
    float base=.1+(1.-ps)*.58,top=base+max(h,0.)*.62*ps;
    float lines=smoothstep(.5,0.,abs(fract(x*34.)-.5)*2.*(1.+z*2.));
    float inside=step(base,p.y)*step(p.y,top);
    float g=clamp((p.y-base)/max(top-base,1e-3),0.,1.);
    float crest=exp(-abs(p.y-top)*(500.*ps));
    vec3 cc=mix(c3*.6,mix(c1,c2,g),g);
    float a=(inside*lines*(.08+.92*g*g)+crest*(1.4+pulse))*(1.-occ)*(.3+.7*ps);
    col+=cc*a*1.25;
    occ=max(occ,inside*.9);}
  col+=c3*.04*smoothstep(.6,0.,p.y);
  gl_FragColor=vec4(col,1.);}`,
    // Lava: Metaballs mit Tiefe – Höhenfeld aus den Blasen, daraus Normale für Licht, Glanzlicht und Randlicht in Coverfarben
    lava: `float fld(vec2 p){float f=0.;for(int i=0;i<10;i++){vec4 b=blobs[i];vec2 d=p-b.xy;float q=b.z*b.z*.85/(dot(d,d)+.0006);f+=q*q;}return f;}
float hgt(vec2 p){return sqrt(clamp(fld(p)-1.,0.,6.));}
void main(){
  vec2 p=(uv-.5)*vec2(res.x/res.y,1.);
  vec3 bg=cbg*.6+vec3(.015,0.,.03)+texture2D(coverBlur,uv).rgb*.08;
  bg*=mix(.7,1.,smoothstep(1.3,.2,length(p)));
  float f=fld(p);
  vec3 acc=vec3(0.);float ws=0.;
  for(int i=0;i<10;i++){vec4 b=blobs[i];vec2 d=p-b.xy;float q=b.z*b.z*.85/(dot(d,d)+.0006);q*=q;acc+=mix(c1,c2,b.w)*q;ws+=q;}
  vec3 bc=acc/max(ws,1e-3);
  float e=.003;
  float hx=hgt(p+vec2(e,0.))-hgt(p-vec2(e,0.)),hy=hgt(p+vec2(0.,e))-hgt(p-vec2(0.,e));
  vec3 n=normalize(vec3(-.3*hx/(2.*e),-.3*hy/(2.*e),1.));
  vec3 L=normalize(vec3(-.45,.55,.7));
  float dif=clamp(dot(n,L),0.,1.);
  float spc=pow(clamp(dot(reflect(-L,n),vec3(0.,0.,1.)),0.,1.),46.);
  float rim=pow(1.-n.z,2.2);
  vec3 base=bc*(.3+.7*dif)+vec3(1.,.97,.92)*spc*.55+bc*rim*.55;
  float m=smoothstep(.97,1.04,f);
  vec3 col=mix(bg,base,m);
  col+=bc*.14*smoothstep(.45,1.,f)*(1.-m);
  gl_FragColor=vec4(col,1.);}`,
    // Neon-Varianten: flach, gesättigte Leuchtfarben auf tiefem Schwarz, heller Kern mit weichem Hof (additiv), reagieren auf Bass/Beat/Höhen
    neonr: `float sg(vec2 p,vec2 a,vec2 b){vec2 pa=p-a,ba=b-a;return length(pa-ba*clamp(dot(pa,ba)/dot(ba,ba),0.,1.));}\nvec3 nglow(float d,vec3 c,float w){float core=exp(-d*d/(w*w*.5));float halo=exp(-d/(w*2.6));float fa=exp(-d/(w*9.))*.035;return c*(halo*.38+fa)+mix(c,vec3(1.),.7)*core*1.0;}\nvoid main(){
  float A=res.x/res.y;vec2 p=(uv-.5)*vec2(A,1.);
  vec3 col=vec3(0.);
  for(int i=0;i<5;i++){
    float fi=float(i);
    float b=i<2?low:(i<4?mid:high);
    float amp=.035+.17*b+.04*pulse;
    float fr=1.9+fi*.8;
    float ph=time*(.8+fi*.22)+fi*2.1;
    float y0=(fi-2.)*.19;
    float f=y0+amp*sin(p.x*fr+ph)+amp*.35*sin(p.x*fr*2.3-ph*1.4);
    float df=amp*fr*cos(p.x*fr+ph)+amp*.35*fr*2.3*cos(p.x*fr*2.3-ph*1.4);
    float d=abs(p.y-f)/sqrt(1.+df*df);
    vec3 c=(i==0||i==3)?c1:((i==1||i==4)?c2:c3);
    col+=nglow(d,c,.0045+.004*b+.003*pulse)*(.7+.7*b);
  }
  col+=nglow(abs(p.y),vec3(1.),.0025)*voc*.8*smoothstep(1.,.2,abs(p.x)/A*1.6);
  float bx=(fract(time*.37)-.5)*2.*A;
  col+=c3*exp(-abs(p.x-bx)*36.)*pulse*.45;
  gl_FragColor=vec4(col*1.3,1.);}`,
    neong: `float sg(vec2 p,vec2 a,vec2 b){vec2 pa=p-a,ba=b-a;return length(pa-ba*clamp(dot(pa,ba)/dot(ba,ba),0.,1.));}\nvec3 nglow(float d,vec3 c,float w){float core=exp(-d*d/(w*w*.5));float halo=exp(-d/(w*2.6));float fa=exp(-d/(w*9.))*.035;return c*(halo*.38+fa)+mix(c,vec3(1.),.7)*core*1.0;}\nvoid main(){
  float A=res.x/res.y;vec2 p=(uv-.5)*vec2(A,1.);
  float hz=.06;vec3 col=vec3(0.);
  col+=c2*exp(-abs(p.y-hz)*16.)*(.2+low*.6);
  if(p.y<hz){
    float z=1./(hz-p.y+.002);
    float lx=abs(fract(p.x*z*.6)-.5),lz=abs(fract(z*.9-time*(1.6+low*1.2))-.5);
    float dX=lx/(z*.6),dZ=lz/(.9*z*z);
    float fog=clamp((hz-p.y)*4.5,0.,1.);
    col+=nglow(min(dX,dZ),c1,.0035)*fog*(.55+.9*low+pulse*.5);
  } else {
    for(int i=0;i<6;i++){
      float fi=float(i);
      float ang=(fi-2.5)*.24+(.35+mid*.5)*sin(time*(.5+fi*.13)+fi*1.3);
      vec2 o=vec2((fi-2.5)*A*.2,hz),dir=vec2(sin(ang),cos(ang)),q=p-o;
      float along=dot(q,dir),d=abs(dot(q,vec2(dir.y,-dir.x)));
      vec3 c=mod(fi,2.)<.5?c2:c3;
      col+=nglow(d,c,.0028+.004*high)*(.4+high*1.2+pulse*.4)*step(0.,along)*exp(-along*.7);
    }
    col+=nglow(abs(length(p-vec2(0.,hz))-(.24+.045*low+.04*pulse)),c1,.005)*(.8+low);
  }
  gl_FragColor=vec4(col*1.3,1.);}`,
    neonz: `float sg(vec2 p,vec2 a,vec2 b){vec2 pa=p-a,ba=b-a;return length(pa-ba*clamp(dot(pa,ba)/dot(ba,ba),0.,1.));}\nvec3 nglow(float d,vec3 c,float w){float core=exp(-d*d/(w*w*.5));float halo=exp(-d/(w*2.6));float fa=exp(-d/(w*9.))*.035;return c*(halo*.38+fa)+mix(c,vec3(1.),.7)*core*1.0;}\nvoid main(){
  float A=res.x/res.y;vec2 p=(uv-.5)*vec2(A,1.);
  vec3 col=vec3(0.);
  float fl=mix(1.,.72+.28*step(.14,hash(vec2(floor(time*13.),3.1))),.5*(1.-min(1.,pulse*1.5)));
  float rt=time*.22;mat2 R=mat2(cos(rt),-sin(rt),sin(rt),cos(rt));vec2 q=R*p;
  float rs=.36+.07*low+.05*pulse;
  vec2 v0=vec2(0.,rs),v1=vec2(-rs*.866,-rs*.5),v2=vec2(rs*.866,-rs*.5);
  col+=nglow(min(sg(q,v0,v1),min(sg(q,v1,v2),sg(q,v2,v0))),c1,.0055+.003*low)*fl*1.1;
  vec2 q2=mat2(cos(-rt*1.7),-sin(-rt*1.7),sin(-rt*1.7),cos(-rt*1.7))*p;float rs2=rs*.5;
  vec2 w0=vec2(0.,-rs2),w1=vec2(-rs2*.866,rs2*.5),w2=vec2(rs2*.866,rs2*.5);
  col+=nglow(min(sg(q2,w0,w1),min(sg(q2,w1,w2),sg(q2,w2,w0))),c3,.004)*fl*.8;
  col+=nglow(abs(length(p)-(.22+.05*mid)),c2,.005+.003*mid)*(.7+mid)*fl;
  float dz=1e3;
  for(int i=0;i<6;i++){float fi=float(i);
    vec2 a=vec2(mix(-A*.42,A*.42,fi/6.),-.34+(mod(fi,2.)*2.-1.)*(.03+.09*high));
    vec2 b=vec2(mix(-A*.42,A*.42,(fi+1.)/6.),-.34+(mod(fi+1.,2.)*2.-1.)*(.03+.09*high));
    dz=min(dz,sg(p,a,b));}
  col+=nglow(dz,c3,.0045)*(.6+high*1.4);
  float cs=.035+.03*pulse;float dc=1e3;
  for(int k=0;k<4;k++){vec2 cn=vec2(mod(float(k),2.)*2.-1.,floor(float(k)*.5)*2.-1.)*vec2(A*.34,.3);vec2 r=p-cn;
    dc=min(dc,min(sg(r,vec2(-cs,0.),vec2(cs,0.)),sg(r,vec2(0.,-cs),vec2(0.,cs))));}
  col+=nglow(dc,c2,.0035)*(.5+pulse*1.2)*fl;
  col+=nglow(length(p),vec3(1.),.006)*voc*.9;
  gl_FragColor=vec4(col*1.3,1.);}`,
    neonk: `float sg(vec2 p,vec2 a,vec2 b){vec2 pa=p-a,ba=b-a;return length(pa-ba*clamp(dot(pa,ba)/dot(ba,ba),0.,1.));}\nvec3 nglow(float d,vec3 c,float w){float core=exp(-d*d/(w*w*.5));float halo=exp(-d/(w*2.6));float fa=exp(-d/(w*9.))*.035;return c*(halo*.38+fa)+mix(c,vec3(1.),.7)*core*1.0;}\nvoid main(){
  float A=res.x/res.y;vec2 p=(uv-.5)*vec2(A,1.);
  float r=length(p),a=atan(p.y,p.x);vec3 col=vec3(0.);
  for(int i=0;i<7;i++){
    float fi=float(i);
    float ph=fract(time*.07+fi/7.);
    float rr=.05+ph*ph*.95;
    float b=i<3?low:(i<5?mid:high);
    float wob=(.006+.022*b)*sin(a*(3.+fi)+time*(1.2+fi*.3));
    float d=abs(r-rr-wob-low*.03*(1.-ph));
    vec3 c=mod(fi,3.)<.5?c1:(mod(fi,3.)<1.5?c2:c3);
    col+=nglow(d,c,.0045+.0045*b)*(1.-ph*.85)*smoothstep(0.,.08,ph)*(.6+b*1.3);
  }
  col+=nglow(abs(r-(.06+.035*pulse)),vec3(1.),.004)*.8;
  for(int j=0;j<6;j++){float fj=float(j);
    float ang=time*(.6+fj*.15)*(mod(fj,2.)*2.-1.)+fj*1.047;
    vec2 q=vec2(cos(ang),sin(ang))*(.16+.075*fj);
    col+=nglow(length(p-q),mod(fj,2.)<.5?c3:c2,.006+.004*high)*(.5+high);}
  gl_FragColor=vec4(col*1.3,1.);}`,
    // Cover-Mosaik: das Albumcover als Raster aus flachen Kacheln; auf Beats und Bass rücken die Kacheln auseinander,
    // schrumpfen und hellen auf, danach setzen sie sich wieder zum Bild zusammen (kein 3D, nur Verschieben und Skalieren)
    mosaik: `void main(){
  float A=res.x/res.y;vec2 p=(uv-.5)*vec2(A,1.);
  vec2 pc=p;if(A>1.3)pc.x-=.2*A; // bei breitem Fenster rechts, damit die Lyrics links frei bleiben
  float S=.78,N=8.,cs=S/N;
  vec3 bg=cbg*.5+texture2D(coverBlur,uv).rgb*.3;
  bg*=mix(.55,1.,smoothstep(1.3,.1,length(p)));
  vec3 col=bg;
  vec2 q=pc/cs+N*.5;vec2 base=floor(q);float best=-1.;
  float sh=max(shock*.9,pulse*.9);
  for(int j=-1;j<=1;j++)for(int i=-1;i<=1;i++){
    vec2 c=base+vec2(float(i),float(j));
    if(c.x<0.||c.y<0.||c.x>=N||c.y>=N)continue;
    float h=hash(c+7.3),h2=hash(c+31.1);
    vec2 cen=c+.5;
    float act=clamp((sh*(.5+h)+low*.22*h2-.1)*1.25,0.,1.);
    vec2 dv=cen-N*.5+(hash2(c)-.5)*2.+.001;
    vec2 off=normalize(dv)*act*(.3+.55*h2)+vec2(sin(time*.9+h*6.28),cos(time*.8+h2*6.28))*.05*(.3+mid);
    vec2 tc=cen+off;
    float sc=1.-.2*act*(.3+h);
    float hs=.5*sc*.95;
    vec2 d=q-tc;
    if(abs(d.x)<hs&&abs(d.y)<hs){
      float z=act+h*.01;
      if(z>best){best=z;
        vec3 t=texture2D(cover,(cen+d/sc)/N).rgb;
        t=t*(1.05+act*.5+high*.15)+c1*.05*(1.+act);
        float edge=min(hs-abs(d.x),hs-abs(d.y));
        t+=c2*smoothstep(.06,0.,edge)*(.18+act*.6);
        col=t;}
    }
  }
  gl_FragColor=vec4(col,1.);}`,
    // Regen an einer beschlagenen Glasscheibe: dahinter das Cover (unscharf), Tropfen brechen das Bild scharf und gespiegelt
    regen: `vec2 coverUV(vec2 u){float A=res.x/res.y;vec2 c=u-.5;if(A>1.)c.y/=A;else c.x*=A;
  return c/1.06+.5+vec2(.006*sin(time*.05),.005*cos(time*.04));}
// herablaufende Tropfen: xy = Brechung, z = Tropfen/Perlen, w = freigewischte Spur
vec4 slideLayer(vec2 q,float A,float t,float cols,float speed,float seed){
  // Spalten über die ganze Bildhöhe: jeder Tropfen läuft von über dem oberen Rand bis unten aus dem Bild
  float gx=q.x*cols/A;float gid=floor(gx),gst=fract(gx);
  vec4 o=vec4(0.);
  for(int k=-1;k<=1;k++){
    float id=gid+float(k);float stx=gst-float(k);
    for(int j=0;j<2;j++){
      float fj=float(j);
      float n1=hash(vec2(id,seed+fj*3.1)),n2=hash(vec2(id+.5,seed+7.1+fj)),n3=hash(vec2(id,seed+13.7+fj*5.));
      if(n1>.2+.6*rainAmt)continue;
      float ph=fract(t*speed*(.55+n2*.9)+n3+fj*.5);
      float y=1.18-(ph+.035*sin(ph*23.+n1*6.))*1.36;                       // immer abwärts, mit leichtem Stocken
      float x=.2+.6*n2+.06*sin(q.y*9.+n3*30.)+.03*sin(q.y*23.+n1*9.);       // Schlängeln entlang der Bahn
      float r=(.013+.016*n3)*(.85+.35*rainAmt);
      vec2 dv=vec2((stx-x)/cols*A,q.y-y);
      vec2 dd=dv;if(dd.y>0.)dd.y*=.62;                                       // nach oben spitz zulaufend
      float m=smoothstep(1.,.82,length(dd)/r);
      o.xy+=dv/r*m;o.z=max(o.z,m);
      float above=q.y-y;
      float tr=step(0.,above)*smoothstep(r*.9,r*.25,abs(dv.x))*smoothstep(.45+.3*n1,0.,above); // nasse Spur dahinter
      o.w=max(o.w,tr);
      float row=floor(q.y*24.);float by=fract(q.y*24.)-.5;                   // kleine Perlen in der Spur
      float has=step(.45,hash(vec2(id*3.1+row,seed+fj)));
      vec2 bv=vec2(dv.x,by/24.);float br=r*(.28+.25*hash(vec2(row,id+fj)));
      float bead=smoothstep(1.,.7,length(bv)/br)*tr*has;
      o.xy+=bv/br*bead*.8;o.z=max(o.z,bead);}}
  return o;}
// stehende Tröpfchen, die langsam wachsen und verdunsten
vec3 staticDrops(vec2 q,float t,float sc,float seed,float dens){
  vec2 g=q*sc+vec2(hash(vec2(floor(q.y*sc),seed))*.5,0.);vec2 id=floor(g),st=fract(g)-.5;
  vec2 hh=hash2(id+seed);float n=hash(id+seed+3.3);
  vec3 o=vec3(0.);
  if(n>dens)return o;
  float life=fract(t*.015*(.5+hh.x)+hh.y);
  float r=(.06+.19*hh.y*hh.y)*smoothstep(0.,.2,life)*smoothstep(1.,.55,life);
  vec2 dv=st-(hh-.5)*.5;float l=length(dv)/max(r,1e-3);
  float m=smoothstep(1.,.8,l);
  o.xy=dv/max(r,1e-3)*m*.7;o.z=m;return o;}
void main(){
  float A=res.x/res.y;vec2 q=vec2(uv.x*A,uv.y);float t=time*3.;
  vec4 L1=slideLayer(q,A,t,7.,.11,0.),L2=slideLayer(q,A,t,12.,.16,3.7),L3=slideLayer(q,A,t,19.,.22,8.1);
  vec3 S1=staticDrops(q,t,22.,1.,.08+.3*rainAmt),S2=staticDrops(q,t,46.,5.,.05+.22*rainAmt);
  vec2 off=L1.xy+L2.xy*.85+L3.xy*.7+S1.xy+S2.xy*.6;
  float m=clamp(max(max(L1.z,L2.z),max(L3.z,max(S1.z,S2.z*.8))),0.,1.);
  float wipe=clamp(L1.w+L2.w*.8+L3.w*.6,0.,1.);
  vec2 cu=coverUV(uv);
  vec3 blurC=texture2D(coverBlur,cu).rgb,sharpC=texture2D(cover,cu).rgb;
  vec3 fog=mix(blurC,blurC*.75+vec3(.07),.45);                       // beschlagene Scheibe
  vec3 bg=mix(fog,mix(blurC,sharpC,.35)*.95,wipe*.85);               // Spuren wischen frei
  for(int i=0;i<6;i++){float fi=float(i);vec2 bp=vec2(.5+.45*sin(time*.025*(1.+fi*.3)+fi*2.1),.55+.3*cos(time*.02*(1.+fi*.2)+fi*1.3));
    float bd=length((uv-bp)*vec2(A,1.));float br=.05+.04*hash(vec2(fi,1.));
    bg+=mix(c1,c3,hash(vec2(fi,4.)))*smoothstep(br,br*.5,bd)*(.05+high*.12)*(1.-wipe*.5);}
  vec3 lens=texture2D(cover,cu-off*vec2(.035,.05)+vec2(0.,.004)).rgb; // Linse: scharf und gespiegelt
  vec3 col=mix(bg,lens*1.1+.03,m);
  vec3 nrm=normalize(vec3(-off*.9,1.));
  col+=pow(max(dot(nrm,normalize(vec3(-.45,.7,.9))),0.),70.)*m*1.1;  // Glanzpunkt
  col*=1.-.4*m*smoothstep(.55,1.05,length(off));                     // dunkler Rand
  col*=.93+.1*low;
  gl_FragColor=vec4(col,1.);}`,
  };

  // Shader im Hintergrund übersetzen (sonst stockt das Bild beim ersten Umschalten für einige Sekunden)
  function glProgramAsync(gl, vs, fs) {
    const ext = gl.getExtension("KHR_parallel_shader_compile");
    const mk = (type, src) => { const sh = gl.createShader(type); gl.shaderSource(sh, src); gl.compileShader(sh); return sh; };
    const v = mk(gl.VERTEX_SHADER, vs), f = mk(gl.FRAGMENT_SHADER, fs);
    const p = gl.createProgram();
    gl.attachShader(p, v); gl.attachShader(p, f); gl.linkProgram(p);
    let done = null;
    const ready = () => {
      if (done) return done;
      if (ext && !gl.getProgramParameter(p, ext.COMPLETION_STATUS_KHR)) return null;
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error((gl.getShaderInfoLog(f) || "") + (gl.getProgramInfoLog(p) || ""));
      const u = {};
      const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
      for (let i = 0; i < n; i++) { const name = gl.getActiveUniform(p, i).name; u[name] = gl.getUniformLocation(p, name); }
      return (done = { p, u });
    };
    ready.parallel = !!ext;
    return ready;
  }
  // "Neon · Auto": Variante pro Song aus dem Seed
  // weich abgetastetes Spektrum (20 Bänder in der Textur spec), x = 0 Bass … 1 Höhen
  const FS_SP = "float sp(float x){x=clamp(x,0.,1.)*19.;float i=floor(x),f=fract(x);f=f*f*(3.-2.*f);return mix(texture2D(spec,vec2((i+.5)/32.,.5)).r,texture2D(spec,vec2((min(i+1.,19.)+.5)/32.,.5)).r,f);}\n";
  Object.assign(FS_STYLES, {
    // Sternwirbel: leuchtende Teilchen auf drei Spiralarmen um einen hellen Kern, Bass lässt den Kern aufblühen
    wirbel: `float h1(float n){return fract(sin(n*91.345)*47453.5453);}
void main(){float A=res.x/res.y;vec2 p=(uv-.5)*vec2(A,1.)*2.;float r=length(p),a=atan(p.y,p.x);
  vec3 col=vec3(0.);float sw=time*.22;
  vec2 g=p*13.;vec2 gi=floor(g);float hh=hash(gi);vec2 off=(hash2(gi)-.5)*.7;
  col+=mix(c1,c3,hh)*smoothstep(.05,0.,length(fract(g)-.5-off))*step(.6,hh)*(.5+.5*sin(time*(1.+hh*3.)+hh*30.))*.5;
  for(int i=0;i<120;i++){float fi=float(i);float h=h1(fi),h2=h1(fi+31.7);
    float t=fract(h+time*(.025+.045*h2)*(1.+energy));
    float th=t*8.5+floor(h2*3.)*2.0944+sw+low*.35+(h-.5)*.5;
    float rad=.07+t*t*1.55+.025*sin(time*1.7+fi);
    vec2 q=vec2(cos(th),sin(th))*rad;
    float sz=(.00006+.00042*h2*h2)*(1.+pulse*1.4+high*1.1)*(.4+t);
    float d=dot(p-q,p-q);
    float gl=sz/(d+sz);col+=(mix(c1,c2,h)*gl*exp(-d*70.)*1.5+vec3(1.)*gl*gl*gl*.9)*smoothstep(0.,.07,t)*smoothstep(1.,.72,t);}
  col+=mix(c1,vec3(1.),.65)*.016/(r*r+.01)*(.45+low*1.3+pulse*.5)*.3;
  float ray=pow(abs(sin(a*3.+time*.2)),30.)+.6*pow(abs(sin(a*5.-time*.13+1.)),50.);
  col+=mix(c2,vec3(1.),.4)*ray*exp(-r*2.6)*(.2+pulse*.9+shock*.6);
  float ring=.3+low*.12+shock*.3;col+=c3*.003/(abs(r-ring)+.006)*(.3+mid*.9);
  gl_FragColor=vec4(col,1.);}`,
    // Lichtsturm: Lichtbahnen schießen aus der Mitte nach außen, bei harten Schlägen zucken Blitze
    strahlen: `void main(){float A=res.x/res.y;vec2 p=(uv-.5)*vec2(A,1.)*2.;p+=vec2(sin(time*.21),cos(time*.17))*.07;
  float r=length(p),a=atan(p.y,p.x)/6.2831853+.5;vec3 col=vec3(0.);
  for(int i=0;i<4;i++){float fi=float(i);float k=16.+fi*21.;float x=a*k+fi*.37+time*.012*(fi-1.5);float id=floor(x);float h=hash(vec2(id,fi*7.1));
    float w=abs(fract(x)-.5);
    float on=step(.58-energy*.22-low*.15,h);
    float ph=r*(1.4+h*2.2)-time*(2.+h*5.+energy*3.)*.35+h*20.;
    float dash=smoothstep(.5,.95,sin(ph)*.5+.5);
    float thin=smoothstep(.5,0.,w/(.04+.3*h*r));
    float beam=thin*dash*on*smoothstep(.04,.3,r)*(.3+r*.9);
    col+=mix(c1,c2,h)*beam*(.45+.6*high+.5*pulse)*(fi<1.5?1.:.6);
    col+=vec3(1.)*beam*thin*thin*.22;}
  float tq=floor(time*9.);float jn=noise(vec2(r*11.,tq*3.7))-.5;
  float lw=abs(fract(a*3.+jn*.05+hash(vec2(tq,1.)))-.5)/3.*6.2831853*r;
  col+=mix(c3,vec3(1.),.6)*smoothstep(.012,0.,lw)*shock*smoothstep(.06,.2,r)*1.4;
  col+=mix(c1,vec3(1.),.5)*.02/(r*r+.02)*(.35+low+pulse*.6)*.5;
  gl_FragColor=vec4(col,1.);}`,
    // Sternennetz: treibende Lichtpunkte, die sich mit feinen Linien verbinden; jeder Punkt hört auf ein eigenes Frequenzband
    netz: `vec2 npos(vec2 id){vec2 h=hash2(id);return id+.5+.36*vec2(sin(time*(.3+h.x*.5)+h.y*6.28),cos(time*(.25+h.y*.5)+h.x*6.28));}
float seg(vec2 p,vec2 a,vec2 b){vec2 pa=p-a,ba=b-a;return length(pa-ba*clamp(dot(pa,ba)/dot(ba,ba),0.,1.));}
void main(){float A=res.x/res.y;vec2 sc=(uv-.5)*vec2(A,1.);vec2 p=sc*5.2+vec2(time*.06,sin(time*.1)*.3);
  vec2 id=floor(p);vec3 col=cbg*.16+c1*.03*smoothstep(1.,0.,length(sc));vec2 c0=npos(id);
  float wave=smoothstep(.22,0.,abs(length(sc)-fract(time*.45)*1.3))*shock;
  for(int j=-1;j<=1;j++)for(int i=-1;i<=1;i++){vec2 o=vec2(float(i),float(j));vec2 q=npos(id+o);float h=hash(id+o+3.3);
    float e=texture2D(spec,vec2((floor(h*19.)+.5)/32.,.5)).r;
    float d=length(p-q);vec3 cc=mix(c1,c2,h);
    col+=cc*(.0011/(d*d+.0011))*(.22+e*1.7+pulse*.3+wave);
    col+=mix(cc,vec3(1.),.7)*smoothstep(.035+e*.03,0.,d)*(.5+e);
    if(i!=0||j!=0){float ds=seg(p,c0,q);float L=length(q-c0);
      col+=cc*(smoothstep(.014,0.,ds)+.25*exp(-ds*60.))*smoothstep(1.3,.55,L)*(.14+e*.8+wave*.5);}}
  gl_FragColor=vec4(col,1.);}`,
    // Ring-Oszilloskop: das Spektrum als leuchtender, gespiegelter Ring; innen läuft der Bass der letzten Sekunden nach
    oszi: FS_SP + `void main(){float A=res.x/res.y;vec2 p=(uv-.5)*vec2(A,1.)*2.;float r=length(p);float m=abs(atan(p.x,-p.y)/3.14159265);
  float s=sp(m);float R0=.4+pulse*.03;
  float ring=R0+s*.36*(.7+energy*.5)+.01*sin(m*44.+time*3.)*high;
  float d=abs(r-ring);vec3 cc=mix(c1,c2,m);
  vec3 col=cbg*.22*smoothstep(1.7,0.,r);
  col+=cc*(.0035/(d+.0035))*1.1+cc*.22*exp(-d*18.);
  col+=mix(cc,vec3(1.),.65)*smoothstep(.006,0.,d);
  float fill=step(R0,r)*step(r,ring);col+=cc*fill*.13*(1.-(r-R0)/max(ring-R0,1e-3)*.6);
  float hb=texture2D(hist,vec2(m*.9+.02,.5)).r;float d2=abs(r-(.22+hb*.11));col+=c3*(.002/(d2+.003))*.8;
  float tk=smoothstep(.35,0.,abs(fract(m*42.)-.5))*step(ring+.03,r)*step(r,ring+.045+s*.13);col+=cc*tk*.45;
  col+=c3*.03/(r*r+.05)*(low*.6+shock*.5)*.25;
  gl_FragColor=vec4(col,1.);}`,
    // Spektrum: weiche, gespiegelte Balken mit hellen Kappen und Spiegelung auf dem Boden (Bass in der Mitte)
    spektrum: FS_SP + `void main(){vec2 p=uv;float x=abs(p.x-.5)*2.;float N=36.;float bi=floor(x*N),fx=fract(x*N);float xs=(bi+.5)/N;
  float s=sp(xs*.95);float pk=texture2D(spec,vec2((floor(xs*.95*19.)+.5)/32.,.5)).g;
  float base=.36;float hgt=s*.52*(.8+energy*.4)+.004;float pkh=max(pk*.52*(.8+energy*.4),hgt)+.014;
  float gap=smoothstep(.1,.2,fx)*smoothstep(.9,.8,fx);
  vec3 cc=mix(c1,c2,x);vec3 col=cbg*.3*smoothstep(1.,0.,abs(p.y-base)*1.5)+vec3(.008);
  float y=p.y-base;
  if(y>=0.){float g=y/hgt;col+=cc*gap*step(y,hgt)*(.3+.8*g*g);
    col+=mix(cc,vec3(1.),.6)*gap*smoothstep(.01,0.,abs(y-hgt))*1.2;
    col+=c3*gap*smoothstep(.005,0.,abs(y-pkh))*.9;
    col+=cc*exp(-max(y-hgt,0.)*20.)*.2*s;}
  else{float yy=-y;col+=cc*gap*step(yy,hgt*.6)*.24*exp(-yy*7.);col+=cc*exp(-yy*30.)*.1;}
  col+=mix(cc,vec3(1.),.3)*smoothstep(.004,0.,abs(y))*.5;
  gl_FragColor=vec4(col,1.);}`,
    // Neon-Tunnel: Flug durch einen Tunnel aus Lichtringen; jeder Beat läuft als Lichtwelle in die Tiefe
    tunnel: `void main(){float A=res.x/res.y;vec2 p=(uv-.5)*vec2(A,1.)*2.;p+=vec2(sin(time*.3),cos(time*.23))*.12;
  float r=length(p)+1e-4,a=atan(p.y,p.x)/6.2831853;float z=.5/r;
  float tw=a+.02*sin(z*.6+time*.3)+time*.02;float zz=z*3.+time*(1.6+energy*3.);
  vec3 hv=texture2D(hist,vec2(clamp(z*.07,0.,1.)*.9+.02,.5)).rgb;
  float ringL=abs(fract(zz)-.5),spoke=abs(fract(tw*12.)-.5);
  float g1=.004/(ringL*.667*r*r+.004),g2=.003/(spoke*.5236*r+.003);
  float fog=smoothstep(.05,.45,r);
  vec3 cr=mix(c1,c2,fract(floor(zz)*.37));
  vec3 col=cr*g1*(.3+hv.r*1.7+pulse*.3)*fog+c3*g2*(.2+hv.b*.9)*fog;
  vec2 cell=vec2(floor(tw*12.),floor(zz));float hc=hash(cell);
  col+=mix(c2,c3,hc)*step(.84-energy*.14,hc)*(.5+.5*sin(time*4.+hc*40.))*.06*fog*(.3+hv.g*2.)*smoothstep(.5,.35,max(ringL,spoke));
  col+=mix(c1,vec3(1.),.5)*.012/(r*r+.012)*(.45+low*.9+shock);
  gl_FragColor=vec4(col,1.);}`,
    // Horizont: Sonne über einem Lichtgitter, das auf einen zufährt; die Berge am Horizont sind das Spektrum
    horizont: FS_SP + `void main(){float A=res.x/res.y;vec2 p=uv;float hz=.42;vec3 col;float x=(p.x-.5)*A;
  if(p.y>hz){float y=p.y-hz;
    col=mix(c1*.3,cbg*.1+vec3(.012,0.,.03),smoothstep(0.,.58,y));
    vec2 g=vec2(x,y)*36.;vec2 gi=floor(g);float h=hash(gi);
    col+=vec3(1.)*step(.94,h)*smoothstep(.12,0.,length(fract(g)-.5-(hash2(gi)-.5)*.6))*(.4+.6*sin(time*2.+h*50.))*smoothstep(.06,.3,y);
    vec2 sc=vec2(x,y-.27);float sr=.21+pulse*.012+low*.02;float sd=length(sc);
    float cut=step(fract((.1-sc.y)*21.-time*.25),clamp((.1-sc.y)*2.6,.08,.62))*step(sc.y,.1);
    float sun=smoothstep(sr,sr-.004,sd)*(1.-cut);
    col=mix(col,mix(c2,c3,clamp(sc.y/sr*.5+.5,0.,1.))*1.25,sun);
    col+=c2*.03/(sd*sd+.06)*(.45+low*.6);
    float mh=sp(abs(x)/(A*.5))*.2*(.7+energy*.5)+.012+.02*noise(vec2(x*9.,1.));
    col=mix(col,cbg*.08+c1*.05,smoothstep(mh+.003,mh,y));
    col+=c3*smoothstep(.006,0.,abs(y-mh))*1.1;}
  else{float y=hz-p.y;float z=.25/(y+.004);float gx=x*z*1.6,gz=z+time*(1.2+energy*2.);
    float lx=abs(fract(gx)-.5),lz=abs(fract(gz)-.5);
    float gzl=.003/(lz*y*y*4.+.003),gxl=.0025/(lx*y*2.5+.0025);
    float beat=texture2D(hist,vec2(clamp(z*.035,0.,1.)*.9+.02,.5)).r;
    col=cbg*.07+c1*.05*max(0.,1.-y*2.);
    col+=c2*(gzl*(.45+beat*1.5)+gxl*.55)*smoothstep(0.,.05,y)*.9;
    col+=c2*.3*exp(-y*30.);
    col+=c3*.14*exp(-abs(x)*5.)*exp(-y*6.)*(.6+.4*sin(y*140.-time*3.));}
  gl_FragColor=vec4(col,1.);}`,
  });

  // Traum: ein kleines neuronales Netz (8 Neuronen breit, 3 Schichten) malt das Bild. Eingang ist der Ort im Bild und ein
  // Zustand aus Zeit und Musik; die Gewichte kommen aus dem Song und wandern langsam. Kein Training, kein Download, läuft im Shader.
  FS_STYLES.traum = `uniform mat4 nw[14];
vec4 act(vec4 x){return x/(1.+abs(x));}
void main(){float A=res.x/res.y;vec2 p=(uv-.5)*vec2(A,1.)*2.;
  vec4 a=vec4(p*1.9,length(p)*2.,1.);
  vec4 z=vec4(sin(time*.11),cos(time*.07),low*1.6-.4,mid*1.6-.4);
  vec4 hA=sin(nw[0]*a+nw[1]*z),hB=act(nw[2]*a+nw[3]*z);
  vec4 nA=act(nw[4]*hA+nw[5]*hB),nB=sin(nw[6]*hA+nw[7]*hB);
  hA=act(nw[8]*nA+nw[9]*nB)+hA*.3;hB=sin(nw[10]*nA+nw[11]*nB);
  vec4 o=.5+.5*sin(nw[12]*hA+nw[13]*hB+vec4(0.,2.1,4.2,1.));
  vec3 col=(c1*o.x+c2*o.y+c3*o.z)/(o.x+o.y+o.z+.25);
  float br=smoothstep(.3,.9,o.w);float iso=abs(fract(o.w*5.+hA.x*.8+hB.y*.5)-.5);float ln=smoothstep(.035,0.,iso)*smoothstep(.15,.5,o.w);
  col=mix(col,vec3(1.),smoothstep(.93,1.,o.w)*.5*(.4+high))*br;
  col=col*.8+mix(col,vec3(1.),.45)*ln*(.5+high*.8+pulse*.4);col+=cbg*.3*(1.-br);
  col*=.8+pulse*.35+energy*.2;
  gl_FragColor=vec4(col,1.);}`;
  function vizDreamWeights(S, d) {
    const key = d?.uri || "x";
    if (viz.nnKey !== key) {
      viz.nnKey = key;
      let h = [...key].reduce((q, ch) => (q * 31 + ch.charCodeAt(0)) >>> 0, 9);
      const rnd = () => { h = (h + 0x6d2b79f5) >>> 0; let t = Math.imul(h ^ (h >>> 15), 1 | h); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
      const gauss = () => (rnd() + rnd() + rnd() + rnd() - 2) * 1.2;
      const N = 14 * 16;
      viz.nnBase = new Float32Array(N); viz.nnPh = new Float32Array(N); viz.nnSp = new Float32Array(N); viz.nnW = new Float32Array(N);
      for (let i = 0; i < N; i++) {
        const layer = Math.floor(i / 16);
        viz.nnBase[i] = gauss() * (layer < 4 ? 1.7 : layer < 12 ? 1.15 : 1.3);
        viz.nnPh[i] = rnd() * 6.283; viz.nnSp[i] = 0.03 + rnd() * 0.1;
      }
    }
    const amp = 0.3 + (S.lowA ?? S.low ?? 0) * 0.35, t = S.time;
    for (let i = 0; i < viz.nnW.length; i++) viz.nnW[i] = viz.nnBase[i] + amp * Math.sin(t * viz.nnSp[i] + viz.nnPh[i]);
    return viz.nnW;
  }

  function vizShaderKey(style, d) {
    if (style !== "neon") return style;
    const seed = [...(d?.uri || "x")].reduce((a, ch) => (a * 17 + ch.charCodeAt(0)) >>> 0, 3);
    return NEON_VARS[seed % NEON_VARS.length];
  }
  function vizStyleProg(style) {
    viz.styleProgs = viz.styleProgs || {};
    if (!viz.styleProgs[style]) viz.styleProgs[style] = glProgramAsync(viz.gl, VS_QUAD, FS_STYLE_HEAD + FS_STYLES[style]);
    return viz.styleProgs[style]();
  }

  // Cover analysieren: lebendige Hauptfarben, Hintergrundfarbe, Helligkeit/Sättigung + scharfe und unscharfe Textur
  async function vizCover(url) {
    if (!url) return null;
    const im = new Image();
    im.crossOrigin = "anonymous";
    const ok = await new Promise((r) => { im.onload = () => r(true); im.onerror = () => r(false); im.src = url; });
    if (!ok) return null;
    const c = document.createElement("canvas");
    c.width = c.height = 48;
    const x = c.getContext("2d", { willReadFrequently: true });
    x.drawImage(im, 0, 0, 48, 48);
    const px = x.getImageData(0, 0, 48, 48).data;
    const buckets = Array.from({ length: 12 }, () => ({ w: 0, r: 0, g: 0, b: 0 }));
    let lum = 0, sat = 0, n = 0, dr = 0, dg = 0, db = 0;
    for (let i = 0; i < px.length; i += 4) {
      const hx = "#" + [px[i], px[i + 1], px[i + 2]].map((v) => v.toString(16).padStart(2, "0")).join("");
      const h = hexToHsl(hx);
      lum += h.l; sat += h.s; n++;
      dr += px[i]; dg += px[i + 1]; db += px[i + 2];
      const w = (h.s / 100) * (1 - Math.abs(h.l - 55) / 55);
      if (w <= 0.05) continue;
      const bk = buckets[Math.floor(h.h / 30) % 12];
      bk.w += w; bk.r += px[i] * w; bk.g += px[i + 1] * w; bk.b += px[i + 2] * w;
    }
    const best = buckets.filter((b) => b.w > 0).sort((a, b) => b.w - a.w).map((b) => [b.r / b.w / 255, b.g / b.w / 255, b.b / b.w / 255]);
    const avg = [dr / n / 255, dg / n / 255, db / n / 255];
    const boost = (c, l) => { const h = hexToHsl("#" + c.map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("")); return hsl(h.h, Math.max(55, h.s), l); };
    const main = best[0] || avg;
    const info = {
      img: im,
      c1: boost(main, 58), c2: boost(best[1] || main, 66), c3: boost(best[2] || best[1] || main, 74),
      bg: boost(avg, 14), lum: lum / n, sat: sat / n, hue: hexToHsl("#" + main.map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("")).h,
    };
    // unscharfe Fassung für Hintergründe
    const bc = document.createElement("canvas");
    bc.width = bc.height = 256;
    const bx = bc.getContext("2d");
    bx.filter = "blur(18px) saturate(1.15)";
    bx.drawImage(im, -24, -24, 304, 304);
    info.blur = bc;
    return info;
  }
  function vizUploadCover(info, sfx = "") {
    const gl = viz.gl;
    const up = (unit, src, key) => {
      if (!viz[key]) viz[key] = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, viz[key]);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      if (src) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([20, 20, 30, 255]));
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    };
    up(3, info?.img, "coverTex" + sfx);
    up(4, info?.blur, "coverBlurTex" + sfx);
    gl.activeTexture(gl.TEXTURE0);
  }

  // Auto-Stil: passend zu Song (Energie, Stimmung, akustisch, tanzbar) und Cover (Farbe, Helligkeit) – pro Song gleich
  function vizThemeKey(d) { return viz.themeChoice === "auto" ? d?.autoTheme : viz.themeChoice === "none" ? null : viz.themeChoice; }
  // Auswahl-Töpfe: nur flache Stile (Skulptur und 3D nie automatisch), jeder Topf hat mindestens zwei verschiedene Stile
  function vizStylePool(d = viz.data, themeKey = viz.themeKey) {
    const f = d?.feat || {};
    const cv = d?.coverInfo;
    const e = f.energy ?? 0.5, v = f.valence ?? 0.5, ac = f.acoustic ?? 0.3, dn = f.dance ?? 0.5;
    const warm = cv ? cv.hue < 55 || cv.hue > 330 : false, vivid = cv ? cv.sat > 35 : false, dark = cv ? cv.lum < 30 : false;
    let pool;
    if (viz.mode === "calm") pool = ["lava", "regen", "glut"];
    else if (ac > 0.6 || e < 0.35) pool = v < 0.5 ? ["regen", "regen", "glut"] : ["lava", "regen"];
    else if (e > 0.75 && dn > 0.65) pool = vivid ? ["neon", "retro", "mosaik"] : ["neon", "feuer", "mosaik"];
    else if (warm && e > 0.55) pool = ["feuer", "glut", "lava"];
    else if (v < 0.35) pool = dark ? ["regen", "glut"] : ["regen", "lava"];
    else pool = vivid ? ["mosaik", "lava", "neon", "retro"] : ["mosaik", "lava", "glut", "regen"];
    const thStyles = themeKey && VIZ_THEMES[themeKey]?.styles;
    if (thStyles) {
      pool = thStyles.slice();
      if (viz.mode === "calm") { const c = pool.filter((x) => ["lava", "regen", "glut"].includes(x)); if (c.length >= 2) pool = c; }
    }
    const extra = viz.mode === "calm" ? ["netz"] : [...(e > 0.7 ? ["strahlen", "tunnel"] : e > 0.4 ? ["wirbel", "netz"] : ["netz"]), ...(dn > 0.6 ? ["spektrum", "oszi"] : []),
      ...(["retro", "stadt", "nacht"].includes(themeKey) ? ["horizont"] : []), ...(themeKey === "weltraum" ? ["wirbel", "strahlen"] : [])];
    pool = pool.concat(extra.filter((x) => !pool.includes(x)));
    if (!cv) pool = pool.filter((x) => x !== "mosaik"); // Mosaik braucht das Cover
    for (const fb of ["lava", "glut", "regen"]) if (new Set(pool).size < 2 && !pool.includes(fb)) pool.push(fb);
    return pool;
  }
  // Auto-Stil: passend zu Song (Energie, Stimmung, akustisch, tanzbar) und Cover (Farbe, Helligkeit) – pro Song gleich
  const vizLikes = () => store("vizLikes") || {};
  const vizLikeW = (st, L = vizLikes()) => { const v = L[st] || 0; return v <= -3 ? 0 : Math.max(0.1, 1 + v * 0.35); };
  // wählt aus dem Vorrat nach Gewicht; r = Zufallszahl 0…1 (pro Song fest oder frei)
  function vizWeighted(pool, r) {
    const L = vizLikes();
    let ws = pool.map((st) => vizLikeW(st, L));
    if (!ws.some((w) => w > 0)) ws = pool.map(() => 1); // alles abgewählt: trotzdem etwas zeigen
    let x = r * ws.reduce((a, b) => a + b, 0);
    for (let i = 0; i < pool.length; i++) if ((x -= ws[i]) < 0) return pool[i];
    return pool[pool.length - 1];
  }
  function vizPickStyle(d = viz.data, themeKey = viz.themeKey) {
    const pool = [...new Set(vizStylePool(d, themeKey))];
    const seed = [...(d?.uri || "x")].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) >>> 0, 7);
    return vizWeighted(pool, (seed % 9973) / 9973);
  }
  // Daumen hoch/runter für den gezeigten Stil (Tasten + und -)
  function vizLike(delta) {
    const st = delta > 0 ? viz.xf?.style || viz.style : viz.style, L = vizLikes(); // Daumen runter gilt dem Stil, der gerade geht
    L[st] = Math.max(-3, Math.min(3, (L[st] || 0) + delta));
    if (!L[st]) delete L[st];
    store("vizLikes", L);
    const v = L[st] || 0, name = VIZ_STYLES[st] || st;
    vizToast(delta > 0 ? `${name} · öfter (${v > 0 ? "+" : ""}${v})` : v <= -3 ? `${name} · kommt nicht mehr von selbst` : `${name} · seltener (${v})`);
    if (delta < 0 && viz.styleChoice === "auto" && !viz.xf && !viz.ghost) vizStartXf(vizAltStyle(st), 1.2);
  }
  // anderer, passender Stil (für den Wechsel bei Drops)
  function vizAltStyle(cur) {
    let pool = [...new Set(vizStylePool())].filter((x) => x !== cur);
    if (!pool.length) pool = VIZ_AUTO_STYLES.filter((x) => x !== cur && (x !== "mosaik" || viz.data?.coverInfo));
    return vizWeighted(pool, Math.random());
  }

  // Werte pro Bild: Equalizer-Balken (aus Bass/Mitten/Höhen + Verlauf) und Lava-Blasen
  function vizUpdateStyleData(s, dt) {
    const gl = viz.gl;
    if (!viz.specBytes) {
      viz.specBytes = new Uint8Array(32 * 4);
      viz.peaks = new Float32Array(32);
      viz.specTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, viz.specTex);
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
      viz.blobState = Array.from({ length: 10 }, (_, i) => ({ ph: Math.random() * 100, sp: 0.15 + Math.random() * 0.3, r: 0.07 + Math.random() * 0.1, c: i / 9 }));
      viz.blobArr = new Float32Array(40);
    }
    const H = s.hist;
    for (let i = 0; i < 20; i++) {
      const x = i / 19;
      const lag = (k) => H[k][Math.min(H[k].length - 1, Math.floor(i * 1.5))];
      let v = lag("low") * Math.pow(1 - x, 1.4) * 0.95 + lag("mid") * Math.exp(-((x - 0.45) ** 2) / 0.06) * 0.8 + lag("high") * Math.pow(x, 1.1) * 0.75;
      v *= 0.72 + 0.4 * (0.5 + 0.5 * Math.sin(i * 2.3 + s.time * 3.1) * Math.sin(i * 0.7 - s.time * 1.7));
      v = Math.min(1, Math.pow(Math.max(0, v), 1.45) * 0.85 + s.pulse * 0.1 * (1 - x)); // luftiger
      viz.peaks[i] = Math.max(v, viz.peaks[i] - dt * 0.35);
      viz.specBytes[i * 4] = v * 255;
      viz.specBytes[i * 4 + 1] = viz.peaks[i] * 255;
      viz.specBytes[i * 4 + 3] = 255;
    }
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, viz.specTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 32, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, viz.specBytes);
    gl.activeTexture(gl.TEXTURE0);
    const A = viz.W / viz.H;
    viz.blobState.forEach((b, i) => {
      const band = i % 3 === 0 ? s.lowA ?? s.low : i % 3 === 1 ? s.midA ?? s.mid : s.highA ?? s.high;
      const t = s.time * b.sp + b.ph;
      viz.blobArr[i * 4] = Math.sin(t * 0.9) * A * 0.42 + Math.sin(t * 2.1) * 0.08;
      viz.blobArr[i * 4 + 1] = Math.cos(t * 0.7) * 0.32 + Math.sin(t * 1.7) * 0.06;
      viz.blobArr[i * 4 + 2] = b.r * (0.75 + band * 0.7 + s.pulse * 0.1);
      viz.blobArr[i * 4 + 3] = b.c;
    });
  }

  // ---------------------------------------------------------------------------
  // Zustand, Öffnen/Schließen, Oberfläche (Awwwards-Stil)
  // ---------------------------------------------------------------------------
  const viz = { open: false };

  function vizOpen() {
    if (viz.open) return;
    const el = document.createElement("div");
    el.className = "pmx-viz ui";
    el.innerHTML = `
      <canvas class="pmx-viz-gl"></canvas>
      <div class="pmx-viz-grain"></div>
      <div class="pmx-viz-lines"><i></i><i></i><i></i><i></i></div>
      <header class="pmx-viz-top">
        <div class="pmx-viz-brand"><span>Playlist Mixer</span><span class="pmx-viz-dim">— Visualizer</span></div>
        <div class="pmx-viz-scene"><span class="pmx-viz-num">01</span><span class="pmx-viz-sname"></span></div>
        <div class="pmx-viz-stats">
          <div><span class="pmx-viz-dim">BPM</span><b class="pmx-viz-bpm">—</b></div>
          <div><span class="pmx-viz-dim">KEY</span><b class="pmx-viz-key">—</b></div>
          <div><span class="pmx-viz-dim">NRG</span><b class="pmx-viz-nrg">—</b></div>
          <div class="pmx-viz-meter"><i class="m-low"></i><i class="m-mid"></i><i class="m-high"></i><i class="m-voc"></i></div>
        </div>
      </header>
      <div class="pmx-viz-lyshade"></div>
      <div class="pmx-viz-lyrics"><div class="pv-lines"></div></div>
      <div class="pmx-viz-next"><img alt=""><div class="pn-t"><span class="pmx-viz-dim">→ Nächster Titel</span><b></b><span class="pn-sub"></span></div><div class="pn-cd"></div></div>
      <div class="pmx-viz-toast"></div>
      <div class="pmx-viz-help"><div class="ph-box"><h2>Tastenkürzel</h2><dl>
        <dt>Leertaste</dt><dd>Abspielen / Pause</dd><dt>← →</dt><dd>10 s zurück / vor</dd><dt>↑ ↓</dt><dd>Lautstärke</dd>
        <dt>S</dt><dd>Nächster Stil</dd><dt>+ −</dt><dd>Stil öfter / seltener zeigen</dd><dt>T</dt><dd>Stilwechsel nach Zeit</dd><dt>L</dt><dd>Lyrics an / aus</dd><dt>F</dt><dd>Vollbild</dd>
        <dt>M</dt><dd>Modus wechseln</dd><dt>?</dt><dd>Diese Übersicht</dd><dt>Esc</dt><dd>Schließen</dd></dl></div></div>
      <footer class="pmx-viz-bottom">
        <div class="pmx-viz-coverwrap"><img class="pmx-viz-cover" alt=""></div>
        <div class="pmx-viz-titlewrap"><h1 class="pmx-viz-title"></h1><div class="pmx-viz-artist"></div></div>
        <div class="pmx-viz-mood"></div>
      </footer>
      <div class="pmx-viz-player">
        <div class="pv-time"><span class="pv-cur">0:00</span>
          <div class="pv-track"><div class="pv-sections pmx-viz-marks"></div><div class="pv-trans"></div><i class="pv-fill"></i><i class="pv-knob"></i></div>
          <span class="pv-dur">0:00</span></div>
        <div class="pv-row">
          <div class="pv-next" title="Als Nächstes – klicken zum Überspringen"><img class="pv-nimg" alt=""><div class="pv-ntext"><span class="pmx-viz-dim">Als Nächstes</span><b class="pv-ntitle">—</b><span class="pv-nartist"></span></div></div>
          <div class="pv-ctl">
            <button data-p="shuffle" title="Zufällige Wiedergabe">${PV_ICON.shuffle}</button>
            <button data-p="back" title="Zurück">${PV_ICON.back}</button>
            <button data-p="play" class="pv-play" title="Abspielen / Pause">${PV_ICON.play}</button>
            <button data-p="next" title="Weiter">${PV_ICON.next}</button>
            <button data-p="repeat" title="Wiederholen">${PV_ICON.repeat}</button>
          </div>
          <div class="pv-right">
            <button data-p="improve" class="pv-improve" title="Übergang zum nächsten Song verbessern (mehrmals klicken = andere Variante)">${PV_ICON.spark}<span>Übergang</span></button>
            <button data-p="heart" title="Zu Lieblingssongs">${PV_ICON.heart}</button>
            <button data-p="mute" title="Ton an/aus">${PV_ICON.vol}</button>
            <input type="range" class="pv-vol" min="0" max="100" step="1" title="Lautstärke">
          </div>
        </div>
      </div>
      <nav class="pmx-viz-ctl">
        <button class="pmx-viz-pill pmx-viz-opt" data-c="opts">Optionen</button>
        <select class="pmx-viz-sel" data-c="style"><option value="auto">Stil · Auto</option>${VIZ_GROUPS.map(([g, ks]) => `<optgroup label="${g}">${ks.map((k) => `<option value="${k}">${VIZ_STYLES[k].replace("Neon · ", "")}</option>`).join("")}</optgroup>`).join("")}</select>
        <select class="pmx-viz-sel" data-c="mode">${Object.entries(VIZ_MODES).map(([k, l]) => `<option value="${k}">Modus · ${l}</option>`).join("")}</select>
        <select class="pmx-viz-sel" data-c="scene"><option value="auto">Szene · Auto</option>${VIZ_SCENES.map((k) => `<option value="${k}">${VIZ_SCENE_NAMES[k]}</option>`).join("")}</select>
        <select class="pmx-viz-sel" data-c="theme"><option value="auto">Thema · Auto</option>${Object.entries(VIZ_THEMES).map(([k, t]) => `<option value="${k}">${t.label}</option>`).join("")}<option value="none">Ohne Thema</option></select>
        <button class="pmx-viz-pill" data-c="lyrics">Lyrics</button>
        <button class="pmx-viz-pill" data-c="themefx" title="Effekt-Ebene des Themas (Blätter, Schnee, Sterne …) an oder aus">Thema-Effekte</button>
        <button class="pmx-viz-pill" data-c="drops" title="Bei Drops und Refrains weich in einen anderen Stil wechseln (nur bei Stil · Auto)">Stilwechsel bei Drops</button>
        <select class="pmx-viz-sel" data-c="sync">${[-0.8, -0.6, -0.4, -0.3, -0.2, -0.1, 0, 0.1, 0.2, 0.3, 0.4, 0.6, 0.8].map((v) => `<option value="${v}">Lyrics-Sync · ${v > 0 ? "+" : ""}${v.toFixed(1).replace(".", ",")} s</option>`).join("")}</select>
        <button class="pmx-viz-pill" data-c="win" title="Ganzes Spotify-Fenster füllen (Taskleiste bleibt sichtbar)">Fenster</button>
        <button class="pmx-viz-pill" data-c="fs">Vollbild</button>
        <button class="pmx-viz-pill" data-c="close">Schließen ✕</button>
      </nav>
`;
    document.body.appendChild(el);
    const $v = (q) => el.querySelector(q);
    const canvas = $v(".pmx-viz-gl");
    const gl = canvas.getContext("webgl", { antialias: false, alpha: false, preserveDrawingBuffer: false });
    // Grafik-Kontext verloren (Treiber, Ruhezustand): Visualizer sauber neu aufbauen statt Streifen zu zeigen
    canvas.addEventListener("webglcontextlost", (e) => {
      if (viz.closing || viz.canvas !== canvas) return;
      e.preventDefault();
      setTimeout(() => { if (viz.open && viz.canvas === canvas) { vizClose(); vizOpen(); } }, 400);
    });
    if (!gl) { el.remove(); notify("WebGL ist nicht verfügbar – der Visualizer kann nicht starten.", true); return; }
    Object.assign(viz, {
      open: true, el, $v, canvas, gl, data: null, pal: null, palTarget: null,
      // Grafik-Objekte gehören zum alten (beim Schließen gelöschten) Kontext: neu anlegen, sonst nur Farbstreifen
      progTheme: null, thPrev: null, thFade: 0, thTime: 0, thBeat: 0, gust: 0, shoot: null, themeFx: store("vizThemeFx") ?? true, themeKey: null,
      targets: null, xt: null, specBytes: null, specTex: null, progBlit: null, lastProg: null, styleProgs: {},
      coverTex: null, coverBlurTex: null, coverTexB: null, coverBlurTexB: null, xf: null, ghost: null,
      sceneChoice: store("vizScene") || "auto", themeChoice: store("vizTheme") || "auto", showLyrics: store("vizLyrics") ?? true,
      mode: store("vizMode") || "full", dropSwitch: store("vizDrops") ?? true, timerMin: store("vizTimer") || 0, reduce: !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches, mx: 0, my: 0, tx: 0, ty: 0, sB: vizMkS(), sceneVar: Math.random(), styleChoice: VIZ_STYLES[store("vizStyle")] ? store("vizStyle") : "auto", style: "3d", q: 1, fpsT: 0, fpsN: 0, fpsGood: 0,
      s: vizMkS(),
      xf: null, ghost: null, pre: null, preTried: null, xtr: null, fxs: [], hueOff: 0, hueTarget: 0,
      scene: "blob", segs: 1, sectionIdx: -1, lyricIdx: -1, lyricMood: 0, tint: [1, 1, 1], lastT: performance.now(), events: [],
    });
    try {
      viz.progFB = glProgram(gl, VS_QUAD, FS_FEEDBACK);
      viz.progComp = glProgram(gl, VS_QUAD, FS_COMPOSITE);
      viz.progGeo = glProgram(gl, VS_GEO, FS_GEO);
      viz.progRay = glProgram(gl, VS_QUAD, FS_RAY);
    } catch (e) {
      console.error(e);
      el.remove();
      viz.open = false;
      notify("Visualizer konnte nicht gestartet werden: " + e.message, true);
      return;
    }
    viz.quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, viz.quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
    viz.geoBuf = gl.createBuffer();
    viz.histTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, viz.histTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    viz.histBytes = new Uint8Array(128 * 4);
    viz.styleProgs = {};
    for (const k of Object.keys(FS_STYLES)) viz.styleProgs[k] = glProgramAsync(gl, VS_QUAD, FS_STYLE_HEAD + FS_STYLES[k]);

    $v('[data-c="scene"]').value = viz.sceneChoice;
    $v('[data-c="mode"]').value = viz.mode;
    $v('[data-c="style"]').value = viz.styleChoice;
    $v('[data-c="style"]').addEventListener("change", (e) => {
      viz.styleChoice = e.target.value;
      store("vizStyle", viz.styleChoice);
      vizSetStyle(viz.styleChoice === "auto" ? vizPickStyle() : viz.styleChoice);
    });
    $v('[data-c="mode"]').addEventListener("change", (e) => vizSetMode(e.target.value));
    el.classList.toggle("dock", viz.mode === "dock");
    el.classList.toggle("calm", viz.mode === "calm");
    $v('[data-c="theme"]').value = viz.themeChoice;
    $v('[data-c="lyrics"]').classList.toggle("on", viz.showLyrics);
    viz.lyOff = +(store("vizLyOff2") ?? 0) || 0;
    $v('[data-c="sync"]').value = String(viz.lyOff);
    $v('[data-c="sync"]').addEventListener("change", (e) => { viz.lyOff = +e.target.value || 0; store("vizLyOff2", viz.lyOff); viz.lyricIdx = -2; });
    $v('[data-c="scene"]').addEventListener("change", (e) => { viz.sceneChoice = e.target.value; store("vizScene", viz.sceneChoice); if (viz.sceneChoice !== "auto") vizSetScene(viz.sceneChoice); });
    $v('[data-c="theme"]').addEventListener("change", (e) => { viz.themeChoice = e.target.value; store("vizTheme", viz.themeChoice); vizApplyTrack(); });
    const setLyrics = (on) => { viz.showLyrics = on; store("vizLyrics", on); $v('[data-c="lyrics"]').classList.toggle("on", on); };
    $v('[data-c="lyrics"]').addEventListener("click", () => setLyrics(!viz.showLyrics));
    $v('[data-c="themefx"]').classList.toggle("on", viz.themeFx);
    $v('[data-c="themefx"]').addEventListener("click", (e) => { viz.themeFx = !viz.themeFx; store("vizThemeFx", viz.themeFx); e.currentTarget.classList.toggle("on", viz.themeFx); });
    $v('[data-c="drops"]').classList.toggle("on", viz.dropSwitch);
    $v('[data-c="drops"]').addEventListener("click", (e) => { viz.dropSwitch = !viz.dropSwitch; store("vizDrops", viz.dropSwitch); e.currentTarget.classList.toggle("on", viz.dropSwitch); });
    el.querySelectorAll("select").forEach((sl) => sl.addEventListener("change", () => sl.blur())); // Fokus freigeben, damit Tastenkürzel gehen
    // Optionen ein-/ausklappen
    const setOpts = (open) => { el.classList.toggle("opts-closed", !open); $v('[data-c="opts"]').textContent = open ? "Optionen ×" : "Optionen"; store("vizOpts", open); };
    setOpts(store("vizOpts") ?? false);
    $v('[data-c="opts"]').addEventListener("click", () => setOpts(el.classList.contains("opts-closed")));
    // eigene Wiedergabeleiste
    const Pl = Spicetify.Player;
    const act = {
      play: () => Pl.togglePlay(), back: () => Pl.back(), next: () => Pl.next(), shuffle: () => Pl.toggleShuffle(), repeat: () => Pl.toggleRepeat(),
      heart: () => Pl.toggleHeart(), mute: () => Pl.toggleMute?.(), improve: () => vizImproveCurrent(),
    };
    el.querySelectorAll("[data-p]").forEach((b) => b.addEventListener("click", () => { safe(() => act[b.dataset.p]?.()); setTimeout(vizUpdatePlayer, 150); }));
    $v(".pv-next").addEventListener("click", () => { safe(() => Pl.next()); });
    const vol = $v(".pv-vol");
    vol.addEventListener("input", () => { viz.volDrag = true; Pl.setVolume(vol.value / 100); });
    vol.addEventListener("change", () => { viz.volDrag = false; });
    const track = $v(".pv-track");
    const seekAt = (e) => { const r = track.getBoundingClientRect(); return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)); };
    track.addEventListener("pointerdown", (e) => { viz.seekDrag = seekAt(e); track.setPointerCapture(e.pointerId); vizUpdatePlayer(); });
    track.addEventListener("pointermove", (e) => { if (viz.seekDrag != null) { viz.seekDrag = seekAt(e); vizUpdatePlayer(); } });
    track.addEventListener("pointerup", (e) => { if (viz.seekDrag != null) { Pl.seek(seekAt(e) * Pl.getDuration()); viz.seekDrag = null; } });
    const fs = () => (document.fullscreenElement ? document.exitFullscreen() : el.requestFullscreen?.());
    $v('[data-c="fs"]').addEventListener("click", fs);
    viz.win = !!store("vizWin");
    const setWin = (on) => { viz.win = on; store("vizWin", on); el.classList.toggle("win", on); $v('[data-c="win"]').classList.toggle("on", on); viz.onResize(); };
    $v('[data-c="win"]').addEventListener("click", () => setWin(!viz.win));
    viz.setWin = setWin;
    $v('[data-c="close"]').addEventListener("click", vizClose);
    canvas.addEventListener("dblclick", fs);
    let hideT = setTimeout(() => el.classList.remove("ui"), 4000);
    el.addEventListener("mousemove", (e) => {
      el.classList.add("ui");
      clearTimeout(hideT);
      hideT = setTimeout(() => el.classList.remove("ui"), 2500);
    });
    // Tastenkürzel (nicht, wenn ein Eingabefeld oder Auswahlmenü den Fokus hat)
    viz.onKey = (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const ae = document.activeElement;
      if (ae && (/TEXTAREA|SELECT/.test(ae.tagName) || (ae.tagName === "INPUT" && ae.type !== "range") || ae.isContentEditable)) return;
      const Pl2 = Spicetify.Player, k = e.key, kl = k.length === 1 ? k.toLowerCase() : k;
      let used = true;
      if (k === "Escape") {
        if (el.classList.contains("help")) el.classList.remove("help");
        else if (!document.fullscreenElement) vizClose();
        else used = false;
      } else if (k === " " || e.code === "Space") { ae?.blur?.(); safe(() => Pl2.togglePlay()); setTimeout(vizUpdatePlayer, 150); }
      else if (k === "ArrowLeft" || k === "ArrowRight") {
        const dur = Pl2.getDuration?.() || 0, p = Math.min(Math.max(0, (Pl2.getProgress?.() || 0) + (k === "ArrowRight" ? 10000 : -10000)), Math.max(0, dur - 500));
        safe(() => Pl2.seek(p)); vizToast((k === "ArrowRight" ? "+10 s · " : "−10 s · ") + fmtMs(p));
      } else if (k === "ArrowUp" || k === "ArrowDown") {
        const v = Math.min(1, Math.max(0, Math.round(((Pl2.getVolume?.() ?? 0.5) + (k === "ArrowUp" ? 0.05 : -0.05)) * 100) / 100));
        safe(() => Pl2.setVolume(v)); vizToast("Lautstärke · " + Math.round(v * 100) + " %");
      } else if (kl === "s") {
        const keys = Object.keys(VIZ_STYLES), cur = viz.xf?.kind === "drop" ? viz.xf.style : viz.style, nx = keys[(keys.indexOf(cur) + 1) % keys.length];
        viz.styleChoice = nx; store("vizStyle", nx); $v('[data-c="style"]').value = nx; vizStartXf(nx, 1.2); vizToast("Stil · " + VIZ_STYLES[nx]);
      } else if (k === "+" || k === "=" || k === "-") vizLike(k === "-" ? -1 : 1);
      else if (kl === "t") {
        const steps = [0, 2, 5, 10]; viz.timerMin = steps[(steps.indexOf(viz.timerMin || 0) + 1) % steps.length]; store("vizTimer", viz.timerMin);
        viz.lastStyleAt = performance.now();
        vizToast(viz.timerMin ? `Stilwechsel alle ${viz.timerMin} min` + (viz.styleChoice === "auto" ? "" : " (nur bei Stil · Auto)") : "Stilwechsel nach Zeit · aus");
      } else if (kl === "l") { setLyrics(!viz.showLyrics); vizToast("Lyrics · " + (viz.showLyrics ? "an" : "aus")); }
      else if (kl === "f") fs();
      else if (kl === "m") { const ms = Object.keys(VIZ_MODES), nx = ms[(ms.indexOf(viz.mode) + 1) % ms.length]; $v('[data-c="mode"]').value = nx; vizSetMode(nx); vizToast("Modus · " + VIZ_MODES[nx]); }
      else if (k === "?") el.classList.toggle("help");
      else used = false;
      if (used) { e.preventDefault(); e.stopPropagation(); }
    };
    window.addEventListener("keydown", viz.onKey, true);
    el.querySelector(".pmx-viz-help").addEventListener("click", () => el.classList.remove("help"));
    el.addEventListener("mousemove", (e) => { viz.mx = (e.clientX / window.innerWidth - 0.5) * 2; viz.my = (e.clientY / window.innerHeight - 0.5) * 2; });
    viz.coverWrap = $v(".pmx-viz-coverwrap");
    viz.onResize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      document.documentElement.classList.toggle("pmx-hidebar", viz.mode !== "dock");
      const bar = document.querySelector("[data-testid='now-playing-bar'], .Root__now-playing-bar");
      const barTop = viz.mode !== "dock" ? window.innerHeight - 8 : bar ? bar.getBoundingClientRect().top : window.innerHeight - 90;
      const main = document.querySelector(".Root__main-view, [data-testid='main-view'], main");
      const r = main?.getBoundingClientRect();
      if (document.fullscreenElement === el || (viz.win && viz.mode !== "dock")) {
        Object.assign(el.style, { top: "0px", left: "0px", width: "100%", height: "100%", bottom: "" });
      } else if (viz.mode === "dock") {
        const h = Math.min(window.innerHeight * 0.3, 280);
        Object.assign(el.style, { top: barTop - h + "px", left: "0px", width: "100%", height: h + "px", bottom: "" });
      } else if (r && r.width > 200) {
        Object.assign(el.style, { top: r.top + "px", left: r.left + "px", width: r.width + "px", height: Math.max(200, barTop - r.top) + "px", bottom: "" });
      }
      viz.W = el.clientWidth; viz.H = el.clientHeight;
      requestAnimationFrame(() => vizFitTitle());
      canvas.width = Math.round(viz.W * dpr); canvas.height = Math.round(viz.H * dpr);
      const maxW = viz.mode === "dock" ? 1400 : (STYLE_CFG[viz.style]?.maxW || 1700);
      const q = Math.min(1, maxW / canvas.width) * (viz.q || 1); // je nach Stil bis zu 4K, bei Ruckeln weniger
      const tw = Math.round(canvas.width * q), th = Math.round(canvas.height * q);
      if (viz.targets && viz.targets[0].w === tw && viz.targets[0].h === th && gl.isFramebuffer(viz.targets[0].fb)) return; // gleiche Größe: Bild behalten (kein Flackern)
      viz.targets = [glTarget(gl, tw, th), glTarget(gl, tw, th)];
    };
    window.addEventListener("resize", viz.onResize);
    document.addEventListener("fullscreenchange", viz.onResize);
    viz.ro = new ResizeObserver(() => { clearTimeout(viz.roT); viz.roT = setTimeout(viz.onResize, 120); });
    const mainEl = document.querySelector(".Root__main-view, [data-testid='main-view'], main");
    if (mainEl) viz.ro.observe(mainEl);
    el.classList.toggle("win", viz.win);
    $v('[data-c="win"]').classList.toggle("on", viz.win);
    viz.onResize();
    vizSongChange();
    viz.raf = requestAnimationFrame(vizFrame);
  }

  function vizClose() {
    if (!viz.open) return;
    cancelAnimationFrame(viz.raf);
    window.removeEventListener("keydown", viz.onKey, true);
    window.removeEventListener("resize", viz.onResize);
    document.removeEventListener("fullscreenchange", viz.onResize);
    viz.ro?.disconnect();
    document.documentElement.classList.remove("pmx-hidebar");
    if (document.fullscreenElement) document.exitFullscreen();
    viz.closing = true;
    viz.gl.getExtension("WEBGL_lose_context")?.loseContext();
    viz.el.remove();
    viz.open = false;
    setTimeout(() => { viz.closing = false; }, 0);
    if (vizBtn) vizBtn.active = false;
  }

  async function vizSongChange() {
    if (!viz.open) return;
    const item = Spicetify.Player.data?.item;
    viz.loadingUri = item?.uri;
    const oxt = viz.xtr; // Übergangsdaten des vorherigen Songs
    viz.xtr = null;
    const pre = viz.pre && viz.pre.uri === item?.uri ? viz.pre : null; // vorgeladen während des Übergangs
    const d = pre ? pre.d : await vizLoadTrack(item);
    if (!viz.open || viz.loadingUri !== item?.uri) return;
    if (pre) {
      // Rollen tauschen: Song B wird zum Hauptbild, Song A blendet noch kurz aus (kein harter Sprung)
      const kk = viz.xf && viz.xf.kind !== "drop" ? viz.xf.k : 0;
      [viz.coverTex, viz.coverTexB] = [viz.coverTexB, viz.coverTex];
      [viz.coverBlurTex, viz.coverBlurTexB] = [viz.coverBlurTexB, viz.coverBlurTex];
      // Spotify wechselt den Titel meist schon zu Beginn der Überblendung: dann blendet Song A über die Zeit von Song B (ab startB) aus
      viz.ghost = viz.data && kk < 0.97 ? { themeKey: viz.themeKey, style: viz.style, d: viz.data, pal: viz.pal, k: 1 - kk, ease: 1, xt: kk === 0 && oxt && oxt.next.uri === item?.uri ? oxt : null,
        S: { ...viz.s, hist: { low: viz.s.hist.low.slice(), mid: viz.s.hist.mid.slice(), high: viz.s.hist.high.slice() } } } : null;
    } else { viz.ghost = null; vizUploadCover(d.coverInfo); }
    viz.xf = null; viz.pre = null; viz.preTried = null;
    viz.data = d;
    const swapped = !!pre;
    viz.lastStyleAt = performance.now();
    viz.pvNext = null;
    viz.improveN = 0;
    viz.sectionIdx = -1;
    viz.lyricIdx = -1;
    vizApplyTrack();
    if (swapped) viz.thFade = 0; // das Geist-Bild trägt das alte Thema schon
    vizRenderTitle();
    vizRenderMarks();
  }

  function vizApplyTrack() {
    const d = viz.data;
    if (!d || !viz.el) return;
    const themeKey = viz.themeChoice === "auto" ? d.autoTheme : viz.themeChoice === "none" ? null : viz.themeChoice;
    if (viz.themeKey !== themeKey) { viz.thPrev = viz.themeKey; viz.thFade = 1; } // Thema wechselt: altes blendet aus
    viz.themeKey = themeKey;
    viz.palTarget = vizPalette(d.feat, themeKey, d.albumHex);
    viz.palBase = viz.palTarget;
    if (!viz.pal) viz.pal = { ...viz.palTarget };
    viz.s.keyNum = parseInt(d.key, 10) || 0;
    viz.$v(".pmx-viz-bpm").textContent = d.bpm ? Math.round(d.bpm) : "—";
    viz.$v(".pmx-viz-key").textContent = d.key || "—";
    viz.$v(".pmx-viz-nrg").textContent = d.feat?.known ? Math.round(d.feat.energy * 100) : "—";
    const mood = vizMoodWords(d.feat);
    viz.$v(".pmx-viz-mood").innerHTML = [
      ...mood.map((w) => `<span>${esc(w)}</span>`),
      themeKey ? `<span class="acc">${esc(VIZ_THEMES[themeKey].label)}${viz.themeChoice === "auto" && d.ctxName ? ` · ${esc(d.ctxName)}` : ""}</span>` : "",
      !d.ok ? `<span class="dim">ohne Detail-Analyse</span>` : "",
      !d.lyrics.length ? `<span class="dim">keine Lyrics</span>` : d.lyricsEstimated ? `<span class="dim">Lyrics-Timing geschätzt</span>` : "",
    ].join("");
    vizSetStyle(viz.styleChoice === "auto" ? vizPickStyle() : viz.styleChoice);
    if (viz.sceneChoice === "auto") vizSetScene(vizPickScene());
    else vizSetScene(viz.sceneChoice);
  }

  function vizPickScene() {
    let pool = viz.themeKey ? VIZ_THEMES[viz.themeKey].scenes : VIZ_SCENES;
    if (viz.mode === "calm") pool = pool.filter((k) => VIZ_CALM_SCENES.includes(k)).concat(pool.some((k) => VIZ_CALM_SCENES.includes(k)) ? [] : VIZ_CALM_SCENES);
    if (viz.mode === "dock") pool = ["terrain", "rings", "blob", "tunnel"];
    const choices = pool.filter((k) => k !== viz.scene);
    return choices[Math.floor(Math.random() * choices.length)] || pool[0];
  }
  function vizSetScene(k) {
    viz.scene = k;
    if (viz.style !== "3d") return;
    viz.s.sides = 3 + Math.floor(Math.random() * 5);
    const e = viz.pal?.energy ?? 0.5;
    const segOpts = e > 0.65 || viz.themeKey === "party" ? [1, 1, 1, 4, 6] : [1, 1, 1, 1, 4];
    viz.segs = 1; void segOpts; // 3D-Räume ohne Kaleidoskop (wirkt sonst unruhig)
    viz.sceneVar = Math.random();
    const idx = VIZ_SCENES.indexOf(k) + 1;
    if (viz.$v) {
      viz.$v(".pmx-viz-num").textContent = String(idx).padStart(2, "0");
      const nm = viz.$v(".pmx-viz-sname");
      nm.textContent = VIZ_SCENE_NAMES[k] + (viz.segs > 1 ? ` × ${viz.segs}` : "");
      nm.classList.remove("in"); void nm.offsetWidth; nm.classList.add("in");
    }
  }

  function vizSetStyle(st) {
    if (!VIZ_STYLES[st]) st = "lava";
    const changed = viz.style !== st;
    if (changed) viz.lastStyleAt = performance.now();
    viz.style = st;
    if (changed && viz.targets) viz.onResize();
    viz.segs = 1;
    viz.el.classList.toggle("style3d", st === "3d");
    viz.el.dataset.style = st;
    const nm = viz.$v(".pmx-viz-sname");
    if (st !== "3d" && nm) {
      viz.$v(".pmx-viz-num").textContent = String(Object.keys(VIZ_STYLES).indexOf(st) + 1).padStart(2, "0");
      nm.textContent = VIZ_STYLES[st] + (viz.segs > 1 ? ` × ${viz.segs}` : "");
      nm.classList.remove("in"); void nm.offsetWidth; nm.classList.add("in");
    }
    if (st === "3d") vizSetScene(viz.sceneChoice === "auto" ? vizPickScene() : viz.sceneChoice);
  }

  function vizSetMode(m) {
    viz.mode = m;
    store("vizMode", m);
    viz.el.classList.toggle("dock", m === "dock");
    viz.el.classList.toggle("calm", m === "calm");
    viz.onResize();
    vizApplyTrack();
  }

  // großer Titel mit gestaffelt einfliegenden Buchstaben
  function vizRenderTitle() {
    const d = viz.data;
    const t = viz.$v(".pmx-viz-title");
    const m = /^(.*?)\s+(?:-\s+(.+)|\((.+)\))$/.exec(d.title || "");
    const main = m ? m[1] : d.title || "", extra = m ? m[2] || m[3] : "";
    // Cover links neben dem Titel, blendet bei Songwechsel neu ein
    const cv = viz.$v(".pmx-viz-cover");
    if (cv && cv.dataset.src !== (d.coverUrl || "")) {
      cv.dataset.src = d.coverUrl || "";
      cv.classList.remove("in");
      cv.style.visibility = d.coverUrl ? "visible" : "hidden";
      if (d.coverUrl) { cv.onload = () => { void cv.offsetWidth; cv.classList.add("in"); }; cv.src = d.coverUrl; }
    }
    // Animation passend zum Titel: Stichwörter (Regen fällt, Feuer flackert, Liebe pulsiert, Nacht/Zahlen entschlüsseln,
    // Himmel schwebt), sonst wählt der Titel selbst eine Choreografie. Dieselbe Prüfsumme formt auch die Chrom-Skulptur.
    const tl = (d.title || "").toLowerCase();
    const hsh = [...tl].reduce((x, c) => (x * 31 + c.charCodeAt(0)) >>> 0, 7);
    viz.shape = [0.75 + (hsh % 61) / 100, ((hsh >>> 6) % 100) / 100, ((hsh >>> 13) % 2 ? 1 : -1) * (0.6 + ((hsh >>> 14) % 80) / 100), 0];
    const KEY = [["drop", /regen|rain|tr[äa]n|tear|wein|cry|fall|wasser|water|ocean|meer|sturm|storm/], ["flicker", /feuer|fire|flam|burn|brenn|hei[ßs]|hot|licht|light|blitz|glut|neon/],
      ["pulse", /liebe|love|herz|heart|kuss|kiss|baby|babe|crush/], ["decode", /nacht|night|code|digital|matrix|cyber|\d|future|zukunft|robot|system/],
      ["float", /himmel|sky|stern|star|mond|moon|fly|flieg|wolke|cloud|dream|traum|space|orbit/]];
    const anim = KEY.find(([, re]) => re.test(tl))?.[0] || ["rise", "blur", "wave", "split"][hsh % 4];
    t.dataset.anim = anim;
    clearInterval(viz.decodeT);
    const letters = [...main.replace(/\s+/g, "")].length;
    let k = 0;
    const delay = (i) => anim === "wave" ? Math.abs(i - (letters - 1) / 2) * 45 : anim === "drop" ? ((i * 73) % 11) * 55 : anim === "flicker" ? ((i * 37) % 7) * 70 : anim === "float" ? i * 60 : i * 28;
    t.innerHTML = main.split(/\s+/).filter(Boolean)
      .map((w) => `<span class="w">${[...w].map((ch) => { const i = k++; return `<span class="${i % 2 ? "odd" : ""}" data-ch="${esc(ch)}" style="animation-delay:${Math.round(delay(i))}ms">${esc(ch)}</span>`; }).join("")}</span>`)
      .join(" ");
    if (anim === "decode") { // Zeichen „entschlüsseln“ sich nacheinander
      const sp = [...t.querySelectorAll(".w span")], GL = "ABCDEFGHJKLMNPRSTUVWXYZ0123456789#%&*+=/<>";
      const t0 = performance.now();
      viz.decodeT = setInterval(() => {
        const el = performance.now() - t0;
        let done = true;
        sp.forEach((x, i) => { if (el > 250 + i * 55) x.textContent = x.dataset.ch; else { done = false; x.textContent = GL[Math.floor(Math.random() * GL.length)]; } });
        if (done) clearInterval(viz.decodeT);
      }, 45);
    }
    viz.$v(".pmx-viz-artist").textContent = d.artist + (extra ? "  —  " + extra : "");
    vizFitTitle();
  }
  // Titel in den freien Platz einpassen: so groß wie möglich, höchstens zwei Zeilen, nichts abgeschnitten
  function vizFitTitle() {
    const t = viz.$v?.(".pmx-viz-title"), wrap = viz.$v?.(".pmx-viz-titlewrap");
    if (!t || !wrap || !viz.W) return;
    const maxW = wrap.clientWidth || viz.W * 0.7;
    const maxH = Math.min(viz.H * 0.3, 360);
    let size = Math.min(170, viz.W * 0.12);
    t.style.fontSize = size + "px";
    for (let i = 0; i < 40 && size > 24; i++) {
      const lines = Math.round(t.offsetHeight / (size * 0.95));
      if (t.scrollWidth <= maxW + 1 && lines <= 2 && t.offsetHeight <= maxH) break;
      size *= 0.93;
      t.style.fontSize = size + "px";
    }
  }
  const PV_ICON = {
    play: '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>',
    pause: '<svg viewBox="0 0 24 24"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>',
    back: '<svg viewBox="0 0 24 24"><path d="M6 6h2v12H6zm3.5 6 8.5 6V6z"/></svg>',
    next: '<svg viewBox="0 0 24 24"><path d="M16 6h2v12h-2zM6 18l8.5-6L6 6z"/></svg>',
    shuffle: '<svg viewBox="0 0 24 24"><path d="M14.8 4H20v5.2l-1.9-1.9-4.2 4.2-1.4-1.4 4.2-4.2zM4 5.4 5.4 4 20 18.6 18.6 20zM20 14.8V20h-5.2l1.9-1.9-3.4-3.4 1.4-1.4 3.4 3.4z"/></svg>',
    repeat: '<svg viewBox="0 0 24 24"><path d="M7 7h10v3l4-4-4-4v3H5v6h2zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2z"/></svg>',
    heart: '<svg viewBox="0 0 24 24"><path d="M12 20.5s-7.2-4.5-9.6-9.1C.8 8.3 2.6 4.8 6.2 4.8c2.1 0 3.3 1.2 3.8 2.1.5-.9 1.7-2.1 3.8-2.1 3.6 0 5.4 3.5 3.8 6.6-2.4 4.6-5.6 7.1-5.6 7.1z"/></svg>',
    vol: '<svg viewBox="0 0 24 24"><path d="M3 9v6h4l5 5V4L7 9zm13.5 3A4.5 4.5 0 0 0 14 8v8a4.5 4.5 0 0 0 2.5-4z"/></svg>',
    mute: '<svg viewBox="0 0 24 24"><path d="M3 9v6h4l5 5V4L7 9zm16.6 3 2.4-2.4-1.4-1.4-2.4 2.4-2.4-2.4-1.4 1.4 2.4 2.4-2.4 2.4 1.4 1.4 2.4-2.4 2.4 2.4 1.4-1.4z"/></svg>',
    spark: '<svg viewBox="0 0 24 24"><path d="M12 2l2.2 6.8L21 11l-6.8 2.2L12 20l-2.2-6.8L3 11l6.8-2.2z"/></svg>',
  };

  const fmtMs = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
  function vizUpdatePlayer() {
    if (!viz.open || !viz.$v) return;
    const Pl = Spicetify.Player, $v = viz.$v;
    const dur = Pl.getDuration?.() || 0, pos = viz.seekDrag != null ? viz.seekDrag * dur : Pl.getProgress?.() || 0;
    const f = dur ? Math.min(1, pos / dur) : 0;
    $v(".pv-cur").textContent = fmtMs(pos);
    $v(".pv-dur").textContent = fmtMs(dur);
    $v(".pv-fill").style.transform = `scaleX(${f})`;
    $v(".pv-knob").style.left = f * 100 + "%";
    const playing = !!Pl.isPlaying?.();
    if (viz.pvPlaying !== playing) { viz.pvPlaying = playing; $v('[data-p="play"]').innerHTML = playing ? PV_ICON.pause : PV_ICON.play; }
    $v('[data-p="shuffle"]').classList.toggle("on", !!Pl.getShuffle?.());
    const rp = Pl.getRepeat?.() || 0;
    $v('[data-p="repeat"]').classList.toggle("on", rp > 0);
    $v('[data-p="repeat"]').classList.toggle("one", rp === 2);
    $v('[data-p="heart"]').classList.toggle("on", !!Pl.getHeart?.());
    const muted = !!Pl.getMute?.();
    if (viz.pvMuted !== muted) { viz.pvMuted = muted; $v('[data-p="mute"]').innerHTML = muted ? PV_ICON.mute : PV_ICON.vol; }
    if (!viz.volDrag) $v(".pv-vol").value = Math.round((Pl.getVolume?.() || 0) * 100);
    $v(".pv-vol").style.setProperty("--v", $v(".pv-vol").value + "%");
    const nx = Spicetify.Queue?.nextTracks?.find((q) => q?.contextTrack?.metadata?.title);
    const key = nx?.contextTrack?.uri || "";
    if (key !== viz.pvNext) {
      viz.pvNext = key;
      const md = nx?.contextTrack?.metadata || {};
      $v(".pv-ntitle").textContent = md.title || "—";
      $v(".pv-nartist").textContent = md.artist_name || "";
      const im = $v(".pv-nimg");
      im.src = img(md.image_url || "") || "";
      im.style.visibility = md.image_url ? "visible" : "hidden";
      vizLoadTransitions();
    }
  }

  // Übergänge des aktuellen Songs (aus Spotifys Mix) auf der Wiedergabespur markieren
  // Übergänge des aktuellen Songs (aus Spotifys Mix) als Abschnitte der Wiedergabespur
  async function vizTransInfo() {
    const out = { segs: [], curPair: null, own: false };
    const ctx = Spicetify.Player.data?.context?.uri || "";
    const cur = Spicetify.Player.data?.item;
    if (!ctx.startsWith("spotify:playlist:") || !cur?.uid) return out;
    const items = (await safe(() => playlistItems(ctx))) || [];
    const i = items.findIndex((x) => x.uid === cur.uid);
    if (i < 0) return out;
    const prev = items[i - 1], next = items[i + 1];
    if (next) {
      const t = await safe(() => MIX.getComposedTransitionForTrackPair(ctx, cur.uri, next.uri, { trackAUid: cur.uid, trackBUid: next.uid }));
      const own = await safe(() => MIX.getCustomTransitionForTrackPair(ctx, cur.uri, next.uri, { trackAUid: cur.uid, trackBUid: next.uid }));
      if (t?.overlap) out.xtr = { cur: cur.uri, a: t.overlap.startAMs, dur: Math.max(500, t.overlap.durationMs), startB: t.overlap.startBMs || 0, next, name: presetName(t.preset?.id) };
      if (t?.overlap) out.segs.push({ a: t.overlap.startAMs, b: t.overlap.startAMs + t.overlap.durationMs, cls: "out" + (own ? "" : " auto"), title: `Übergang zu „${next.name}“ · ${presetName(t.preset?.id)} · ${(t.overlap.durationMs / 1000).toFixed(1)} s${own ? "" : " (Spotify-Automatik)"}` });
      out.curPair = { ctx, a: items[i], b: next };
    }
    if (prev) {
      const t = await safe(() => MIX.getComposedTransitionForTrackPair(ctx, prev.uri, cur.uri, { trackAUid: prev.uid, trackBUid: cur.uid }));
      if (t?.overlap) out.segs.push({ a: t.overlap.startBMs, b: t.overlap.startBMs + t.overlap.durationMs * (t.overlap.speedB || 1), cls: "in", title: `Übergang von „${prev.name}“ · ${presetName(t.preset?.id)}` });
    }
    out.own = !!(state.ownLists?.some((l) => l.uri === ctx) ?? (await safe(async () => (state.ownLists = await ownPlaylists())))?.some?.((l) => l.uri === ctx));
    return out;
  }
  function vizTransHtml(segs, dur) {
    return segs.map((x) => { const l = Math.min(99.4, Math.max(0, (x.a / dur) * 100)), w = Math.min(100 - l, Math.max(0.6, ((x.b - x.a) / dur) * 100)); return `<i class="${x.cls}" title="${esc(x.title)}" style="left:${l}%;width:${w}%"></i>`; }).join(""); // nie über die Leiste hinaus
  }
  async function vizLoadTransitions() {
    const box = viz.$v?.(".pv-trans");
    if (!box) return;
    box.innerHTML = "";
    viz.curPair = null;
    const info = await vizTransInfo();
    if (!viz.$v) return;
    viz.curPair = info.curPair;
    viz.xtr = info.xtr && info.xtr.cur === Spicetify.Player.data?.item?.uri ? info.xtr : null;
    box.innerHTML = vizTransHtml(info.segs, Spicetify.Player.getDuration?.() || 1);
    viz.$v(".pv-improve").classList.toggle("off", !(info.curPair && info.own));
  }

  async function vizImproveCurrent() {
    const cp = viz.curPair;
    if (!cp) return notify("Übergänge lassen sich nur in deinen eigenen Playlists verbessern.");
    const btn = viz.$v(".pv-improve");
    btn.classList.add("busy");
    try {
      const [a, b] = itemsToTracks([cp.a, cp.b]);
      viz.improveN = (viz.improveN || 0) + 1;
      const txt = await improveTransition(cp.ctx, a, b, viz.improveN - 1);
      notify("Übergang verbessert: " + txt);
      vizLoadTransitions();
    } catch (e) {
      console.error(e);
      notify("Übergang konnte nicht verbessert werden: " + e.message, true);
    }
    btn.classList.remove("busy");
  }

  function vizRenderMarks() {
    const d = viz.data;
    viz.$v(".pmx-viz-marks").innerHTML = d.dur ? d.sections.map((s) => `<i style="left:${(s.t / d.dur) * 100}%"></i>`).join("") : "";
  }
  // Lyrics-Liste aufbauen. Jedes Wort bekommt eine Start-/Endzeit: aus Spotifys Silben-Zeiten, sonst verteilt auf die Stellen,
  // an denen laut Gesangserkennung gesungen wird (sonst gleichmäßig nach Buchstaben).
  function vizBuildLyrics() {
    const d = viz.data, box = viz.$v(".pv-lines");
    viz.lyricIdx = -2;
    viz.lyW = [];
    if (!box) return;
    if (!d?.lyrics?.length) { box.innerHTML = ""; viz.el.classList.remove("haslyrics"); return; }
    viz.el.classList.add("haslyrics");
    const L = d.lyrics;
    const voiced = (a, b) => { // gesungene Abschnitte zwischen a und b
      if (!d.voc || !d.vocPer) return null;
      const out = [];
      let st = null;
      for (let i = Math.max(0, Math.floor(a / d.vocPer)); i <= Math.min(d.voc.length, Math.ceil(b / d.vocPer)); i++) {
        const on = i < d.voc.length && d.voc[i] > 50, tt = Math.min(b, Math.max(a, i * d.vocPer));
        if (on && st == null) st = tt;
        if ((!on || tt >= b) && st != null) { if (tt - st > 0.08) out.push([st, tt]); st = null; }
      }
      return out;
    };
    box.innerHTML = L.map((l, i) => `<div class="ly" data-i="${i}">${l.text.split(/\s+/).map((w) => `<span class="w">${esc(w)}</span>`).join(" ")}</div>`).join("");
    L.forEach((l, i) => {
      const words = l.text.split(/\s+/);
      const next = L[i + 1]?.t ?? l.t + 6;
      const chars = words.map((w) => w.length + 1), total = chars.reduce((x, y) => x + y, 0);
      let times;
      if (l.syl?.length) { // Silben: Buchstaben-Position -> Zeit
        const marks = [];
        let c = 0;
        l.syl.forEach(([t, n]) => { marks.push([c, t]); c += n; });
        marks.push([c, l.end || Math.min(next, l.syl[l.syl.length - 1][0] + 0.6)]);
        const at = (ch) => { for (let k = marks.length - 1; k >= 0; k--) if (marks[k][0] <= ch) { const m2 = marks[k + 1] || marks[k]; const f = m2[0] > marks[k][0] ? (ch - marks[k][0]) / (m2[0] - marks[k][0]) : 0; return marks[k][1] + f * (m2[1] - marks[k][1]); } return l.t; };
        let c2 = 0;
        times = words.map((w) => { const a = at(c2); c2 += w.length + 1; return [a, at(c2 - 1)]; });
      } else if (viz.lyWordEstimate) {
        const end = l.end || Math.min(next, l.t + Math.max(1.4, total * 0.085));
        let segs = voiced(l.t - 0.15, end);
        const sung = segs ? segs.reduce((x, [a, b]) => x + b - a, 0) : 0;
        if (!segs || sung < (end - l.t) * 0.35) segs = [[l.t, end]];
        const sum = segs.reduce((x, [a, b]) => x + b - a, 0);
        const posAt = (frac) => { let r = frac * sum; for (const [a, b] of segs) { if (r <= b - a) return a + r; r -= b - a; } return segs[segs.length - 1][1]; };
        let c = 0;
        times = words.map((w, k) => { const a = posAt(c / total); c += chars[k]; return [a, posAt(c / total)]; });
        times[0][0] = Math.min(times[0][0], l.t + 0.05);
      } else {
        const sweep = Math.min(0.45, Math.max(0.15, (next - l.t) * 0.3));
        let c = 0;
        times = words.map((w, k) => { const a = l.t + (c / total) * sweep; c += chars[k]; return [a, l.t + (c / total) * sweep]; });
      }
      viz.lyW[i] = { end: times.length ? times[times.length - 1][1] : l.t + 1, words: times };
    });
  }
  function vizLyricsGoto(li) {
    const box = viz.$v(".pv-lines"), wrap = viz.$v(".pmx-viz-lyrics");
    if (!box) return;
    const lines = box.children;
    for (let k = 0; k < lines.length; k++) {
      const dd = k - li, el = lines[k];
      el.classList.toggle("cur", dd === 0);
      el.classList.toggle("past", dd < 0);
      el.classList.remove("done");
      const fade = viz.lyLite ? [1, 0.6, 0.38, 0.16, 0] : [1, 0.62, 0.49, 0.36, 0.23, 0.12]; // ohne Maske: weiter unten ganz ausblenden
      el.style.setProperty("--o", dd === 0 ? 1 : dd < 0 ? Math.max(0, 0.42 - (-dd - 1) * 0.14) : fade[Math.min(dd, fade.length - 1)]);
      el.style.setProperty("--b", dd === 0 ? "0px" : Math.min(4, Math.abs(dd) * (dd < 0 ? 1.2 : 0.75)) + "px");
      if (dd !== 0) for (const w of el.children) { w.style.removeProperty("--p"); w._p = -1; w.classList.remove("on"); }
    }
    const cur = lines[Math.max(0, li)];
    if (cur && wrap) box.style.transform = `translateY(${Math.round(wrap.clientHeight * 0.36 - cur.offsetTop - (li < 0 ? -cur.offsetHeight * 1.5 : 0))}px)`;
    viz.lyCur = li;
  }
  function vizLyricsTick(t) { // Wörter der aktuellen Zeile füllen sich weich von links nach rechts
    const li = viz.lyCur, info = viz.lyW?.[li], el = viz.$v(".pv-lines")?.children[li];
    if (!info || !el) return;
    const ws = el.children;
    info.words.forEach(([a, b], k) => {
      const p = t <= a ? 0 : t >= b ? 112 : Math.round(((t - a) / Math.max(0.05, b - a)) * 112);
      if (ws[k] && ws[k]._p !== p) {
        ws[k]._p = p;
        if (!viz.lyLite) ws[k].style.setProperty("--p", p + "%"); // weiche Füllung
        ws[k].classList.toggle("on", p >= 30);
      }
    });
    const nextT = viz.data.lyrics[li + 1]?.t ?? Infinity;
    el.classList.toggle("done", t > info.end + 1.2 && nextT - t > 2.5); // lange Pause: Zeile bleibt hell, aber ruhig
  }

  function vizNow() {
    let p = Spicetify.Player.getProgress?.() ?? 0;
    const now = performance.now();
    if (p !== viz.lastProg) { viz.lastProg = p; viz.progStamp = now; }
    if (Spicetify.Player.isPlaying?.()) p += Math.min(1000, now - (viz.progStamp || now));
    return p / 1000;
  }
  function vizLerpPal(a, b, k) {
    const o = { ...b };
    for (const key of ["s", "l", "energy", "valence", "dance", "acoustic"]) o[key] = a[key] + (b[key] - a[key]) * k;
    for (const key of ["h", "h2", "h3", "h4"]) o[key] = hueMix(a[key], b[key], k);
    return o;
  }

  // Zustand der Musikwerte (Song A = viz.s, Song B beim Übergang = viz.sB)
  function vizMkS() {
    return { time: 0, low: 0, mid: 0, high: 0, voc: 0, lowA: 0, midA: 0, highA: 0, pulse: 0, shock: 0, flash: 0, speed: 1, sides: 6, keyNum: 0,
      hist: { low: new Float32Array(150), mid: new Float32Array(150), high: new Float32Array(150) } };
  }
  function vizFollow(S, d, t, playing, dt) {
    let tl = 0, tm = 0, th = 0, tv = 0;
    if (d?.ok && playing) {
      const i = Math.floor(t / d.per);
      tl = d.low[i] ?? 0; tm = d.mid[i] ?? 0; th = d.high[i] ?? 0;
    } else if (playing) { tl = 0.45 + 0.2 * Math.sin(t * 6); tm = 0.4; th = 0.3; }
    if (d?.voc && playing) tv = (d.voc[Math.floor(t / d.vocPer)] ?? 0) / 100;
    const follow = (cur, tgt, up, down) => cur + (tgt - cur) * Math.min(1, dt * (tgt > cur ? up : down));
    S.low = follow(S.low, tl, 14, 4); S.mid = follow(S.mid, tm, 12, 3.5); S.high = follow(S.high, th, 16, 5); S.voc = follow(S.voc, tv, 5, 2);
    // langsam gemittelte Werte (über ~1–2 s) steuern Form und Bewegung, die schnellen nur Helligkeit
    S.lowA = follow(S.lowA ?? 0, S.low, 1.6, 0.8); S.midA = follow(S.midA ?? 0, S.mid, 1.6, 0.8); S.highA = follow(S.highA ?? 0, S.high, 2, 1);
    // Verlauf der letzten ~2,5 s für das Polar-Echo
    for (const b of ["low", "mid", "high"]) { const h = S.hist[b]; h.copyWithin(1, 0); h[0] = S[b]; }
  }
  function vizMixS(a, b, k) {
    const o = Object.create(a);
    for (const key of ["low", "mid", "high", "voc", "lowA", "midA", "highA"]) o[key] = a[key] + (b[key] - a[key]) * k;
    return o;
  }
  function vizToast(txt) {
    const t = viz.$v?.(".pmx-viz-toast");
    if (!t) return;
    t.textContent = txt;
    t.classList.add("on");
    clearTimeout(viz.toastT);
    viz.toastT = setTimeout(() => t.classList.remove("on"), 1400);
  }
  // Stil weich wechseln (zwei Stile werden kurz überblendet; bei 3D oder laufender Überblendung sofort)
  function vizStartXf(st, dur = 1.5) {
    if (!VIZ_STYLES[st] || st === viz.style) return;
    if (viz.xf || viz.ghost || st === "3d" || viz.style === "3d" || viz.reduce) { viz.xf = null; vizSetStyle(st); return; }
    viz.xf = { kind: "drop", style: st, k: 0, ease: 0, dur };
  }
  // Song B während des Übergangs vorladen (Wellenform, Beats, Cover, Palette, Stil)
  async function vizPreload(xt) {
    const uri = xt.next.uri, cur = viz.data?.uri;
    viz.preTried = uri;
    const d = await safe(() => vizLoadTrack(xt.next));
    if (!viz.open || !d || viz.data?.uri !== cur || viz.preTried !== uri) return;
    if (!xt.next.duration?.milliseconds && d.low) d.dur = d.low.length * d.per;
    vizUploadCover(d.coverInfo, "B");
    const themeKey = vizThemeKey(d);
    viz.pre = { uri, d, themeKey, pal: vizPalette(d.feat, themeKey, d.albumHex), style: viz.styleChoice === "auto" ? vizPickStyle(d, themeKey) : viz.styleChoice };
  }
  // Übergang zum nächsten Titel: Fortschritt, Mischung von Stil/Musik/Farbe, Hinweis oben
  function vizXfStep(dt, t, playing, calm) {
    const tMs = t * 1000, xt = viz.xtr;
    if (viz.ghost) {
      const g = viz.ghost;
      if (g.xt) g.k = Math.min(1, 1 - (tMs - g.xt.startB) / g.xt.dur); else g.k -= dt / 1.1;
      g.ease = g.k * g.k * (3 - 2 * Math.max(0, g.k));
      if (g.k <= 0) viz.ghost = null;
    }
    let nx = null;
    if (xt && viz.data && xt.cur === viz.data.uri) {
      if (!viz.pre && viz.preTried !== xt.next.uri && tMs > xt.a - 12000 && tMs < xt.a + xt.dur) vizPreload(xt);
      const kr = Math.min(1, Math.max(0, (tMs - xt.a) / xt.dur));
      if (viz.pre && viz.pre.uri === xt.next.uri && kr > 0) nx = { raw: kr, ease: kr * kr * (3 - 2 * kr) };
    }
    if (nx) {
      if (viz.xf && viz.xf.kind === "drop") { vizSetStyle(viz.xf.style); viz.xf = null; }
      const pre = viz.pre;
      const tB = (tMs - xt.a + xt.startB) / 1000;
      vizFollow(viz.sB, pre.d, tB, playing, dt);
      viz.sB.time = viz.s.time; viz.sB.pulse = viz.s.pulse; viz.sB.shock = viz.s.shock;
      const diff = pre.style !== viz.style && viz.style !== "3d" && pre.style !== "3d" && viz.styleChoice === "auto";
      viz.xf = { kind: diff ? "next" : "mix", style: pre.style, d: pre.d, S: viz.sB, pal: pre.pal, k: nx.ease, ease: nx.ease, tex: "B" };
      if (viz.palBase) viz.palTarget = vizLerpPal(viz.palBase, pre.pal, nx.ease);
    } else if (viz.xf && viz.xf.kind === "drop") {
      viz.xf.k += dt / viz.xf.dur;
      viz.xf.ease = viz.xf.k * viz.xf.k * (3 - 2 * viz.xf.k);
      if (viz.xf.k >= 1) { const st = viz.xf.style; viz.xf = null; vizSetStyle(st); }
    } else if (viz.xf) { viz.xf = null; if (viz.palBase) viz.palTarget = viz.palBase; }
    vizNextOverlay(tMs, xt);
  }
  function vizNextOverlay(tMs, xt) {
    const box = viz.$v?.(".pmx-viz-next");
    if (!box) return;
    const show = !!(xt && viz.data && xt.cur === viz.data.uri && tMs > xt.a - 10000 && tMs < xt.a + xt.dur + 800);
    if (show !== viz.nextOn) { viz.nextOn = show; box.classList.toggle("on", show); }
    if (!show) return;
    if (viz.nextFor !== xt.next.uri) {
      viz.nextFor = xt.next.uri;
      box.querySelector("b").textContent = xt.next.name || "—";
      box.querySelector(".pn-sub").textContent = [(xt.next.artists || []).map((a) => a.name).join(", "), xt.name].filter(Boolean).join(" · ");
      const im = box.querySelector("img"), u = img(((xt.next.album?.images || xt.next.images || []).slice(-1)[0] || {}).url || "");
      im.style.visibility = u ? "visible" : "hidden"; if (u) im.src = u;
    }
    const left = xt.a - tMs;
    const txt = left > 0 ? "in " + fmtMs(left + 500) : "Überblendung";
    if (viz.nextTxt !== txt) { viz.nextTxt = txt; box.querySelector(".pn-cd").textContent = txt; }
  }

  // ---------------------------------------------------------------------------
  // Themen-Ebene: flaches Overlay (vormultipliziert) über jedem Stil, musikreaktiv. bt = Beat-Zähler, gust = Böe (Drops), strobe = Blitz, shoot = Sternschnuppe
  // ---------------------------------------------------------------------------
  const FS_THEME = `uniform float bt,gust,strobe,th,amt;uniform vec3 shoot;
mat2 rot(float a){float c=cos(a),s=sin(a);return mat2(c,-s,s,c);}
float cellP(vec2 q,out vec4 r,out vec2 loc){vec2 i=floor(q);vec2 f=fract(q)-.5;r=vec4(hash(i),hash(i+3.7),hash(i+9.1),hash(i+5.3));loc=f-(r.xy-.5)*.3;return r.z;}
vec4 ov(vec4 a,vec3 c,float k){k=clamp(k,0.,1.);return a*(1.-k)+vec4(c*k,k);}
float heartD(vec2 p){p.x=abs(p.x);if(p.y+p.x>1.){vec2 d=p-vec2(.25,.75);return sqrt(dot(d,d))-.35355;}
  vec2 a=p-vec2(0.,1.);vec2 b=p-.5*max(p.x+p.y,0.);return sqrt(min(dot(a,a),dot(b,b)))*sign(p.x-p.y);}
vec4 thHerbst(vec2 p){vec4 o=vec4(0.);
  for(int L=0;L<3;L++){float fl=float(L);float sc=4.+fl*3.;
    vec2 q=p*sc;q.y+=time*(.8+.3*fl)+bt*.3;q.x+=sin(time*.45+fl*2.)*.7+gust*(2.+fl)*(.4+.6*fl);
    vec4 r;vec2 loc;cellP(q,r,loc);float on=step(r.z,.36);
    float ang=time*(.6+r.x*1.4)+r.y*6.28;loc.x+=sin(time*1.1+r.y*6.28)*.14;
    vec2 lq=rot(ang)*loc;float d=length(lq/vec2(.3,.12))-1.;float vein=1.-smoothstep(0.,.012,abs(lq.y));
    vec3 c=mix(mix(c1,c2,r.w),vec3(.8,.22,.06),step(.65,r.x)*.6);
    float a=on*(1.-smoothstep(-.06,.12,d))*(.55-.08*fl)*(1.-.45*vein);
    o=ov(o,c*(.85+.3*r.y),a);}
  return o;}
vec4 thWinter(vec2 p,float A){vec4 o=vec4(0.);
  for(int L=0;L<3;L++){float fl=float(L);float sc=6.+fl*6.;
    vec2 q=p*sc;q.y+=time*(.4+.25*fl);q.x+=sin(time*.35+fl*1.7)*.8+sin(time*.9+q.y*.5)*.15;
    vec4 r;vec2 loc;cellP(q,r,loc);loc.x+=sin(time*.8+r.y*6.28)*.1;
    float sz=.2-.05*fl,bl=.95-.3*fl;
    float a=step(r.z,.6)*(1.-smoothstep(sz*(1.-bl),sz,length(loc)))*(.5+.15*fl);
    o=ov(o,vec3(.93,.97,1.),a);}
  float ed=min(min(uv.x,1.-uv.x)*A,min(uv.y,1.-uv.y));
  float fr=(1.-smoothstep(0.,.16,ed))*(.35+.65*noise(p*9.+3.)*noise(p*4.));
  return ov(o,vec3(.85,.93,1.),fr*.4);}
vec4 thSommer(vec2 p,float A){vec4 o=vec4(0.);vec2 sun=vec2(A*.4,.36);
  o=ov(o,mix(vec3(1.,.85,.5),c2,.3),exp(-length(p-sun)*2.2)*(.6+.2*low));
  for(int i=0;i<5;i++){float fi=float(i);vec2 c=mix(sun,-sun*.9,.35+fi*.38);float r=.03+.04*fract(fi*.37+.2);float d=length(p-c);
    vec3 col=mix(vec3(1.,.8,.4),vec3(.5,.9,1.),fract(fi*.31));
    float a=(1.-smoothstep(r*.8,r,d))*.22+(1.-smoothstep(0.,.008,abs(d-r)))*.45;
    o=ov(o,col,a*(.7+.8*low+.3*pulse));}
  float sh=sin(p.y*70.-time*3.+sin(p.x*5.+time*.7)*2.);
  return ov(o,vec3(1.,.95,.8),max(0.,sh)*.035*(1.-smoothstep(-.5,.1,p.y)));}
vec4 thFruehling(vec2 p){vec4 o=vec4(0.);
  for(int L=0;L<3;L++){float fl=float(L);float sc=4.+fl*3.5;
    vec2 q=p*sc;q.y-=bt*(.35+.15*fl)+time*.05;q.x+=sin(time*.4+fl)*.6+sin(q.y*.6+time*.5)*.3;
    vec4 r;vec2 loc;cellP(q,r,loc);float on=step(r.z,.3);
    float ang=sin(time*.7+r.y*6.28)*.9+r.x*6.28;vec2 lq=rot(ang)*loc;float d=length(lq/vec2(.2,.12))-1.;
    vec3 c=mix(mix(vec3(1.,.72,.85),vec3(1.,.93,.96),r.w),c1,.08);
    o=ov(o,c,on*(1.-smoothstep(-.1,.14,d))*(.55-.08*fl));}
  return o;}
vec4 thNacht(vec2 p,float A){vec4 o=vec4(0.);
  for(int L=0;L<3;L++){float fl=float(L);float sc=12.+fl*13.;
    vec2 q=p*sc+vec2(time*.004*(fl+1.),0.);vec4 r;vec2 loc;cellP(q,r,loc);float on=step(r.z,.5);float d=length(loc);
    float tw=.5+.5*sin(time*(1.5+r.x*3.)+r.y*40.);tw=mix(.85,tw,.35+high*.9);
    float sz=.13-.03*fl;float core=1.-smoothstep(0.,sz,d);
    float spark=step(.94,r.w)*(exp(-abs(loc.x)*70.)*exp(-abs(loc.y)*9.)+exp(-abs(loc.y)*70.)*exp(-abs(loc.x)*9.))*(.4+high*1.6);
    o=ov(o,mix(vec3(.75,.87,1.),vec3(1.,.9,.72),r.w),(core*.9+spark*.7)*tw*on);}
  if(shoot.x>=0.){float pr=shoot.x;vec2 pos=vec2(mix(-A*.55,A*.55,pr),shoot.y-pr*.3);vec2 dir=normalize(vec2(1.,-.55));vec2 dq=p-pos;
    float w=dot(dq,-dir);float pe=abs(dq.x*dir.y-dq.y*dir.x);
    o=ov(o,vec3(1.,.97,.9),exp(-pe*420.)*step(0.,w)*exp(-w*9.)*(1.-pr*.5));}
  return o;}
vec4 thRegen(vec2 p){vec4 o=vec4(0.);
  for(int L=0;L<3;L++){float fl=float(L);float sc=11.+fl*9.;
    vec2 q=vec2((p.x+p.y*.22)*sc,p.y*sc*.28+time*(3.5+fl*1.8));
    vec4 r;vec2 loc;cellP(q,r,loc);
    float a=step(r.z,.45)*(1.-smoothstep(0.,.05,abs(loc.x)))*(1.-smoothstep(0.,.42,abs(loc.y)))*(.38-fl*.06);
    o=ov(o,vec3(.78,.88,1.),a);}
  return o;}
vec4 thParty(vec2 p,float A){vec4 o=vec4(0.);
  for(int i=0;i<7;i++){float fi=float(i);float ang=(fi-3.)*.22+.28*sin(time*.8+fi*.9);
    vec2 org=vec2((fi-3.)*A*.07,-.62),dir=vec2(sin(ang),cos(ang)),q=p-org;
    float along=dot(q,dir),pe=abs(q.x*dir.y-q.y*dir.x);
    vec3 c=mod(fi,3.)<.5?c1:(mod(fi,3.)<1.5?c2:c3);
    o=ov(o,c,exp(-pe*(45.+30.*high))*step(0.,along)*(.45+.35*high+.3*pulse)*exp(-along*.3));}
  float eb=exp(-min(uv.x,1.-uv.x)*A*30.)*strobe*.4;
  o=ov(o,c1,eb);
  return ov(o,vec3(1.),strobe*.16);}
vec4 thLiebe(vec2 p){vec4 o=vec4(0.);
  for(int L=0;L<2;L++){float fl=float(L);float sc=2.6+fl*2.4;
    vec2 q=p*sc;q.y-=time*(.14+.08*fl);q.x+=sin(time*.3+fl)*.4;
    vec4 r;vec2 loc;cellP(q,r,loc);float on=step(r.z,.5);
    float sz=.34*(1.+pulse*.18);vec2 hp=loc/sz;hp.y+=.5;float d=heartD(hp);
    float a=(1.-smoothstep(-.1,.28,d))*.32+(1.-smoothstep(0.,.05,abs(d)))*.3;
    o=ov(o,mix(c1,c2,r.w)*.6+vec3(.5,.3,.35),on*a*(.8-.2*fl));}
  return o;}
vec4 thChill(vec2 p){vec4 o=vec4(0.);
  for(int L=0;L<2;L++){float fl=float(L);float sc=3.5+fl*2.5;
    vec2 q=p*sc+vec2(time*.02*(1.+fl),time*.03);vec4 r;vec2 loc;cellP(q,r,loc);
    float d=length(loc),sz=.28-.08*fl;
    float a=step(r.z,.5)*((1.-smoothstep(sz*.6,sz,d))*.1+(1.-smoothstep(0.,.02,abs(d-sz)))*.1);
    o=ov(o,mix(c1,c2,r.w),a);}
  vec2 q=p*16.+vec2(time*.05,-time*.08);vec4 r;vec2 loc;cellP(q,r,loc);
  float tw=.5+.5*sin(time*.7+r.y*40.);
  return ov(o,vec3(1.,.95,.85),step(r.z,.4)*(1.-smoothstep(0.,.08,length(loc)))*.55*tw);}
vec4 thMeer(vec2 p){vec4 o=vec4(0.);vec2 z=p*3.4;float t=time*.4,v=0.;
  for(int i=0;i<3;i++){float fi=float(i);z+=vec2(sin(z.y*1.3+t*(1.+fi*.3)),sin(z.x*1.1-t*(1.-fi*.2)))*.55;v+=sin(z.x*2.1)*sin(z.y*2.1);}
  float c=pow(max(0.,1.-abs(v)*.5),5.);float vt=.4+.6*smoothstep(-.5,.5,p.y);
  o=ov(o,vec3(.6,.95,1.)*(.8+.2*c2),c*.55*vt*(.6+.6*low));
  o=ov(o,vec3(.7,.95,1.),pow(.5+.5*sin(p.x*6.+p.y*2.5+time*.25),10.)*smoothstep(-.4,.5,p.y)*.12*(.5+low));
  vec2 q=p*9.;q.y-=time*.5;vec4 r;vec2 loc;cellP(q,r,loc);
  return ov(o,vec3(.85,.97,1.),step(r.z,.18)*(1.-smoothstep(0.,.02,abs(length(loc)-.1)))*.35);}
vec4 thStadt(vec2 p){vec4 o=vec4(0.);
  for(int L=0;L<3;L++){float fl=float(L);float dir=mod(fl,2.)<.5?1.:-1.;
    float u=p.x*2.5+time*dir*(.8+fl*.5);float id=floor(u),f=fract(u);float h=hash(vec2(id,fl*7.));
    float head=.55+.35*fract(h*7.);float tail=smoothstep(head-.55,head,f)*step(f,head);
    float yy=-.3+fl*.065+(h-.5)*.02;
    float a=step(.4,h)*tail*exp(-abs(p.y-yy)*170.)*(1.+.6*low);
    o=ov(o,dir>0.?vec3(1.,.93,.75):vec3(1.,.2,.15),a);}
  vec2 q=p*4.5+vec2(time*.01,0.);vec4 r;vec2 loc;cellP(q,r,loc);
  float d=length(loc);float a=step(r.z,.4)*(1.-step(.12,p.y))*(1.-smoothstep(.1,.2,d))*.22*(.6+.8*pulse);
  return ov(o,mix(c1,c2,r.w),a);}
vec4 thWald(vec2 p){vec4 o=vec4(0.);
  float m=noise(p*2.+vec2(time*.03,0.))*noise(p*3.5-time*.02);
  o=ov(o,vec3(.55,.75,.65),m*.5*(1.-smoothstep(-.5,.1,p.y)));
  for(int L=0;L<2;L++){float fl=float(L);float sc=5.+fl*3.;
    vec2 q=p*sc+vec2(0.,time*.03);vec4 r;vec2 loc;cellP(q,r,loc);
    loc+=vec2(sin(time*.6+r.x*6.),cos(time*.5+r.y*6.))*.25;
    float blink=pow(.5+.5*sin(time*1.3+r.z*40.),3.);
    float a=step(r.z,.5)*(exp(-length(loc)*30.)*blink+exp(-length(loc)*9.)*.28*blink);
    o=ov(o,vec3(.8,1.,.4),a);}
  return o;}
vec4 thWeltraum(vec2 p,float A){vec4 o=vec4(0.);
  float n=noise(p*1.7+vec2(time*.01,0.))*.6+noise(p*3.9-time*.015)*.4;
  o=ov(o,mix(c1,c3,noise(p*2.2+7.)),smoothstep(.45,.85,n)*.22*(.7+.5*low));
  for(int L=0;L<2;L++){float fl=float(L);float sc=14.+fl*16.;
    vec4 r;vec2 loc;cellP(p*sc,r,loc);float tw=.6+.4*sin(time*(1.+r.x*2.)+r.y*30.);
    o=ov(o,vec3(.85,.9,1.),step(r.z,.5)*(1.-smoothstep(0.,.09,length(loc)))*tw*(.8+high*.6));}
  vec2 q=p-vec2(A*.3,-.14);float d=length(q)-.11;
  vec2 rq=rot(.35)*q;float rd=abs(length(vec2(rq.x,rq.y*3.8))-.2);
  float ring=exp(-rd*85.)*.5*(1.-step(0.,rq.y)*(1.-step(0.,d)));
  o=ov(o,vec3(.9,.8,.7)*.8+c3*.2,ring);
  float lit=clamp(.5+.8*dot(normalize(q+1e-4),vec2(-.6,.7)),0.,1.);
  return ov(o,mix(vec3(.05,.04,.1),mix(mix(c2,vec3(.7,.75,.9),.6),vec3(1.),.15),lit),1.-smoothstep(-.004,.004,d));}
vec4 thWut(vec2 p){vec4 o=vec4(0.);
  o=ov(o,vec3(1.,.22,.04),(1.-smoothstep(-.55,-.05,p.y))*.3*(.55+low*.9));
  for(int L=0;L<3;L++){float fl=float(L);float sc=7.+fl*6.;
    vec2 q=p*sc;q.y-=time*(.9+.5*fl)+bt*.6;q.x+=sin(time*1.3+q.y*.7)*.5;
    vec4 r;vec2 loc;cellP(q,r,loc);loc.x+=sin(time*2.+r.x*9.)*.1;float d=length(loc);
    float fk=.6+.4*sin(time*9.+r.y*40.);
    float a=step(r.z,.4)*((1.-smoothstep(0.,.11-.02*fl,d))*fk+exp(-d*14.)*.15);
    o=ov(o,mix(vec3(1.,.3,.05),vec3(1.,.82,.25),r.w),a);}
  return o;}
vec4 thRetro(vec2 p){vec4 o=vec4(0.);
  float sl=.5+.5*sin(gl_FragCoord.y*2.2);o=ov(o,vec3(0.),.08*sl);
  float r=.2+.015*low;vec2 q=p-vec2(0.,.08);float d=length(q)-r;float yy=(r-q.y)/(2.*r);
  float cut=step(.45,yy)*step(fract(yy*11.-time*.1),(yy-.42)*1.5);
  float a=(1.-smoothstep(-.003,.003,d))*(1.-cut);
  o=ov(o,mix(vec3(1.,.85,.2),vec3(1.,.15,.55),clamp(yy,0.,1.)),a*.5);
  return ov(o,c1,exp(-abs(p.y+.12)*22.)*.12);}
void main(){float A=res.x/res.y;vec2 p=(uv-.5)*vec2(A,1.);vec4 o=vec4(0.);
  if(th<.5)o=thHerbst(p);else if(th<1.5)o=thWinter(p,A);else if(th<2.5)o=thSommer(p,A);else if(th<3.5)o=thFruehling(p);
  else if(th<4.5)o=thNacht(p,A);else if(th<5.5)o=thRegen(p);else if(th<6.5)o=thParty(p,A);else if(th<7.5)o=thLiebe(p);
  else if(th<8.5)o=thChill(p);else if(th<9.5)o=thMeer(p);else if(th<10.5)o=thStadt(p);else if(th<11.5)o=thWald(p);
  else if(th<12.5)o=thWeltraum(p,A);else if(th<13.5)o=thWut(p);else o=thRetro(p);
  gl_FragColor=o*amt;}`;
  // Farben der Themen-Ebene: Themenfarben, gemischt mit den Coverfarben
  function vizThemeCols(key, pal, cv) {
    const th = VIZ_THEMES[key];
    const a = hsl(hueMix(th.hues[0], pal.h, 0.25), 88, 56), b = hsl(th.hues[1], 85, 62);
    return [a, b, cv ? cv.c1 : hsl(th.hues[2], 80, 60)];
  }
  // welche Themen mit welchem Gewicht (Überblendung beim Mix-Übergang und bei Themenwechsel)
  function vizThemeLayers() {
    if (!viz.themeFx || viz.mode === "dock") return [];
    const out = []; let rest = 1;
    const add = (key, w) => { w = Math.max(0, Math.min(w, rest)); if (key && VIZ_THEMES[key] && w > 0.02) out.push({ key, w }); rest -= w; };
    if (viz.xf && viz.xf.kind !== "drop" && viz.pre) add(viz.pre.themeKey, viz.xf.ease);
    if (viz.ghost) add(viz.ghost.themeKey, viz.ghost.ease);
    if (viz.thPrev && viz.thFade > 0) add(viz.thPrev, viz.thFade);
    add(viz.themeKey, rest);
    return out;
  }
  function vizDrawTheme(pal, S, d) {
    const layers = vizThemeLayers();
    if (!layers.length) return;
    const gl = viz.gl, W = viz.canvas.width, H = viz.canvas.height;
    if (!viz.progTheme) viz.progTheme = glProgram(gl, VS_QUAD, FS_STYLE_HEAD + FS_THEME);
    const P = viz.progTheme, U = P.u;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, W, H);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(P.p);
    vizBindQuad(P.p);
    gl.uniform2f(U.res, W, H);
    gl.uniform1f(U.time, viz.thTime);
    gl.uniform1f(U.low, S.low); gl.uniform1f(U.mid, S.mid); gl.uniform1f(U.high, S.high); gl.uniform1f(U.pulse, S.pulse);
    gl.uniform1f(U.bt, viz.thBeat); gl.uniform1f(U.gust, viz.gust || 0);
    gl.uniform1f(U.strobe, viz.reduce ? 0 : Math.max(0, S.shock - 0.55) * 1.6);
    const sh = viz.shoot;
    gl.uniform3f(U.shoot, sh ? sh.p : -1, sh ? sh.y0 : 0, 0);
    const cv = d?.coverInfo;
    for (const L of layers) {
      const c = vizThemeCols(L.key, pal, cv);
      gl.uniform3f(U.c1, c[0][0], c[0][1], c[0][2]); gl.uniform3f(U.c2, c[1][0], c[1][1], c[1][2]); gl.uniform3f(U.c3, c[2][0], c[2][1], c[2][2]);
      gl.uniform1f(U.th, VIZ_THEME_KEYS.indexOf(L.key));
      gl.uniform1f(U.amt, L.w);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }
    gl.disable(gl.BLEND);
  }

  // Ein Stil in ein Ziel zeichnen (S = Musikwerte, d = Songdaten, tex = [Cover, Cover unscharf])
  function vizDrawLayer(style, S, d, tex, dst, pal, calm, main) {
    const gl = viz.gl;
    let prog = viz.progRay;
    if (style !== "3d") {
      try { prog = vizStyleProg(vizShaderKey(style, d)) || (main ? viz.lastProg || viz.progRay : null); } catch (e) { console.error(e); if (main) { viz.style = "3d"; prog = viz.progRay; } else return false; }
      if (!prog) return false;
      vizUpdateStyleData(S, 0.016);
    } else if (!main) return false;
    if (main) viz.lastProg = prog;
    gl.useProgram(prog.p);
    vizBindQuad(prog.p);
    const R = prog.u;
    let c1 = hsl(pal.h, pal.s, pal.l * 0.9), c2 = hsl(pal.h2, pal.s, pal.l), c3 = hsl(pal.h3, pal.s, Math.min(80, pal.l + 15));
    const vv = (pal.valence ?? 0.5) - 0.5, sat = calm ? 0.7 : 1;
    const cv = d?.coverInfo;
    let cbg = cv ? cv.bg : hsl(pal.h, 40, 10);
    // kräftigere, dunklere Fassung der Coverfarben (für Lava und Glut, damit sie nicht ausbleichen)
    const deepCols = () => { if (!cv.deepC) { const mk = (c, l) => { const h = hexToHsl("#" + c.map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("")); return hsl(h.h, Math.max(82, h.s), l); }; cv.deepC = [mk(cv.c1, 50), mk(cv.c2, 57), mk(cv.c3, 44)]; } return cv.deepC; };
    const STYLE_COLS = {
      skulptur: () => (cv ? [cv.c1, cv.c2, cv.c3] : [hsl(pal.h, 80 * sat, 60), hsl(pal.h + 40, 85 * sat, 64), hsl(pal.h + 200, 70 * sat, 58)]),
      feuer: () => [hsl(22 + vv * 16, 90 * sat, 55), hsl(35, 95 * sat, 60), hsl(10, 90 * sat, 50)],
      glut: () => (cv ? deepCols() : [hsl(26 + vv * 18, 95 * sat, 56), hsl(38 + vv * 10, 95 * sat, 66), hsl(12 + vv * 10, 90 * sat, 46)]),
      retro: () => (cv ? [cv.c1, cv.c2, cv.c3] : vv > -0.05 ? [hsl(20, 90, 60), hsl(338, 85 * sat, 60), hsl(28, 95 * sat, 62)] : [hsl(300, 85, 60), hsl(282, 80 * sat, 55), hsl(318, 90 * sat, 68)]),
      mosaik: () => (cv ? [cv.c1, cv.c2, cv.c3] : [c1, c2, c3]),
      lava: () => (cv ? deepCols() : [hsl(16 + vv * 18, 72 * sat, 58), hsl(26 + vv * 10, 62 * sat, 78), hsl(266 + vv * 20, 62, 17)]),
      regen: () => (cv ? [cv.c1, cv.c2, cv.c3] : [c1, c2, c3]),
      neon: () => { const h0 = (cv ? hueMix(pal.h, cv.hue, 0.6) : pal.h) + (viz.hueOff || 0); return [hsl(h0, 100, 56), hsl(h0 + 150, 100, 57), hsl(h0 + 60, 100, 58)]; },
    };
    STYLE_COLS.neonr = STYLE_COLS.neong = STYLE_COLS.neonz = STYLE_COLS.neonk = STYLE_COLS.neon;
    STYLE_COLS.wirbel = STYLE_COLS.strahlen = STYLE_COLS.tunnel = STYLE_COLS.horizont = STYLE_COLS.netz = STYLE_COLS.neon; // kräftige Leuchtfarben aus dem Cover-Farbton
    STYLE_COLS.traum = () => (cv ? deepCols() : STYLE_COLS.neon());
    STYLE_COLS.oszi = STYLE_COLS.spektrum = () => (cv ? deepCols() : [hsl(pal.h, 95 * sat, 58), hsl(pal.h + 150, 95 * sat, 60), hsl(pal.h + 60, 95 * sat, 62)]);
    if (STYLE_COLS[style]) [c1, c2, c3] = STYLE_COLS[style]();
    if (style === "lava" && !cv) cbg = hsl(266 + vv * 20, 62, 17);
    gl.uniform2f(R.res, dst.w, dst.h);
    gl.uniform1f(R.time, S.time);
    // Form: überwiegend geglättete Werte, ein Drittel direkte Reaktion
    gl.uniform1f(R.low, (S.lowA * 0.65 + S.low * 0.35) * (calm ? 0.6 : 1));
    gl.uniform1f(R.mid, (S.midA * 0.65 + S.mid * 0.35) * (calm ? 0.6 : 1));
    gl.uniform1f(R.high, (S.highA * 0.6 + S.high * 0.4) * (calm ? 0.5 : 1));
    gl.uniform2f(R.jitter, (Math.random() - 0.5) / dst.w, (Math.random() - 0.5) / dst.h);
    gl.uniform1f(R.voc, S.voc);
    gl.uniform1f(R.pulse, S.pulse);
    gl.uniform1f(R.shock, S.shock);
    gl.uniform1f(R.energy, pal.energy * (calm ? 0.5 : 1));
    gl.uniform1f(R.sceneVar, viz.sceneVar);
    gl.uniform1i(R.scene, VIZ_SCENES.indexOf(viz.scene));
    gl.uniform3f(R.c1, c1[0], c1[1], c1[2]);
    gl.uniform3f(R.c2, c2[0], c2[1], c2[2]);
    gl.uniform3f(R.c3, c3[0], c3[1], c3[2]);
    gl.uniform1i(R.hist, 1);
    gl.uniform3f(R.cbg, cbg[0], cbg[1], cbg[2]);
    if (R.shape) { const sh = viz.shape || [1, 0.4, 1, 0]; gl.uniform4f(R.shape, sh[0], sh[1], sh[2], sh[3]); }
    gl.uniform1f(R.rainAmt, Math.min(1, 0.3 + pal.energy * 0.4 + (S.lowA ?? 0) * 0.35) * (calm ? 0.7 : 1));
    if (R.cover) { gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, tex[0]); gl.activeTexture(gl.TEXTURE4); gl.bindTexture(gl.TEXTURE_2D, tex[1]); gl.activeTexture(gl.TEXTURE0); gl.uniform1i(R.cover, 3); gl.uniform1i(R.coverBlur, 4); }
    if (R.spec) { gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, viz.specTex); gl.activeTexture(gl.TEXTURE0); gl.uniform1i(R.spec, 2); }
    if (R["blobs[0]"]) gl.uniform4fv(R["blobs[0]"], viz.blobArr);
    if (R["nw[0]"]) gl.uniformMatrix4fv(R["nw[0]"], false, vizDreamWeights(S, d));
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    return true;
  }

  function vizFrame(ts) {
    if (!viz.open) return;
    viz.raf = requestAnimationFrame(vizFrame);
    const dt = Math.min(0.05, (ts - viz.lastT) / 1000);
    viz.lastT = ts;
    const { gl, s } = viz;
    viz.fpsT += dt; viz.fpsN++;
    if (viz.fpsT > 1) {
      // Stilwechsel nach Zeit (Taste T), nur bei Stil · Auto und laufender Musik
      if (viz.timerMin && viz.styleChoice === "auto" && !viz.xf && !viz.ghost && viz.style !== "3d" && !viz.reduce && performance.now() - (viz.lastStyleAt || 0) > viz.timerMin * 60000
        && Spicetify.Player.isPlaying?.() && !(viz.xtr && (Spicetify.Player.getProgress?.() || 0) > viz.xtr.a - 14000)) vizStartXf(vizAltStyle(viz.style), 2);
      const fps = viz.fpsN / viz.fpsT;
      viz.fpsT = 0; viz.fpsN = 0;
      if (fps < 34 && viz.q > 0.6) { viz.fpsBad = (viz.fpsBad || 0) + 1; if (viz.fpsBad >= 2) { viz.q = Math.max(0.6, viz.q * 0.85); viz.fpsBad = 0; viz.fpsGood = 0; viz.onResize(); } }
      else viz.fpsBad = 0;
      if (false) {}
      else if (fps > 57 && viz.q < 1 && ++viz.fpsGood >= 4) { viz.q = Math.min(1, viz.q * 1.2); viz.fpsGood = 0; viz.onResize(); }
    }
    const d = viz.data;
    const playing = !!Spicetify.Player.isPlaying?.();
    const t = vizNow();
    if (viz.palTarget) viz.pal = vizLerpPal(viz.pal || viz.palTarget, viz.palTarget, Math.min(1, dt * 1.2));
    const base = viz.pal || vizPalette(null, null, null);
    let pal = viz.lyricMood ? { ...base, h: (base.h + viz.lyricMood * 25 + 360) % 360, l: base.l + viz.lyricMood * 6 } : base;
    const calm = viz.mode === "calm";
    if (calm) pal = { ...pal, h2: (pal.h + 24) % 360, h3: (pal.h + 336) % 360, h4: (pal.h + 12) % 360, s: pal.s * 0.62, l: pal.l * 0.95 };
    const fx = calm ? 0.3 : 1; // Stärke von Impulsen/Blitzen

    // Musikwerte zum aktuellen Zeitpunkt
    vizFollow(s, d, t, playing, dt);
    vizXfStep(dt, t, playing, calm);
    const mainS = viz.xf && viz.xf.kind === "mix" ? vizMixS(s, viz.xf.S, viz.xf.ease) : s; // gleicher Stil: Musikwerte A/B mischen

    // Beats
    if (d?.beats?.length && playing) {
      if (d.beatIdx >= d.beats.length || (d.beatIdx > 0 && d.beats[d.beatIdx - 1].t > t + 0.3)) {
        let lo = 0, hi = d.beats.length;
        while (lo < hi) { const m = (lo + hi) >> 1; d.beats[m].t < t ? (lo = m + 1) : (hi = m); }
        d.beatIdx = lo;
      }
      while (d.beatIdx < d.beats.length && d.beats[d.beatIdx].t <= t) {
        const b = d.beats[d.beatIdx++];
        if (t - b.t < 0.15) {
          s.pulse = Math.max(s.pulse, (b.down ? 0.6 : 0.28) * fx);
          if (b.down && viz.style === "regen" && pal.energy > 0.7 && !calm && Math.random() < 0.08) { s.flash = 1.6; viz.tint = [1, 1, 1]; }
          if (b.down && !calm && !viz.reduce && STYLE_CFG[viz.style]?.fx && viz.fxs.length < 6) viz.fxs.push({ type: "spark", life: 1, x0: (Math.random() - 0.5) * 1.4, seed: Math.random() * 100 });
          if (b.down) { s.shock = fx; if (!calm && viz.style !== "regen") { s.flash = Math.max(s.flash, 0.3 + pal.energy * 0.4); viz.tint = hsl(pal.h3, 80, 70); } }
        }
      }
    }
    // Songteile (Drops): Szene, Kaleidoskop und Farbe wechseln
    if (d?.sections?.length && playing) {
      let si = -1;
      while (si + 1 < d.sections.length && d.sections[si + 1].t <= t) si++;
      if (si !== viz.sectionIdx) {
        const fresh = si >= 0 && t - d.sections[si].t < 1;
        viz.sectionIdx = si;
        if (fresh) {
          viz.hueTarget = (viz.hueTarget || 0) + 26; // Farbverschiebung über die Songteile
          const now = performance.now();
          if (viz.sceneChoice === "auto" && now - (viz.lastSceneAt || 0) > (calm ? 60000 : 25000)) { viz.lastSceneAt = now; vizSetScene(vizPickScene()); }
          if (d.sections[si].up && !calm) {
            s.flash = 1.2; viz.tint = [1, 1, 1];
            viz.gust = 1; if (!viz.reduce) viz.shoot = { p: 0, y0: 0.1 + Math.random() * 0.3 }; // Böe und Sternschnuppe für die Themen-Ebene
            if (!viz.reduce && STYLE_CFG[viz.style]?.fx) viz.fxs.push({ type: "streak", life: 1, y0: (Math.random() - 0.5) * 0.7, sl: (Math.random() - 0.5) * 0.5 });
            // Stilwechsel bei Drops: frühestens 30 s nach dem letzten Wechsel, nicht kurz vor einem Übergang
            if (viz.dropSwitch && viz.styleChoice === "auto" && !viz.xf && !viz.ghost && viz.style !== "3d" && now - (viz.lastStyleAt || 0) > 30000 && !(viz.xtr && t * 1000 > viz.xtr.a - 14000)) vizStartXf(vizAltStyle(viz.style), 1.5);
          }
        }
      }
    }
    // Zustand der Themen-Ebene
    viz.thTime += dt * (viz.reduce ? 0.25 : 1) * (playing ? 1 : 0.3);
    viz.thBeat += dt * (0.2 + s.pulse * 3) * (viz.reduce ? 0.3 : 1);
    viz.gust *= Math.exp(-dt * 0.7);
    if (viz.thFade > 0) viz.thFade = Math.max(0, viz.thFade - dt / 1.6);
    if (viz.shoot) { viz.shoot.p += dt / 1.1; if (viz.shoot.p > 1) viz.shoot = null; }
    viz.hueOff = (viz.hueOff || 0) + ((viz.hueTarget || 0) - (viz.hueOff || 0)) * Math.min(1, dt * 0.7);
    // Lyrics
    if (d?.lyrics?.length) {
      const tl = t + (viz.lyOff || 0) + (viz.lyBase ?? -0.06); // PC: Position eilt dem Ton ~60 ms voraus
      if (viz.lyBuiltFor !== d) { viz.lyBuiltFor = d; vizBuildLyrics(); }
      let li = viz.lyricIdx < -1 ? -1 : viz.lyricIdx;
      if (li >= 0 && d.lyrics[li].t > tl + 0.3) li = -1;
      while (li + 1 < d.lyrics.length && d.lyrics[li + 1].t <= tl) li++;
      if (li !== viz.lyricIdx) {
        const fresh = li >= 0 && tl - d.lyrics[li].t < 1;
        viz.lyricIdx = li;
        vizLyricsGoto(li);
        if (fresh && playing) {
          const ev = lyricEvents(d.lyrics[li].text);
          viz.lyricMood = ev.mood;
          viz.events.push({ type: "ring", life: 1, hue: pal.h4 });
          for (const fx of ev.fx) {
            if (fx === "flash") { if (!calm) { s.flash = 1.5; viz.tint = [1, 1, 1]; } }
            else viz.events.push({ type: "burst", fx, life: 1, seed: Math.random() * 100 });
          }
        }
      }
      if (li >= 0 && viz.showLyrics) vizLyricsTick(tl);
    }
    viz.el.classList.toggle("nolyrics", !viz.showLyrics || !(d?.lyrics?.length));
    viz.lyricMood *= Math.exp(-dt * 0.35);
    s.pulse *= Math.exp(-dt * 4);
    s.shock *= Math.exp(-dt * 1.8);
    s.flash *= Math.exp(-dt * 4);
    s.speed = (0.4 + pal.energy * 1.2 + s.high) * (playing ? 1 : 0.15) * (calm ? 0.4 : 1);
    const tempo = d?.bpm ? Math.min(1.25, Math.max(0.75, d.bpm / 120)) : 1;
    s.time += dt * 0.32 * tempo * (playing ? 1 : 0.1) * (calm ? 0.55 : 1);

    // Cover links unten: leichtes Pulsieren auf Beats, Neigung zur Maus (aus bei reduzierter Bewegung)
    if (viz.coverWrap && !viz.reduce) {
      viz.tx += (viz.mx - viz.tx) * Math.min(1, dt * 5); viz.ty += (viz.my - viz.ty) * Math.min(1, dt * 5);
      viz.coverWrap.style.transform = `perspective(700px) rotateX(${(-viz.ty * 9).toFixed(2)}deg) rotateY(${(viz.tx * 12).toFixed(2)}deg) scale(${(1 + s.pulse * 0.08).toFixed(4)})`;
    }
    // HUD-Werte
    viz.hudT = (viz.hudT || 0) + dt;
    if (viz.hudT > 0.05) {
      viz.hudT = 0;
      for (const [k, v] of [["low", s.low], ["mid", s.mid], ["high", s.high], ["voc", s.voc]]) viz.$v(".m-" + k).style.transform = `scaleY(${0.05 + v * 0.95})`;
      vizUpdatePlayer();
    }

    // --- Rendern ---
    const [src, dst] = viz.targets;
    const A = viz.W / viz.H;
    const scfg = STYLE_CFG[viz.style] || STYLE_CFG["3d"];
    const fbp = viz.style === "3d" ? SCENE_FB[viz.scene] : scfg;
    gl.disable(gl.BLEND);
    // 1) Rückkopplung: letztes Bild leicht gezoomt/gedreht/verfärbt übernehmen
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fb);
    gl.viewport(0, 0, dst.w, dst.h);
    gl.useProgram(viz.progFB.p);
    vizBindQuad(viz.progFB.p);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, src.tex);
    const U = viz.progFB.u;
    gl.uniform1i(U.tex, 0);
    gl.uniform2f(U.aspect, A, 1);
    gl.uniform1f(U.zoom, 1 + (fbp.zoom - 1) * 0.6 + s.pulse * 0.004 + (s.lowA ?? 0) * 0.002);
    gl.uniform1f(U.rot, fbp.rot * 0.6 * (1 + (s.midA ?? 0)));
    gl.uniform1f(U.decay, 0.985);
    gl.uniform1f(U.warp, fbp.warp * (0.3 + s.mid + s.voc * 0.6));
    gl.uniform1f(U.time, s.time);
    gl.uniform1f(U.hueShift, viz.style === "3d" ? 0.004 + s.high * 0.012 : (scfg.hue || 0) * (1 + s.high));
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    // 2) neue Geometrie additiv darüber
    geo.n = 0;
    // Verlauf der letzten Sekunden als Textur (für die Klanglandschaft)
    for (let k = 0; k < 128; k++) {
      viz.histBytes[k * 4] = Math.min(255, s.hist.low[k] * 255);
      viz.histBytes[k * 4 + 1] = Math.min(255, s.hist.mid[k] * 255);
      viz.histBytes[k * 4 + 2] = Math.min(255, s.hist.high[k] * 255);
      viz.histBytes[k * 4 + 3] = 255;
    }
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, viz.histTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 128, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, viz.histBytes);
    gl.activeTexture(gl.TEXTURE0);
    // 3D-Szene über die Spuren legen (Mischung = Länge der Bewegungsspur)
    const trail = viz.style === "3d" ? (calm ? 0.65 : viz.mode === "dock" ? 0.45 : 0.3) : Math.min(0.9, scfg.trail + (calm ? 0.15 : 0));
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA);
    gl.blendColor(0, 0, 0, 1 - trail);
    vizDrawLayer(viz.style, mainS, d, [viz.coverTex, viz.coverBlurTex], dst, pal, calm, true);
    gl.disable(gl.BLEND);
    // Überblendung: zweiten Stil (nächster Song, Drop-Wechsel oder ausblendender alter Song) in ein Hilfsziel zeichnen und mit Gewicht k darüber mischen
    const layers = [];
    if (viz.xf && viz.xf.kind !== "mix") layers.push(viz.xf.kind === "drop"
      ? { style: viz.xf.style, S: mainS, d, pal, k: viz.xf.ease, tex: [viz.coverTex, viz.coverBlurTex] }
      : { style: viz.xf.style, S: viz.xf.S, d: viz.xf.d, pal: viz.xf.pal, k: viz.xf.ease, tex: [viz.coverTexB, viz.coverBlurTexB] });
    if (viz.ghost && viz.ghost.style !== viz.style) layers.push({ style: viz.ghost.style, S: viz.ghost.S, d: viz.ghost.d, pal: viz.ghost.pal, k: Math.max(0, viz.ghost.ease), tex: [viz.coverTexB, viz.coverBlurTexB] });
    if (layers.length) {
      if (!viz.progBlit) viz.progBlit = glProgram(gl, VS_QUAD, "precision mediump float;varying vec2 uv;uniform sampler2D tex;void main(){gl_FragColor=vec4(texture2D(tex,uv).rgb,1.);}");
      if (!viz.xt || viz.xt.w !== dst.w || viz.xt.h !== dst.h) {
        if (viz.xt) { gl.deleteTexture(viz.xt.tex); gl.deleteFramebuffer(viz.xt.fb); }
        viz.xt = glTarget(gl, dst.w, dst.h);
      }
      for (const L of layers) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, viz.xt.fb);
        gl.viewport(0, 0, viz.xt.w, viz.xt.h);
        gl.disable(gl.BLEND);
        if (!vizDrawLayer(L.style, L.S, L.d, L.tex, viz.xt, L.pal, calm, false)) continue;
        gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fb);
        gl.viewport(0, 0, dst.w, dst.h);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA);
        gl.blendColor(0, 0, 0, Math.min(1, L.k));
        gl.useProgram(viz.progBlit.p);
        vizBindQuad(viz.progBlit.p);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, viz.xt.tex);
        gl.uniform1i(viz.progBlit.u.tex, 0);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
        gl.disable(gl.BLEND);
      }
    }
    if (scfg.overlay !== false) vizEvents(A, s, pal, dt);
    if (scfg.fx) vizFx(A, dt, pal, d);
    if (s.voc > 0.2 && !calm && viz.mode !== "dock" && scfg.overlay !== false) { // Stimme als feine Welle
      const pts = [];
      for (let i = 0; i <= 120; i++) { const u = i / 120, x = (u * 2 - 1) * A; pts.push([x, Math.sin(u * 22 + s.time * 6) * s.voc * 0.08 * Math.sin(u * Math.PI)]); }
      gLine(pts, 0.004, (u) => col(pal.h4, pal.s, 75, s.voc * 0.7 * Math.sin(u * Math.PI)));
    }
    if (geo.n) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.useProgram(viz.progGeo.p);
      gl.bindBuffer(gl.ARRAY_BUFFER, viz.geoBuf);
      gl.bufferData(gl.ARRAY_BUFFER, geo.data.subarray(0, geo.n * 6), gl.DYNAMIC_DRAW);
      const lp = gl.getAttribLocation(viz.progGeo.p, "pos"), lc = gl.getAttribLocation(viz.progGeo.p, "col");
      gl.enableVertexAttribArray(lp); gl.vertexAttribPointer(lp, 2, gl.FLOAT, false, 24, 0);
      gl.enableVertexAttribArray(lc); gl.vertexAttribPointer(lc, 4, gl.FLOAT, false, 24, 8);
      gl.uniform1f(viz.progGeo.u.aspect, A);
      gl.drawArrays(gl.TRIANGLES, 0, geo.n);
      gl.disableVertexAttribArray(lc);
      gl.disable(gl.BLEND);
    }
    // 3) auf den Bildschirm: Kaleidoskop, Glühen, Farbsäume, Vignette, Korn
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, viz.canvas.width, viz.canvas.height);
    gl.useProgram(viz.progComp.p);
    vizBindQuad(viz.progComp.p);
    gl.bindTexture(gl.TEXTURE_2D, dst.tex);
    const C = viz.progComp.u;
    gl.uniform1i(C.tex, 0);
    gl.uniform2f(C.aspect, A, 1);
    gl.uniform1f(C.segs, viz.segs);
    gl.uniform1f(C.chroma, scfg.noChroma ? 0 : (0.0015 + s.pulse * 0.005 + s.voc * 0.002) * (calm ? 0.3 : 1));
    gl.uniform1f(C.flash, s.flash);
    gl.uniform1f(C.time, ts / 1000);
    gl.uniform1f(C.grain, (viz.grainMul ?? 1) * (calm ? 0.005 : 0.008)); // feine Körnung (weniger als früher)
    gl.uniform2f(C.res0, viz.canvas.width, viz.canvas.height);
    gl.uniform1f(C.glowAmt, scfg.noGlow ? 0 : scfg.glow || 1);
    gl.uniform3f(C.tint, viz.tint[0], viz.tint[1], viz.tint[2]);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    vizDrawTheme(pal, mainS, d); // Themen-Ebene (flach, über dem fertigen Bild)
    if (viz.probe) { const p = viz.probe; viz.probe = null; p(vizProbe()); } // Prüfhaken zum Testen
    viz.targets = [dst, src];
  }

  function vizBindQuad(prog) {
    const gl = viz.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, viz.quad);
    const lp = gl.getAttribLocation(prog, "p");
    gl.enableVertexAttribArray(lp);
    gl.vertexAttribPointer(lp, 2, gl.FLOAT, false, 0, 0);
  }

  // Effekte aus den Lyrics: Ringe und abstrakte Partikel-Schauer
  // Flache Zusatzeffekte: Lichtblitz-Streifen auf Drops, Funken auf Downbeats
  function vizFx(A, dt, pal, d) {
    const neon = isNeon(viz.style), hue = neon ? pal.h + (viz.hueOff || 0) + 60 : 28;
    for (const ev of viz.fxs) {
      ev.life -= dt * (ev.type === "streak" ? 1.3 : 0.75);
      const k = 1 - ev.life;
      if (ev.type === "streak") {
        const pts = [];
        for (let i = 0; i <= 28; i++) { const u = i / 28; pts.push([(u * 2 - 1) * A * 1.15, ev.y0 + (u - 0.5) * ev.sl]); }
        const pos = -0.1 + k * 1.3;
        gLine(pts, 0.011 * (1 - k * 0.6), (u) => col(hue, 100, 72, Math.exp(-((u - pos) ** 2) / 0.006) * 0.9 * Math.max(0, ev.life)));
      } else {
        for (let i = 0; i < 14; i++) {
          const h = ((i * 37 + ev.seed * 7) % 17) / 17, h2 = ((i * 53 + ev.seed * 3) % 11) / 11;
          const x = ev.x0 * A * 0.5 + (h - 0.5) * k * 0.9, y = -0.5 + k * (0.35 + h2 * 0.7) - k * k * 0.35;
          gDot(x, y, 0.006 * (1 - k) + 0.002, col(hue + h * 40, 100, 72, Math.max(0, ev.life)));
        }
      }
    }
    viz.fxs = viz.fxs.filter((e) => e.life > 0);
  }
  function vizEvents(A, s, pal, dt) {
    for (const ev of viz.events) {
      ev.life -= dt * (ev.type === "ring" ? 0.9 : 0.6);
      const k = 1 - ev.life;
      if (ev.type === "ring") {
        const pts = [], r = 0.15 + k * 1.4;
        for (let i = 0; i < 90; i++) { const a = (i / 90) * Math.PI * 2; pts.push([Math.cos(a) * r, Math.sin(a) * r]); }
        gLine(pts, 0.006, () => col(ev.hue, pal.s, 75, Math.max(0, ev.life) * 0.6), true);
      } else {
        const hue = ev.fx === "cool" ? 200 : ev.fx === "warm" ? 18 : ev.fx === "gold" ? 45 : pal.h3;
        for (let i = 0; i < 70; i++) {
          const a = (i / 70) * Math.PI * 2 + ev.seed, sp = 0.4 + ((i * 37 + ev.seed * 10) % 13) / 13;
          const r = k * sp * 1.6;
          const x = Math.cos(a) * r * (ev.fx === "sky" ? 1.4 : 1), y = Math.sin(a) * r + (ev.fx === "cool" ? -k * 0.6 : ev.fx === "warm" ? k * 0.4 : 0);
          gDot(x, y, 0.01 + (ev.fx === "gold" ? 0.012 : 0.006) * (1 - k), col(hue + (i % 5) * 6, 90, 70, Math.max(0, ev.life)));
        }
      }
    }
    viz.events = viz.events.filter((e) => e.life > 0);
  }

  // ---------------------------------------------------------------------------
  // Visualizer: Knopf in der Wiedergabeleiste
  // ---------------------------------------------------------------------------
  const VIZ_ICON = `<svg role="img" height="16" width="16" viewBox="0 0 16 16" fill="currentColor"><path d="M1 9h2v5H1zm3-4h2v9H4zm3-3h2v12H7zm3 5h2v7h-2zm3-3h2v10h-2z"/></svg>`;
  let vizBtn = null;
  // Prüfhaken (nur mit localStorage "playlistMixer:debug" = true): misst das gerade gezeichnete Bild.
  // Muss im selben Bild wie das Zeichnen laufen, danach ist der Puffer leer.
  function vizProbe() {
    const gl = viz.gl, W = gl.drawingBufferWidth, H = gl.drawingBufferHeight, N = 16, px = new Uint8Array(4), lum = [];
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      gl.readPixels(((x + 0.5) / N * W) | 0, ((y + 0.5) / N * H) | 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      lum.push((px[0] + px[1] + px[2]) / 3);
    }
    const varOf = (a) => { const m = a.reduce((q, v) => q + v, 0) / a.length; return a.reduce((q, v) => q + (v - m) ** 2, 0) / a.length; };
    const rows = [...Array(N)].map((_, y) => lum.slice(y * N, y * N + N));
    const cols = [...Array(N)].map((_, x) => rows.map((r) => r[x]));
    const r1 = (v) => Math.round(v * 10) / 10;
    return {
      err: gl.getError(), fbo: !!viz.targets && gl.isFramebuffer(viz.targets[0].fb) && gl.isFramebuffer(viz.targets[1].fb),
      mean: r1(lum.reduce((q, v) => q + v, 0) / lum.length), varAll: r1(varOf(lum)),
      varInRows: r1(rows.reduce((q, r) => q + varOf(r), 0) / N), // 0 = waagerechte Streifen
      varInCols: r1(cols.reduce((q, c) => q + varOf(c), 0) / N), // 0 = senkrechte Streifen
      style: viz.style, theme: viz.themeKey || null, q: viz.q, w: W, h: H,
    };
  }
  if (store("debug")) window.__pmx = { viz, vizOpen, vizClose, vizSetStyle, vizApplyTrack, VIZ_STYLES, VIZ_THEMES, store,
    mix: { MIX, state, at, meanOf, loadSource, features, analyzeTracks, keepOrder, optimizeMix, trackFromItem, search, camCost, RECIPE, anchorOptions, autoAnchors, openMixer, render, planAll, planPair, pairEval, evalCand, compose, applyToExisting, writeAll, templateFor, presetName, pool, FX, LOOPS } };

  function vizToggle() {
    viz.open ? vizClose() : vizOpen();
    if (vizBtn) vizBtn.active = viz.open;
  }
  if (Spicetify.Playbar?.Button) {
    vizBtn = new Spicetify.Playbar.Button("Visualizer", VIZ_ICON, vizToggle, false, false);
    vizBtn.element?.setAttribute("aria-label", "Visualizer");
  }
  Spicetify.Player.addEventListener("songchange", () => viz.open && vizSongChange());
  window.PlaylistMixerViz = { toggle: vizToggle, state: viz };

  // ---------------------------------------------------------------------------
  // Musikvideos aus, solange gemixt wird: Spotify spielt bei Songs mit Video sonst
  // das Video, und darin funktionieren Übergänge und die Vorschau nicht.
  // Wieder an nur, wenn der Mixer sie selbst ausgeschaltet hat.
  // ---------------------------------------------------------------------------
  const VIDEO_KEY = "music-video-disabled";
  const mixMetaCache = new Map();
  async function playlistMixOn(uri) {
    const hit = mixMetaCache.get(uri);
    if (hit && Date.now() - hit.t < 60000) return hit.on;
    const md = await safe(() => P.PlaylistAPI.getMetadata(uri));
    const on = md?.formatListData?.attributes?.mix === "true";
    mixMetaCache.set(uri, { on, t: Date.now() });
    return on;
  }
  let videoBusy = false;
  async function syncMusicVideos() {
    if (videoBusy || !P.ProductStateAPI?.setValues) return;
    videoBusy = true;
    try {
      const st = P.PlayerAPI?.getState?.();
      const ctx = st?.context;
      let mixing = ctx?.metadata?.mix === "true";
      const pv = MIX.getTransitionPreviewState?.()?.status;
      if (!mixing) mixing = !!pv && pv !== "idle";
      if (!mixing) { const pg = playlistFromPath(); if (pg) mixing = await playlistMixOn(pg); } // Mix-Ansicht: Vorschau braucht es auch
      const cur = (await P.ProductStateAPI.getValues())?.[VIDEO_KEY];
      if (mixing && cur !== "1") {
        await P.ProductStateAPI.setValues({ [VIDEO_KEY]: "1" });
        store("videosOffByMixer", true);
      } else if (!mixing && cur === "1" && store("videosOffByMixer")) {
        await P.ProductStateAPI.setValues({ [VIDEO_KEY]: "0" });
        store("videosOffByMixer", false);
      }
    } catch (e) {
      console.warn("[PlaylistMixer] Musikvideos", e);
    }
    videoBusy = false;
  }
  Spicetify.Player.addEventListener("songchange", () => syncMusicVideos());
  Spicetify.Player.addEventListener("onplaypause", () => syncMusicVideos());
  P.History?.listen?.(() => setTimeout(syncMusicVideos, 300));
  setInterval(syncMusicVideos, 15000);
  setTimeout(syncMusicVideos, 3000);

  // ---------------------------------------------------------------------------
  // Einbindung in Spotify: eigene Seite, Button auf Playlist-Seiten, Rechtsklick-Menüs
  // ---------------------------------------------------------------------------
  let pageMode = false;
  const hasPage = () => (Spicetify.Config?.custom_apps || []).includes("playlist-mixer");
  const MIXER_ICON = `<svg role="img" height="16" width="16" viewBox="0 0 24 24" fill="currentColor"><path d="M4 3h2v8H4zm0 12h2v6H4zm-2-3h6v2H2zm9-9h2v4h-2zm0 8h2v10h-2zm-2-3h6v2H9zm9-5h2v12h-2zm0 15h2v3h-2zm-2-3h6v2h-6z"/></svg>`;

  function makeRoot(page) {
    root = document.createElement("div");
    root.className = "pmx" + (page ? " page" : "");
    root.addEventListener("click", (e) => e.stopPropagation());
  }
  function openModal() {
    pageMode = false;
    makeRoot(false);
    render();
    Spicetify.PopupModal.display({ title: "Playlist Mixer", content: root, isLarge: true });
  }
  // öffnet den Mixer – als eigene Seite (falls installiert), sonst als Fenster
  function openMixer(opts = {}) {
    if (hasPage()) {
      if (pageMode && root?.isConnected) applyOpen(opts);
      else {
        state.pendingOpen = opts;
        P.History.push("/playlist-mixer");
      }
    } else {
      openModal();
      applyOpen(opts);
    }
  }
  const open = () => openMixer((store("pending") || []).length ? { mode: "pending" } : {});

  async function applyOpen(o = {}) {
    if (!o.mode) return render();
    state.step = "setup";
    state.mode = o.mode;
    if (o.mode === "new" && o.seed && !state.seeds.some((s) => s.uri === o.seed.uri)) state.seeds.push(o.seed);
    if (o.mode !== "existing" || !o.playlist) return render();
    if (o.target) state.target = o.target;
    setBusy("Lade Playlist und prüfe die vorhandenen Übergänge …");
    try {
      state.ownLists = await ownPlaylists(); // aktuell halten (auch für gerade erstellte Playlists)
      await loadSource(o.playlist);
      if (!state.ownLists.some((l) => l.uri === o.playlist)) state.target = "copy"; // fremde Playlist: nur als Kopie
      if (o.action === "suggest") {
        state.busy = "Suche passende Songs für diese Playlist …";
        render();
        state.songSugg = await suggestForPlaylist(workingTracks());
      }
    } catch (e) {
      console.error(e);
      notify("Playlist konnte nicht geladen werden: " + e.message, true);
    }
    setBusy("");
  }

  window.PlaylistMixer = {
    mount(el) {
      el.innerHTML = `<div class="pmx-head">${MIXER_ICON.replace('height="16" width="16"', 'height="32" width="32"')}<div><h1>Playlist Mixer</h1>
        <div class="pmx-sub">Playlists erstellen, wie ein DJ mixen und aktuell halten</div></div></div>`;
      pageMode = true;
      makeRoot(true);
      el.appendChild(root);
      const o = state.pendingOpen;
      state.pendingOpen = null;
      if (o) applyOpen(o);
      else render();
    },
    unmount() {
      if (pageMode) { root = null; pageMode = false; }
    },
    open: openMixer,
  };

  // Eigener Button oben nur, wenn die Seite nicht installiert ist (sonst zeigt Spotify schon deren Symbol)
  const topBtn = hasPage() ? null : new Spicetify.Topbar.Button("Playlist Mixer", MIXER_ICON, open);
  // Zähler für gefundene neue Songs am Symbol der Seite bzw. am Button
  function updateBadge() {
    const n = (store("pending") || []).length;
    if (topBtn) try { topBtn.label = n ? `Playlist Mixer – ${n} neue Songs` : "Playlist Mixer"; } catch {}
    const els = topBtn?.element ? [topBtn.element] : [...document.querySelectorAll('a[href="/playlist-mixer"], [aria-label="Playlist Mixer"], [aria-label^="Playlist Mixer –"]')].filter((e) => !e.closest(".pmx-page"));
    for (const el of els) {
      el.classList.add("pmx-top");
      el.dataset.pmxCount = n ? String(n) : "";
      el.title = n ? `Playlist Mixer – ${n} neue Songs` : "Playlist Mixer";
    }
  }
  updateBadge();
  setInterval(updateBadge, 30000);

  // Button auf Playlist-Seiten neben Shuffle & Co.
  function playlistFromPath() {
    const m = P.History.location?.pathname?.match(/^\/playlist\/([A-Za-z0-9]+)/);
    return m ? "spotify:playlist:" + m[1] : null;
  }
  function injectBarButton() {
    if (!playlistFromPath()) return;
    const slot = document.querySelector('[data-testid="action-bar-row-actions"]');
    if (!slot || slot.querySelector(".pmx-bar-btn")) return;
    const tpl = slot.querySelector("button");
    const b = document.createElement("button");
    b.className = (tpl?.className || "") + " pmx-bar-btn";
    b.setAttribute("aria-label", "Im Playlist Mixer öffnen");
    b.title = "Playlist Mixer: Übergänge verbessern, neu sortieren, Songs hinzufügen";
    const wrap = tpl?.querySelector("span")?.className || "";
    b.innerHTML = `<span class="${esc(wrap)}" aria-hidden="true">${MIXER_ICON.replace('height="16" width="16"', 'height="24" width="24"')}</span>`;
    b.addEventListener("click", () => {
      const uri = playlistFromPath();
      if (uri) openMixer({ mode: "existing", playlist: uri, target: "keep" });
    });
    slot.appendChild(b);
  }
  let barTimer;
  new MutationObserver(() => { clearTimeout(barTimer); barTimer = setTimeout(() => { injectBarButton(); updateBadge(); safe(async () => injectMixUI()); }, 200); }).observe(document.body, { childList: true, subtree: true });

  // Rechtsklick-Menüs
  safe(async () => (state.ownLists = await ownPlaylists()));
  if (Spicetify.ContextMenu?.Item) {
    const { Item, SubMenu } = Spicetify.ContextMenu;
    const one = (uris, kind) => uris.length === 1 && uris[0].startsWith(`spotify:${kind}:`);
    const own = (uri) => !!state.ownLists?.some((l) => l.uri === uri);
    const watched = (uri) => !!(store("watches") || {})[uri];
    const icon = "playlist";
    const plItems = [
      new Item("Übergänge verbessern", ([u]) => openMixer({ mode: "existing", playlist: u, target: "keep" }), ([u]) => own(u)),
      new Item("Neu sortieren & mixen", ([u]) => openMixer({ mode: "existing", playlist: u, target: own(u) ? "inplace" : "copy" })),
      new Item("Passende Songs hinzufügen", ([u]) => openMixer({ mode: "existing", playlist: u, target: "keep", action: "suggest" }), ([u]) => own(u)),
      new Item("Neue Songs der Künstler vorschlagen", ([u]) => {
        const name = state.ownLists?.find((l) => l.uri === u)?.name || "Playlist";
        setWatch(u, name, "ask");
        notify(`„${name}“ wird beobachtet – neue passende Songs erscheinen im Playlist Mixer.`);
        setTimeout(() => safe(() => checkWatches().then(updateBadge)), 2000);
      }, ([u]) => own(u) && !watched(u)),
      new Item("Beobachtung beenden", ([u]) => { setWatch(u, "", "off"); notify("Beobachtung beendet."); }, ([u]) => watched(u)),
    ];
    new SubMenu("Playlist Mixer", plItems, (uris) => one(uris, "playlist")).register();

    new Item("Playlist Mixer: neue Playlist mit diesem Künstler", async ([u]) => {
      const info = await artistInfo(u);
      openMixer({ mode: "new", seed: { type: "artist", uri: u, id: idOf(u), name: info.name || "Künstler", sub: "Künstler", image: info.image } });
    }, (uris) => one(uris, "artist"), icon).register();

    new Item("Playlist Mixer: neue Playlist aus diesem Song", async ([u]) => {
      const r = await safe(() => G.Request(G.Definitions.getTrack, { uri: u }));
      const t = r?.data?.trackUnion;
      const artists = artistsFromGql(t);
      openMixer({ mode: "new", seed: { type: "track", uri: u, id: idOf(u), name: t?.name || "Song", sub: artists.map((a) => a.name).join(", "), artists, image: t?.albumOfTrack?.coverArt?.sources?.[0]?.url || "" } });
    }, (uris) => one(uris, "track"), icon).register();
  }
})();
