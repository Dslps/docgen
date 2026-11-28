# Installation on a Linux server (Debian / Ubuntu), without Docker

This is the only installation guide. What the module does and how to use it: [DOCUMENTATION.md](DOCUMENTATION.md).
Russian version: [docs/ru/INSTALL.md](docs/ru/INSTALL.md).

The scheme: the project folder is put on the server, ONLYOFFICE and LibreOffice are installed next to it, everything runs as ordinary services.
What was **not verified** (written from the products' documentation, not from a run on our side) is marked "not verified".

## 0. What you get

Four programs on one server:

```
Browser ──► docgen (Node, port 3020) ◄──► ONLYOFFICE Document Server (port 8080)
                 │
                 ├──► Postgres (your database with the data)
                 └──► LibreOffice (makes PDF)
```

The `JWT_SECRET` secret ties docgen and ONLYOFFICE together: **it must be the same in both places** (steps 4 and 5). If it differs, the editor will not open.

## 1. What the server needs

| What | Why | Check |
|---|---|---|
| Node.js 20 or newer | runs docgen | `node -v` |
| Postgres | already on the server. docgen just connects to your database (`DATABASE_URL`) and creates its own schema `docgen` in it. ONLYOFFICE itself needs one more separate database `onlyoffice` (it can be on the same Postgres server, step 4) | `psql --version` |
| ONLYOFFICE Document Server | the template editor | step 4 |
| LibreOffice | PDF (not needed for Word alone) | step 6 |

Installing Node.js 22 (if it is missing or older than 20):

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
```

## 2. Transferring the project

1. The delivered folder already contains everything needed: the code, `node_modules` (production dependencies only, about 12 MB) and the subfolder `installers/` with the ONLYOFFICE and LibreOffice installers. There is no `.env` file in it; you create it on the server (step 5). If you assemble the folder yourself, do not put `.env`, `data` and the installers into it.
2. Copy the folder to the server, for example to `/opt/docgen` (as an archive or via `scp`/a flash drive):

```bash
sudo mkdir -p /opt/docgen && sudo chown $USER /opt/docgen
cp -r docgen-release/. /opt/docgen/            # or tar -xzf docgen.tar.gz -C /opt/docgen
cd /opt/docgen
```

`npm ci` is not needed on the server: `node_modules` is already in the folder. The production dependencies (114 packages) contain no OS-dependent files, so they can be built on any OS. If `node_modules` is missing, run `npm ci --omit=dev` on a computer with internet access and carry the folder over together with the project.

docgen creates its own tables on first start (migrations); you do not need to do anything in the database by hand. The database user needs rights to create the schema `docgen` and tables in it.

## 3. Make up a secret

```bash
openssl rand -hex 32
```

You get a string of 64 characters. This is your `JWT_SECRET`. Save it: you will need it twice, in the ONLYOFFICE settings (step 4) and in `.env` (step 5). Show it to nobody.

## 4. ONLYOFFICE Document Server

The version that gets installed is **Community Edition**: free, with no trial period (the 30 days apply only to the paid Enterprise and Developer editions).

**Server with internet:** install from the ONLYOFFICE repository with the commands below. **Server without internet:** the folder `installers/` holds `onlyoffice-documentserver_amd64.deb`; its dependencies (postgresql, redis, rabbitmq, nginx, fonts) must be downloaded beforehand on a machine with internet, see section 12.

Instructions: https://helpcenter.onlyoffice.com/server/linux/document/linux-installation.aspx. The commands below were checked against it (on Debian first add the component `contrib` to `/etc/apt/sources.list`). Everything is run on the server:

```bash
# 1) Database and queues for ONLYOFFICE itself (this is not your database with the data)
sudo apt-get install -y postgresql
sudo -i -u postgres psql -c "CREATE USER onlyoffice WITH PASSWORD 'ONLYOFFICE_PASSWORD';"
sudo -i -u postgres psql -c "CREATE DATABASE onlyoffice OWNER onlyoffice;"
sudo apt-get install -y redis-server rabbitmq-server

# 2) The ONLYOFFICE key and repository
mkdir -p -m 700 ~/.gnupg
curl -fsSL https://download.onlyoffice.com/GPG-KEY-ONLYOFFICE | gpg --no-default-keyring --keyring gnupg-ring:/tmp/onlyoffice.gpg --import
chmod 644 /tmp/onlyoffice.gpg
sudo chown root:root /tmp/onlyoffice.gpg
sudo mv /tmp/onlyoffice.gpg /usr/share/keyrings/onlyoffice.gpg
echo "deb [signed-by=/usr/share/keyrings/onlyoffice.gpg] https://download.onlyoffice.com/repo/debian squeeze main" | sudo tee /etc/apt/sources.list.d/onlyoffice.list
sudo apt-get update

# 3) Port 8080 so as not to occupy 80 (not from the instructions, from memory, not verified; if you skip it the editor will be on port 80, then use port 80 instead of 8080 in all addresses below)
echo onlyoffice-documentserver onlyoffice/ds-port select 8080 | sudo debconf-set-selections

# 4) Fonts and the editor itself (at the end it asks for the password of the onlyoffice user from item 1)
sudo apt-get install -y ttf-mscorefonts-installer
sudo apt-get install -y onlyoffice-documentserver
```

Check: `curl http://localhost:8080/healthcheck` must return `true` (the first start takes a couple of minutes).

**If the server has no internet access**, see section 12: it describes in detail what to download beforehand and how to carry it over. If Postgres is already installed on the server you do not need to install it again: skip `apt-get install postgresql` and create the user and the database `onlyoffice` in it with the same two `psql` commands (you need an account allowed to create roles and databases).

### The secret and "private addresses"

As root, open the file `/etc/onlyoffice/documentserver/local.json` (do not touch `default.json`) and **merge** this block with your content (instead of `YOUR_SECRET` put your string from step 3, the same one in all four places):

```json
{
  "services": {
    "CoAuthoring": {
      "token": {
        "enable": { "browser": true, "request": { "inbox": true, "outbox": true } }
      },
      "secret": {
        "browser": { "string": "YOUR_SECRET" },
        "inbox":   { "string": "YOUR_SECRET" },
        "outbox":  { "string": "YOUR_SECRET" },
        "session": { "string": "YOUR_SECRET" }
      },
      "request-filtering-agent": {
        "allowPrivateIPAddress": true,
        "allowMetaIPAddress": true
      }
    }
  }
}
```

About the `request-filtering-agent` block: since version 7.4 the editor by default does not go to "private" addresses (localhost, 192.168…), while docgen is on the same server, so for the editor its address is exactly that. Without this the document will not open or save.

If the file already has content, do not overwrite it; put these keys inside the existing `services` → `CoAuthoring`. After editing, restart:

```bash
sudo supervisorctl restart all
```

## 5. docgen's `.env` file

```bash
cd /opt/docgen
cp .env.example .env
chmod 600 .env
nano .env
```

What to fill in (if ONLYOFFICE and docgen are on one server, as here):

| Line | What to put |
|---|---|
| `DATABASE_URL` | `postgres://USER:PASSWORD@HOST:5432/DB_NAME`: the connection to your already running database with the data (if Postgres is on this same server, the host is `localhost`) |
| `DB_SCHEMA` | the schema with your tables, usually `public` |
| `PORT` | `3020` if it is free |
| `STORAGE_DIR` | where to keep templates, for example `/var/lib/docgen/templates`. Create it: `sudo mkdir -p /var/lib/docgen/templates && sudo chown $USER /var/lib/docgen/templates`. **Include the folder in backups** |
| `JWT_SECRET` | **your secret from step 3**, the same as in `local.json` |
| `DOCS_URL` | the editor's address **as the person's browser sees it**: `http://SERVER_IP:8080` or your domain (with a domain and https, `https://…`) |
| `DOCS_INTERNAL_URL` | the same editor **as docgen sees it**: `http://localhost:8080` |
| `HOST_URL_FOR_DOCS` | docgen **as the editor sees it**, with `/docgen` at the end: `http://localhost:3020/docgen` |
| `DOCGEN_LIBREOFFICE_DIR` | needed only if PDF is not created (step 6) |

What people mix up most: **there are three addresses**. The browser, docgen and ONLYOFFICE see each other differently. On one server the two internal addresses are simply `localhost`, while the browser needs the real address of the server.

## 6. LibreOffice (for PDF)

### From the archive `installers/LibreOffice_26.8.1_Linux_x86-64_deb.tar.gz`

```bash
tar -xzf installers/LibreOffice_26.8.1_Linux_x86-64_deb.tar.gz
cd LibreOffice_*_Linux_x86-64_deb/DEBS
sudo dpkg -i *.deb
```

Find the folder with the file `soffice.bin`:

```bash
ls /opt/libreoffice*/program/soffice.bin
```

and write it into `.env` (the folder name depends on the version, take it from the command output):

```
DOCGEN_LIBREOFFICE_DIR=/opt/libreoffice26.8/program
```

### Through apt (if there is internet and the version does not matter)

```bash
sudo apt-get install -y libreoffice-writer libreoffice-calc
```

In this case `DOCGEN_LIBREOFFICE_DIR` is usually not needed.

### Fonts

Otherwise PDF will have the wrong letters:

```bash
sudo apt-get install -y fonts-dejavu fonts-liberation
```

If your documents use their own fonts (Times New Roman, Arial), install `ttf-mscorefonts-installer` (it is already installed from step 4) or put the needed `.ttf` files into `/usr/local/share/fonts` and run `fc-cache -f`.

## 7. Starting and autostart (systemd)

A test run by hand:

```bash
cd /opt/docgen
node app.js
```

The console must show `docgen: http://localhost:3020/docgen`. Stop with Ctrl+C.

Permanent run. Create the file `/etc/systemd/system/docgen.service`:

```ini
[Unit]
Description=docgen
After=network.target postgresql.service

[Service]
WorkingDirectory=/opt/docgen
ExecStart=/usr/bin/node app.js
Restart=always
User=USER_TO_RUN_AS
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

Find the path to node with `which node` and put it in place of `/usr/bin/node` if it differs. Enable:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now docgen
sudo systemctl status docgen        # must be active (running)
journalctl -u docgen -f             # the log
```

Secrets are read from `/opt/docgen/.env`. The service user must be allowed to read this file and write to `STORAGE_DIR`.

## 8. Ports and access

- `3020` (docgen) and `8080` (ONLYOFFICE) must be reachable by the users' browsers. Between themselves they are on one server and talk through `localhost`.
- If you are behind nginx with `https`, ONLYOFFICE must also open over `https`, otherwise the browser blocks the editor on a secure page. Put exactly `https://…` into `DOCS_URL`.
- Do not open Postgres to the outside.
- docgen itself has no password login: you must close access (a password, VPN, nginx with authentication, your main project).

## 9. Checks

1. `curl http://localhost:3020/docgen/health` answers `{"ok":true}`.
2. `curl http://localhost:8080/healthcheck` answers `true`.
3. In the browser open `http://SERVER:3020/docgen/…` (template list, editor), create a template, open it. The ONLYOFFICE editor with the "Data" panel must open.
4. Make an edit and close. The edit must be saved (this checks the ONLYOFFICE → docgen path).
5. Generate a document in Word and in PDF.

## 10. If it did not work

| What you see | Cause |
|---|---|
| The editor does not open, "failed to load" | wrong `DOCS_URL` (the browser cannot reach it) or the secret does not match |
| "Document loading error" in the editor | `allowPrivateIPAddress` is not enabled or ONLYOFFICE was not restarted |
| The document opens but does not save | the same, plus a wrong `HOST_URL_FOR_DOCS` |
| An error about token / JWT | the secret differs in `.env` and in `local.json` (check all four places in `local.json`) |
| PDF is not created | LibreOffice not found: set `DOCGEN_LIBREOFFICE_DIR` |
| "Squares" or wrong letters in PDF | no fonts (step 6) |
| Start fails with `DATABASE_URL is not set` | `.env` was not created or lacks this line |
| A migration error | the database user has no rights to create the schema `docgen` |

For diagnosis send the last lines of `journalctl -u docgen` and the ONLYOFFICE logs (`/var/log/onlyoffice/documentserver/`).

## 11. Updating

```bash
cd /opt/docgen
# replace the project files, WITHOUT touching .env and the STORAGE_DIR folder
npm ci --omit=dev
sudo systemctl restart docgen
```

Migrations are applied by themselves.

## 12. If the server has no internet

The idea: everything needed is downloaded once on a computer **with internet and the same Ubuntu version** (a virtual machine will do, for example VirtualBox), then carried to the server on a flash drive or over the local network. Check the version and architecture on both machines: `cat /etc/os-release` and `uname -m` (they must match, usually `x86_64`). The steps below are assembled from the Ubuntu/ONLYOFFICE documentation and were **not verified** on a closed server.

### 12.1. What to download on the machine with internet

Take a **clean** Ubuntu installation: if a needed package is already installed there, `apt` will not download it.

1. **ONLYOFFICE and everything it needs.** On this machine run item 2 of the command block of step 4 (the ONLYOFFICE key and repository, `apt-get update`), and then instead of installing, only download the packages:

```bash
sudo apt-get install -y --download-only redis-server rabbitmq-server onlyoffice-documentserver
mkdir ~/offline && cp /var/cache/apt/archives/*.deb ~/offline/
```

The editor itself is downloaded together with its dependencies (nginx and the rest).
If Postgres is already installed on the server, do not download it separately, but the client part may be needed: if on installation on the server `dpkg` complains about `postgresql-client`, download it the same way.

2. **Fonts.** `ttf-mscorefonts-installer` downloads fonts from the internet when installed and will not work on a closed server. Instead download `fonts-liberation` and `fonts-dejavu-core` the same way, and take the fonts your documents need (Times New Roman, Arial) as `.ttf` files from a Windows computer: `C:\Windows\Fonts`.

3. **Node.js 20 or newer.** Download from https://nodejs.org the archive for Linux x64 (`node-v22.….-linux-x64.tar.xz`).

4. **The project with its dependencies.** Any machine with internet and Node 20+ is enough:

```bash
cd docgen
npm ci --omit=dev
```

Put the whole project folder, together with the resulting `node_modules`, into an archive. It can also be built on Windows (see step 2).

5. **LibreOffice.** Your archive `LibreOffice_26.8.1_Linux_x86-64_deb.tar.gz` is already suitable for transfer. On the server it may need system libraries that a minimal Ubuntu lacks. If `dpkg` reports they are missing during installation, download them on the machine with internet the same way (`--download-only`). PDF needs only `libreoffice-writer` and `libreoffice-calc`.

### 12.2. Transfer and installation on the server

Copy to the server: the folder `~/offline` with the `.deb` files, the Node.js archive, the project archive, the LibreOffice archive and the fonts. Then:

```bash
# packages (apt picks the order if you install with one command)
cd ~/offline
sudo apt-get install -y --no-download ./*.deb

# Node.js
sudo tar -xJf node-v22.*-linux-x64.tar.xz -C /usr/local --strip-components=1
node -v

# the project
sudo mkdir -p /opt/docgen && sudo chown $USER /opt/docgen
tar -xzf docgen.tar.gz -C /opt/docgen

# fonts
sudo mkdir -p /usr/local/share/fonts/custom && sudo cp *.ttf /usr/local/share/fonts/custom/ && sudo fc-cache -f
```

If ONLYOFFICE asks for the database password during installation, give the password of the `onlyoffice` user (created in step 4).
Then everything is as usual: `local.json` and the secret (step 4), `.env` (step 5), LibreOffice from the archive (step 6), autostart (step 7). In step 2 skip the `npm ci` command: the dependencies are already in the archive.

### 12.3. What else must not need internet

- The user's browser opens the editor from the ONLYOFFICE server; it needs no external sites.
- In the module's code (the folders `server`, `plugin`, `app.js`) I found no calls to external sites: data comes from your database and from the request JSON. I did not check the same for ONLYOFFICE.

## Not verified

- running on your server and your distribution;
- installing ONLYOFFICE on your server (the commands of step 4 were checked against the official instructions, except the port 8080 line);
- installation without internet (section 12) as a whole: versions and package dependencies depend on your Ubuntu;
- running LibreOffice 26.8.1 from the archive (the `apt` option is simpler and more predictable).
