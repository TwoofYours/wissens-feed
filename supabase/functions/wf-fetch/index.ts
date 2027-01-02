// Edge Function "wf-fetch": holt neue Wissenskarten aus allen aktiven Quellen (Tabelle wf_sources)
// und schreibt sie in wf_cards. Läuft einmal am Tag per pg_cron (public.run_wf_fetch).
// Geschützt mit dem job_token aus app_config (Header x-job-token), nicht für die App gedacht.
// Modi: {"mode":"run"} alle Quellen · {"mode":"run","only":["idw"]} einzelne Quellen
//       {"mode":"probe","urls":[...]} prüft Adressen (Status, Anfang, gefundene Feed-Links)
//       {"mode":"explain"} schreibt nur fehlende Quiz-Erklärungen · {"mode":"enrich"} ergänzt Beschreibungen der Gutenberg-Bücher
// Nach jedem Lauf bekommen bis zu 40 Quizfragen ohne Erklärung eine kurze Erklärung von Claude Haiku
// (extra.erklaerung) und, wo passend, Bild und Link eines Wikipedia-Artikels (extra.bild, extra.wiki_url).
// Läuft einmal am Tag (pg_cron). Bis zu 40 Quizfragen je Lauf werden erklärt, 4 gleichzeitig.
// Secrets: ANTHROPIC_API_KEY für die Quiz-Erklärungen. Optional NASA_API_KEY (sonst DEMO_KEY mit 30 Abrufen/Stunde).
import { createClient } from "jsr:@supabase/supabase-js@2";
import { XMLParser } from "npm:fast-xml-parser@4.5.0";

const UA = "WissensFeed/1.0 (private Lern-App; https://github.com/TwoofYours/wissens-feed)";
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });

type Source = {
  id: string; name: string; kind: string; url: string | null; fach: string; card_type: string;
  lang: string; license: string | null; evergreen: boolean; per_run: number;
};
type Card = {
  source_id: string; external_url: string; card_type: string; fach: string; lang: string; title: string;
  summary?: string | null; image_url?: string | null; extra?: Record<string, unknown>; license?: string | null;
  attribution?: string | null; published_at?: string | null; event_date?: string | null; evergreen?: boolean;
};

async function get(url: string, asJson = false, ms = 15000) {
  const r = await fetch(url, { headers: { "User-Agent": UA, Accept: asJson ? "application/json" : "*/*" }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`${r.status} bei ${url.slice(0, 120)}`);
  return asJson ? r.json() : r.text();
}

// HTML-Reste aus Anrisstexten entfernen und kürzen
const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function clean(s: unknown, max = 420): string {
  let t = String(s ?? "").replace(/<!\[CDATA\[|\]\]>/g, "").replace(/<[^>]+>/g, " ");
  t = t.replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (m, e) => e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1))) : (ENT[e.toLowerCase()] ?? m));
  t = t.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max).replace(/\s\S*$/, "") + " …" : t;
}
// Text aus einem XML-Knoten; mehrere CDATA-Abschnitte (z. B. bei der ESA) kommen als Liste und werden zusammengesetzt
const text = (v: any): string => v == null ? "" : Array.isArray(v) ? v.map(text).join("") : typeof v === "object" ? String(v["#text"] ?? v["@_href"] ?? "") : String(v);
const arr = <T,>(v: T | T[] | undefined): T[] => v == null ? [] : Array.isArray(v) ? v : [v];
const iso = (v: unknown) => { const d = new Date(String(v ?? "")); return isNaN(+d) ? null : d.toISOString(); };
const pad = (n: number) => String(n).padStart(2, "0");
const shuffle = <T,>(a: T[]) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const base = (s: Source) => ({ source_id: s.id, card_type: s.card_type, fach: s.fach, lang: s.lang, license: s.license, evergreen: s.evergreen });

