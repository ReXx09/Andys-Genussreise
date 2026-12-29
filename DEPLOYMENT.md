# Deployment

## Familienprofile

Beim ersten Start mit gesetztem `KOCHBUCH_ADMIN_PASSWORD` legt die Anwendung
das Profil **Admin** an. Das Passwort wird als scrypt-Hash in der SQLite-
Datenbank gespeichert. Spätere Änderungen der Umgebungsvariable ändern dieses
Profilpasswort nicht. Admins legen weitere Familienprofile in der App an und
können dort Passwörter neu setzen. Passwörter müssen mindestens acht Zeichen
lang sein.

Im Login-Dialog kann **Auf diesem Gerät angemeldet bleiben** aktiviert werden.
Normale Sitzungen laufen nach `AUTH_SESSION_TTL_HOURS` (standardmäßig 24 Stunden)
ab. Gemerkte Sitzungen werden als Hash in der SQLite-Datenbank gespeichert und
bleiben standardmäßig 30 Tage gültig, auch wenn der Container neu gestartet
wird. Die Dauer kann mit `AUTH_REMEMBER_TTL_DAYS` angepasst werden. Beim
Abmelden wird die jeweilige Sitzung serverseitig gelöscht.

Bereits vorhandene gemeinsame Favoriten werden beim Datenbank-Upgrade dem
ersten Adminprofil zugeordnet. Neue Mitglieder erhalten eigene Favoritenlisten.
Rezeptfotos werden verkleinert und ebenfalls in SQLite gespeichert. Sie sind
damit im vorhandenen Datenbank-Backup enthalten.
Jedes angemeldete Profil kann unter „Meine Einstellungen“ eine eigene Fotoansicht
für Rezeptdetails wählen: breiter Bildkopf, abgedunkelter Hintergrund oder Foto
neben dem Titel. Die Rezeptfotos selbst bleiben für alle Profile sichtbar.

## GHCR-Build

1. Änderungen nach `main` oder `master` pushen.
2. In GitHub Actions prüfen, dass `npm ci`, `npm test` und der Docker-Build erfolgreich sind.
3. Erst danach auf Unraid aktualisieren.

## Tests lokal ausführen

Im Verzeichnis `server` einmalig die Abhängigkeiten und Browser für die
Navigationstests installieren und anschließend die Tests starten:

```bash
npm ci
npx playwright install chromium webkit
npm test
```

Unter Linux können zusätzliche Systempakete nötig sein; in CI installiert
`npx playwright install --with-deps chromium webkit` diese mit.
Die Browser-Tests ersetzen keinen Test auf einem echten iPhone oder iPad.

## Unraid / Dockge

### GHCR-Zugriff

Das Image `ghcr.io/rexx09/andys-genussreise:latest` muss entweder öffentlich
lesbar sein oder vor dem Pull authentifiziert werden. Bei einem privaten GHCR-
Paket auf dem Unraid-/Dockge-System anmelden:

```bash
printf '%s' "$GHCR_READ_TOKEN" | docker login ghcr.io -u ReXx09 --password-stdin
docker compose pull
docker compose up -d --force-recreate
```

Der verwendete GitHub-Personal-Access-Token benötigt mindestens den Scope
`read:packages` und darf nicht in `docker-compose.yml`, `.env` oder Git
committed werden. Bei einem privaten Repository kann zusätzlich der
Repository-Zugriff des Tokens erforderlich sein.

Wenn das Paket ohne Anmeldung verwendet werden soll, in GitHub unter
**Packages → andys-genussreise → Package settings** die Sichtbarkeit auf
**Public** stellen. Danach ist kein `docker login` für diesen Pull nötig.

Falls das Paket bereits öffentlich ist und trotzdem `denied` erscheint, sind
meist veraltete GHCR-Anmeldedaten auf dem Docker-Client gespeichert:

```bash
docker logout ghcr.io
docker pull ghcr.io/rexx09/andys-genussreise:latest
docker compose up -d --force-recreate
```

