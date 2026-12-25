import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { joined } from "../tools/build.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const built = read("playlistMixer.js");

test("playlistMixer.js ist gültiges JavaScript", () => {
  new vm.Script(built, { filename: "playlistMixer.js" });
});

test("playlistMixer.js passt zu src/", () => {
  assert.ok(built === joined(), "bitte `npm run build` ausführen");
});


test("track seeds preserve Spotify artists through conversion and diversity selection", () => {
  const kernel = read("src/00-kern.js");
  const gqlStart = kernel.indexOf("  function artistsFromGql(t) {");
  const gqlEnd = kernel.indexOf("\n\n  function trackFromGql", gqlStart);
  assert.ok(gqlStart >= 0 && gqlEnd > gqlStart, "production Spotify artist mapper not found");
  const gqlSandbox = {};
  vm.runInNewContext(`${kernel.slice(gqlStart, gqlEnd)}; globalThis.artistsFromGql = artistsFromGql;`, gqlSandbox);
  const artistsFromGql = gqlSandbox.artistsFromGql;
  assert.deepEqual(JSON.parse(JSON.stringify(artistsFromGql({ artists: { items: [
    { profile: { name: "Tyler, The Creator" }, uri: "spotify:artist:tyler" },
    { profile: { name: "The Weeknd" }, uri: "spotify:artist:weeknd" },
  ] } }))), [
    { name: "Tyler, The Creator", uri: "spotify:artist:tyler" },
    { name: "The Weeknd", uri: "spotify:artist:weeknd" },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(artistsFromGql({ artists: { items: [] }, firstArtist: { items: [{ profile: { name: "Fallback Artist" }, uri: "spotify:artist:fallback" }] } }))), [
    { name: "Fallback Artist", uri: "spotify:artist:fallback" },
  ]);
  assert.deepEqual(Array.from(artistsFromGql({})), []);

  const suggestion = read("src/20-vorschlaege.js");
  const helperStart = suggestion.indexOf("  const MAX_PER_ARTIST = 3;");
  const helperEnd = suggestion.indexOf("\n\n  async function collectCandidates", helperStart);
  const pickStart = suggestion.indexOf("  function pickDiverse(");
  const pickEnd = suggestion.length;
  assert.ok(helperStart >= 0 && helperEnd > helperStart && pickStart > helperEnd && pickEnd > pickStart, "production seed/diversity helpers not found");
  const sandbox = {};
  vm.runInNewContext(`${suggestion.slice(helperStart, helperEnd)}\n${suggestion.slice(pickStart, pickEnd)}; globalThis.helpers = { seedTrackToTrack, seedTrackArtists, pickDiverse };`, sandbox);
  const { seedTrackToTrack, seedTrackArtists, pickDiverse } = sandbox.helpers;

  const seed = { type: "track", uri: "spotify:track:seed", id: "seed", name: "Seed", sub: "Tyler, The Creator, The Weeknd", artists: [
    { name: "Tyler, The Creator", uri: "spotify:artist:tyler" },
    { name: "The Weeknd", uri: "spotify:artist:weeknd" },
  ] };
  const track = JSON.parse(JSON.stringify(seedTrackToTrack(seed)));
  assert.deepEqual(track.artists, seed.artists);
  assert.deepEqual(Array.from(seedTrackArtists(seed)), ["Tyler, The Creator", "The Weeknd"]);
  assert.deepEqual(JSON.parse(JSON.stringify(seedTrackToTrack({ ...seed, artists: [] }).artists)), [{ name: seed.sub }]);
  assert.deepEqual(JSON.parse(JSON.stringify(seedTrackToTrack({ ...seed, artists: undefined, sub: "" }).artists)), []);
  assert.deepEqual(JSON.parse(JSON.stringify(seedTrackToTrack({ ...seed, artists: undefined, sub: "Old One, Old Two" }).artists)), [{ name: "Old One, Old Two" }]);

  const pick = (track, uri) => ({ track, uri });
  const candidate = pick({ artists: [{ name: "Tyler, The Creator" }] }, "spotify:track:candidate");
  const chosen = pickDiverse([candidate], 1, [{ track, uri: seed.uri }], 3, [{ name: "tyler, the creator", want: 1 }]);
  assert.equal(chosen.picked.length, 1);
  assert.equal(chosen.picked[0].uri, candidate.uri);
  assert.equal(chosen.short.length, 0);

  const limited = pickDiverse([candidate], 1, [{ track, uri: seed.uri }], 1, []);
  assert.equal(limited.picked.length, 0);

  assert.match(read("src/70-oberflaeche.js"), /sub: t\.artists\.map\(\(a\) => a\.name\)\.join\(", "\), artists: t\.artists/);
  assert.match(read("src/95-start.js"), /const artists = artistsFromGql\(t\)/);
  assert.match(read("src/95-start.js"), /sub: artists\.map\(\(a\) => a\.name\)\.join\(", "\), artists,/);
});
test("keine lokalen Zusatzdienste in den ausgelieferten Dateien", () => {
  const banned = [/8790/, /8791/, /8792/, /yt-dlp/i, /youtube/i, /\bMIX_NET\s*=/];
  const shipped = ["playlistMixer.js", "install.ps1", "uninstall.ps1", "CustomApps/playlist-mixer/index.js",
    ...fs.readdirSync(path.join(ROOT, "src")).map((f) => "src/" + f)];
  for (const file of shipped) for (const re of banned) assert.doesNotMatch(read(file), re, `${file}: ${re}`);
});