// ---------- RSS und Atom ----------
const xml = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_", textNodeName: "#text", cdataPropName: "#text", processEntities: true });
async function rss(s: Source): Promise<Card[]> {
  const doc = xml.parse(await get(s.url!));
  const items: any[] = arr(doc?.rss?.channel?.item ?? doc?.feed?.entry ?? doc?.["rdf:RDF"]?.item);
  const cards: Card[] = [];
  for (const it of items.slice(0, s.per_run * 2)) {
    let link = "";
    if (Array.isArray(it.link)) link = text(it.link.find((l: any) => !l["@_rel"] || l["@_rel"] === "alternate") ?? it.link[0]);
    else link = text(it.link) || text(it.guid);
    const title = clean(text(it.title), 200);
    if (!link.startsWith("http") || !title) continue;
    const body = text(it.description) || text(it["media:description"]) || text(it.summary) || text(it["content:encoded"]) || text(it.content);
    const img = it.enclosure?.["@_type"]?.startsWith?.("image") ? it.enclosure["@_url"] :
      arr(it["media:content"])[0]?.["@_url"] ?? arr(it["media:thumbnail"])[0]?.["@_url"] ??
      it["media:group"]?.["media:thumbnail"]?.["@_url"] ??
      (String(it["content:encoded"] ?? body).match(/<img[^>]+src=["']([^"']+)/i)?.[1] ?? null);
    cards.push({ ...base(s), external_url: link.trim(), title, summary: clean(body) || null, image_url: img || null,
      attribution: s.name, published_at: iso(it.pubDate ?? it.published ?? it.updated ?? it["dc:date"]) });
    if (cards.length >= s.per_run) break;
  }
  return cards;
}

// ---------- Wikipedia: „An diesem Tag“ (heute und die nächsten 3 Tage) ----------
async function wikiOnThisDay(s: Source): Promise<Card[]> {
  const cards: Card[] = [];
  for (let k = 0; k < 4; k++) {
    const d = new Date(Date.now() + k * 86400000);
    const mm = pad(d.getUTCMonth() + 1), dd = pad(d.getUTCDate());
    const data = await get(`https://api.wikimedia.org/feed/v1/wikipedia/${s.lang}/onthisday/selected/${mm}/${dd}`, true);
    for (const ev of arr<any>(data.selected).slice(0, s.per_run)) {
      const p = ev.pages?.[0]; const y = Number(ev.year);
      if (!p || !(y >= 1)) continue;
      const page = p.content_urls?.desktop?.page; if (!page) continue;
      cards.push({ ...base(s), external_url: `${page}#an-diesem-tag-${y}-${mm}-${dd}`,
        title: clean(ev.text, 220), summary: clean(p.extract) || null, image_url: p.thumbnail?.source ?? null,
        attribution: "Wikipedia, CC BY-SA 4.0", event_date: `${String(y).padStart(4, "0")}-${mm}-${dd}`,
        extra: { jahr: y, artikel: p.titles?.normalized ?? p.title } });
    }
  }
  return cards;
}

// ---------- Wikipedia: exzellente Artikel als Vorrat (zufälliger Ausschnitt der Kategorie, dann Kurzfassung) ----------
async function wikiFeatured(s: Source): Promise<Card[]> {
  const abc = "ABCDEFGHIJKLMNOPRSTUVWZ"; const start = abc[Math.floor(Math.random() * abc.length)];
  const list = await get(`https://${s.lang}.wikipedia.org/w/api.php?action=query&list=categorymembers&cmtitle=${encodeURIComponent("Kategorie:Wikipedia:Exzellent")}&cmnamespace=0&cmlimit=200&cmstartsortkeyprefix=${start}&format=json`, true);
  const titles = shuffle(arr<any>(list?.query?.categorymembers).map((m) => m.title)).slice(0, s.per_run);
  const cards: Card[] = [];
  for (const t of titles) {
    try {
      const p = await get(`https://${s.lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(t.replace(/ /g, "_"))}`, true);
      const page = p.content_urls?.desktop?.page;
      if (page && p.extract && p.type === "standard") cards.push({ ...base(s), external_url: page, title: p.titles?.normalized ?? p.title,
        summary: clean(p.extract), image_url: p.thumbnail?.source ?? null, attribution: "Wikipedia, CC BY-SA 4.0",
        extra: { art: "Exzellenter Artikel", beschreibung: p.description ?? null } });
    } catch (_) { /* weiter */ }
  }
  return cards;
}

// ---------- NASA: Astronomiebild des Tages (zufällige Tage, Vorrat) ----------
async function apod(s: Source): Promise<Card[]> {
  const key = Deno.env.get("NASA_API_KEY") || "DEMO_KEY";
  const list = await get(`https://api.nasa.gov/planetary/apod?api_key=${key}&count=${s.per_run}&thumbs=true`, true);
  return arr<any>(list).filter((a) => a.title && a.date).map((a) => {
    const [y, m, d] = a.date.split("-");
    return { ...base(s), external_url: `https://apod.nasa.gov/apod/ap${y.slice(2)}${m}${d}.html`, title: clean(a.title, 200),
      summary: clean(a.explanation), image_url: a.media_type === "image" ? a.url : (a.thumbnail_url ?? null),
      attribution: a.copyright ? `© ${clean(a.copyright, 80)}` : "NASA (gemeinfrei)", published_at: iso(a.date),
      license: a.copyright ? "Bild mit Urheberrecht – nur anzeigen mit Link" : "gemeinfrei",
      extra: { medium: a.media_type, video: a.media_type === "video" ? a.url : undefined } } as Card;
  });
}

// ---------- Met Museum: Kunstwerke (nur gemeinfreie, mit Bild) ----------
async function met(s: Source): Promise<Card[]> {
  // Seit 01.10.2026 gilt die Suche v1.1 (seitenweise, höchstens 500 je Abruf); Objekte weiter unter v1/objects
  const themen = ["landscape", "portrait", "flowers", "horse", "ship", "egypt", "armor", "bird", "city", "sea", "map", "mask", "tea", "music"];
  const q = themen[Math.floor(Math.random() * themen.length)];
  const r = await get(`https://collectionapi.metmuseum.org/public/collection/v1.1/search?q=${q}&hasImages=true&limit=200&offset=${Math.floor(Math.random() * 4) * 200}`, true, 20000);
  const ids: number[] = arr<any>(r.objectIDs ?? r.results ?? r.data).map((x) => typeof x === "number" ? x : (x.objectID ?? x.id)).filter(Boolean);
  const cards: Card[] = [];
  for (const id of shuffle([...ids]).slice(0, s.per_run * 3)) {
    try {
      const o = await get(`https://collectionapi.metmuseum.org/public/collection/v1/objects/${id}`, true);
      if (!o.isPublicDomain || !o.primaryImageSmall) continue;
      const wer = [o.artistDisplayName, o.objectDate].filter(Boolean).join(", ");
      cards.push({ ...base(s), external_url: o.objectURL || `https://www.metmuseum.org/art/collection/search/${id}`,
        title: clean(o.title, 200), summary: [wer, o.medium, o.department].filter(Boolean).join(" · ") || null,
        image_url: o.primaryImageSmall, attribution: "The Metropolitan Museum of Art, CC0",
        extra: { kuenstler: o.artistDisplayName || null, datum: o.objectDate || null, kultur: o.culture || null } });
      if (cards.length >= s.per_run) break;
    } catch (_) { /* weiter */ }
  }
  return cards;
}

// ---------- Open Trivia: Quizfragen (Allgemeinwissen, Wissenschaft, Erdkunde, Geschichte) ----------
async function trivia(s: Source): Promise<Card[]> {
  const kat: Record<number, string> = { 9: "Allgemeinwissen", 17: "Wissenschaft", 22: "Erdkunde", 23: "Geschichte" };
  const cards: Card[] = [];
  for (const c of Object.keys(kat).map(Number)) {
    const r = await get(`https://opentdb.com/api.php?amount=${Math.max(2, Math.ceil(s.per_run / 4))}&category=${c}&type=multiple&encode=url3986`, true);
    for (const q of arr<any>(r.results)) {
      const frage = decodeURIComponent(q.question), richtig = decodeURIComponent(q.correct_answer);
      const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-1", new TextEncoder().encode(frage)))).map((b) => b.toString(16).padStart(2, "0")).join("");
      cards.push({ ...base(s), fach: kat[c], external_url: `https://opentdb.com/#q-${hash}`, title: frage,
        summary: null, attribution: "Open Trivia Database, CC BY-SA 4.0",
        extra: { antworten: shuffle([richtig, ...q.incorrect_answers.map(decodeURIComponent)]), richtig, schwierigkeit: q.difficulty } });
    }
    await new Promise((res) => setTimeout(res, 5200)); // Open Trivia erlaubt 1 Abruf alle 5 Sekunden
  }
  return cards;
}

// ---------- Project Gutenberg: deutsche Bücher über den offiziellen OPDS-Katalog (zufällige Auswahl) ----------
async function gutenberg(s: Source): Promise<Card[]> {
  // Die Zufallsliste liefert nur ein Buch je Abruf; deshalb eine zufällige Seite der nach Beliebtheit sortierten Liste (25 Bücher)
  const cards: Card[] = []; const seen = new Set<string>();
  for (let i = 0; i < 2 && cards.length < s.per_run; i++) {
    const doc = xml.parse(await get(`https://www.gutenberg.org/ebooks/search.opds/?query=l.${s.lang}&sort_order=downloads&start_index=${1 + Math.floor(Math.random() * 40) * 25}`, false, 20000));
    for (const e of shuffle(arr<any>(doc?.feed?.entry))) {
      const n = text(e.id).match(/ebooks\/(\d+)/)?.[1]; if (!n || seen.has(n)) continue;
      const title = clean(text(e.title).replace(/\s*\((German|Deutsch)\)\s*$/i, ""), 200); if (!title) continue;
      seen.add(n);
      const autor = clean(text(e.content) || text(e.author?.name), 160) || null;
      cards.push({ ...base(s), external_url: `https://www.gutenberg.org/ebooks/${n}`, title, summary: autor,
        image_url: `https://www.gutenberg.org/cache/epub/${n}/pg${n}.cover.medium.jpg`, attribution: "Project Gutenberg (gemeinfrei)",
        extra: { autor } });
      if (cards.length >= s.per_run) break;
    }
  }
  return cards;
}

// ---------- Gutenberg-Karten anreichern: deutscher Wikipedia-Artikel zum Werk, sonst die Kurzbeschreibung von gutenberg.org ----------
async function enrichGutenberg(admin: any, max = 30) {
  const { data: cs } = await admin.from("wf_cards").select("id,title,summary,extra,external_url,image_url").eq("source_id", "gutenberg").is("extra->angereichert", null).limit(max);
  let n = 0;
  const one = async (c: any) => {
    const extra: Record<string, unknown> = { ...(c.extra ?? {}), angereichert: true };
    const autor = String(c.extra?.autor ?? c.summary ?? "");
    const nachname = autor.split(/\s+and\s+|,/)[0].trim().split(/\s+/).pop() ?? "";
    let summary: string | null = null;
    try {
      // 1. Deutsche Wikipedia: Artikel mit dem Titel des Werks, in dem der Nachname des Autors vorkommt
      const q = await get(`https://de.wikipedia.org/w/api.php?action=query&list=search&srlimit=3&format=json&srsearch=${encodeURIComponent(`${c.title} ${nachname}`)}`, true, 8000);
      for (const hit of arr<any>(q?.query?.search)) {
        const p = await get(`https://de.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(hit.title.replace(/ /g, "_"))}`, true, 8000);
        const passt = p.type === "standard" && p.extract && (!nachname || p.extract.includes(nachname) || String(p.description ?? "").includes(nachname));
        const titelPasst = p.title.toLowerCase().includes(c.title.toLowerCase().slice(0, 12)) || c.title.toLowerCase().includes(p.title.toLowerCase().replace(/\s*\(.*\)$/, ""));
        if (passt && titelPasst) { summary = clean(p.extract, 600); extra.wiki_url = p.content_urls?.desktop?.page ?? null; extra.beschreibung_quelle = "Wikipedia, CC BY-SA 4.0"; break; }
      }
    } catch (_) { /* weiter mit gutenberg.org */ }
    if (!summary) {
      try {
        // 2. Kurzbeschreibung auf der Buchseite von gutenberg.org (meist englisch)
        const h = await get(c.external_url, false, 10000);
        const m = h.match(/class="summary-text-container"[^>]*>([\s\S]*?)<\/div>/i) ?? h.match(/<th>Summary<\/th>\s*<td>([\s\S]*?)<\/td>/i);
        if (m) { summary = clean(m[1].replace(/\(This is an automatically generated summary\.\)/i, "").replace(/Read more|Show less/gi, ""), 600); extra.beschreibung_quelle = "Project Gutenberg"; }
      } catch (_) { /* ohne Beschreibung */ }
    }
    const upd: Record<string, unknown> = { extra };
    if (summary) upd.summary = `${autor ? autor + " – " : ""}${summary}`;
    await admin.from("wf_cards").update(upd).eq("id", c.id); if (summary) n++;
  };
  const list = cs ?? [];
  for (let i = 0; i < list.length; i += 5) await Promise.all(list.slice(i, i + 5).map(one));
  return { angereichert: n, geprueft: list.length };
}

// ---------- Quiz-Erklärungen: einmal je Frage, mit Claude Haiku; Bild aus der deutschen Wikipedia ----------
async function explainQuizzes(admin: any, max = 40) {
  const key = Deno.env.get("ANTHROPIC_API_KEY"); if (!key) return { erklaert: 0, fehler: "ANTHROPIC_API_KEY fehlt" };
  const { data: qs } = await admin.from("wf_cards").select("id,title,extra,fach").eq("card_type", "quiz").is("extra->erklaerung", null).order("id").limit(max);
  let n = 0; const fehler: string[] = [];
  const one = async (q: any) => {
    try {
      const ar = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({
          model: Deno.env.get("WF_QUIZ_MODEL") || "claude-haiku-5-5", max_tokens: 1000,
          system: `Du schreibst kurze Erklärungen zu Quizfragen für eine Lern-App. Antworte nur mit JSON ohne Codeblock:
{"erklaerung": "...", "wiki_titel": "..."}
erklaerung: auf Deutsch, 2 bis 4 Sätze. Erkläre, warum die richtige Antwort stimmt, und gib eine interessante Zusatzinfo (bei Wörtern die Herkunft, bei Ländern/Dingen wie sie aussehen oder wo sie liegen, bei Ereignissen der Zusammenhang). Ist die angegebene richtige Antwort falsch oder umstritten, sag das offen.
wiki_titel: der genaue Titel des deutschen Wikipedia-Artikels, der die Antwort am besten zeigt (z. B. "Flagge Nepals"), oder null, wenn keiner passt.`,
          messages: [{ role: "user", content: `Frage: ${q.title}\nAntworten: ${(q.extra?.antworten ?? []).join(" | ")}\nRichtig: ${q.extra?.richtig}\nThema: ${q.fach}` }],
        }),
      });
      const ad = await ar.json(); if (!ar.ok) throw new Error(ad?.error?.message ?? ar.status);
      const txt = (ad.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("").trim();
      // Kein sauberes JSON: Text selbst als Erklärung nehmen; ganz leer: leer speichern, damit die Frage nicht jeden Tag neu Kosten verursacht
      let j: any;
      try { j = JSON.parse(txt.slice(txt.indexOf("{"), txt.lastIndexOf("}") + 1)); }
      catch (_) { j = { erklaerung: txt.replace(/^[\s\S]*?"erklaerung"\s*:\s*"/, "").replace(/"[\s\S]*$/, "") || txt, wiki_titel: null }; }
      const extra: Record<string, unknown> = { ...(q.extra ?? {}), erklaerung: clean(j.erklaerung, 900) };
      if (j.wiki_titel) {
        try {
          const p = await get(`https://de.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(String(j.wiki_titel).replace(/ /g, "_"))}`, true, 8000);
          if (p.type === "standard") { extra.wiki_url = p.content_urls?.desktop?.page ?? null; extra.wiki_titel = p.titles?.normalized ?? p.title; extra.bild = p.thumbnail?.source ?? null; }
        } catch (_) { /* ohne Bild */ }
      }
      await admin.from("wf_cards").update({ extra }).eq("id", q.id); n++;
    } catch (e) { fehler.push(`${q.id}: ${String(e).slice(0, 120)}`); }
  };
  const list = qs ?? [];
  for (let i = 0; i < list.length; i += 4) await Promise.all(list.slice(i, i + 4).map(one));
  return { erklaert: n, offen: list.length - n, fehler: fehler.slice(0, 3) };
}

// ---------- ISS-Livestream: aktuelle Video-Adresse von „Live High-Definition Views from the ISS“ auf dem NASA-Kanal suchen ----------
// Die Video-ID wechselt, wenn die NASA den Dauerstream neu startet. Ergebnis steht in wf_sources (id 'iss-live', Spalte url).
async function resolveIss(admin: any) {
  try {
    const r = await fetch("https://www.youtube.com/@NASA/streams", { headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36", "Accept-Language": "en-US,en;q=0.9", Cookie: "CONSENT=YES+1; SOCS=CAI" }, signal: AbortSignal.timeout(15000) });
    const h = await r.text();
    const i = h.search(/High-Definition Views from the International Space Station/i);
    if (i < 0) return { iss: "nicht gefunden", status: r.status, laenge: h.length };
    const ids = [...h.slice(Math.max(0, i - 4000), i).matchAll(/"videoId":"([\w-]{11})"/g)];
    const id = ids.at(-1)?.[1];
    if (!id) return { iss: "keine Video-ID" };
    await admin.from("wf_sources").update({ url: `https://www.youtube.com/watch?v=${id}`, last_run_at: new Date().toISOString(), last_ok_at: new Date().toISOString(), last_error: null }).eq("id", "iss-live");
    return { iss: id };
  } catch (e) { return { iss: String(e) }; }
}

const HANDLER: Record<string, (s: Source) => Promise<Card[]>> = {
  rss, wiki_onthisday: wikiOnThisDay, wiki_featured: wikiFeatured, apod, met, trivia, gutenberg,
};

// ---------- Probe: Adressen prüfen und Feed-Links auf Seiten finden ----------
async function probe(urls: string[]) {
  return Promise.all(urls.slice(0, 20).map(async (u) => {
    try {
      const r = await fetch(u, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15000), redirect: "follow" });
      const t = await r.text();
      const feeds = [...new Set([...t.matchAll(/href=["']([^"']*(?:rss|feed|atom|\.xml)[^"']*)["']/gi)].map((m) => new URL(m[1], r.url).href))].slice(0, 15);
      let item: string | undefined;
      try { const d = xml.parse(t); const it = arr<any>(d?.rss?.channel?.item ?? d?.feed?.entry ?? d?.["rdf:RDF"]?.item)[0]; if (it) item = JSON.stringify(it).slice(0, 900); } catch (_) { /* kein XML */ }
      return { url: u, status: r.status, final: r.url, type: r.headers.get("content-type"), start: t.slice(0, 400), feeds, item };
    } catch (e) { return { url: u, error: String(e) }; }
  }));
}

Deno.serve(async (req) => {
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data: tok } = await admin.from("app_config").select("value").eq("key", "job_token").single();
  if (!tok?.value || req.headers.get("x-job-token") !== tok.value) return json({ error: "nicht erlaubt" }, 403);
  const body = await req.json().catch(() => ({}));
  if (body.mode === "probe") return json(await probe(arr(body.urls)));
  if (body.mode === "explain") return json(await explainQuizzes(admin, Number(body.max) || 12));
  if (body.mode === "iss") return json(await resolveIss(admin));
  if (body.mode === "enrich") return json(await enrichGutenberg(admin, Number(body.max) || 30));

  let q = admin.from("wf_sources").select("*").eq("enabled", true);
  if (Array.isArray(body.only) && body.only.length) q = q.in("id", body.only);
  const { data: sources, error } = await q;
  if (error) return json({ error: error.message }, 500);

  const results = await Promise.all((sources as Source[]).map(async (s) => {
    const now = new Date().toISOString();
    const h = HANDLER[s.kind];
    if (!h) return { id: s.id, skipped: true };
    try {
      const cards = (await h(s)).filter((c) => c.external_url && c.title);
      let neu = 0;
      if (cards.length) {
        const { data, error } = await admin.from("wf_cards").upsert(cards, { onConflict: "external_url", ignoreDuplicates: true }).select("id");
        if (error) throw new Error(error.message);
        neu = data?.length ?? 0;
      }
      await admin.from("wf_sources").update({ last_run_at: now, last_ok_at: now, last_error: null, last_count: neu }).eq("id", s.id);
      return { id: s.id, gefunden: cards.length, neu };
    } catch (e) {
      await admin.from("wf_sources").update({ last_run_at: now, last_error: String(e).slice(0, 500) }).eq("id", s.id);
      return { id: s.id, fehler: String(e) };
    }
  }));
  const [quiz, buecher, iss] = await Promise.all([explainQuizzes(admin), enrichGutenberg(admin), resolveIss(admin)]);
  return json({ ok: true, results, quiz, buecher, iss });
});
