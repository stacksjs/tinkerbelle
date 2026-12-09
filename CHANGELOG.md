# TinkerBelle Changelog

[Compare changes](https://github.com/stacksjs/tinkerbelle/compare/v0.2.8...v0.2.9)

## ✨ Features

- **desktop**: upgrade to home-app-v0.3.6 with zstd HOMEAPP3/.zst bundles and Windows Request.body fix ([b503f44](https://github.com/stacksjs/tinkerbelle/commit/b503f44)) _(by Chris)_

## Contributors

- _Chris_

[Compare changes](https://github.com/stacksjs/tinkerbelle/compare/v0.2.7...v0.2.8)

## ✨ Features

- **ui**: wire desktop controls, shortcuts, rAF batching, deep-link activation, and error handling ([99097ac](https://github.com/stacksjs/tinkerbelle/commit/99097ac)) _(by Chris)_

## 🐛 Bug Fixes

- **web**: harden checkout and changelog, update 0.2 beta site copy, and add Wave 2 tests ([2832866](https://github.com/stacksjs/tinkerbelle/commit/2832866)) _(by Chris)_
- **security**: harden SQL guards, SSH/boxes/MCP auth, redaction, and runner reliability ([e2ea59d](https://github.com/stacksjs/tinkerbelle/commit/e2ea59d)) _(by Chris)_

## ⚡ Performance Improvements

- **desktop**: cut launcher bundle by 49%, fix packaged MCP, and improve release downloads ([e10195a](https://github.com/stacksjs/tinkerbelle/commit/e10195a)) _(by Chris)_

## Contributors

- _Chris_

[Compare changes](https://github.com/stacksjs/tinkerbelle/compare/v0.2.6...v0.2.7)

## 🐛 Bug Fixes

- **desktop**: use zstd for AppImage compression and strip Windows wixpdb ([bb0fbfb](https://github.com/stacksjs/tinkerbelle/commit/bb0fbfb)) _(by Chris)_

## Contributors

- _Chris_

## v0.2.6

## ✨ Features

- **desktop**: build slim 3-OS releases with home-app and compressed views ([4685dfc](https://github.com/stacksjs/tinkerbelle/commit/4685dfc)) _(by Chris)_
- **ui**: add sandbox toggles, SQL diagnostics, result diff, exports, snippets, and history ([1891daf](https://github.com/stacksjs/tinkerbelle/commit/1891daf)) _(by Chris)_
- **tinker**: adopt protocol v3 with sandbox rollback, read-only guard, and live ops ([c3bfbd3](https://github.com/stacksjs/tinkerbelle/commit/c3bfbd3)) _(by Chris)_
- **desktop**: one palette for light and dark, and a fuller Settings window ([01af66d](https://github.com/stacksjs/tinkerbelle/commit/01af66d)) _(by Chris)_
- **desktop**: an installed update offers a restart, in Settings and in the status line ([28e2c8b](https://github.com/stacksjs/tinkerbelle/commit/28e2c8b)) _(by Chris)_
- **editor**: types for a snippet as the session runs it ([c6605be](https://github.com/stacksjs/tinkerbelle/commit/c6605be)) _(by Chris)_
- **desktop**: one surface, no title bar ([8bacdc2](https://github.com/stacksjs/tinkerbelle/commit/8bacdc2)) _(by Chris)_
- **desktop**: a Settings window, built from stx's Settings components ([5449e25](https://github.com/stacksjs/tinkerbelle/commit/5449e25)) _(by Chris)_
- **site**: Windows and Linux downloads, each with what a person should know first ([cece21b](https://github.com/stacksjs/tinkerbelle/commit/cece21b)) _(by Chris)_
- **desktop**: the window follows preferences, and Cmd+, asks for Settings ([a4994ba](https://github.com/stacksjs/tinkerbelle/commit/a4994ba)) _(by Chris)_
- preferences, one checked list that Settings will change ([765cef2](https://github.com/stacksjs/tinkerbelle/commit/765cef2)) _(by Chris)_
- build the Linux and Windows apps and their installers in CI (0.2.2) ([d765765](https://github.com/stacksjs/tinkerbelle/commit/d765765)) _(by Chris)_
- TinkerBelle 0.2.1 - a hover is cut to what fits, and the app knows its own version ([ff17382](https://github.com/stacksjs/tinkerbelle/commit/ff17382)) _(by Chris)_
- **brand**: the TinkerBelle mark, app icon and brass accent ([81323d7](https://github.com/stacksjs/tinkerbelle/commit/81323d7)) _(by Chris)_
- **site**: download the newest build through one stable address ([ffbab9e](https://github.com/stacksjs/tinkerbelle/commit/ffbab9e)) _(by Chris)_
- **desktop**: say when an update exists and install it when asked ([f423060](https://github.com/stacksjs/tinkerbelle/commit/f423060)) _(by Chris)_
- **site**: the macOS beta can be downloaded ([2ade4d5](https://github.com/stacksjs/tinkerbelle/commit/2ade4d5)) _(by Chris)_
- answer hover and signature help from the project's TypeScript server ([0614f7a](https://github.com/stacksjs/tinkerbelle/commit/0614f7a)) _(by Chris)_
- **desktop**: the window is the editor ([76c0b1f](https://github.com/stacksjs/tinkerbelle/commit/76c0b1f)) _(by Chris)_
- deploy fettler.org as a tenant on the Stacks box ([95a26d6](https://github.com/stacksjs/tinkerbelle/commit/95a26d6)) _(by Chris)_
- sign desktop updates and name the update feed ([9157446](https://github.com/stacksjs/tinkerbelle/commit/9157446)) _(by Chris)_
- show results in the inspector, data grid, relation graph and preview frame ([816d1ad](https://github.com/stacksjs/tinkerbelle/commit/816d1ad)) _(by Chris)_
- checkout and a thank-you page, closed until there is a build to sell ([ecb369b](https://github.com/stacksjs/tinkerbelle/commit/ecb369b)) _(by Chris)_
- run as a framework web view desktop app ([7896ef7](https://github.com/stacksjs/tinkerbelle/commit/7896ef7)) _(by Chris)_
- licenses, and Pro as the gate for remote targets, AI and MCP ([43265f5](https://github.com/stacksjs/tinkerbelle/commit/43265f5)) _(by Chris)_
- several buffers as tabs, a theme and a code size, kept between launches ([116e1be](https://github.com/stacksjs/tinkerbelle/commit/116e1be)) _(by Chris)_
- table and preview views for results; sessions no longer inherit Fettler's env ([84e50fa](https://github.com/stacksjs/tinkerbelle/commit/84e50fa)) _(by Chris)_
- connect to the servers a project is deployed to, without typing them ([244bf9c](https://github.com/stacksjs/tinkerbelle/commit/244bf9c)) _(by Chris)_
- fettler <path> opens the app on a project ([496858e](https://github.com/stacksjs/tinkerbelle/commit/496858e)) _(by Chris)_
- open any Bun project, with project drivers and an Info tab ([a5268a2](https://github.com/stacksjs/tinkerbelle/commit/a5268a2)) _(by Chris)_
- turn MCP on and off from the palette, with the config to paste ([df31a4c](https://github.com/stacksjs/tinkerbelle/commit/df31a4c)) _(by Chris)_
- let an AI tool run code where Fettler can, over MCP ([837668b](https://github.com/stacksjs/tinkerbelle/commit/837668b)) _(by Chris)_
- an assistant and suggestions at the cursor, on your own key ([caab731](https://github.com/stacksjs/tinkerbelle/commit/caab731)) _(by Chris)_
- follow a target's log as it is written ([09884fe](https://github.com/stacksjs/tinkerbelle/commit/09884fe)) _(by Chris)_
- connect to SSH, Docker and Kubernetes targets, with a production guard ([1233cbb](https://github.com/stacksjs/tinkerbelle/commit/1233cbb)) _(by Chris)_
- reach a server, a container or a pod through a pipe, writing nothing ([c63bf7f](https://github.com/stacksjs/tinkerbelle/commit/c63bf7f)) _(by Chris)_
- history, snippets, recent projects and a command palette ([61a1f61](https://github.com/stacksjs/tinkerbelle/commit/61a1f61)) _(by Chris)_
- complete and check the buffer with the project's own TypeScript server ([e815e33](https://github.com/stacksjs/tinkerbelle/commit/e815e33)) _(by Chris)_
- **site**: build the marketing site ([4349957](https://github.com/stacksjs/tinkerbelle/commit/4349957)) _(by Chris)_
- **site**: add site data, the comparison facts and the first changelog entry ([df7e0da](https://github.com/stacksjs/tinkerbelle/commit/df7e0da)) _(by Chris)_
- **billing**: add the plans list the site and checkout share ([8004b09](https://github.com/stacksjs/tinkerbelle/commit/8004b09)) _(by Chris)_
- run code in a project or the sandbox from a desktop window ([12c82d0](https://github.com/stacksjs/tinkerbelle/commit/12c82d0)) _(by Chris)_

## 🐛 Bug Fixes

- **runner**: handle async EPIPE rejections on stdin writes and sync bun.lock root name ([d75c855](https://github.com/stacksjs/tinkerbelle/commit/d75c855)) _(by Chris)_
- **config**: configure library metadata and mark app non-library for releases ([a0fa948](https://github.com/stacksjs/tinkerbelle/commit/a0fa948)) _(by Chris)_
- **tinker**: improve runtime resolution, cross-platform ops, SQLite, and UI ([be956e1](https://github.com/stacksjs/tinkerbelle/commit/be956e1)) _(by Chris)_
- **security**: block localhost CSRF, shell injection, path traversal, and process leaks ([45f08c6](https://github.com/stacksjs/tinkerbelle/commit/45f08c6)) _(by Chris)_
- **runner**: a session that ended before reading its runner reports the exit ([cf38a70](https://github.com/stacksjs/tinkerbelle/commit/cf38a70)) _(by Chris)_
- **ci**: the MSI is written where it can be found, and a missing one fails the job ([51ddc8f](https://github.com/stacksjs/tinkerbelle/commit/51ddc8f)) _(by Chris)_
- read the address from the production env file after a deploy has encrypted it ([1009892](https://github.com/stacksjs/tinkerbelle/commit/1009892)) _(by Chris)_
- **desktop**: result views fill the side pane ([250b8d2](https://github.com/stacksjs/tinkerbelle/commit/250b8d2)) _(by Chris)_
- serve the update feed in production, where default routes are off ([7a545b7](https://github.com/stacksjs/tinkerbelle/commit/7a545b7)) _(by Chris)_
- download desktop builds from fettler.org, not the releasing machine's address ([51bd93b](https://github.com/stacksjs/tinkerbelle/commit/51bd93b)) _(by Chris)_
- start sessions from the built app ([f86e515](https://github.com/stacksjs/tinkerbelle/commit/f86e515)) _(by Chris)_
- stop open log follows when the app stops ([afe2a1f](https://github.com/stacksjs/tinkerbelle/commit/afe2a1f)) _(by Chris)_
- say why a project has no servers listed, in the project's own words ([4405da4](https://github.com/stacksjs/tinkerbelle/commit/4405da4)) _(by Chris)_

## ♻️ Code Refactoring

- rename Fettler to TinkerBelle, and read every address from APP_URL ([0a147d9](https://github.com/stacksjs/tinkerbelle/commit/0a147d9)) _(by Chris)_
- one request handler for everything Fettler does, with no server of its own ([f04d9fd](https://github.com/stacksjs/tinkerbelle/commit/f04d9fd)) _(by Chris)_

## 💄 Styles

- sort utility classes in the desktop screen ([a78529f](https://github.com/stacksjs/tinkerbelle/commit/a78529f)) _(by Chris)_

## 👷 Build System

- rebuild the runner bundle for stacks 0.75.628 ([3745b10](https://github.com/stacksjs/tinkerbelle/commit/3745b10)) _(by Chris Breuer)_

## 💚 Continuous Integration

- give the Linux runner its own Craft runtime ([5ee513c](https://github.com/stacksjs/tinkerbelle/commit/5ee513c)) _(by Chris)_

## 🔧 Chores

- **deps**: upgrade Stacks packages and refresh auto-imports ([037c1c0](https://github.com/stacksjs/tinkerbelle/commit/037c1c0)) _(by Chris)_
- **deps**: stacks 0.75.628 ([457e9b0](https://github.com/stacksjs/tinkerbelle/commit/457e9b0)) _(by Chris Breuer)_
- stx 0.2.871, where a condition around a component is a condition ([6a1182d](https://github.com/stacksjs/tinkerbelle/commit/6a1182d)) _(by Chris)_
- stacks 0.75.571, where a db call is its value ([05d703f](https://github.com/stacksjs/tinkerbelle/commit/05d703f)) _(by Chris)_
- stx 0.2.869, whose build keeps a page that passes a named slot whole ([738631e](https://github.com/stacksjs/tinkerbelle/commit/738631e)) _(by Chris)_
- stacks 0.75.569, where a model call is its value ([86f5e40](https://github.com/stacksjs/tinkerbelle/commit/86f5e40)) _(by Chris)_
- TinkerBelle 0.2.3 on stx 0.2.868, which carries the Settings components ([f07b717](https://github.com/stacksjs/tinkerbelle/commit/f07b717)) _(by Chris)_
- Craft 0.0.500, whose rpm builds ([50cd4c7](https://github.com/stacksjs/tinkerbelle/commit/50cd4c7)) _(by Chris)_
- move to stacks 0.75.559, which fetches the other platforms' runtimes itself ([0e80a82](https://github.com/stacksjs/tinkerbelle/commit/0e80a82)) _(by Chris)_
- TinkerBelle 0.2.0, on the same deployment as before ([ebad8f3](https://github.com/stacksjs/tinkerbelle/commit/ebad8f3)) _(by Chris)_
- regenerate auto-imports for the download action ([6c27600](https://github.com/stacksjs/tinkerbelle/commit/6c27600)) _(by Chris)_
- keep the production env file out of the public repository ([616afd2](https://github.com/stacksjs/tinkerbelle/commit/616afd2)) _(by Chris)_
- move to stacks 0.75.557, so the built app carries the library editor ([e3a56fd](https://github.com/stacksjs/tinkerbelle/commit/e3a56fd)) _(by Chris)_
- move to stx 0.2.864 for hover and signature help in the editor ([81390d0](https://github.com/stacksjs/tinkerbelle/commit/81390d0)) _(by Chris)_
- move to stacks 0.75.555 and serve published desktop builds ([0ed6639](https://github.com/stacksjs/tinkerbelle/commit/0ed6639)) _(by Chris)_
- keep desktop build output out of server releases ([2a71968](https://github.com/stacksjs/tinkerbelle/commit/2a71968)) _(by Chris)_
- move to stx 0.2.862 ([7303de6](https://github.com/stacksjs/tinkerbelle/commit/7303de6)) _(by Chris)_
- regenerate database types for the license tables ([097da43](https://github.com/stacksjs/tinkerbelle/commit/097da43)) _(by Chris)_
- move to stacks 0.75.548 for licensing and the web view desktop mode ([bf185db](https://github.com/stacksjs/tinkerbelle/commit/bf185db)) _(by Chris)_
- move to stacks 0.75.544 for buddy cloud:targets ([295dff9](https://github.com/stacksjs/tinkerbelle/commit/295dff9)) _(by Chris)_
- move to stacks 0.75.543 ([ec9527d](https://github.com/stacksjs/tinkerbelle/commit/ec9527d)) _(by Chris)_
- keep the Phase 0 spikes that proved the runner, language server and shell ([61aaab6](https://github.com/stacksjs/tinkerbelle/commit/61aaab6)) _(by Chris)_
- scaffold Fettler with buddy new ([50c0539](https://github.com/stacksjs/tinkerbelle/commit/50c0539)) _(by Chris)_

## Contributors

- _Chris_
- _Chris Breuer_
