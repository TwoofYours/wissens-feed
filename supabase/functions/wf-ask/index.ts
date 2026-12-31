// Edge Function "wf-ask": Rückfrage zu einer Wissenskarte, beantwortet von Claude Haiku.
// Nur angemeldete und freigeschaltete Nutzer (is_allowed). Gleiche Frage zur gleichen Karte wird
// aus wf_questions wiederverwendet und nicht neu erzeugt (spart Kosten).
// Antwort im einheitlichen Format: { modul, version, status, daten, fehler }
// Secrets: ANTHROPIC_API_KEY (Pflicht, im Projekt schon vorhanden), WF_ASK_MODEL (optional, Standard claude-haiku-5-5)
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
    const { data: card } = await admin.from("wf_cards").select("id,title,summary,fach,card_type,extra,attribution,published_at,event_date").eq("id", cardId).maybeSingle();
    if (!card) return out("fehler", null, "Karte nicht gefunden", 404);

    // Schon einmal beantwortet? Dann gespeicherte Antwort nehmen (auch von anderen Nutzern).
    const { data: alt } = await admin.from("wf_questions").select("question,answer").eq("card_id", cardId).not("answer", "is", null).limit(200);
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
    const kontext = `Wissenskarte (${card.fach}, Quelle: ${card.attribution ?? "unbekannt"}):\nTitel: ${card.title}\n${card.summary ? `Text: ${card.summary}\n` : ""}${card.extra ? `Zusatz: ${cut(JSON.stringify(card.extra), 800)}\n` : ""}`;
    const messages = [...hist, { role: "user", content: `${kontext}\nMeine Frage: ${frage}` }];
    if (messages[0].role !== "user") messages.shift();

    const ar = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({
        model: Deno.env.get("WF_ASK_MODEL") || "claude-haiku-5-5", max_tokens: 900,
        system: `Du erklärst Wissen verständlich und genau, wie ein guter Lehrer. Die Person liest eine Wissenskarte und stellt eine Rückfrage.
Antworte in der Sprache mit dem Code "${lang}", kurz (höchstens etwa 150 Wörter), ohne Einleitung und ohne die Frage zu wiederholen.
Stütze dich auf die Karte und gesichertes Allgemeinwissen. Wenn die Karte etwas nicht hergibt und du unsicher bist, sag das offen.
**fett** ist erlaubt, keine Überschriften, keine Tabellen.`,
        messages,
      }),
    });
    const ad = await ar.json();
    if (!ar.ok) return out("fehler", null, ad?.error?.message || `Claude-Fehler ${ar.status}`, 502);
    const answer = (ad.content?.find((c: any) => c.type === "text")?.text ?? "").trim();
    if (!answer) return out("fehler", null, `Keine Antwort erhalten (${ad.stop_reason || "unbekannt"})`, 502);
    await admin.from("wf_questions").insert({ user_id: user.id, card_id: cardId, question: frage, answer });
    return out("ok", { answer, gespeichert: false });
  } catch (e) {
    return out("fehler", null, String(e), 500);
  }
});
