# Установка на Linux-сервер (Debian / Ubuntu), без Docker

> English version: [../../INSTALL.md](../../INSTALL.md)

Это единственное руководство по установке. Что делает модуль и как им пользоваться: [DOCUMENTATION.md](DOCUMENTATION.md).

Схема: папка проекта кладётся на сервер, рядом ставятся ONLYOFFICE и LibreOffice, всё запускается как обычные службы.
Что **не проверялось** (написано по документации продуктов, не по запуску у нас), помечено словом «не проверено».

## 0. Что получится

Четыре программы на одном сервере:

```
Браузер ──► docgen (Node, порт 3020) ◄──► ONLYOFFICE Document Server (порт 8080)
                 │
                 ├──► Postgres (ваша база с данными)
                 └──► LibreOffice (делает PDF)
```

Секрет `JWT_SECRET` связывает docgen и ONLYOFFICE: **он должен быть одинаковым в обоих местах** (шаги 4 и 5). Если не совпадёт, редактор не откроется.

## 1. Что нужно на сервере

| Что | Зачем | Проверка |
|---|---|---|
| Node.js 20 или новее | запускает docgen | `node -v` |
| Postgres | уже стоит на сервере. docgen просто подключается к вашей базе (`DATABASE_URL`) и создаёт в ней свою схему `docgen`. Для самого ONLYOFFICE нужна ещё одна отдельная база `onlyoffice` (можно на том же сервере Postgres, шаг 4) | `psql --version` |
| ONLYOFFICE Document Server | редактор шаблонов | шаг 4 |
| LibreOffice | PDF (для одного Word не нужен) | шаг 6 |

Установка Node.js 22 (если нет или старее 20):

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
```

## 2. Перенос проекта

1. В поставляемой папке уже лежит всё нужное: код, `node_modules` (только рабочие зависимости, около 12 МБ) и подпапка `installers/` с установщиками ONLYOFFICE и LibreOffice. Файла `.env` в ней нет, его вы создадите на сервере (шаг 5). Если собираете папку сами, не кладите в неё `.env`, `data` и установщики.
2. Скопируйте папку на сервер, например в `/opt/docgen` (архивом или `scp`/флешкой):

```bash
sudo mkdir -p /opt/docgen && sudo chown $USER /opt/docgen
cp -r docgen-release/. /opt/docgen/            # или tar -xzf docgen.tar.gz -C /opt/docgen
cd /opt/docgen
```

`npm ci` на сервере не нужен: `node_modules` уже в папке. В рабочих зависимостях (114 пакетов) нет файлов, зависящих от системы, поэтому их можно собрать на любой ОС. Если `node_modules` нет, выполните `npm ci --omit=dev` на компьютере с интернетом и перенесите папку вместе с проектом.

Таблицы своего модуля docgen создаёт сам при первом запуске (миграции), вручную ничего в базе делать не надо. Пользователю базы нужны права создавать схему `docgen` и таблицы в ней.

## 3. Придумайте секрет

```bash
openssl rand -hex 32
```

Получится строка из 64 символов. Это ваш `JWT_SECRET`. Сохраните её, она понадобится дважды: в настройках ONLYOFFICE (шаг 4) и в `.env` (шаг 5). Никому не показывайте.

## 4. ONLYOFFICE Document Server

Версия, которая ставится, это **Community Edition**: бесплатная, без пробного срока (30 дней относятся только к платным Enterprise и Developer).

**Сервер с интернетом:** ставьте из репозитория ONLYOFFICE командами ниже. **Сервер без интернета:** в папке `installers/` лежит `onlyoffice-documentserver_amd64.deb`; его зависимости (postgresql, redis, rabbitmq, nginx, шрифты) надо заранее скачать на машине с интернетом, см. раздел 12.

Инструкция: https://helpcenter.onlyoffice.com/server/linux/document/linux-installation.aspx. Команды ниже сверены с ней (на Debian сначала добавьте компонент `contrib` в `/etc/apt/sources.list`). Всё выполняется на сервере:

```bash
# 1) База и очереди для самого ONLYOFFICE (это не ваша база с данными)
sudo apt-get install -y postgresql
sudo -i -u postgres psql -c "CREATE USER onlyoffice WITH PASSWORD 'ПАРОЛЬ_ONLYOFFICE';"
sudo -i -u postgres psql -c "CREATE DATABASE onlyoffice OWNER onlyoffice;"
sudo apt-get install -y redis-server rabbitmq-server

