set shell := ["bash", "-euo", "pipefail", "-c"]
set windows-shell := ["pwsh", "-NoLogo", "-NoProfile", "-Command"]
npm := if os_family() == "windows" { "npm.cmd" } else { "npm" }
node := if os_family() == "windows" { "node.exe" } else { "node" }
run_if_present := "./scripts/just/run-if-present.mjs"
run_recipes_and_report := "./scripts/just/run-recipes-and-report.mjs"

[private]
default:
    @just --list

[private]
_install_deps:
    @{{ npm }} ci --include=optional

[private]
_code_quality:
    @{{ node }} scripts/generate-config-schema.ts --check
    @{{ npm }} exec -- biome check .

[private]
_typecheck:
    @{{ npm }} exec -- tsc --noEmit

[private]
_test:
    @{{ npm }} exec -- vitest run --dir src

[private]
_coverage:
    @{{ npm }} exec -- vitest run --coverage --coverage.reporter=text --coverage.reporter=html --coverage.reporter=lcov --dir src

[private]
_ci_coverage:
    @{{ npm }} exec -- vitest run --coverage --coverage.reporter=lcov --coverage.reporter=cobertura --dir src

[private]
_nix_format_check:
    @{{ node }} {{ run_if_present }} nixfmt --check --indent=4 flake.nix

[private]
_nix_format_write:
    @{{ node }} {{ run_if_present }} nixfmt --indent=4 flake.nix

[private]
_nix_project_check:
    @{{ node }} {{ run_if_present }} nix flake check --no-write-lock-file --print-build-logs

[private]
_fix_source:
    @{{ npm }} exec -- biome check --write .

[private]
_launch_dev:
    @{{ npm }} run dev

[private]
_run_and_report label message *steps:
    @{{ node }} {{ run_recipes_and_report }} '{{ label }}' '{{ message }}' {{ steps }}

# Install lockfile-pinned project dependencies.
install:
    @just _run_and_report 'install' 'Dependencies installed' 'install:installing-project-dependencies:_install_deps'

# Run all quality checks.
[group('quality')]
lint:
    @just _run_and_report 'lint' 'Linting passed' 'lint/code-quality:code-quality-checks:_code_quality' 'lint/nix-format:Nix-formatting:_nix_format_check' 'lint/typecheck:type-checks:_typecheck'

# Run the test suite once.
[group('quality')]
test:
    @just _run_and_report 'test' 'Tests passed' 'test:test-suite:_test:raw'

# Run the test suite with local HTML and LCOV coverage reports.
[group('quality')]
coverage:
    @just _run_and_report 'coverage' 'Coverage generated' 'coverage:local-test-coverage:_coverage'

# Generate LCOV and Cobertura XML coverage reports for CI.
[group('ci')]
ci-coverage:
    @just _run_and_report 'ci-coverage' 'Coverage generated' 'ci-coverage:CI-coverage-reports:_ci_coverage'

# Run the same install and checks sequence used in CI.
[group('ci')]
ci:
    @just _run_and_report 'ci' 'CI passed' 'ci/install:installing-project-dependencies:_install_deps' 'ci/code-quality:code-quality-checks:_code_quality' 'ci/nix-format:Nix-formatting:_nix_format_check' 'ci/typecheck:type-checks:_typecheck' 'ci/test:test-suite:_test:raw' 'ci/nix-project:Nix-project-checks:_nix_project_check'

# Apply safe source and formatting fixes.
[group('quality')]
fmt:
    @just _run_and_report 'fmt' 'Formatting complete' 'fmt/source:safe-auto-fixes:_fix_source' 'fmt/nix-format:formatting-Nix-files:_nix_format_write'

# Launch the project with only this checkout's extension enabled.
[group('development')]
dev:
    @just _run_and_report 'dev' '' 'dev:launching-pi:_launch_dev:raw'
