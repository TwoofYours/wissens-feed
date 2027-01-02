// Edge Function "wf-ask": Rückfrage zu einer Wissenskarte, beantwortet von Claude Haiku.
// Nur angemeldete und freigeschaltete Nutzer (is_allowed). Gleiche Frage zur gleichen Karte wird
// aus wf_questions wiederverwendet und nicht neu erzeugt (spart Kosten).
// Antwort im einheitlichen Format: { modul, version, status, daten, fehler }
// Kontext für Claude: die Karte, der Text der Quelle (einmal geholt und in wf_cards.extra.quelle_text gespeichert)
// und bei Bedarf die Websuche von Claude (höchstens 3 Suchen je Frage, kostet extra).
// Secrets: ANTHROPIC_API_KEY (Pflicht, im Projekt schon vorhanden), WF_ASK_MODEL (optional, Standard claude-haiku-5-5),
//          WF_ASK_WEBSEARCH (optional, "aus" schaltet die Websuche ab)
import { createClient } from "jsr:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const out = (status: "ok" | "fehler", daten: unknown, fehler: string | null = null, http = 200) =>
  new Response(JSON.stringify({ modul: "wissens-feed", version: 1, status, daten, fehler }),
    { status: http, headers: { ...cors, "Content-Type": "application/json" } });
const cut = (s: unknown, n: number) => String(s ?? "").slice(0, n);
// Antworten, die vor dieser Zeit entstanden sind (nur Kartentext, ohne Quelle und Websuche), nicht wiederverwenden
const ANTWORT_SEIT = "2026-12-31T07:22:00Z";
const UA = "WissensFeed/1.0 (private Lern-App; https://github.com/TwoofYours/wissens-feed)";

