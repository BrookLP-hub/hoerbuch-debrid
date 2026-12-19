# hoerbuch-debrid

Debrid-Downloader für Hörbücher auf dem Homedroid: Der Dienst nimmt Magnet-Links
oder Hoster-Links entgegen, lässt den Debrid-Anbieter den Torrent laden, zieht
die fertigen Audiodateien auf das Handy in die Audiobookshelf-Bibliothek und
stößt danach einen Bibliotheks-Scan an. Kurz später taucht das Hörbuch in der
Audiobookshelf-App auf.

Nur für Inhalte verwenden, zu deren Bezug du berechtigt bist (gemeinfreie
Werke, eigene Aufnahmen, lizenzierte Quellen).

## Funktionen

- Web-UI (Standardport 8190): Magnet einfügen, Fortschritt beobachten, Bibliotheks-Scan starten
- Anbieter: Real-Debrid (Standard), AllDebrid, TorBox (experimentell)
- Filtert nur Audiodateien (mp3, m4b, m4a, flac, ogg, opus, aac, wav), Ordnerstruktur des Torrents bleibt erhalten
- Automatischer Audiobookshelf-Scan nach jedem Download
- Keine npm-Abhängigkeiten, Node 18+ genügt (geeignet für Android/Homedroid)

## Deployment auf dem Homedroid

1. Im Homedroid-Dashboard ein neues Deployment anlegen:
   Repository BrookLP-hub/hoerbuch-debrid, Branch main.
2. Startkommando: node server.js, Port 8190.
3. Konfiguration: config.json neben server.js ablegen (Vorlage:
   config.example.json) oder Umgebungsvariablen setzen:
   HD_PROVIDER, HD_API_KEY, HD_OUTPUT_DIR, HD_ABS_URL, HD_ABS_TOKEN, HD_PORT, HD_CONFIG.

## config.json

    {
      "provider": "realdebrid",
      "apiKey": "DEIN_DEBRID_API_KEY",
      "outputDir": "/PFAD/ZUR/ABS_BIBLIOTHEK/Audiobooks",
      "absUrl": "http://127.0.0.1:13378",
      "absToken": "DEIN_AUDIOBOOKSHELF_API_TOKEN",
      "port": 8190,
      "pollMs": 10000
    }

outputDir muss genau der Ordner sein, den die Audiobookshelf-Bibliothek
verwendet. Auf dem Homedroid ist der gemeinsame Pfad fuer Dienst und
Audiobookshelf /storage/emulated/0/Audiobooks - er wird automatisch als
Standard genutzt, wenn er existiert (HD_OUTPUT_DIR/config.json ueberschreiben ihn).

- Real-Debrid-API-Key: https://real-debrid.com/apitoken
- Audiobookshelf-Token: Einstellungen, Benutzer, API-Token

## API

    POST /api/add      {"link": "magnet:..."}   Magnet oder Link hinzufügen
    GET  /api/status                                Jobs und Konfiguration
    POST /api/scan?refresh=1                        Bibliotheks-Scan anstoßen

## Telegram-Bot (optional)

Mit TG_TOKEN laeuft ein Bot direkt im Dienst (kein zweites Deployment):

    TG_TOKEN       Token von @BotFather
    TG_CHAT_ID     deine Telegram-User-ID (nur du darfst den Bot nutzen)
    XBOX_MAC       MAC-Adresse der Xbox fuer /xbox (Wake-on-LAN)
    XBOX_BROADCAST optional, Standard 192.168.1.255

Der Bot nimmt Magnet-/Download-Links als Nachricht entgegen, meldet fertige
Jobs per Push und kennt /status, /scan, /xbox, /id und /help. Die Xbox muss
fuer Wake-on-LAN im Sofort-einschalten-Modus sein.

## Sicherheit

config.json enthält Geheimnisse und ist per .gitignore ausgeschlossen. Die
Web-UI bitte nur über Tailscale/Tunnel mit Zugriffsschutz erreichen.
