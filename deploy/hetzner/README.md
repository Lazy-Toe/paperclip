# Paperclip Hetzner-palvelimelle (Tailscale-yksityinen)

Yksi Ubuntu 24.04 -palvelin, jossa Paperclip ja PostgreSQL 18 pyörivät Docker
Composella. Sovellus ei näy julkiseen internetiin: siihen päästään vain
Tailscalen kautta osoitteella `https://paperclip.<tailnet>.ts.net`.

| Tiedosto | Tehtävä |
| --- | --- |
| `compose.yml` | Paperclip (upstream-image digestiin lukittuna) + Postgres 18 viritettynä 4 Gt:n palvelimelle, portti vain 127.0.0.1:een |
| `.env.example` | Pohja palvelimen `.env`-tiedostolle |
| `bootstrap.sh` | Kertaluonteinen palvelimen asennus: päivitykset, 4 Gt swap, palomuuri, SSH-kovennus, Docker, Tailscale, varmuuskopioajastin |
| `user-data.sh` | Hetznerin "Cloud config" -kenttään liitettävä user data (bash, ei YAML), joka ajaa `bootstrap.sh`:n ensimmäisellä käynnistyksellä |
| `backup.sh` | `pg_dump` + salaisuuksien master key, config ja liitetiedostot, säilytys 14 päivää |
| `update.sh` | Varmuuskopio, uusi upstream-digest `.env`:iin, pull ja uudelleenkäynnistys |

## Palvelinkoko

Oletus on pienin x86-malli **CX23** (2 vCPU, 4 Gt RAM, 40 Gt NVMe) Helsingissä,
5,99 €/kk (Hetznerin hinnasto 12/2026, ilman ALV:tä). Se riittää Paperclipille,
Postgresille ja 1–2 samanaikaiselle agenttiajolle; swap pehmentää muistipiikit.

- **Jos CX23 ei ole tilattavissa** (Hetzner on rajoittanut Cost-Optimized-mallien saatavuutta),
  valitse **CPX22** (2 vCPU, 4 Gt, 80 Gt), Helsingissä 16,99 €/kk. Paketti toimii sellaisenaan.
- **Isompaan malliin skaalaus:** Hetzner Console > palvelin > **Rescale** > esim. CX33 (8 Gt).
  Valitse "CPU and RAM only", niin levy ei kasva ja paluu pienempään onnistuu.
  Palvelin sammuu noin minuutiksi. Nosta sen jälkeen `compose.yml`:n `shared_buffers`
  (esim. 1GB) ja `effective_cache_size` (esim. 4GB) ja aja `docker compose up -d`.
- **Merkki skaalaustarpeesta:** `free -h` näyttää swapin jatkuvasti käytössä, tai agenttiajot
  hidastuvat, kun useampi pyörii kerralla.

## Ennen aloitusta

1. Hetzner Cloud -tili ja SSH-avain (`ssh-keygen -t ed25519`).
2. Tailscale-tili ja Tailscale-sovellus omalla koneella ja puhelimella.
3. Claude API -avain (platform.claude.com) ja saldoa tilillä.

## Asennus

1. Luo Hetznerissä palvelin: **CX23** (tai CPX22), sijainti **Helsinki**, image **Ubuntu 24.04**,
   Backups valinnainen (+20 % hintaan). SSH-avain on valinnainen: palvelimelle pääsee
   Tailscale SSH:lla (`ssh root@paperclip` miltä tahansa tailnetin laitteelta).
   Liitä `user-data.sh` kenttään **Cloud config** ja korvaa siinä `TS_AUTHKEY_HERE`
   Tailscale auth keyllä ja `ANTHROPIC_KEY_HERE` API-avaimella. Palvelin asentaa itsensä,
   täyttää `.env`:n, käynnistää Paperclipin ja julkaisee sen osoitteeseen
   `https://paperclip.<tailnet>.ts.net` noin 15 minuutissa (loki:
   `/var/log/paperclip-bootstrap.log`). Siirry silloin suoraan vaiheeseen 6.
