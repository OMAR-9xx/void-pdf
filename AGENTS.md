# Void PDF Agent Contract

These four rules are permanent and non-negotiable for every contributor and AI agent working in this repository.

1. **Failing regression test before every bug fix.**
   Reproduce the bug with a minimal failing test (using `tests/fixtures/` when relevant) and observe it fail before editing production code.

2. **Full build + pixel + E2E + screenshot inspection before claiming done.**
   Run all four gates on the settled working tree:
   - `npm run build`
   - `npm test`
   - `PDFIUM_REQUIRE=1 cargo test --workspace`
   - `npm run tauri build -- --no-bundle` followed by `npm run test:e2e`
   Visually inspect the screenshots written to `e2e/artifacts/` before reporting completion. Never report a passing gate when any check failed or emitted console/page errors.

3. **Draft-only CI releases.**
   `.github/workflows/ci-release.yml` builds `.exe` and `.msi` installers on `v*` tag pushes only after every check passes, and uploads them strictly as a **Draft** GitHub Release (`draft: true`, `make_latest: "false"`). Never auto-publish a release or mark an unverified build as `Latest`.

4. **No CDP debug flags in production `src-tauri/tauri.conf.json`.**
   Never add `--remote-debugging-port` or any debugging browser arguments to `src-tauri/tauri.conf.json` or production startup code. `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` and an isolated temp `WEBVIEW2_USER_DATA_FOLDER` may only be injected by the E2E test runner (`e2e/webview2-real-app.spec.ts`).

## Fixtures

`tests/fixtures/*.pdf` are generated deterministically by `node tests/fixtures/generate-fixtures.mjs` (zero external dependencies). Regenerate them only by updating and running that script.