test("Formular-Beschriftungen sind mit ihren Feldern verbunden", () => {
  for (const file of ["src/60-mix-ansicht.js", "src/70-oberflaeche.js"]) {
    const html = read(file);
    const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
    for (const [, attrs] of html.matchAll(/<label\b([^>]*)>/g)) {
      const target = attrs.match(/\bfor="([^"]+)"/)?.[1];
      if (target) {
        assert.ok(ids.has(target), `${file}: label for="${target}" ohne Feld mit dieser id`);
      } else {
        // Gruppen-Überschrift: braucht eine id, auf die aria-labelledby der Gruppe zeigt
        const id = attrs.match(/\bid="([^"]+)"/)?.[1];
        assert.ok(id && html.includes(`aria-labelledby="${id}"`), `${file}: label ohne for: <label${attrs}>`);
      }
    }
  }
  const mix = read("src/60-mix-ansicht.js");
  for (const attr of ["data-play-sugg", "data-pplay"]) {
    assert.match(mix, new RegExp(`<button[^>]*${attr}="[^"]*"[^>]*aria-label="Anhören"`), `${attr} ohne aria-label`);
  }
});

// Lädt den Teil der Erweiterung bis einschließlich Planer (alles vor dem Schreiben der Playlists)
// in eine eigene Umgebung mit nachgebautem Spotify.
async function loadPlanner({ runTimers = false } = {}) {
  const marker = built.indexOf("Playlist anlegen und Übergänge schreiben");
  assert.ok(marker > 0, "Abschnitts-Überschrift nicht gefunden");
  const cut = built.lastIndexOf("  // ------", marker);
  const code = built.slice(0, cut) + "\n  globalThis.__planner = { buildAnalysis, planPair, optimizeMix, arcCost, songKey, shapeVolume, curveAt, KIND, pbFields, bytes: (...values) => new Uint8Array(values) };\n})();";
  const empty = async () => null;
  const Spicetify = {
    Player: {}, PopupModal: {}, Topbar: {}, GraphQL: { Definitions: {} },
    Platform: {
      PlaylistAPI: {},
      PlaylistMixingAPI: new Proxy({}, { get: () => empty }),
    },
  };
  const ctx = vm.createContext({
    window: { Spicetify }, Spicetify, console: { log() {}, warn() {}, error() {} },
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout: runTimers ? setTimeout : () => 0,
    clearTimeout: runTimers ? clearTimeout : () => {},
    setInterval: () => 0, clearInterval() {},
  });
  vm.runInContext(code, ctx);
  assert.ok(ctx.__planner, "Planer wurde nicht geladen");
  return ctx.__planner;
}

