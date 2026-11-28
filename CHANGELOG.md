# Changelog

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), versions follow [SemVer](https://semver.org/).

## [1.0.0] - 2026-11-28

First release.

### Added
- docx/xlsx templates drawn in the ONLYOFFICE Docs Community editor; generation through Carbone, PDF through LibreOffice.
- Data sources from a Postgres database: "One record" and "List", relations by FOREIGN KEY, filter conditions, binding a list to a record of another source.
- Generating from the request JSON (`data`) without reading the database, and a hint about the expected structure (`GET /templates/:id/payload`).
- Own attributes (`kind: "custom"`): value, object, list, nested inner attributes. A key is searched by name in the whole JSON (the one closest to the start wins) or by a full dotted path. A missing key gives an empty place.
- The "Data" plugin for the editor (Russian interface): tabs "Источники" (sources), "+ Новый" (new), "+ Свой" (own).
- Safety: SQL identifiers only from the schema graph, values only as parameters, hiding of columns with sensitive names, docx structure check before output.
- Ready-to-run server (`npm start`, settings in `.env`) or embedding in your own Express app (`createDocgen`, `docgen.router`).
- Installation guide for Linux without Docker and without internet (`INSTALL.md`).
- Documentation in English (Russian version in `docs/ru`).
