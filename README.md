# Wissens-Feed

Ein Feed zum Durchscrollen mit Wissenskarten: neue Forschung, „An diesem Tag“ aus der Geschichte, Kunstwerke, Wikipedia-Artikel und Quizfragen. Karten lassen sich liken, merken, als Lernkarte üben und mit Rückfragen an Claude vertiefen.

**App:** https://twoofyours.github.io/wissens-feed/

## Steckbrief

| | |
|---|---|
| Zweck | Jeden Tag ein bisschen schlauer: Grundwissen in Wissenschaft, Geschichte, Erdkunde, Kunst |
| Nutzung | privat (vor kommerzieller Nutzung Lizenzen aller Quellen prüfen) |
| Oberfläche | `index.html` (reines HTML/JS), Service Worker `sw.js`, installierbar (PWA), GitHub Pages |
| Datenbank | Supabase-Projekt **Language Learning App** (`qlqjomlidjcpwxqufuyh`, Frankfurt) |
| Anmeldung | Link oder Code per E-Mail, nur freigeschaltete Adressen (`allowed_emails` / `is_allowed()`) |
| KI | nur für Rückfragen: Claude Haiku über die Edge Function `wf-ask` mit Text der Quelle und Websuche (höchstens 3 Suchen je Frage); Antworten werden gespeichert und wiederverwendet |
| Sprachen | App-Oberfläche Deutsch und Englisch (`texte.csv`); Inhalte bleiben in der Sprache der Quelle |
| Status | erste Version, 31.12.2026 |

## So funktioniert es

1. **Karten holen:** Einmal am Tag um 06:17 Uhr (pg_cron `wf-fetch`, 05:17 UTC) ruft die Datenbank die Edge Function `wf-fetch` auf. Sie liest alle aktiven Quellen aus `wf_sources` und schreibt neue Karten nach `wf_cards`. Doppelte Karten verhindert die eindeutige Quell-Adresse (`external_url`).
2. **Feed:** Die App ruft `wf_feed(p_limit, p_fach, p_exclude)` auf. Reihenfolge: zuerst „An diesem Tag“ von heute, dann reihum eine Karte je Quelle (innerhalb einer Quelle neue Meldungen der letzten 7 Tage zuerst, sonst zufällig), damit keine Quelle überwiegt. Gesehene Karten kommen nicht wieder, außer über „Schon gesehene Karten nochmal anzeigen“. Jede Quelle holt pro Tag ähnlich viele Karten (`per_run`, meist 6 bis 12).
3. **Drei Daten pro Karte:** Ursprungsdatum (`published_at` bzw. `event_date`), Erstellungsdatum (`created_at`), Anzeigedatum pro Person (`wf_user_cards.first_shown_at`, gesetzt über `wf_mark_shown`, sobald die Karte zu 60 % sichtbar war).
4. **Pro Person** (`wf_user_cards`): gezeigt, wie oft, Like, Merken, Quiz-Antwort.
5. **Rückfragen** (`wf_questions`): Die App ruft `wf-ask` auf. Claude bekommt die Karte, den Text der Quelle (beim ersten Mal geholt und in `wf_cards.extra.quelle_text` gespeichert) und darf bei Bedarf im Internet suchen. Gleiche Frage zur gleichen Karte → gespeicherte Antwort, keine neuen Kosten. Websuche abschalten: Secret `WF_ASK_WEBSEARCH=aus`.
6. **ISS-Karte:** wird in der App gebaut, Position live von wheretheiss.at alle 10 Sekunden. Der Link führt direkt zum NASA-Stream „Live High-Definition Views from the International Space Station“; dessen aktuelle Adresse sucht `wf-fetch` täglich auf dem NASA-Kanal und legt sie in `wf_sources` (Zeile `iss-live`, Spalte `url`) ab.
7. **Ende des Feeds:** Sind alle neuen Karten gesehen, bietet die App „Schon gesehene Karten nochmal anzeigen“ an (die am längsten nicht mehr gezeigten zuerst). Jede Karte zeigt klein, wann sie erstellt wurde.
8. **Offline:** Die zuletzt geladenen Karten und die gemerkten Karten liegen im Gerät. Like/Merken ohne Netz wird gesammelt und später gesendet.

## Quellen

| ID | Quelle | Art | Fach | Lizenz/Hinweis |
|---|---|---|---|---|
| idw | Informationsdienst Wissenschaft | RSS | Wissenschaft | Pressemitteilungen, mit Link |
| mpg | Max-Planck-Gesellschaft | RSS | Wissenschaft | Pressemitteilungen, mit Link |
| helmholtz, helmholtz-erde | Helmholtz-Gemeinschaft | RSS | Wissenschaft, Erdkunde | Pressemitteilungen, mit Link |
| fraunhofer | Fraunhofer | RSS | Wissenschaft | Pressemitteilungen, mit Link |
| esa | ESA | RSS | Wissenschaft | mit Link |
| sciencedaily, futurity | ScienceDaily, Futurity (englisch) | RSS | Wissenschaft | mit Link |
| wiki-tag | Wikipedia „An diesem Tag“ | API | Geschichte | CC BY-SA 4.0 |
| wiki-artikel | Wikipedia exzellente Artikel | API | Allgemeinwissen | CC BY-SA 4.0 |
| met | Metropolitan Museum (Suche v1.1) | API | Kunst | CC0, nur gemeinfreie Werke |
| trivia | Open Trivia Database (englisch) | API | Quiz | CC BY-SA 4.0 |
| gutenberg | Project Gutenberg, offizieller OPDS-Katalog (zufällige deutsche Bücher); Beschreibung immer die englische Kurzbeschreibung von gutenberg.org (Absprache 02.01.2027) | API | Literatur | gemeinfrei |
| apod | NASA Astronomiebild des Tages | API | Wissenschaft | braucht eigenen Schlüssel (`NASA_API_KEY`) |
| dlr | DLR | – | – | ausgeschaltet, kein Feed gefunden (DLR-Meldungen kommen über idw) |