2. Ilman cloud-initiä: kirjaudu ja aja asennus käsin:

   ```sh
   ssh root@<palvelimen-ip>
   git clone --depth 1 --branch master https://github.com/Lazy-Toe/paperclip.git /root/paperclip-src
   cd /root/paperclip-src/deploy/hetzner
   ./bootstrap.sh
   ```

3. Täydennä `.env` (salaisuudet on jo generoitu):

   ```sh
   cd /opt/paperclip
   nano .env   # PAPERCLIP_PUBLIC_URL ja ANTHROPIC_API_KEY
   ```

   Ota Tailscalen hallintapaneelista käyttöön **MagicDNS** ja **HTTPS Certificates**.
4. Jos siirrät paikallisen Paperclipin datan, tee se nyt (ks. alla) ennen ensimmäistä käynnistystä.
5. Käynnistä ja julkaise tailnetiin:

   ```sh
   docker compose up -d
   docker compose logs -f server      # odota, että palvelin on valmis
   curl -fsS http://127.0.0.1:3100/api/health
   tailscale serve --bg --https=443 http://127.0.0.1:3100
   ```

6. Avaa `PAPERCLIP_PUBLIC_URL`, luo tili ja valitse **Claim this instance**.
   Siirretyllä datalla claim tehdään lokissa näkyvällä kertalinkillä (ks. alla).
7. Aseta jokaiselle agentille kuukausibudjetti ennen ensimmäistä ajoa.

## Paikallisen Paperclipin siirto palvelimelle

Siirretään tietokanta, salaisuuksien master key ja liitetiedostot. Paikallista
`config.json`:ia ei siirretä: palvelin käyttää omaansa.

**Omalla koneella** (paikallinen Paperclip käynnissä, agentit pysäytettyinä):

```sh
npx paperclipai db:backup --dir ~/paperclip-siirto        # tulostaa .sql.gz-tiedoston polun
tar -C ~/.paperclip -czf ~/paperclip-siirto/files.tar.gz \
  instances/default/secrets instances/default/data/storage
ssh root@paperclip mkdir -p /opt/paperclip/migrate
scp ~/paperclip-siirto/* root@paperclip:/opt/paperclip/migrate/
```

**Palvelimella** (vaihe 4, ennen kuin `server` on koskaan käynnistynyt):

```sh
cd /opt/paperclip
docker compose up -d db
gunzip -c migrate/paperclip-*.sql.gz \
  | docker compose exec -T db psql -v ON_ERROR_STOP=1 -U paperclip -d paperclip
docker compose create server
mkdir -p migrate/files && tar -C migrate/files -xzf migrate/files.tar.gz
docker compose cp migrate/files/instances server:/paperclip/
docker compose up -d
docker compose logs server | grep board-claim     # kertalinkki adminin claimiin
```

Loki näyttää linkin muodossa `http://localhost:3100/board-claim/...`. Vaihda alkuosa
`PAPERCLIP_PUBLIC_URL`:ksi ja avaa linkki kirjautuneena: se siirtää paikallisen
"local-board"-adminin oikeudet tilillesi. Tarkista sen jälkeen agenttien työhakemistot
ja adapterit: koneesi polut (esim. `/Users/...`) eivät ole palvelimella, ja agentit
tarvitsevat API-avaimen palvelimen `.env`:stä tai Secrets-sidonnoista.

Jos tuonti epäonnistuu, aloita puhtaalta pöydältä: `docker compose down -v` poistaa
palvelimen tietokannan ja datan, minkä jälkeen siirron voi ajaa uudelleen.

## DCC agenttien käyttöön (valinnainen)

`dcc-mcp/` on pieni MCP-palvelin, jolla agentit lukevat Deal Command Centerin diilejä
ja tekevät niihin muutosehdotuksia. Ehdotus jää DCC:hen tilaan `pending`, ja ihminen
hyväksyy sen. Palvelin kirjautuu DCC:n Supabaseen omalla agenttikäyttäjällä, joten
DCC:n rivitason oikeudet pätevät sellaisenaan. Palvelimella ei ole julkaistua porttia.
Paperclip tavoittaa sen compose-verkossa osoitteessa `http://dcc-mcp:8080/mcp`.
Salaisuudet ovat erillisessä tiedostossa `dcc-mcp.env`, joten Paperclip ja sen agentit
eivät näe DCC:n salasanaa.

