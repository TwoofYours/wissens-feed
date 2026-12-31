-- Quellen der ersten Version. Neue Quelle: eine Zeile ergänzen, wf-fetch holt sie beim nächsten Lauf.
-- Adressen am 31.12.2026 geprüft (Modus "probe" der Edge Function).
insert into public.wf_sources (id, name, kind, url, fach, card_type, lang, license, evergreen, per_run, enabled) values
  ('idw',          'idw – Informationsdienst Wissenschaft', 'rss', 'https://idw-online.de/de/pressreleasesrss', 'Wissenschaft', 'neu', 'de', 'Anriss + Link', false, 12, true),
  ('mpg',          'Max-Planck-Gesellschaft',  'rss', 'https://www.mpg.de/de/research.rss', 'Wissenschaft', 'neu', 'de', 'Anriss + Link', false, 6, true),
  ('helmholtz',    'Helmholtz-Gemeinschaft',   'rss', 'https://www.helmholtz.de/ueber-uns/wer-wir-sind/presse-medien/mediathek/rss-feeds/presseinformationen/feed.xml', 'Wissenschaft', 'neu', 'de', 'Anriss + Link', false, 6, true),
  ('helmholtz-erde','Helmholtz – Erde und Umwelt', 'rss', 'https://www.helmholtz.de/ueber-uns/wer-wir-sind/presse-medien/mediathek/rss-feeds/erde-und-umwelt/feed.xml', 'Erdkunde', 'neu', 'de', 'Anriss + Link', false, 4, true),
  ('fraunhofer',   'Fraunhofer-Gesellschaft',  'rss', 'https://www.fraunhofer.de/de/rss/presse.rss', 'Wissenschaft', 'neu', 'de', 'Anriss + Link', false, 6, true),
  ('dlr',          'DLR',                      'rss', null, 'Wissenschaft', 'neu', 'de', 'Anriss + Link', false, 6, false), -- Feed-Adresse noch offen; DLR-Meldungen kommen auch über den idw
  ('esa',          'ESA',                      'rss', 'https://www.esa.int/rss/latest-news-homepage.rss', 'Wissenschaft', 'neu', 'en', 'Anriss + Link', false, 6, true),
  ('sciencedaily', 'ScienceDaily',             'rss', 'https://www.sciencedaily.com/rss/top/science.xml', 'Wissenschaft', 'neu', 'en', 'Anriss + Link, Text nicht ändern', false, 8, true),
  ('futurity',     'Futurity',                 'rss', 'https://www.futurity.org/feed/', 'Wissenschaft', 'neu', 'en', 'CC BY 4.0', false, 6, true),
  ('wiki-tag',     'Wikipedia – An diesem Tag','wiki_onthisday', null, 'Geschichte', 'tag', 'de', 'CC BY-SA 4.0', true, 6, true),
  ('wiki-artikel', 'Wikipedia – Artikel des Tages', 'wiki_featured', null, 'Allgemeinwissen', 'wissen', 'de', 'CC BY-SA 4.0', true, 8, true),
  ('apod',         'NASA – Astronomiebild des Tages', 'apod', null, 'Wissenschaft', 'wissen', 'en', 'meist gemeinfrei, sonst Anzeige mit Link', true, 8, true),
  ('met',          'Metropolitan Museum of Art', 'met', null, 'Kunst', 'kunst', 'en', 'CC0', true, 6, true),
  ('trivia',       'Open Trivia Database',     'trivia', null, 'Quiz', 'quiz', 'en', 'CC BY-SA 4.0', true, 8, true),
  ('gutenberg',    'Project Gutenberg',        'gutenberg', null, 'Literatur', 'buch', 'de', 'gemeinfrei (USA)', true, 6, true)
on conflict (id) do update set name = excluded.name, kind = excluded.kind, url = excluded.url, fach = excluded.fach,
  card_type = excluded.card_type, lang = excluded.lang, license = excluded.license, evergreen = excluded.evergreen,
  per_run = excluded.per_run, enabled = excluded.enabled;
