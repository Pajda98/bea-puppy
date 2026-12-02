# 🐾 Bea – štěněcí spánkový trenér

Rodinná webová appka pro štěně: hlídá, aby nebylo přetažené (připomene šlofík), zapisuje podložku a jídlo, a starý telefon slouží jako **chůvička**, která pošle notifikaci, když štěně kňučí nebo štěká.

- **Dnes**: kolik je Bea vzhůru nebo jak dlouho spí, ukazatel do dalšího šlofíku, rychlé zápisy (💧 💩 ⚠️ 🍽️ 🎾 🎓 🚪 📝), časová osa dne (klepnutím opravíš čas nebo záznam smažeš)
- **Přehled**: spánek za 24 h a po dnech (cíl 18–20 h), noční kňučení, podložka
- **Notifikace**: „Bea je vzhůru 60 min, čas na šlofík“, „Bea kňučí“, „kňučí už 3 min“, „chůvička se odmlčela“
- **Sama doma**: tlačítko *Odcházíme*. Chůvička pak hlásí každé kňučení všem.
- Víc lidí (každý telefon má své jméno a vlastní nastavení notifikací), společná data na Raspberry Pi

Server nemá **žádné npm závislosti**, stačí Node.js 18+. Web Push (VAPID) je napsaný přímo nad vestavěným `crypto`.

---

## 1. Instalace na Raspberry Pi

```bash
node -v                      # musí být 18 nebo víc; jinak: sudo apt install nodejs
git clone https://github.com/<tvuj-ucet>/bea-stenatko.git ~/bea
cd ~/bea
BEA_PIN=1234 node server.js  # rychlý test → http://<ip-pi>:3000
```

Trvalé spuštění (po restartu Pi se spustí samo):

```bash
nano bea.service             # změň BEA_PIN, případně User a cestu
sudo cp bea.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now bea
journalctl -u bea -f         # log
```

Data (záznamy, předplatná notifikací, klíče VAPID) jsou v `data/db.json`. Občas si je zálohuj. **Nemaž je**, jinak se notifikace musí na všech telefonech zapnout znovu.

## 2. HTTPS (nutné pro notifikace a mikrofon)

Telefony povolí notifikace i mikrofon jen přes **https s platným certifikátem**. Nejjednodušší je **Tailscale** (zdarma). Funguje doma i venku, takže dostaneš upozornění, i když Bea zůstane sama doma.

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
# v https://login.tailscale.com/admin/dns zapni MagicDNS a HTTPS Certificates
sudo tailscale serve --bg 3000
tailscale serve status       # vypíše adresu typu https://raspberrypi.xxxx.ts.net
```

Na **všechny telefony** (i na starý pro chůvičku) nainstaluj aplikaci Tailscale a přihlas je do stejné sítě (dceři můžeš zařízení nasdílet).

*Alternativa bez aplikace v telefonech:* Cloudflare Tunnel s vlastní doménou. Appka pak bude dostupná z internetu, chrání ji jen PIN, takže zvol delší.

## 3. Telefony

1. Otevři `https://raspberrypi.xxxx.ts.net` a přihlas se jménem a rodinným PINem.
2. **Přidej na plochu**:
   - iPhone: Safari → Sdílet → *Přidat na plochu* (notifikace fungují od iOS 16.4 a jen z ikony na ploše)
   - Android: Chrome → ⋮ → *Přidat na plochu / Nainstalovat*
3. Otevři appku z plochy → ⚙️ Nastavení → **Zapnout notifikace** → **Test**.
4. Každý si vybere, kdy chce upozornění na kňučení: *v noci a když je sama* (výchozí) / *vždy* / *nikdy*.

## 4. Chůvička (starý telefon)

1. Na starém telefonu otevři `https://…/chuvicka`, zadej PIN a klepni **Začít poslouchat**.
2. Telefon dej 1–2 m od ohrádky a připoj ho na nabíječku. V nastavení telefonu prodluž vypínání displeje.
3. Prvních 5 s měří hluk pozadí. Pak zatleskej nebo zkus kňouknout: zelená čára musí přejít červenou značku. Lednička by neměla. Citlivost se ladí posuvníkem.
4. Kňučení = aspoň 30 % hlasitých úseků během 3 s. Epizoda končí po 45 s ticha.
5. Ztmavení obrazovky šetří displej. Stránka musí zůstat otevřená.

## Doporučený režim (8–10 týdnů)

- Po probuzení hned na podložku. Asi **45–60 min** aktivity, pak klid a šlofík v ohrádce (časovač ti připomene).
- Přetažené štěně blbne víc, ne míň: kousání, zoomies a štěkání jsou signál ke spánku, ne k další hře.
- V noci: krátce, potmě a nudně. Zkontrolovat podložku a vodu, tiše pochválit, odejít.
- Samotu trénovat postupně, od pár minut. Chůvička ukáže, jak to Bea zvládá.

## Nastavení serveru (proměnné prostředí)

| Proměnná | Výchozí | Popis |
|---|---|---|
| `BEA_PIN` | – (povinné) | rodinný PIN |
| `BEA_DOG` | `Bea` | jméno štěněte |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | kde server poslouchá (s Tailscale serve stačí `127.0.0.1`) |
| `TZ` | systém | časové pásmo pro „noc“, např. `Europe/Prague` |
| `BEA_DATA` | `./data` | složka s daty |
| `BEA_CONTACT` | `mailto:bea@example.com` | kontakt pro VAPID |

Délku bdění, opakování připomínky, noční hodiny a limit dlouhého kňučení nastavíš přímo v appce (⚙️ → Společné nastavení).

## Nápady na další verzi

- Rozpoznání štěkání vs. jiných zvuků modelem YAMNet (TensorFlow.js) přímo v chůvičce
- Krátký zvukový záznam epizody pro poslech v appce
- Týdenní souhrn notifikací