Työkalut: `dcc_list_deals`, `dcc_get_deal`, `dcc_pipeline_summary` ja `dcc_list_proposals`
ovat lukuja. `dcc_propose_change` luo hyväksyttävän ehdotuksen. `dcc_apply_change` muuttaa
diiliä suoraan (MEDDIC-pisteet, vaihe, close date, arvo, ARR ja muistiinpano historiaan):
se ottaa ensin kopion diilistä (`deal_snapshots`) ja kirjaa muutoksen arvoineen ennen ja jälkeen
tauluihin `agent_executions` ja `activity_log` (näkyy diilin historiassa). `dcc_revert_change`
palauttaa muutoksen. `dcc_create_deal` luo uuden diilin funneliin (vaihe organisaation
vaiheista, oletuksena ensimmäinen) ja kirjaa luonnin historiaan. Se kieltäytyy, jos samanniminen
avoin diili on jo olemassa. `dcc_update_details` täyttää diilin välilehdet: stakeholderit
(yhdistetään nimellä), MEDDPICC-tekstit (Implicate Pain, kriteerikohtaiset muistiinpanot, PP ja CO),
yritysprofiilin kentät, muistiinpanot, deal review'n ja next stepin (suunniteltu aktiviteetti).
Kenttämuutokset kirjataan ja peruttavissa `dcc_revert_change`:lla; luotu next step poistetaan DCC:ssä. Diilejä ei poisteta, arkistoida eikä siirretä toiselle.

**Agenttikäyttäjän rooli DCC:ssä** ratkaisee, mitä agentti näkee:

| Rooli | Näkee | Voi ehdottaa ja muuttaa |
| --- | --- | --- |
| `viewer` | kaikki organisaation diilit | ei |
| `manager` | oman tiiminsä diilit | kyllä, tiiminsä diileihin |
| `sales_rep` | vain omat diilinsä (agentilla ei ole yhtään) | ei käytännössä |

Lukemiseen riittää `viewer`, muutoksiin tarvitaan `manager` diilien tiimissä (DCC:n SQL Editor):

```sql
update public.user_roles set role = 'viewer'
where user_id = (select id from auth.users where email = '<agentin sähköposti>');
```

**Käyttöönotto palvelimella yhdellä komennolla** (kysyy arvot, käynnistää ja testaa):

```sh
cd /root/paperclip-src && git pull && bash deploy/hetzner/dcc-mcp/install.sh
```

Sama käsin:

```sh
cd /root/paperclip-src && git pull
install -d -m 750 /opt/paperclip/dcc-mcp
cp deploy/hetzner/dcc-mcp/{Dockerfile,.dockerignore,package.json,package-lock.json,lib.mjs,server.mjs} /opt/paperclip/dcc-mcp/
cp deploy/hetzner/compose.yml /opt/paperclip/compose.yml
cd /opt/paperclip
install -m 600 /root/paperclip-src/deploy/hetzner/dcc-mcp/dcc-mcp.env.example dcc-mcp.env
sed -i "s/^DCC_MCP_TOKEN=.*/DCC_MCP_TOKEN=$(openssl rand -hex 32)/" dcc-mcp.env
nano dcc-mcp.env            # DCC_SUPABASE_ANON_KEY, DCC_AGENT_EMAIL, DCC_AGENT_PASSWORD
echo 'COMPOSE_PROFILES=dcc' >> .env
docker compose up -d --build
docker compose logs --tail 20 dcc-mcp   # "dcc-mcp listening on :8080"
grep DCC_MCP_TOKEN dcc-mcp.env           # tämä arvo Paperclipiin
```

**Liitos Paperclipissa:** Apps > Connect your own tool > Connect. MCP server URL on
`http://dcc-mcp:8080/mcp`, ja todennukseksi valitaan bearer-avain, jonka arvo on
`DCC_MCP_TOKEN`. Anna yhteys agentille, jonka pitää käyttää DCC:tä. Lukutyökalut
luokitellaan lukemiseksi, ja `dcc_propose_change` kirjoittamiseksi, joten sille voi
asettaa hyväksyntäpolitiikan (`doc/MCP-ACCESS-GOVERNANCE.md`).