test("Song-Schlüssel behalten Titelanfänge, Klammerwörter und Bindestriche", async () => {
  const { songKey } = await loadPlanner();
  const key = (name) => songKey({ name, artists: [{ name: "Test Artist" }] });
  for (const [a, b] of [
    ["(First Intro) Sunrise", "(Other Intro) Sunset"],
    ["[Opening]", "[Closing]"],
    ["Non-Stop", "Non-Violent"],
    ["Theme (Early) Continues", "Theme (Late) Continues"],
  ]) {
    assert.notEqual(key(a), key(b), `${a} / ${b}`);
  }
});

test("Song-Schlüssel ignorieren Versionssuffixe, nicht den Künstler", async () => {
  const { songKey } = await loadPlanner();
  const key = (name, artist = "Test Artist") => songKey({ name, artists: [{ name: artist }] });
  for (const title of [
    "Hello - Remastered 2011",
    "Hello (Live)",
    "Hello [Live]",
    "Hello (Live) - Remastered 2011",
    "Hello (Live) [Remastered 2011]",
  ]) {
    assert.equal(key(title), key("Hello"), title);
  }
  assert.equal(key("[Opening] (Live) - Remastered"), key("[Opening]"));
  assert.notEqual(key("[Opening] (Live) - Remastered"), key(""));
  assert.notEqual(key("Hello"), key("Hello", "Other Artist"));
});

// Synthetic feature metadata only: zero seconds skips the randomized search phase.
test("optimizeMix preserves every track, ordered blocks and pinned positions", async () => {
  const { optimizeMix } = await loadPlanner({ runTimers: true });
  const tracks = [0.2, 0.9, 0.3, 0.8, 0.5, 0.6].map((energy, id) => ({
    id, artists: [{ name: "artist" + id }], feat: { energy },
  }));
  const out = await optimizeMix(tracks, 0, undefined, {
    blocks: [[0, 1], [2], [3], [4], [5]],
    pinned: new Map([[5, 0]]),
  });
  const ids = Array.from(out, (t) => t.id);
  assert.deepEqual([...ids].sort((a, b) => a - b), tracks.map((t) => t.id));
  assert.equal(ids[0], 5);
  assert.equal(ids.indexOf(1), ids.indexOf(0) + 1);
});

test("optimizeMix respects a block whose order differs from the input", async () => {
  const { optimizeMix } = await loadPlanner({ runTimers: true });
  const tracks = [0.2, 0.9, 0.3, 0.8, 0.5, 0.6].map((energy, id) => ({
    id, artists: [{ name: "artist" + id }], feat: { energy },
  }));
  const out = await optimizeMix(tracks, 0, undefined, {
    blocks: [[0], [3, 1], [2], [4], [5]],
    pinned: new Map([[5, 0]]),
  });
  const ids = Array.from(out, (t) => t.id);
  assert.deepEqual([...ids].sort((a, b) => a - b), tracks.map((t) => t.id));
  assert.equal(ids[0], 5);
  assert.equal(ids.indexOf(1), ids.indexOf(3) + 1);
});

test("optimizeMix separates same-artist tracks when all other costs tie", async () => {
  const { optimizeMix, arcCost } = await loadPlanner({ runTimers: true });
  const tracks = ["same", "same", "other"].map((name, id) => ({
    id, artists: [{ name }], feat: { energy: 0.5 },
  }));
  const [a, b, c] = tracks;
  // Equal energies isolate the penalty for an adjacent pair by the same artist.
  assert.equal(arcCost([a, b, c]), arcCost([a, c, b]) + 1.5);
  const out = await optimizeMix(tracks, 0);
  const ids = Array.from(out, (t) => t.id);
  assert.deepEqual([...ids].sort((a, b) => a - b), [0, 1, 2]);
  assert.equal(ids[1], 2);
});