# 2) Ключ и репозиторий ONLYOFFICE
mkdir -p -m 700 ~/.gnupg
curl -fsSL https://download.onlyoffice.com/GPG-KEY-ONLYOFFICE | gpg --no-default-keyring --keyring gnupg-ring:/tmp/onlyoffice.gpg --import
chmod 644 /tmp/onlyoffice.gpg
sudo chown root:root /tmp/onlyoffice.gpg
sudo mv /tmp/onlyoffice.gpg /usr/share/keyrings/onlyoffice.gpg
echo "deb [signed-by=/usr/share/keyrings/onlyoffice.gpg] https://download.onlyoffice.com/repo/debian squeeze main" | sudo tee /etc/apt/sources.list.d/onlyoffice.list
sudo apt-get update

# 3) Порт 8080, чтобы не занимать 80 (не из инструкции, по памяти, не проверено; если пропустить, редактор будет на порту 80, тогда во всех адресах ниже вместо 8080 порт 80)
echo onlyoffice-documentserver onlyoffice/ds-port select 8080 | sudo debconf-set-selections

# 4) Шрифты и сам редактор (в конце спросит пароль пользователя onlyoffice из пункта 1)
sudo apt-get install -y ttf-mscorefonts-installer
sudo apt-get install -y onlyoffice-documentserver
```

Проверка: `curl http://localhost:8080/healthcheck` должна вернуть `true` (первый запуск занимает пару минут).

**Если на сервере нет интернета**, смотрите раздел 12: там подробно, что скачать заранее и как перенести. Если база Postgres на сервере уже стоит, ставить её заново не надо: пропустите `apt-get install postgresql` и создайте в ней пользователя и базу `onlyoffice` теми же двумя командами `psql` (понадобится учётная запись с правом создавать роли и базы).

### Секрет и «частные адреса»

Откройте от root файл `/etc/onlyoffice/documentserver/local.json` (`default.json` не трогайте) и **объедините** со своим содержимым этот блок (вместо `ВАШ_СЕКРЕТ` ваша строка из шага 3, во всех четырёх местах одна и та же):

```json
{
  "services": {
    "CoAuthoring": {
      "token": {
        "enable": { "browser": true, "request": { "inbox": true, "outbox": true } }
      },
      "secret": {
        "browser": { "string": "ВАШ_СЕКРЕТ" },
        "inbox":   { "string": "ВАШ_СЕКРЕТ" },
        "outbox":  { "string": "ВАШ_СЕКРЕТ" },
        "session": { "string": "ВАШ_СЕКРЕТ" }
      },
      "request-filtering-agent": {
        "allowPrivateIPAddress": true,
        "allowMetaIPAddress": true
      }
    }
  }
}
```

Про блок `request-filtering-agent`: с версии 7.4 редактор по умолчанию не ходит на «частные» адреса (localhost, 192.168…), а docgen стоит на том же сервере, то есть для него адрес именно такой. Без этого документ не откроется или не сохранится.

Если в файле уже что-то есть, не затирайте, а вписывайте эти ключи внутрь существующих `services` → `CoAuthoring`. После правки перезапуск:

```bash
sudo supervisorctl restart all
```

## 5. Файл `.env` у docgen

```bash
cd /opt/docgen
cp .env.example .env
chmod 600 .env
nano .env
```

Что вписать (если ONLYOFFICE и docgen на одном сервере, как здесь):

| Строка | Что поставить |
|---|---|
| `DATABASE_URL` | `postgres://ПОЛЬЗОВАТЕЛЬ:ПАРОЛЬ@АДРЕС:5432/ИМЯ_БАЗЫ`: подключение к вашей уже работающей базе с данными (если Postgres на этом же сервере, адрес `localhost`) |
| `DB_SCHEMA` | схема с вашими таблицами, обычно `public` |
| `PORT` | `3020`, если не занят |
| `STORAGE_DIR` | где хранить шаблоны, например `/var/lib/docgen/templates`. Создайте: `sudo mkdir -p /var/lib/docgen/templates && sudo chown $USER /var/lib/docgen/templates`. **Включите папку в резервные копии** |
| `JWT_SECRET` | **ваш секрет из шага 3**, тот же, что в `local.json` |
| `DOCS_URL` | адрес редактора **так, как его видит браузер человека**: `http://IP_СЕРВЕРА:8080` или ваш домен (если домен и https, то `https://…`) |
| `DOCS_INTERNAL_URL` | тот же редактор **так, как его видит docgen**: `http://localhost:8080` |
| `HOST_URL_FOR_DOCS` | docgen **так, как его видит редактор**, с `/docgen` на конце: `http://localhost:3020/docgen` |
| `DOCGEN_LIBREOFFICE_DIR` | нужен, только если PDF не создаётся (шаг 6) |

Главное, что путают: **адресов три**. Браузер, docgen и ONLYOFFICE видят друг друга по-разному. На одном сервере внутренние два адреса это просто `localhost`, а для браузера нужен настоящий адрес сервера.