## Uusien Claude-agenttien oletus: tilaus ja CLI

Upstream-imagessa uusi Claude-agentti syntyy `paperclip_runner`-adapterilla (ACPX) tai
`claude_local`-adapterilla ACP-moottorilla, ja kumpikin kaatuu tässä kontissa
(paperclipai/paperclip#18557). Tietokantatriggeri `claude-default/claude-default.sql`
korjaa uuden agentin luontihetkellä: `adapterType: claude_local` ja `engine: cli`.
Malli, ympäristömuuttujat ja muut asetukset säilyvät. Agentti käyttää palvelimelle
kirjautunutta Claude-tilausta, kun agentille ei ole valittu API-avainta.

Koskee vain uusia agentteja. Olemassa oleviin ja myöhempiin muokkauksiin (myös
Advanced YAML:ssa takaisin `paperclip_runner`iin) se ei koske. Codex- ja muut adapterit
ennallaan. `update.sh` asentaa triggerin uudelleen päivityksen jälkeen.

```sh
cd /root/paperclip-src && git pull && bash deploy/hetzner/claude-default/install.sh
```

Poisto: `docker compose exec -T db psql -U paperclip -d paperclip -c "DROP TRIGGER IF EXISTS hetzner_claude_default ON public.agents"`.

## Ylläpito

- **Päivitys:** `cd /opt/paperclip && ./update.sh`. Skripti ottaa varmuuskopion ensin.
  Paluu edelliseen versioon: palauta vanha `PAPERCLIP_IMAGE`-rivi `.env.bak-*`-tiedostosta
  ja aja `docker compose up -d`.
- **Varmuuskopiot:** ajastin `paperclip-backup.timer` ajaa `backup.sh`:n joka yö klo 03.30 UTC.
  Tarkista: `systemctl list-timers paperclip-backup.timer` ja `ls -lh /opt/paperclip/backups`.
  `files-*.tar.gz` sisältää salaisuuksien master keyn: ilman sitä tallennetut salaisuudet
  menetetään. Kopioi varmuuskopiot säännöllisesti myös palvelimen ulkopuolelle.
- **Palautus:**

  ```sh
  docker compose exec -T db pg_restore -U paperclip -d paperclip --clean --if-exists < backups/db-<aika>.dump
  docker compose exec -T server tar -C /paperclip -xzf - < backups/files-<aika>.tar.gz
  docker compose restart server
  ```

- **Lokit:** `docker compose logs -f server`. **Muisti:** `free -h`, `docker stats`.

## API-avain vai tilaus

Oletus on `ANTHROPIC_API_KEY`: käyttöperusteinen laskutus on Anthropicin ehtojen mukainen
reitti automaattisille agenteille. Vaihtoehto on Pro/Max-tilauksen tunniste
(`claude setup-token` omalla koneella, voimassa vuoden) riville `CLAUDE_CODE_OAUTH_TOKEN`.
Se on käytössä vain, kun `ANTHROPIC_API_KEY` puuttuu. Tilauksella on käyttörajat, ja
jatkuvasti ajavat agentit voivat olla ristiriidassa kuluttajaehtojen kanssa.

## Julkinen osoite myöhemmin

Jos tarvitset julkisen osoitteen (ulkoiset webhookit, muut käyttäjät), lisää oma
domain ja käänteisproxy (esim. Caddy automaattisella HTTPS:llä), avaa portit 80/443
palomuurista ja vaihda `PAPERCLIP_DEPLOYMENT_EXPOSURE=public` sekä
`PAPERCLIP_PUBLIC_URL` uuteen osoitteeseen. Julkisessa tilassa ensimmäinen admin
luodaan CLI-kutsulla `paperclipai auth bootstrap-ceo` (malli: `scripts/docker-onboard-smoke.sh`).
Katso `doc/DEPLOYMENT-MODES.md`.