// künstliches Lied: gleichmäßiges Raster, ruhiges Intro und Outro, kein Gesang
function song(planner, name, bpm, dur = 200, extra = {}) {
  const { buildAnalysis, KIND } = planner;
  const beat = 60 / bpm, beats = [];
  for (let i = 0; i * beat < dur - 1; i++) beats.push({ time: i * beat, value: (i % 4) + 1 });
  const n = Math.round(dur / 0.02);
  const wave = (level) => Array.from({ length: n }, (_, i) => {
    const t = i * 0.02;
    return level * (t < 20 || t > dur - 30 ? 0.4 : 1);
  });
  const track = { uri: "spotify:track:" + name, name, duration: dur, feat: { energy: 0.6, bpm } };
  track.ana = buildAnalysis(track, {
    [KIND.BEATS]: { beats },
    [KIND.ATTR]: { bpm, key: { camelotKey: { value: "8A" } } },
    [KIND.WAVE]: { sampleWindowSizeMs: 20, lows: wave(0.7), mids: wave(0.6), highs: wave(0.5) },
    ...extra,
  });
  assert.ok(track.ana.ok, "künstliche Analyse unbrauchbar");
  return track;
}

test("truncated vocal and transition blocks do not abort track analysis", async () => {
  const planner = await loadPlanner();
  const { bytes, KIND } = planner;
  const track = song(planner, "truncated", 120, 200, {
    [KIND.VOCALS]: bytes(0x0d, 0x00),
    [KIND.POINTS]: bytes(0x0a, 0x02, 0x0d, 0x00),
  });
  assert.ok(track.ana.ok);
  assert.ok(!track.ana.hasVoc);
  assert.ok(track.ana.voc.every((v) => v === 0));
  assert.equal(track.ana.points.length, 0);
});

test("complete protobuf fields survive an incomplete final field", async () => {
  const { pbFields, bytes } = await loadPlanner();
  const values = (data) => Array.from(pbFields(data), ({ f, v }) => [f, v]);
  for (const tail of [
    [0x80], // unterminated key
    [0x10, 0x80], // unterminated varint value
    [0x11, 0x00], // truncated fixed64
    [0x15, 0x00], // truncated fixed32
    [0x12, 0x80], // unterminated length
    [0x12, 0x03, 0x00], // truncated payload
  ]) {
    assert.deepEqual(values(bytes(0x08, 0x96, 0x01, ...tail)), [[1, 150]], String(tail));
  }
  // Backing buffer contains more bytes than this view: they are not part of the field.
  assert.deepEqual(values(bytes(0x0d, 0x00, 0x00, 0x00, 0x00).subarray(0, 2)), []);
});

test("valid vocal and transition metadata stays usable", async () => {
  const planner = await loadPlanner();
  const { bytes, KIND, pbFields } = planner;
  assert.deepEqual(Array.from(pbFields(bytes(0x08, 0x96, 0x01)), ({ f, v }) => [f, v]), [[1, 150]]);
  const fixed = bytes(0x09, 0, 0, 0, 0, 0, 0, 0xf0, 0x3f, 0x15, 0, 0, 0, 0x40);
  assert.deepEqual(Array.from(pbFields(fixed), ({ f, v }) => [f, v]), [[1, 1], [2, 2]]);
  const track = song(planner, "valid", 120, 200, {
    [KIND.VOCALS]: bytes(0x08, 0x64, 0x20, 0x0a, 0x2a, 0x02, 50, 100),
    [KIND.POINTS]: bytes(0x0a, 0x06, 0x08, 1, 0x10, 100, 0x18, 2),
  });
  assert.ok(track.ana.hasVoc);
  assert.ok(track.ana.voc.some((v) => v > 0));
  assert.deepEqual(Array.from(track.ana.points, ({ type, t, w }) => [type, t, w]), [[1, 0.1, 2]]);
});

test("zwei tempogleiche Lieder: Übergang im Takt", async () => {
  const planner = await loadPlanner();
  const a = song(planner, "a", 120), b = song(planner, "b", 120);
  const p = await planner.planPair(a, b);
  assert.equal(p.beat, true);
  assert.ok(p.cand, "kein Kandidat gefunden");
  assert.ok([4, 8, 16, 32].includes(p.cand.bars), "Länge in Takten: " + p.cand.bars);
  assert.ok(Math.abs(p.cand.D - p.cand.bars * a.ana.barLen) < 1e-6);
});

