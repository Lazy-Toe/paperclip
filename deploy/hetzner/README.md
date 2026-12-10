# Paperclip Hetzner-palvelimelle (Tailscale-yksityinen)

Yksi Ubuntu 24.04 -palvelin, jossa Paperclip ja PostgreSQL 17 pyörivät Docker
Composella. Sovellus ei näy julkiseen internetiin: siihen päästään vain
Tailscalen kautta osoitteella `https://paperclip.<tailnet>.ts.net`.

| Tiedosto | Tehtävä |
| --- | --- |
| `compose.yml` | Paperclip (upstream-image digestiin lukittuna) + Postgres, portti vain 127.0.0.1:een |
| `.env.example` | Pohja palvelimen `.env`-tiedostolle |
| `bootstrap.sh` | Kertaluonteinen palvelimen asennus: päivitykset, palomuuri, SSH-kovennus, Docker, Tailscale, varmuuskopioajastin |
| `backup.sh` | `pg_dump` + salaisuuksien master key, config ja liitetiedostot, säilytys 14 päivää |
| `cloud-init.yaml` | Hetznerin "Cloud config" -kenttään liitettävä user data, joka ajaa `bootstrap.sh`:n ensimmäisellä käynnistyksellä |
| `update.sh` | Varmuuskopio, uusi upstream-digest `.env`:iin, pull ja uudelleenkäynnistys |

## Ennen aloitusta

1. Hetzner Cloud -tili ja SSH-avain (`ssh-keygen -t ed25519`).
2. Tailscale-tili ja Tailscale-sovellus omalla koneella ja puhelimella.
3. Claude-tilaus (Pro tai Max) ja Claude Code omalla koneella. Agentit käyttävät tilauksen
   kiintiötä tunnisteella, jonka teet omalla koneellasi:

   ```sh
   claude setup-token   # avaa selaimen, hyväksy, kopioi tulostettu tunniste
   ```

   Tunniste on voimassa vuoden. Laita kalenteriin muistutus uusia se ennen vanhenemista.

## Asennus

1. Luo Hetznerissä palvelin: **CX33**, sijainti **Helsinki**, image **Ubuntu 24.04**,
   oma SSH-avain, **Backups** päälle.
   Nopein tapa: liitä `cloud-init.yaml` kenttään **Cloud config**. Palvelin ajaa silloin
   vaiheen 2 itse (loki: `/var/log/paperclip-bootstrap.log`). Jos liität mukaan Tailscale
   auth keyn, myös Tailscale-kirjautuminen hoituu; muuten aja SSH:lla `tailscale up --hostname=paperclip`.
2. Ilman cloud-initiä: kirjaudu ja hae tämä kansio:

   ```sh
   ssh root@<palvelimen-ip>
   git clone --depth 1 --branch master https://github.com/Lazy-Toe/paperclip.git /root/paperclip-src
   cd /root/paperclip-src/deploy/hetzner
   ./bootstrap.sh
   ```

   `tailscale up` tulostaa kirjautumisosoitteen. Avaa se selaimessa ja hyväksy palvelin tailnetiin.
3. Täydennä `.env` (salaisuudet on jo generoitu):

   ```sh
   cd /opt/paperclip
   nano .env   # PAPERCLIP_PUBLIC_URL ja CLAUDE_CODE_OAUTH_TOKEN
   ```

   Ota Tailscalen hallintapaneelista käyttöön **MagicDNS** ja **HTTPS Certificates**,
   jotta `ts.net`-osoite ja varmenne toimivat.
4. Käynnistä ja julkaise tailnetiin:

   ```sh
   docker compose up -d
   docker compose logs -f server      # odota, että palvelin on valmis
   curl -fsS http://127.0.0.1:3100/api/health
   tailscale serve --bg --https=443 http://127.0.0.1:3100
   ```

5. Avaa `PAPERCLIP_PUBLIC_URL` selaimessa, luo tili ja valitse **Claim this instance**.
6. Luo yritys ja ensimmäinen agentti. Aseta agentille budjettiraja ennen ensimmäistä ajoa.

## Ylläpito

- **Päivitys:** `cd /opt/paperclip && ./update.sh`. Skripti ottaa varmuuskopion ensin.
  Paluu edelliseen versioon: palauta vanha `PAPERCLIP_IMAGE`-rivi `.env.bak-*`-tiedostosta
  ja aja `docker compose up -d`.
- **Varmuuskopiot:** ajastin `paperclip-backup.timer` ajaa `backup.sh`:n joka yö klo 03.30 UTC.
  Tarkista: `systemctl list-timers paperclip-backup.timer` ja `ls -lh /opt/paperclip/backups`.
  `files-*.tar.gz` sisältää salaisuuksien master keyn: ilman sitä tallennetut salaisuudet ovat
  menetetty. Kopioi varmuuskopiot säännöllisesti myös palvelimen ulkopuolelle.
- **Palautus:**

  ```sh
  docker compose exec -T db pg_restore -U paperclip -d paperclip --clean --if-exists < backups/db-<aika>.dump
  docker compose exec -T server tar -C /paperclip -xzf - < backups/files-<aika>.tar.gz
  docker compose restart server
  ```

- **Lokit:** `docker compose logs -f server`.

## Tilauksesta API-avaimeen

Tilauksella on käyttörajat, ja agentit pysähtyvät, kun kiintiö täyttyy. Tilauksen
käyttö jatkuvasti ajaville autonomisille agenteille voi myös olla ristiriidassa
Anthropicin kuluttajaehtojen kanssa, joten tarkista ehdot. Kun siirryt käyttöperusteiseen
laskutukseen, poista kommentti `ANTHROPIC_API_KEY`-riviltä `.env`:ssä, lisää avain ja
aja `docker compose up -d`. API-avain ohittaa tilaustunnisteen automaattisesti.

Tunnisteen uusiminen: aja `claude setup-token` uudelleen omalla koneellasi, vaihda arvo
`.env`:iin ja aja `docker compose up -d`.

## Julkinen osoite myöhemmin

Jos tarvitset julkisen osoitteen (ulkoiset webhookit, muut käyttäjät), lisää oma
domain ja käänteisproxy (esim. Caddy automaattisella HTTPS:llä), avaa portit 80/443
palomuurista ja vaihda `PAPERCLIP_DEPLOYMENT_EXPOSURE=public` sekä
`PAPERCLIP_PUBLIC_URL` uuteen osoitteeseen. Julkisessa tilassa ensimmäinen admin
luodaan CLI-kutsulla `paperclipai auth bootstrap-ceo` (malli: `scripts/docker-onboard-smoke.sh`).
Katso `doc/DEPLOYMENT-MODES.md`.
