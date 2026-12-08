# atmospeak

Windows desktop dictation app (Tauri 2 + React 19 + local ASR sidecar).
No cloud account; mic audio stays on-device. Optional on-device AI polish
(llama.cpp) or user-configured OpenAI-compatible / Ollama endpoints.
App data under `%LOCALAPPDATA%\Atmospeak` (SQLite, settings, models,
history). Marketing site in `website/` is static only.

## Auth shape

- Free edition: no user login. Trust boundary is the local Tauri process + OS user.
- Pro edition (`--features pro`): Polar online licence activate/validate;
  keyring service `atmospeak-pro`; gated updates via `updates.novpax.org`.
- Polish API keys: `polish::set_keyring_api_key` /
  `read_keyring_api_key` / `clear_keyring_api_key` (OS keyring service
  `atmospeak`); env fallbacks `ATMOSPEAK_POLISH_API_KEY` /
  `OPENAI_API_KEY`. IPC: `set_polish_api_key`, `clear_polish_api_key`,
  `has_polish_api_key`. Errors go through `polish::sanitize_message`.
- Frontend ↔ Rust: `tauri::generate_handler!` in `lib.rs` plus
  `src-tauri/capabilities/default.json` (clipboard, opener, updater,
  global-shortcut). No per-command auth tokens on free.
- Pro modules live in `src-pro/` (airplane mode, network ledger); linked
  only with cargo feature `pro`.

## Threat model

1. Abuse paste/injection into the focused app (credentials, shell-like
   text, social-engineering payloads).
2. Steal polish API keys from keyring / env / unsanitized logs or IPC.
3. Local code execution through tampered ASR binaries or dependencies,
   or through unsafe handling of downloaded speech models.
4. Exfiltrate transcripts / recordings from local SQLite and app data.

## Project-specific patterns to flag

- **Arbitrary paste IPC** — `inject_text` → `injection::inject_text`
  (clipboard + `SendInput` Ctrl+V / HWND restore). Any caller that
  pastes untrusted or remotely influenced text is critical.
- **ASR executable trust boundary** — `runtime::resolve_runtime` uses
  `AppSettings.advanced_asr_executable_path` only when
  `advanced_runtime_enabled` is set in a build with debug assertions.
  `validate_advanced_executable` requires an absolute path, canonicalizes
  it, checks that it points to a file, and requires the runtime DLLs beside
  it. `ensure_trusted_path` limits the canonical path to the app resource
  directory, the Cargo manifest directory, or the managed app-data directory.
  Release builds resolve the managed ASR executable and clear override
  settings when saved through the renderer.
- **User-controlled polish egress** — `settings.polish_endpoint` +
  keyring key → remote POST in `polish::resolve_endpoint_and_model`.
- **Model/runtime download trust** — hardcoded HF/GitHub URLs in
  `model_downloader::MODELS` / `polish_models` / `llama_host`;
  `write_stream_unchecked` for archive writes.
- **ASR child** — `src-asr-host` / `src-asr-protocol` framed stdin
  (`AsrCommand::LoadModel { model_path }`) and localhost `/inference`.

## Known false-positives

- `src/lib/api.ts` browser mocks / `fixture=hub` fallbacks when Tauri
  IPC is absent (dev/demo only).
- `scripts/**` native harnesses and smoke (`ATMOSPEAK_NATIVE_HARNESS`,
  paste/PTT validation) — not product attack surface.
- `.env.example` `TAURI_SIGNING_*` placeholders; unsigned installer /
  SmartScreen notes are intentional for the free release.
- `website/` — static GitHub Releases download links; no backend APIs.
- `src-license/target/**` build residue if present; not shipping license
  enforcement on the free surface.