## 6. LibreOffice (для PDF)

### Из архива `installers/LibreOffice_26.8.1_Linux_x86-64_deb.tar.gz`

```bash
tar -xzf installers/LibreOffice_26.8.1_Linux_x86-64_deb.tar.gz
cd LibreOffice_*_Linux_x86-64_deb/DEBS
sudo dpkg -i *.deb
```

Найдите папку с файлом `soffice.bin`:

```bash
ls /opt/libreoffice*/program/soffice.bin
```

и впишите её в `.env` (имя папки зависит от версии, берите из вывода команды):

```
DOCGEN_LIBREOFFICE_DIR=/opt/libreoffice26.8/program
```

### Через apt (если есть интернет и версия не важна)

```bash
sudo apt-get install -y libreoffice-writer libreoffice-calc
```

В этом случае `DOCGEN_LIBREOFFICE_DIR` обычно не нужен.

### Шрифты

Иначе в PDF будут не те буквы:

```bash
sudo apt-get install -y fonts-dejavu fonts-liberation
```

Если в документах свои шрифты (Times New Roman, Arial), поставьте `ttf-mscorefonts-installer` (он уже стоит с шага 4) или положите нужные `.ttf` в `/usr/local/share/fonts` и выполните `fc-cache -f`.

## 7. Запуск и автозапуск (systemd)

Проверочный запуск руками:

```bash
cd /opt/docgen
node app.js
```

В консоли должно появиться `docgen: http://localhost:3020/docgen`. Остановить: Ctrl+C.

Постоянный запуск. Создайте файл `/etc/systemd/system/docgen.service`:

```ini
[Unit]
Description=docgen
After=network.target postgresql.service

[Service]
WorkingDirectory=/opt/docgen
ExecStart=/usr/bin/node app.js
Restart=always
User=ПОЛЬЗОВАТЕЛЬ_ПОД_КОТОРЫМ_ЗАПУСКАТЬ
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

Путь к node узнайте командой `which node` и поставьте его вместо `/usr/bin/node`, если отличается. Включить:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now docgen
sudo systemctl status docgen        # должно быть active (running)
journalctl -u docgen -f             # журнал
```

Секреты читаются из `/opt/docgen/.env`. Пользователь службы должен иметь право читать этот файл и писать в `STORAGE_DIR`.

## 8. Порты и доступ

- `3020` (docgen) и `8080` (ONLYOFFICE) должны быть доступны браузеру пользователей. Между собой они на одном сервере и общаются через `localhost`.
- Если вы за nginx с `https`, ONLYOFFICE тоже должен открываться по `https`, иначе браузер заблокирует редактор на защищённой странице. Укажите в `DOCS_URL` именно `https://…`.
- Базу Postgres наружу открывать не надо.
- В самом docgen нет входа по паролю: закрыть доступ (пароль, VPN, nginx с авторизацией, ваш основной проект) должны вы.

## 9. Проверка

1. `curl http://localhost:3020/docgen/health` отвечает `{"ok":true}`.
2. `curl http://localhost:8080/healthcheck` отвечает `true`.
3. В браузере открыть `http://СЕРВЕР:3020/docgen/…` (список шаблонов, редактор), создать шаблон, открыть его. Должен открыться редактор ONLYOFFICE с панелью «Данные».
4. Внести правку и закрыть. Правка должна сохраниться (это проверяет путь ONLYOFFICE → docgen).
5. Сформировать документ в Word и в PDF.

## 10. Если не заработало

| Что видите | Причина |
|---|---|
| Редактор не открывается, «не удалось загрузить» | неверный `DOCS_URL` (браузер не достаёт) или секрет не совпал |
| В редакторе «ошибка загрузки документа» | не включён `allowPrivateIPAddress` или не перезапущен ONLYOFFICE |
| Документ открывается, но не сохраняется | то же самое, плюс неверный `HOST_URL_FOR_DOCS` |
| Ошибка про токен / JWT | секрет в `.env` и в `local.json` разный (проверьте все четыре места в `local.json`) |
| PDF не создаётся | не найден LibreOffice: задайте `DOCGEN_LIBREOFFICE_DIR` |
| В PDF «квадратики» или не те буквы | нет шрифтов (шаг 6) |
| Запуск падает с `DATABASE_URL is not set` | не создан `.env` или нет этой строки |
| Ошибка миграции | у пользователя базы нет прав создавать схему `docgen` |

Для разбора присылайте последние строки `journalctl -u docgen` и логи ONLYOFFICE (`/var/log/onlyoffice/documentserver/`).

## 11. Обновление

```bash
cd /opt/docgen
# заменить файлы проекта, НЕ трогая .env и папку STORAGE_DIR
npm ci --omit=dev
sudo systemctl restart docgen
```

