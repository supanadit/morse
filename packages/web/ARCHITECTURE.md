# Web package architecture

Angular 22 standalone, zoneless, signals-first workbench for Morse.

## Layers

| Layer | Path | Rules |
| --- | --- | --- |
| Core | `src/app/core` | Platform glue: HTTP/VS Code transport (`HostTransportService`), APIs, shortcuts, layout, storage, notifications. Must not import `@features/*` or `@shared/*`. |
| Shared | `src/app/shared` | Feature-agnostic UI, directives, services, pure utilities, and the cross-feature domain kernel (`shared/domain`). Must not import `@features/*`. |
| Features | `src/app/features` | Vertical slices (`composer`, `editor`, `git`, `prompts`, `search`, `sessions`, `terminal`, `transcript`, `workspace`). Each slice owns its `components/`, `services/`, `models/`, and `utils/`. |
| Shell | `src/app/app.ts`, `workbench-*.ts`, root services | Composition root: wires features together. May import anything. Keeps DOM refs and template bindings; delegates orchestration to controllers. |

## Feature dependency graph (acyclic, enforced by ESLint)

```
editor      (leaf)
composer    -> editor
workspace   -> editor
prompts     -> workspace, editor
sessions    -> workspace, prompts, composer
transcript  -> sessions
git         -> workspace
search, terminal (leaves)
```

Cross-feature imports outside this map fail `no-restricted-imports`. Shared pure types/helpers that span slices belong in `shared/domain` (pins, workspace paths, git status, attached files, model options, session UI events).

## State & reactivity conventions

- Signals for state, `computed()` for derivations, `effect()` only for external side effects (persistence, DOM observers, stream bridging).
- Stores expose writable signals/actions and derived read-only signals; services never accept UI callbacks (`configure(hooks)` is banned). Store-to-shell requests are queued as typed `SessionUiIntent`s consumed by a shell effect (`App.handleSessionUiIntent`).
- Services and stores must not import component files; shared event/view-model types live in `features/*/models` or `shared/domain`.
- All components are `OnPush`, standalone (default), and use `input()`/`output()`, `viewChild()`, `@if`/`@for`.
- All HTTP/RPC goes through `core/api/*` using `HostTransportService` (HTTP <-> VS Code RPC seam); errors map via `extractApiErrorMessage`.

## Persistence

`WorkbenchPersistenceService` assembles one `WorkbenchUiState` snapshot from layout, tab, prompt, workspace, terminal, and per-tab stores and hands it to `WorkbenchUiStateService` (debounced server persistence). Layout/viewer preferences still mirror to `localStorage` for immediate startup.

## CodeMirror / heavy dependencies

- Editor surfaces are lazy-loaded via `CODE_EDITOR_LOADER`; the `editor` slice owns the shared editable surface and markdown editor.
- CodeMirror grammars, Mermaid, and `@defer` modals stay in lazy chunks. Do not import them eagerly into the shell.
- `code-viewer` composes pure helpers (`code-viewer-diff`, `-overview`, `-search`, `-selection`, `-pins`, `-extensions`, `-languages`) around a single CodeMirror view owner.

## Testing

- Vitest via `ng test`; colocated `*.spec.ts`.
- Pure helpers/reducers get unit tests; stores are tested with mocked APIs; the shell has integration tests in `app.spec.ts`.