Die Befehle müssen in derselben Umgebung ausgeführt werden, in der Dockge den
Compose-Pull startet. Bei einem containerisierten Dockge reicht ein Logout
auf dem Unraid-Host möglicherweise nicht aus.

Nach einem erfolgreichen Pull nicht innerhalb des Dockge-Containers ein
allgemeines `docker compose up` ausführen. Dort wird sonst die Compose-Datei
von Dockge selbst verwendet (`app-dockge-1`), was typischerweise zu einem
Portkonflikt auf `5001` führt. Stattdessen im Dockge-Webinterface den Stack
**Andys Genussreise** öffnen und dort **Recreate/Up** ausführen oder auf dem
Unraid-Host den Stack mit seinem tatsächlichen Compose-Dateipfad starten:

```bash
docker-compose -f /echter/pfad/zu/andys-genussreise/docker-compose.yml up -d --force-recreate
```

`/echter/pfad/...` ist dabei durch den tatsächlichen Pfad der Stack-Datei zu
ersetzen. Den Pfad kannst du auf Unraid suchen:

```bash
find /mnt/user/appdata /mnt/user/stacks -type f \( -name docker-compose.yml -o -name compose.yaml \) 2>/dev/null | grep -Ei 'andy|kochbuch|genussreise'
```

Auf neueren Docker-Installationen funktioniert alternativ
`docker compose -f ...`; wenn Unraid dabei `unknown shorthand flag: 'f'`
meldet, muss die Schreibweise mit Bindestrich (`docker-compose`) verwendet
werden.

```bash
docker pull ghcr.io/rexx09/andys-genussreise:latest
docker compose up -d --force-recreate
```

Der Container nutzt den internen Port `3000`. Der externe Port wird über `HOST_PORT` festgelegt. Der Healthcheck prüft `/api/health`.

## Datenbank-Backup

Vor einem Update ein Backup des gemounteten Datenverzeichnisses erstellen. Für das Standardverzeichnis:

```bash
mkdir -p /mnt/user/backup/andys-kochbuch
docker stop kochbuch-dashboard
cp /mnt/user/appdata/andys-kochbuch/database.sqlite /mnt/user/backup/andys-kochbuch/database-$(date +%Y-%m-%d-%H%M%S).sqlite
docker start kochbuch-dashboard
```

Bei einem anderen `DATA_DIR` den Quellpfad entsprechend anpassen. Backups sollten außerhalb des Appdata-Verzeichnisses liegen und regelmäßig aufbewahrt werden.

## V2.1 aus dem ZIP auf Unraid bauen

Die Compose-Datei verwendet standardmäßig ein Image aus GHCR. Für den ZIP-Stand lässt sich ein eigenes Image mit eindeutigem Tag lokal bauen. Im entpackten Projektordner ausführen und die bestehende Konfiguration für `.env`, Compose-Projektname und Datenverzeichnis weiterverwenden.

```bash
docker build -t andys-genussreise:2.1 .
```

Vor dem ersten Start den bestehenden Container anhalten und das gesamte bisherige Datenverzeichnis außerhalb von Appdata sichern. Dann für den Dienst `kochbuch` in Dockge oder Compose den Image-Namen auf `andys-genussreise:2.1` setzen. Den bestehenden Stack mit demselben Volume und Port aktualisieren.

```bash
docker compose up -d --pull never kochbuch
docker compose ps
```

Beim Start ergänzt die Anwendung die vorhandenen SQLite-Tabellen um vier optionale Nährwertfelder und den Favoritenstatus. Frühere Einträge ohne Zusatzangaben erhalten dort leere Werte. Anschließend ein vorhandenes Rezept öffnen und eine eigene Zutat nach dem Speichern erneut laden. Für ein Rollback den Container anhalten und den gesicherten Datenordner sowie die bisherige Image-Version wiederherstellen.
