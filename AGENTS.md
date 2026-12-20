# Mixia

## Project boundaries

- Use Node and Yarn Classic workspaces.
- Keep the runtime independent of providers, packs and interfaces. Use typed factories and inject trusted extensions through core contracts.
- Keep Mixia headless. Reserve server stdout for the JSON-RPC 2.0 (JSON Lines) protocol in docs/api.md. Clients own presentation.
- Enforce task ownership, ability checks, path isolation and cancellation in runtime code. Never rely on prompts for enforcement.
- Register only task-scoped primitives as syscalls. Route pack tools through `call` and `call-batch`. Keep workspace administration in the user-facing runtime API, including listing, creating, forking and merging. Never expose it through kernel tools, batch steps or spawn options. Any future delegated access must use an explicitly authorized ability calling the API. Review the syscall inventory test whenever adding a primitive.
- Keep task conversations private. Publish only operational metadata and submitted results.
- Follow `docs/plan.md` for scenarios.
- Leave backup/legacy independent of this implementation.

## Module design

- Break features into the smallest cohesive functions and modules. Group related files in the directory for their responsibility. Keep package entry points focused on the public API.
- Give each module one responsibility. Consolidate related helpers and keep implementation files out of unrelated directories and package roots.
- Centralize repeated logic in one shared implementation. Reuse it at every call site.
- Generate configuration files from the same typed defaults, schemas and presets used at runtime. Validate the data and use a format serializer. Never duplicate defaults in handwritten configuration templates or interpolate values into configuration text. Preserve existing user files on reinitialization and test that generated settings load correctly.
- Keep each file at or below 300 lines, including comments and blank lines. The only exception is a single long algorithm that must stay together. Move unrelated code out of that file.

## Functional programming and control flow

- Implement every feature with functions, composition and typed factories. Avoid classes, inheritance and object-oriented designs. Keep transformations pure and isolate state changes and I/O.
- Do not nest loops or conditionals inside one another. Use guard clauses, early returns, collection operations and named functions to keep control flow flat.
- Always use braces and line breaks for control-flow bodies. Start the body on the next line, including single-statement guards after `if`. Put the closing brace on its own line.

## Code documentation

- Give every function and module export at least one descriptive comment line. Cover local helpers, named callbacks, methods and re-exports. Explain what the code does for its caller. Avoid merely restating the name.
- Document important interfaces and data structures with detailed JSDoc. Describe the contract, field meanings, units, ownership, invariants, expected results and failure conditions where relevant. Include a short usage example when it clarifies the contract.
- Keep comments accurate when changing behavior. Document shared contracts at their definition and explain what each public entry point exposes.
- Keep `README.md` and `README.zh-CN.md` synchronized with project changes whenever features, architecture, API methods, packages, configuration, or project status change.

## Implementation and verification order

1. During implementation, run `yarn typecheck` after each phase. Do not write or run tests, exercise the CLI or run formatters while implementation is in progress.
2. Once the entire implementation is complete, add a few focused unit tests covering the changed modules and their important failure cases. Keep the set as small as needed to demonstrate correct behavior.
3. Format all code, including the new tests, with `yarn format` at the end of the work. Never format before implementation or between phases.
4. Run `yarn lint` and `yarn format:check`. Resolve every static analysis warning and error at its source. Never suppress diagnostics, disable rules, exclude offending code or raise warning thresholds to make checks pass.
5. Run `yarn test` for final verification. Run `yarn build` before exercising the CLI. Keep any scenario checks in this final verification phase.

Assume reliable disk and CPU operation. Avoid hashing source files or rereading code solely to confirm that a read, write or edit succeeded. Reuse the context already gathered.

## Commits

- Validate every proposed commit message with Commitizen using `cz check --message "<message>"` before committing. Fix any rejected message and commit the exact text that passed.