// Text der Quelle holen: Wikipedia über die API als reiner Text, sonst die Seite ohne HTML
async function quelleText(url: string): Promise<string> {
  const u = new URL(url.replace(/#.*$/, ""));
  if (/\.wikipedia\.org$/.test(u.hostname) && u.pathname.startsWith("/wiki/")) {
    const title = decodeURIComponent(u.pathname.slice(6));
    const r = await fetch(`https://${u.hostname}/w/api.php?action=query&prop=extracts&explaintext=1&format=json&redirects=1&titles=${encodeURIComponent(title)}`,
      { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(10000) });
    const d = await r.json();
    const page: any = Object.values(d?.query?.pages ?? {})[0];
    return cut(page?.extract ?? "", 12000);
  }
  const r = await fetch(u.href, { headers: { "User-Agent": UA, Accept: "text/html" }, signal: AbortSignal.timeout(10000), redirect: "follow" });
  if (!r.ok) return "";
  let h = await r.text();
  const main = h.match(/<(article|main)[\s\S]*?<\/\1>/i)?.[0] ?? h;
  h = main.replace(/<(script|style|nav|header|footer|aside|form|noscript)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/\s+/g, " ").trim();
  return cut(h, 12000);
}
const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, "").replace(/\s+/g, " ").trim();

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const auth = req.headers.get("Authorization") ?? "";
    const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: auth } } });
    const { data: { user } } = await sb.auth.getUser();
    if (!user) return out("fehler", null, "Nicht angemeldet", 401);
    const { data: ok } = await sb.rpc("is_allowed");
    if (!ok) return out("fehler", null, "Kein Zugang – diese E-Mail-Adresse ist nicht freigeschaltet.", 403);

    const body = await req.json().catch(() => ({}));
    const cardId = Number(body.card_id), frage = cut(body.question, 500).trim();
    const lang = cut(body.lang || "de", 8);
    if (!cardId || !frage) return out("fehler", null, "Karte oder Frage fehlt", 400);

    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: card } = await admin.from("wf_cards").select("id,title,summary,fach,card_type,extra,attribution,published_at,event_date,external_url").eq("id", cardId).maybeSingle();
    if (!card) return out("fehler", null, "Karte nicht gefunden", 404);

    // Schon einmal beantwortet? Dann gespeicherte Antwort nehmen (auch von anderen Nutzern).
    const { data: alt } = await admin.from("wf_questions").select("question,answer").eq("card_id", cardId).not("answer", "is", null).gte("created_at", ANTWORT_SEIT).limit(200);
    const treffer = (alt ?? []).find((q) => norm(q.question) === norm(frage));
    if (treffer) {
      await admin.from("wf_questions").insert({ user_id: user.id, card_id: cardId, question: frage, answer: treffer.answer });
      return out("ok", { answer: treffer.answer, gespeichert: true });
    }

    const key = Deno.env.get("ANTHROPIC_API_KEY");
    if (!key) return out("fehler", null, "ANTHROPIC_API_KEY ist in Supabase noch nicht hinterlegt", 500);
    const hist = (Array.isArray(body.history) ? body.history : []).slice(-6)
      .filter((m: any) => m && (m.role === "user" || m.role === "assistant") && m.content)
      .map((m: any) => ({ role: m.role, content: cut(m.content, 1500) }));
    while (hist.length && hist[0].role !== "user") hist.shift();
    // Quelltext einmal holen und an der Karte speichern
    let qtext: string = card.extra?.quelle_text ?? "";
    if (!qtext && card.external_url && !card.external_url.includes("opentdb.com/#")) {
      try { qtext = await quelleText(card.external_url); } catch (_) { qtext = ""; }
      if (qtext) await admin.from("wf_cards").update({ extra: { ...(card.extra ?? {}), quelle_text: qtext } }).eq("id", cardId);
    }
    const { quelle_text: _q, ...extra } = card.extra ?? {};
    const kontext = `Wissenskarte (${card.fach}, Quelle: ${card.attribution ?? "unbekannt"}${card.external_url ? ", " + card.external_url.replace(/#.*$/, "") : ""}):
Titel: ${card.title}
${card.summary ? `Kurztext: ${card.summary}\n` : ""}${Object.keys(extra).length ? `Zusatz: ${cut(JSON.stringify(extra), 800)}\n` : ""}${qtext ? `\nText der Quelle (Auszug):\n${qtext}\n` : ""}`;
    const messages = [...hist, { role: "user", content: `${kontext}\nMeine Frage: ${frage}` }];
    if (messages[0].role !== "user") messages.shift();

    const system = `Du erklärst Wissen verständlich und genau, wie ein guter Lehrer. Die Person hat eine Wissenskarte gelesen und will mehr wissen, als auf der Karte steht.
Antworte in der Sprache mit dem Code "${lang}", ohne Einleitung und ohne die Frage zu wiederholen, meist in 80 bis 200 Wörtern.
Nutze den Text der Quelle, dein Allgemeinwissen und, wenn das nicht reicht oder es um Aktuelles geht, die Websuche. Wiederhole nicht nur die Karte, sondern liefere Hintergründe, Zusammenhänge und Einordnung.
Wenn du dir bei etwas nicht sicher bist, sag es. Hast du die Websuche genutzt, nenne am Ende in einer Zeile „Quellen:“ die Namen der Seiten.
**fett** ist erlaubt, sonst keine Formatierung: keine Überschriften, keine Tabellen, kein *kursiv*. Buchtitel in „Anführungszeichen“.`;
    const call = (withSearch: boolean, msgs: any[]) => fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({
        model: Deno.env.get("WF_ASK_MODEL") || "claude-haiku-5-5", max_tokens: 3000, system, messages: msgs,
        ...(withSearch ? { tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 3 }] } : {}),
      }),
    });
    let search = Deno.env.get("WF_ASK_WEBSEARCH") !== "aus";
    // Die Antwort kann in mehreren Teilen kommen: bei "pause_turn" (Websuche dauert) oder "max_tokens"
    // wird weitergefragt, bis sie vollständig ist (höchstens 4 Aufrufe). Sonst wäre die Antwort abgeschnitten.
    const parts: any[] = [];
    let ad: any = null, webs = 0;
    for (let runde = 0; runde < 4; runde++) {
      const msgs = parts.length ? [...messages, { role: "assistant", content: parts }] : messages;
      let ar = await call(search, msgs); ad = await ar.json();
      if (!ar.ok && search && /web_search|tool/i.test(ad?.error?.message ?? "")) { search = false; ar = await call(false, msgs); ad = await ar.json(); }
      if (!ar.ok) return out("fehler", null, ad?.error?.message || `Claude-Fehler ${ar.status}`, 502);
      parts.push(...(ad.content ?? []));
      webs += ad.usage?.server_tool_use?.web_search_requests ?? 0;
      if (ad.stop_reason !== "pause_turn" && ad.stop_reason !== "max_tokens") break;
    }
    const answer = parts.filter((c: any) => c.type === "text").map((c: any) => c.text).join("").replace(/\n{3,}/g, "\n\n").trim();
    if (!answer) return out("fehler", null, `Keine Antwort erhalten (${ad?.stop_reason || "unbekannt"})`, 502);
    if (ad?.stop_reason === "max_tokens" || ad?.stop_reason === "pause_turn") return out("fehler", null, "Die Antwort war zu lang und wurde nicht vollständig geliefert", 502);
    await admin.from("wf_questions").insert({ user_id: user.id, card_id: cardId, question: frage, answer });
    return out("ok", { answer, gespeichert: false, websuche: webs });
  } catch (e) {
    return out("fehler", null, String(e), 500);
  }
});