test("stark verschiedene Tempi: Übergang ohne Takt", async () => {
  const planner = await loadPlanner();
  const p = await planner.planPair(song(planner, "a", 90), song(planner, "b", 140));
  assert.equal(p.beat, false);
  assert.ok(p.cand, "kein Kandidat gefunden");
  assert.ok(p.cand.D <= 8, "Sekunden: " + p.cand.D);
});

function vocalTransition(shapeVolume, { singing = true, incomingEnd = 1 } = {}) {
  const fade = (from, to) => ({
    curves: [{ start: 0, end: 1, points: [{ x: 0, y: from }, { x: 1, y: to }] }],
  });
  const a = { barLen: 2, voc: new Float32Array(301) };
  const b = { barLen: 2, voc: new Float32Array(201) };
  if (singing) a.voc.fill(1, 140, 241); // Gesang von 14 bis 24 s, bei 0,1 s pro Probe
  return shapeVolume(fade(1, 0), fade(0, incomingEnd), { D: 20, sA: 10, sB: 0, speedB: 1 }, a, b);
}

test("beim Sologesang wird das ausblendende Lied lauter und das andere leiser", async () => {
  const { shapeVolume, curveAt } = await loadPlanner();
  const result = vocalTransition(shapeVolume);
  assert.equal(result.count, 1);
  // Bei einem Viertel der Überblendung läge die Vorlage bei 0,75 bzw. 0,25.
  assert.ok(Math.abs(curveAt(result.out, 0.25) - 0.90) < 0.01);
  const incoming = curveAt(result.in, 0.25);
  assert.ok(incoming > 0 && incoming < 0.25);
  for (const curve of [result.out, result.in]) {
    for (const segment of curve.curves) {
      for (const { y } of segment.points) assert.ok(y >= 0 && y <= 1, `Lautstärke: ${y}`);
    }
  }
});

test("ohne Gesang wird die Lautstärkekurve nicht angepasst", async () => {
  const { shapeVolume } = await loadPlanner();
  assert.equal(vocalTransition(shapeVolume, { singing: false }), null);
});

test("eine unbekannte Lautstärkeskala wird auch bei Gesang nicht angepasst", async () => {
  const { shapeVolume } = await loadPlanner();
  assert.equal(vocalTransition(shapeVolume, { incomingEnd: 2 }), null);
});

test("lyric events only match whole words and long-keyword prefixes", () => {
  const ctx = vm.createContext({});
  vm.runInContext(read("src/80-viz-kern.js") + "\nglobalThis.ev = lyricEvents;", ctx);
  const ev = (line) => JSON.parse(JSON.stringify(ctx.ev(line)));
  assert.deepEqual(ev("I heard your voice"), { fx: [], mood: 0 });
  assert.deepEqual(ev("Waiting for the train"), { fx: [], mood: 0 });
  assert.deepEqual(ev("I'm totally yours"), { fx: [], mood: 0 });
  assert.deepEqual(ev("One shot"), { fx: ["flash"], mood: 0 });
  assert.deepEqual(ev("ice and rain"), { fx: ["cool"], mood: 0 });
  assert.deepEqual(ev("my heart is on fire"), { fx: ["warm"], mood: 0 });
  assert.deepEqual(ev("tears and Sonnenschein"), { fx: ["cool", "warm"], mood: 0 });
  assert.deepEqual(ev("Counting stars"), { fx: ["sky"], mood: 0 });
  assert.deepEqual(ev("We keep burning"), { fx: ["warm"], mood: 0 });
  assert.deepEqual(ev("Ich muss weinen"), { fx: ["cool"], mood: 0 });
  assert.deepEqual(ev("I'm flying"), { fx: ["sky"], mood: 0 });
  assert.deepEqual(ev("Wir lachen"), { fx: [], mood: 0.5 });
  assert.deepEqual(ev("start the hotel"), { fx: [], mood: 0 });
});