Geplant (nächster Schritt, teils mit Schlüssel): Europeana, Deutsche Digitale Bibliothek, REST Countries, NASA-Schlüssel, Our World in Data, Weltbank, Natural Earth, Lehrplan-Themen, Serlo, MUNDO, MIT OpenCourseWare, Khan Academy.

Neue Quelle: Zeile in `wf_sources` (Art `rss` braucht nur die Adresse), bei neuer Art einen Handler in `supabase/functions/wf-fetch/index.ts` ergänzen. Test einzelner Quellen per SQL:

```sql
select net.http_post(
  url := (select value from app_config where key='functions_url') || '/wf-fetch',
  headers := jsonb_build_object('Content-Type','application/json','x-job-token',(select value from app_config where key='job_token')),
  body := '{"mode":"run","only":["idw"]}'::jsonb, timeout_milliseconds := 120000);
-- Ergebnis danach: select * from net._http_response order by id desc limit 1;
```

Der Zustand jeder Quelle steht in `wf_sources` (`last_run_at`, `last_ok_at`, `last_error`, `last_count`).

## Dateien

- `index.html` – die ganze App (Feed, Gemerkt, Detail mit Rückfragen, Lernkarte, Anmeldung)
- `sw.js` – Offline-Speicher; bei jeder Änderung an App-Dateien die Version `C` erhöhen
- `i18n.js`, `texte.csv`, `texte.js`, `werkzeuge/texte.py` – Mehrsprachigkeit wie im Portal (siehe `CLAUDE.md`)
- `lib-supabase.js` – Supabase-Bibliothek (lokal, damit offline nutzbar)
- `supabase/migrations` – Tabellen, Funktionen, Zeitplan, Quellen
- `supabase/functions/wf-fetch` – Karten holen (Schutz: `x-job-token`)
- `supabase/functions/wf-ask` – Rückfragen (Schutz: Anmeldung + `is_allowed`), Antwortformat `{modul, version, status, daten, fehler}`

## Einrichtung

1. Migrationen aus `supabase/migrations` der Reihe nach im Projekt ausführen.
2. Edge Functions `wf-fetch` (ohne JWT-Prüfung) und `wf-ask` (mit JWT-Prüfung) deployen.
3. Secrets: `ANTHROPIC_API_KEY` (vorhanden), optional `WF_ASK_MODEL`, `NASA_API_KEY`.
4. In Supabase unter Authentication → URL Configuration die Adresse `https://twoofyours.github.io/wissens-feed/` als Redirect-URL eintragen.
5. GitHub Pages: Branch `main`, Ordner `/`.

## Entscheidungen

- Supabase-Projekt der Sprachlern-App statt eigenem Projekt (Absprache 31.12.2026).
- Hosting vorerst GitHub Pages; ein späterer gemeinsamer Umzug aller Apps zu Cloudflare Pages nur auf eigenen Auftrag.
- Großer zeitloser Vorrat plus frische Meldungen; KI nur für Rückfragen.
- ISS-Karte zeigt Position und Link zum NASA-Livestream statt eingebettetem Video (keine verlässliche Videoadresse; mit Sebastian abgestimmt).
- Rückfragen sollen mehr liefern als die Karte: deshalb Text der Quelle plus Websuche (Absprache 31.12.2026).
- Quizfragen bekommen einmal beim Anlegen eine kurze Erklärung von Claude Haiku (mit Bild und Link aus Wikipedia, wo passend); sie erscheint nach dem Antworten, egal ob richtig oder falsch (Absprache 31.12.2026). Kosten: grob ein Zehntel Cent je Frage, einmalig.
- Neue Karten nur einmal am Tag; der Feed mischt reihum aus allen Quellen, damit keine überwiegt (Absprache 02.01.2027).
- App-Look wie die Sprachen-App: Kopfzeile mit blauem Quadrat und „Wissens-Feed“, ohne Trennstrich; Feed und Gemerkt als kleine Leiste unten rechts. Akzentfarbe Blau (#2563c9), jede private App hat ihre eigene Farbe (Absprache 02.01.2027).
- Sprachen: Nur die App wird übersetzt, vorerst Deutsch und Englisch. Inhalte werden nicht übersetzt, sie bleiben in der Sprache der Quelle (Absprache 31.12.2026).
- Keine Kachel im Portal: Das Portal ist für die Firmen-Apps, der Wissens-Feed ist privat (Absprache 31.12.2026). Der Link „‹ Portal“ oben links ist entfernt (Entscheidung 02.01.2027).
- 2027-01-02: Rückfragen werden vollständig geholt: Bei „pause_turn“ (Websuche) oder „max_tokens“ fragt wf-ask nach, bis die Antwort fertig ist, Obergrenze 3000 Token je Aufruf. Vorher konnten Antworten mitten im Satz enden.
