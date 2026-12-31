# Hinweise für die Arbeit an diesem Repo

- Vor jeder Arbeit den „Leitfaden für Apps und Module“ lesen (https://claude.ai/artifact/EW5QTi7fMKw6avkvAcEnN9). Abweichungen nur nach Rückfrage bei Sebastian, mit Begründung.
- Supabase-Projekt: Language Learning App (`qlqjomlidjcpwxqufuyh`). Tabellen und Funktionen beginnen mit `wf_`. Jede Datenbankänderung als neue Datei in `supabase/migrations`.
- Edge Functions liegen in `supabase/functions`; nach Änderung deployen und die Datei hier aktuell halten.
- Vor kommerzieller Nutzung: Lizenzen aller Quellen prüfen (Hinweis an Sebastian).

# Mehrsprachigkeit (gilt für jede Änderung)

- Grundsprache ist Deutsch. Oberflächentexte werden auf Deutsch geschrieben; `i18n.js` übersetzt sie anhand von `texte.js`.
- Die Lokalisationstabelle ist `texte.csv` (Semikolon, UTF-8 mit BOM). `texte.js` nie von Hand ändern.
- Nach jeder Textänderung `python3 werkzeuge/texte.py` ausführen, fehlende Übersetzungen ausfüllen, Skript erneut ausführen.
- Texte mit Werten: `t('… {wert} …', {wert})`. Gespeicherte Datenwerte (Fächer, Kartenarten) bleiben deutsch, im Code mit `N_('…')` markieren und bei der Anzeige `t(…)`.
- Werte in Schaltflächen aus `data-v` / `data-fach` lesen, nie aus `textContent`.
- Inhalte der Karten (Titel, Text, Quizfragen) werden nicht übersetzt; Quizbereiche haben `translate="no"`.
- `i18n.js` und `werkzeuge/texte.py` sind Kopien aus dem Portal; Änderungen dort mit übernehmen.
- Neue Dateien in `sw.js` (APP-Liste) aufnehmen und die Cache-Version erhöhen.
