# Version 2.2 – Fehlerkorrekturen

- Rezepte und Ordner werden einzeln gespeichert. Die Endpunkte `/api/recipes/sync` und `/api/folders/sync` entfallen.
- Wurde ein Rezept woanders geändert, bleibt die eigene Fassung als Kopie "(Konflikt)" erhalten.
- Auf Smartphones und Tablets bis 1200 CSS-Pixel Breite liegt die Navigation im Hochformat als kompakte Kopfzeile über dem Rezeptbereich.
- Zutatenzuordnung nur noch über ganze Wörter. Unbekannte Gewichte (Dose, Packung, Bund, ohne Einheit) zählen nicht mehr als Gramm.
- URL-Import-Dialog, Escape, "Neu" bei aktivem Filter, Drucken der Nährwertseite und Offline-Anzeige korrigiert.
- Login-Sperre nach 10 Fehlversuchen für 15 Minuten; nur noch Frontend-Dateien sind abrufbar.
- JSON-LD-Nährwerte werden beim Rezeptimport übernommen, auf kcal/g/mg normalisiert und mit Quelle sowie Bezugsgröße gespeichert. Fehlende Werte bleiben unbekannt.
- Nährwertbasen unterscheiden jetzt zwischen 100 g und 100 ml. TL, EL, Tasse und Stück werden je nach Basis exakt oder als Näherung umgerechnet; Dose, Packung und Bund bleiben ohne Einzelgewicht unvollständig.
- Neue Rezepte erhalten den Namen des angemeldeten Erstellers. Dieser wird als reversibles Wasserzeichen in Rezeptkarten, Rezeptansicht und Druckvorschau angezeigt.
- Bearbeitungen von Rezepten und Bildern bewahren die ursprüngliche Erstellerzuordnung. Admins können ältere Rezepte in der Profilverwaltung nachträglich einem Familienprofil zuordnen oder die Zuordnung entfernen.
- Paket 1 der persönlichen Profileinstellungen ergänzt: Standardansicht, Sortierung, Filter, Startansicht, Theme, Nährwertbasis und Kochmodus-Schriftgröße werden pro Profil gespeichert.
- Der Rezeptheader übernimmt jetzt auch ältere direkte Nährwertformate. Importierte Werte werden in den Kennzahlen angezeigt; die gewählte Nährwertbasis steuert die Headerdarstellung.
- Die Admin-Profilverwaltung ist auf breiten Bildschirmen jetzt größer und in getrennte Bereiche für Profile und Rezeptersteller-Zuordnung gegliedert. Auf kleinen Fenstern bleibt sie einspaltig und scrollbar.
- Die Breitenbegrenzung des allgemeinen Modalfensters wurde für die Profilverwaltung korrigiert, damit das Desktop-Layout tatsächlich zweispaltig und ohne Überlappungen angezeigt wird.
- Auf breiten Bildschirmen im Querformat ist die Navigation als feste Seitenleiste mit separatem Arbeitsbereich aufgebaut. Rezepte, Nährwerte, Filter und Benutzerkonto sind klar getrennt.
- Als persönliche Startansicht steht jetzt zusätzlich „Letztes geöffnetes Rezept“ zur Verfügung. Das zuletzt geöffnete Rezept wird pro Benutzerprofil gemerkt und bei einem nicht mehr vorhandenen Rezept durch die Rezeptübersicht ersetzt.
- Abgelaufene oder nach einem Serverneustart ungültige Authentifizierungs-Token werden beim ersten geschützten 401-Fehler sofort aus dem sichtbaren Loginstatus entfernt und führen wieder zum Login.
- Im Login-Dialog kann die Anmeldung jetzt optional für dieses Gerät gespeichert werden. Gemerkte Sitzungen werden serverseitig als SHA-256-Token-Hash in SQLite verwaltet und überstehen Container-Neustarts.
- Bei der Auswahl von TL, EL, Tasse, Stück, Zehe und Prise kann eine bestätigbare Umrechnung pro Zutat hinterlegt werden. Die vorgeschlagenen Werte sind als Näherung gekennzeichnet; beim Abbrechen bleibt die vorherige Einheit erhalten und es wird kein neuer Wert gespeichert.
- Die Umrechnungsdialoge lassen sich pro Benutzerprofil deaktivieren. In diesem Fall bleibt die bisherige automatische Näherungslogik aktiv.
- Der Erstellermodus unterstützt jetzt frei platzierbare Zubereitungsabschnitte, mehrere Backzeiten mit Temperatur, Dauer und Bezeichnung sowie zusätzliche Tipps. Alle drei Werkzeuggruppen können je Benutzerprofil ein- oder ausgeblendet werden.
- Zeiten werden in den Grunddaten als Kacheln gepflegt; zusätzliche Zeiten (z. B. Vorbereitung, Gärzeit, Backen) lassen sich per Schnellauswahl ergänzen. Auch Zutaten können nun Abschnittsüberschriften und Tipps erhalten; „Abschnitte“ und „Tipps“ sind direkt in den Tabs Zutaten und Zubereitung umschaltbar.