// Suchfeld mit falschem Eingabefeld und einer Suche, deren Antwort erst mit answer() kommt.
function searchBox() {
  const src = read("src/50-beobachten.js");
  const timers = [], handlers = {};
  let finish;
  const input = { value: "", addEventListener: (type, fn) => (handlers[type] = fn) };
  const drop = { innerHTML: "", querySelectorAll: () => [] };
  const ctx = vm.createContext({
    esc: String, safe: (fn) => fn(), search: () => new Promise((resolve) => (finish = resolve)),
    setTimeout: (fn) => timers.push(fn), clearTimeout: (id) => { if (id) timers[id - 1] = null; },
    document: { activeElement: input },
  });
  vm.runInContext(src.slice(src.indexOf("  function bindSongArtistSearch")) + "\nglobalThis.bind = bindSongArtistSearch;", ctx);
  ctx.bind(input, drop, () => {});
  return {
    drop,
    type: (value) => { input.value = value; handlers.input(); },
    press: (key) => handlers.keydown({ key, preventDefault() {} }),
    leave: () => { ctx.document.activeElement = null; handlers.blur(); },
    runTimers: () => timers.splice(0).forEach((fn) => fn?.()),
    answer: async () => {
      finish({ tracks: [{ name: "Hello", image: "", artists: [{ name: "X" }] }], artists: [] });
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

test("search results open the dropdown while the query is still there", async () => {
  const box = searchBox();
  box.type("hello");
  box.runTimers();
  await box.answer();
  assert.match(box.drop.innerHTML, /Hello/);
});

for (const [name, close] of [
  ["clearing the field", (box) => box.type("")],
  ["shortening the query to one character", (box) => box.type("h")],
  ["Escape", (box) => box.press("Escape")],
  ["leaving the field", (box) => { box.leave(); box.runTimers(); }],
]) {
  test(`a late search answer keeps the dropdown closed after ${name}`, async () => {
    const box = searchBox();
    box.type("hello");
    box.runTimers();
    close(box);
    await box.answer();
    assert.equal(box.drop.innerHTML, "");
  });
}

test("vizDetectTheme detects short words in hyphenated names without breaking multi-word or substring rules", () => {
  const ctx = vm.createContext({});
  vm.runInContext(`${read("src/80-viz-kern.js")}\nglobalThis.vizDetectTheme = vizDetectTheme; globalThis.vizThemeCount = vizThemeCount;`, ctx);
  assert.equal(ctx.vizDetectTheme([{ text: "Deutsch-Rap", w: 3, cap: 2 }]), "stadt");
  assert.equal(ctx.vizDetectTheme([{ text: "Love-Songs", w: 3, cap: 2 }]), "liebe");
  assert.equal(ctx.vizDetectTheme([{ text: "80s-Hits", w: 3, cap: 2 }]), "retro");
  assert.equal(ctx.vizDetectTheme([{ text: "lo-fi beats", w: 3, cap: 2 }]), "chill");
  assert.equal(ctx.vizDetectTheme([{ text: "hip hop mix", w: 3, cap: 2 }]), "stadt");
  assert.equal(ctx.vizThemeCount("season", ["sea"]), 0);
});

test("Mix buttons use adjacent playlist rows even when some entries are not tracks", async () => {
  const kernel = read("src/00-kern.js");
  const trackFromItem = kernel.slice(kernel.indexOf("  function trackFromItem"), kernel.indexOf("  async function search("));
  const items = ["track:A", "local:x", "track:B", "track:C", "episode:y", "track:D", "track:E"]
    .map((id) => ({ uid: id, name: id, uri: "spotify:" + id }));
  let row = 0, click;
  const calls = [];
  const grid = { querySelectorAll: () => items.map((_, i) => ({
    getAttribute: () => String(i + 2), getBoundingClientRect: () => ({ bottom: i * 50 }),
  })) };
  const button = {
    closest: () => grid, getBoundingClientRect: () => ({ top: row * 50 - 5, height: 10 }),
    addEventListener: (_, handler) => { click = handler; },
  };
  const play = { parentElement: { querySelector: () => null }, insertAdjacentElement() {} };
  const ctx = vm.createContext({
    console, idOf: (uri) => uri.split(":").pop(), img: () => "", RECIPE: "recipe",
    state: { ownLists: [{ uri: "playlist" }] }, playlistFromPath: () => "playlist", notify() {},
    document: { createElement: () => button, querySelectorAll: (q) => q.includes("abspielen") ? [play] : [] },
    P: { PlaylistAPI: { getContents: async () => ({ items }) } },
  });
  vm.runInContext(trackFromItem + read("src/40-playlists.js") + read("src/60-mix-ansicht.js"), ctx);
  ctx.improveTransition = async (_, a, b) => { calls.push([a.uid, b.uid]); return "ok"; };
  ctx.injectMixUI();
  for (; row < items.length; row++) await click({ stopPropagation() {} });
  assert.deepEqual(calls, [["track:B", "track:C"], ["track:D", "track:E"]]);
});

test("switching playlists resets seen suggestions while reloading the same playlist preserves them", async () => {
  const song = (uri, artist) => ({ uri, name: uri, artists: [{ uri: artist, name: artist }] });
  const state = {};
  const ctx = vm.createContext({
    console,
    state,
    store: () => null,
    safe: async (f) => { try { return await f(); } catch { return null; } },
    songKey: (t) => t.name,
    pool: async (a, _n, f) => { for (const x of a) await f(x); },
    features: async () => {},
    radioTracks: async () => [],
    artistInfo: async () => ({ related: [], top: [song("hit 1", "Band X"), song("hit 2", "Band X")] }),
    P: { PlaylistAPI: { getContents: async () => ({ items: [] }), getMetadata: async () => ({ name: "p" }) } },
  });
  vm.runInContext(
    `${read("src/20-vorschlaege.js")}\n${read("src/40-playlists.js")}\n${read("src/55-vorschlaege-mehr.js")}\nglobalThis.suggest = suggestForPlaylistMode; globalThis.load = loadSource;`,
    ctx,
  );

  await ctx.load("playlist A");
  const tracksA = [song("playlist A own song", "Band X")];
  const firstA = await ctx.suggest(tracksA, "similar");
  assert.deepEqual(Array.from(firstA, (c) => c.track.uri).sort(), ["hit 1", "hit 2"]);
  state.suggSeenKeys.add("playlist A own song");

  // Reloading the same playlist (e.g. after adding/removing a song) keeps seen tracks hidden.
  await ctx.load("playlist A");
  const secondA = await ctx.suggest(tracksA, "similar");
  assert.deepEqual(Array.from(secondA), []);
  assert.equal(state.suggSeenKeys.has("playlist A own song"), true);

  // Reopening the same playlist after state.src is cleared (e.g. after saving edits) keeps seen tracks hidden.
  state.src = null;
  await ctx.load("playlist A");
  const thirdA = await ctx.suggest(tracksA, "similar");
  assert.deepEqual(Array.from(thirdA), []);
  assert.equal(state.suggSeenKeys.has("playlist A own song"), true);

  // Switching to a different playlist resets both suggSeen and suggSeenKeys.
  await ctx.load("playlist B");
  assert.equal(state.suggSeen.size, 0);
  assert.equal(state.suggSeenKeys.size, 0);
  const firstB = await ctx.suggest([song("playlist B own song", "Band X")], "similar");
  assert.deepEqual(Array.from(firstB, (c) => c.track.uri).sort(), ["hit 1", "hit 2"]);
});


test("genre detection matches Hip-Hop and ignores travel, therapy and salt", () => {
  const src = read("src/55-vorschlaege-mehr.js");
  const start = src.indexOf("const GENRES = [");
  const end = src.indexOf("];", start) + 2;
  const ctx = vm.createContext({});
  vm.runInContext(`${src.slice(start, end)}\nglobalThis.GENRES = GENRES;`, ctx);
  const genre = (name) => ctx.GENRES.find((g) => g.re.test(name))?.key;
  assert.equal(genre("Hip-Hop"), "rap");
  assert.equal(genre("Deutschrap"), "rap");
  assert.equal(genre("Warehouse Techno"), "electronic");
  assert.equal(genre("K-Pop"), "pop");
  assert.equal(genre("Punk Rock"), "rock");
  assert.equal(genre("Soulful"), "soul");
  assert.equal(genre("Travel"), undefined);
  assert.equal(genre("Graveyard"), undefined);
  assert.equal(genre("Therapy"), undefined);
  assert.equal(genre("Salt"), undefined);
});
