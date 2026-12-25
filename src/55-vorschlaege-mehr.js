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