---

# Version 2.1

## Rezepte

Die Rezeptansicht zeigt die Zutaten und die nummerierte Zubereitung. Der Kochmodus und das Bearbeiten sind direkt am Rezept erreichbar. Die Sammlung lässt sich nach Name, Dauer und Kilokalorien pro Portion sortieren. Favoriten werden beim Speichern in SQLite übernommen.

## Nährwerte

Der durchsuchbare Zutatenkatalog enthält Energie, Eiweiß, Kohlenhydrate, Zucker, Fett, gesättigte Fettsäuren, Ballaststoffe und Salz. Eigene Werte und angepasste Basiszutaten erscheinen in derselben Tabelle. Fehlende Zusatzangaben erscheinen als Strich, gemeldete Nullwerte als 0. Die Rezeptanalyse berechnet je Nährwert eine Summe, wenn alle verwendeten Zutaten dafür Angaben enthalten. Der Wert pro 100 g bezieht sich auf das Zutatengewicht vor dem Garen und setzt Gewichtsangaben für alle Zutaten voraus. Vorhandene Grundwerte, die ältere Versionen als 0 gespeichert haben, lassen sich rückwirkend nicht von echten Nullwerten unterscheiden.

Zusatzangaben werden jetzt über Browser und SQLite hinweg gespeichert. Neue Änderungen an eigenen Zutaten werden einzeln übertragen und können nach dem Neuladen erneut synchronisiert werden. Manuelle Nährwerte pro 100 g/ml werden auf die eingegebene Zutatenmenge umgerechnet.

## Online-Suche

Ein Suchfeld nimmt Text oder Barcodes entgegen. Treffer lassen sich lokal nach Produkt oder Marke und nach Datenumfang filtern. Die Zahl der verfügbaren Angaben steht an jedem Treffer. Fehlen Energie oder Makronährstoffe, lassen sich bei vorhandener Produktnummer zunächst die Barcodedetails nachladen. Übernommen werden Produkte mit Werten für Energie und alle drei Makronährstoffe. Späte Antworten auf frühere Suchanfragen überschreiben die aktuelle Trefferliste nicht.

## Prüfung und Update

24 automatisierte Tests bestanden. Darunter sind eine Migration aus dem alten Zutaten-Tabellenformat, optionale Rezeptspalten sowie Schreib-/Lese-Tests über die API inklusive persönlicher Profilpräferenzen. Chromium-Prüfung mit separater SQLite-Testdatenbank auf Desktop- und Handybreite. Externe Produkttreffer wurden für den Browsertest simuliert. Ein Docker-Build und ein Test auf einem Unraid-Host stehen aus. Die Anleitung für das Update aus diesem ZIP steht in DEPLOYMENT.md.

---

# Andys Genussreise – Frontend-Überarbeitung

## Änderungen

- Visuelle Auffrischung mit wärmerer Farbpalette, konsistenteren Radien, Abständen und Fokuszuständen.
- Rezeptkarten, Navigation, Tabellen und Dialoge mit klarerer visueller Hierarchie.
- Nährwertübersicht erweitert: Energie, Eiweiß, Kohlenhydrate, Fett, gesättigte Fettsäuren, Zucker, Ballaststoffe und Salz.
- Eigene Zutaten können zusätzliche Nährwerte erfassen; vorhandene Einträge bleiben kompatibel.
- Online-Nährwertsuche um eine direkte Produktsuche ergänzt; Barcode-Suche bleibt erhalten.
- Online-Ergebnisse zeigen zusätzliche Nährwerte. Nicht vorhandene Angaben werden als unbekannt behandelt statt als 0 ausgegeben.
- Open-Food-Facts-Suchergebnislimit von 8 auf 24 erhöht.
- `index.html` und `kochbuch-dashboard.html` synchron gehalten.
- `.env` wird durch `.dockerignore` vom Docker-Build ausgeschlossen.

## Prüfungen

- `node --test` im Verzeichnis `server`: 16 Tests bestanden.
- HTML-ID-Prüfung: keine doppelten IDs gefunden.
- Ein echter Browser-/End-to-End-Test sowie ein Docker-Build wurden in dieser Arbeitsumgebung nicht durchgeführt.

## Hinweise

- Nährwertangaben sind abhängig von der Datenquelle und Produktvollständigkeit. Fehlende Werte werden nicht als 0 interpretiert.
- Die ZIP-Ausgabe enthält absichtlich keine `.env`-Datei. Beim Deployment die Umgebungsvariablen anhand `.env.example` bzw. der vorhandenen Deployment-Konfiguration setzen.
