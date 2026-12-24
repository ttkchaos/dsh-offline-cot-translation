# dsh-offline-cot-translation

**English** | [中文](README.md)

An offline plugin for DeepSeek Harness (DSH): translates the model's chain-of-thought (CoT)
content into Chinese or other languages. llama.cpp local inference (Hy-MT3-1.8B / Qwen3-0.6B,
102 target languages) is the primary path with argos-translate (en→zh) as fallback; everything
runs locally — no network and no account at translation time. MIT-licensed.

## Install

1. Install as a local bundle into a DSH profile (`plugin_manager` → `install_bundle`, or
   reference this directory from the profile's `cordis.patch.yml`).
2. **llama primary path (recommended)**: open the plugin detail page and download a model in
   the "llama sentence model" section; the first run fetches the llama.cpp CPU build (b13642,
   automatic mirror/proxy fallback), then the GGUF. Line strategy: mirror-direct lines are
   tried first and speed-metered over a 4s window — at ≥ 2MB/s the line is kept (no probe);
   below 2MB/s, or on a hard first-line failure, the local proxy is read and a ≈20s all-line
   speed test picks a faster one.
   Offline or custom environments: point `llamaServerPath` / `llamaModelPath` at existing
   binaries and models to skip the download.
3. **argos fallback (optional)**: download in the "argos fallback sentence model" section on
   the plugin page (Windows also installs an embeddable Python runtime), or run
   `scripts/setup-argos.ps1` / `scripts/setup-argos.sh` manually.

**Uninstall**: deleting the plugin directory removes only the code; the llama binary/models,
the embed Python runtime and the download cache live in a **persistent runtime directory**
(`<profile>/data/dsh-offline-cot-translation/runtime`, configurable via `llamaDir`) that
**survives uninstall/reinstall — models are never re-downloaded**. The plugin page "Remove"
button for the argos model deletes only that language pair's package plus its download cache
(the shared runtime, all llama models and the running llama-server stay untouched). To clear
everything, run the cleanup script once (stops llama-server first, then removes the argos
model payload and the runtime directory):
`powershell -ExecutionPolicy Bypass -File scripts\uninstall-cleanup.ps1` or
`bash scripts/uninstall-cleanup.sh`.
On exit or plugin removal, in-flight downloads abort with the service lifecycle; the next
startup sweeps download processes orphaned by a force-killed host.

## Usage

- Pick the **translation engine** on the plugin detail page: llama (multilingual whole-sentence
  translation) or argos fallback (en→zh only); choosing llama expands the model list and the
  target-language dropdown.
- **Models**: per-model download/delete with two-step confirm, each with a context-size option
  (Hy default 16384 / Qwen 8192; the window is split across the parallel slots — 4 by default,
  auto-reduced to 2/1 under low memory); auto-switch and
  start after download; multiple local models may coexist — switch with "Use this model";
  delete removes only the model file.
- **Translation**: any of 102 target languages, the prompt is rewritten on switch; code fences
  pass through verbatim, inline code / URLs / paths are placeholder-protected, Markdown
  structure is preserved; Chinese targets additionally protect Chinese fragments and merge CJK
  typography spaces.
- **Bilingual view**: `showEnglish` toggle puts the source text below the translation.
- **Fallback behavior**: Chinese targets automatically fall back to argos when llama is
  unavailable or fails; `engine: argos` is fallback-only mode.
- Screen-by-screen walkthrough: [docs/USAGE.md](docs/USAGE.md) (Chinese).

## Config

Configurable on the plugin detail page or in the `offline-translator` row of `cordis.patch.yml`:

| Key | Default | Meaning |
| --- | --- | --- |
| `engine` | `llama` | `llama` / `argos` / legacy `auto`; Chinese targets fall back to argos on llama failure |
| `targetLanguage` | `zh` | target language (Hy-MT3 official 102 languages) |
| `showEnglish` | `true` | bilingual view toggle |
| `uiLang` | `auto` | plugin UI language (auto follows system / zh / en) |
| `maxTextChars` | `4000` | max characters per translated block |
| `timeoutMs` | `30000` | per-translation timeout (ms) |
| `llamaContexts` | Hy 16384 / Qwen 8192 | per-model context size (2048–32768, split across the parallel slots) |
| `llamaParallel` | `0` | llama-server parallel slot count (-np); 0 = auto-recommended from free memory (candidates 4/2/1), applied on worker restart |
| `llamaServerPath` / `llamaModelPath` | empty | point at an existing llama-server / GGUF to skip download |
| `llamaDir` | empty | persistent runtime directory (models/binaries/cache); default `<profile>/data/dsh-offline-cot-translation/runtime`, kept across uninstall, reused on reinstall |
| `argosPython` | empty | Python interpreter with argostranslate installed |

Internals, UI structure and hard constraints: [docs/DETAIL.md](docs/DETAIL.md) (Chinese).

## Contributing

- Unit tests: `node --test tests/` (pure logic + fake worker + local fake llama-server HTTP,
  **no big-model downloads**).
- Settings-card strings live in the `ZH` / `EN` dictionaries inside `client.js` (`locale/*.json`
  only carries plugin metadata); the language table in `lib/languages.js`; the model catalog in
  `lib/llama-models.js`.
- `client.js` changes require a full GUI page reload to take effect.
- Real-environment smoke test: see the assembly in `tests/routing.test.mjs`
  (`llamaModel: 'qwen3-0.6b'`).

## Support

The plugin is free and MIT — if it helps, buy me a coffee: [Afdian](https://afdian.com/a/ttkchaos)
or [GitHub Sponsors](https://github.com/sponsors/ttkchaos) (see [.github/FUNDING.yml](.github/FUNDING.yml)).

## Licensing

Code MIT ([LICENSE](LICENSE)); third-party components (llama.cpp MIT, model weights Apache-2.0,
argos-translate, …) in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md); the repo bundles no
third-party binaries, models or dictionary data.