Миграции применятся сами.

## 12. Если на сервере нет интернета

Идея: всё, что нужно, один раз скачивается на компьютере **с интернетом и такой же версией Ubuntu** (подойдёт виртуалка, например VirtualBox), потом переносится на сервер флешкой или по локальной сети. Версию и разрядность проверьте на обеих машинах: `cat /etc/os-release` и `uname -m` (должно совпасть, обычно `x86_64`). Шаги ниже собраны из документации Ubuntu/ONLYOFFICE и **не проверялись** на закрытом сервере.

### 12.1. Что скачать на машине с интернетом

Берите **чистую** установку Ubuntu: если нужный пакет там уже стоит, `apt` его не скачает.

1. **ONLYOFFICE и всё, что ему нужно.** Выполните на этой машине пункт 2 из блока команд шага 4 (ключ и репозиторий ONLYOFFICE, `apt-get update`), а дальше вместо установки только скачайте пакеты:

```bash
sudo apt-get install -y --download-only redis-server rabbitmq-server onlyoffice-documentserver
mkdir ~/offline && cp /var/cache/apt/archives/*.deb ~/offline/
```

Скачается сам редактор вместе с его зависимостями (nginx и прочее).
Если Postgres на сервере уже стоит, его отдельно не качайте, но клиентская часть может понадобиться: если при установке на сервере `dpkg` пожалуется на `postgresql-client`, скачайте и его тем же способом.

2. **Шрифты.** `ttf-mscorefonts-installer` при установке сам качает шрифты из интернета, на закрытом сервере он не сработает. Вместо него скачайте `fonts-liberation` и `fonts-dejavu-core` тем же способом, а нужные вашим документам шрифты (Times New Roman, Arial) возьмите файлами `.ttf` с Windows-компьютера: `C:\Windows\Fonts`.

3. **Node.js 20 или новее.** Скачайте с https://nodejs.org архив для Linux x64 (`node-v22.….-linux-x64.tar.xz`).

4. **Проект с зависимостями.** Достаточно любой машины с интернетом и Node 20+:

```bash
cd docgen
npm ci --omit=dev
```

Папку проекта целиком, вместе с получившейся `node_modules`, положите в архив. Собирать можно и на Windows (см. шаг 2).

5. **LibreOffice.** Ваш архив `LibreOffice_26.8.1_Linux_x86-64_deb.tar.gz` уже подходит для переноса. Ему на сервере могут потребоваться системные библиотеки, которых нет на минимальной Ubuntu. Если `dpkg` при установке сообщит об их отсутствии, скачайте их на машине с интернетом тем же способом (`--download-only`). Для PDF нужны только `libreoffice-writer` и `libreoffice-calc`.

### 12.2. Перенос и установка на сервере

Скопируйте на сервер: папку `~/offline` с `.deb`-файлами, архив Node.js, архив проекта, архив LibreOffice и шрифты. Дальше:

```bash
# пакеты (порядок подберёт apt, если ставить одной командой)
cd ~/offline
sudo apt-get install -y --no-download ./*.deb

# Node.js
sudo tar -xJf node-v22.*-linux-x64.tar.xz -C /usr/local --strip-components=1
node -v

# проект
sudo mkdir -p /opt/docgen && sudo chown $USER /opt/docgen
tar -xzf docgen.tar.gz -C /opt/docgen

# шрифты
sudo mkdir -p /usr/local/share/fonts/custom && sudo cp *.ttf /usr/local/share/fonts/custom/ && sudo fc-cache -f
```

Если ONLYOFFICE при установке попросит пароль базы, укажите пароль пользователя `onlyoffice` (создаётся в шаге 4).
Дальше всё как обычно: `local.json` и секрет (шаг 4), `.env` (шаг 5), LibreOffice из архива (шаг 6), автозапуск (шаг 7). В шаге 2 команду `npm ci` пропускайте: зависимости уже в архиве.

### 12.3. Что ещё не должно требовать интернета

- Браузер пользователя открывает редактор с сервера ONLYOFFICE, внешние сайты ему не нужны.
- В коде модуля (папки `server`, `plugin`, `app.js`) я не нашёл обращений к внешним сайтам: данные берутся из вашей базы и из JSON запроса. Для ONLYOFFICE то же не проверял.

## Не проверено

- запуск на вашем сервере и вашем дистрибутиве;
- установка ONLYOFFICE на вашем сервере (команды шага 4 сверены с официальной инструкцией, кроме строки про порт 8080);
- установка без интернета (раздел 12) целиком: версии и зависимости пакетов зависят от вашей Ubuntu;
- сборка LibreOffice 26.8.1 из архива (вариант через `apt` проще и предсказуемее).
